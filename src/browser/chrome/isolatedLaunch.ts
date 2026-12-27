/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedLaunch.ts: The mechanics of one isolated browser: its launch, its close, the copy of its profile, and the file its records are kept in.
 */

import type { IsolatedRecord, IsolatedRecords } from "./isolatedPool.ts";
import { LOG, formatError, formatProseDuration, timeoutSignal } from "../../utils/index.ts";
import { createSharedWindow, noteSharedWindow } from "../window/sharedWindow.ts";
import { getChromeDataDir, getIsolatedBrowsersFilePath, getIsolatedProfileDir } from "../../config/paths.ts";
import type { Browser } from "puppeteer-core";
import { CONFIG } from "../../config/settings/configuration.ts";
import type { Clock } from "homebridge-plugin-utils";
import { buildLaunchOptions } from "./launchOptions.ts";
import fs from "node:fs";
import { installStrayOpenTabReaper } from "../window/tabs.ts";
import { launch } from "puppeteer-core";
import { launchWithCaptureExtension } from "../../capture/index.ts";
import { needsSavedLoginApproval } from "../tuning/channelSelection.ts";
import path from "node:path";
import { seedProfilePreferences } from "./profileSeed.ts";
import { terminateChromeInstance } from "./chromeProcesses.ts";

/**
 * What the launch of an isolated browser is handed.
 */
export interface LaunchIsolatedOptions {

  // The capture probe the shared browser's launch gate runs as well.
  readonly captureProbe: (browser: Browser) => Promise<void>;

  readonly clock: Clock;
  readonly number: number;

  // Told when the browser goes away on its own. A close through closeIsolatedBrowser() can tell it too, once the pool has given the browser up.
  readonly onDisconnect: () => void;

  readonly onImpaired: (reason: string) => void;
}

/**
 * Launches one isolated browser on its own profile and resolves once it has proven it can capture, by the gate the shared browser's launch runs. What that launch
 * reads of the machine, its hardware encoders and Chrome's version, is the same for every Chrome here, so it is not read again. A launch that fails closes the
 * Chrome it started.
 * @param options - The browser's number and what its launch is handed.
 * @returns The browser, ready to capture, its window minimized.
 */
export async function launchIsolatedBrowser({ captureProbe, clock, number, onDisconnect, onImpaired }: LaunchIsolatedOptions): Promise<Browser> {

  const profileDir = getIsolatedProfileDir(CONFIG, number);

  seedProfilePreferences(profileDir, needsSavedLoginApproval());

  // The Chrome the launch started, kept so a failure after its start can close it.
  const started: { browser?: Browser } = {};

  try {

    const { browser, extension } = await launchWithCaptureExtension(async (launchOptions) => {

      started.browser = await launch(launchOptions);

      return started.browser;
    }, buildLaunchOptions(profileDir));

    const { initTimeout } = CONFIG.browser;
    const bound = timeoutSignal(initTimeout, { clock,
      reason: new Error("The capture extension did not connect within " + formatProseDuration(initTimeout) + ".") });

    try {

      await extension.connected(bound.signal);
    } finally {

      bound.cancel();
    }

    await noteSharedWindow(browser, await createSharedWindow(browser, { clock }));
    await captureProbe(browser);
    installStrayOpenTabReaper(browser);

    void extension.closed.then(() => {

      if(browser.connected) {

        onImpaired("the capture extension's recording context closed");
      }
    });

    browser.on("disconnected", onDisconnect);

    return browser;
  } catch(error) {

    if(started.browser) {

      await terminateChromeInstance(started.browser, clock, profileDir);
    }

    throw error;
  }
}

/**
 * Closes one isolated browser through Chrome's own shutdown, which moves its session cookies' expiry on first, with the signal ladder as the fallback.
 * @param browser - The browser to close.
 * @param number - Its number.
 * @param clock - The clock the close's bounds run on.
 */
export async function closeIsolatedBrowser(browser: Browser, number: number, clock: Clock): Promise<void> {

  await terminateChromeInstance(browser, clock, getIsolatedProfileDir(CONFIG, number));
}

/**
 * Loads what was last read of each isolated browser's sign-ins.
 * @returns The records, empty when there is no file or it cannot be read, which has each profile copied and checked again.
 */
export function loadIsolatedRecords(): IsolatedRecords {

  const records: IsolatedRecords = new Map();
  let stored: unknown;

  try {

    stored = JSON.parse(fs.readFileSync(getIsolatedBrowsersFilePath(), "utf8"));
  } catch(error) {

    if((error as NodeJS.ErrnoException).code !== "ENOENT") {

      LOG.warn("The additional browsers' sign-in records could not be read: %s.", formatError(error));
    }

    return records;
  }

  for(const [ key, byService ] of Object.entries((stored ?? {}) as Record<string, unknown>)) {

    const number = Number(key);

    if(!Number.isInteger(number) || (number < 2) || (typeof byService !== "object") || (byService === null)) {

      continue;
    }

    for(const [ service, value ] of Object.entries(byService as Record<string, unknown>)) {

      const { checkedAt, signedIn } = (((typeof value === "object") ? value : null) ?? {}) as Partial<Record<keyof IsolatedRecord, unknown>>;

      if((typeof checkedAt === "number") && (typeof signedIn === "boolean")) {

        const entry = records.get(number) ?? new Map<string, IsolatedRecord>();

        entry.set(service, { checkedAt, signedIn });
        records.set(number, entry);
      }
    }
  }

  return records;
}

/**
 * Saves what was last read of each isolated browser's sign-ins. A save that fails is logged, and the records stand for this run.
 * @param records - The records.
 */
export function saveIsolatedRecords(records: IsolatedRecords): void {

  const file = getIsolatedBrowsersFilePath();
  const stored = Object.fromEntries(Array.from(records, ([ number, entry ]) => [ number, Object.fromEntries(entry) ]));

  try {

    fs.writeFileSync(file + ".tmp", JSON.stringify(stored, null, 2) + "\n");
    fs.renameSync(file + ".tmp", file);
  } catch(error) {

    LOG.warn("The additional browsers' sign-in records could not be saved: %s.", formatError(error));
  }
}

// What a copied profile leaves behind: caches Chrome builds again, and the files that tie a profile to the Chrome that has it open.
const UNCOPIED_NAMES: ReadonlySet<string> = new Set([ "Cache", "Code Cache", "Crashpad", "DawnGraphiteCache", "DawnWebGPUCache", "GPUCache", "GrShaderCache",
  "GraphiteDawnCache", "ShaderCache", "SingletonCookie", "SingletonLock", "SingletonSocket", "component_crx_cache" ]);

/**
 * Replaces an isolated browser's profile with a copy of another browser's, sign-ins included. Neither may be open in a Chrome.
 * @param from - The number of the browser to copy, 1 being the shared one.
 * @param to - The number of the isolated browser whose profile is replaced.
 * @throws When the copy fails, leaving no profile in its place.
 */
export function copyIsolatedProfile(from: number, to: number): void {

  const source = (from === 1) ? getChromeDataDir(CONFIG) : getIsolatedProfileDir(CONFIG, from);
  const target = getIsolatedProfileDir(CONFIG, to);

  if(!fs.existsSync(source)) {

    throw new Error("There is no profile to copy yet.");
  }

  fs.rmSync(target, { force: true, recursive: true });

  try {

    fs.cpSync(source, target, { filter: (entry) => !UNCOPIED_NAMES.has(path.basename(entry)), mode: fs.constants.COPYFILE_FICLONE, recursive: true });
  } catch(error) {

    fs.rmSync(target, { force: true, recursive: true });

    throw error;
  }
}
