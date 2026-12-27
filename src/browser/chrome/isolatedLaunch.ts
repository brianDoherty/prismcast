/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedLaunch.ts: The mechanics of one isolated browser: its launch, its close, the check of its sign-in, and the file its records are kept in.
 */

import type { Browser, Page } from "puppeteer-core";
import type { IsolatedRecord, IsolatedSignIn } from "./isolatedPool.ts";
import { LOG, formatError, formatProseDuration, timeoutSignal, withEvaluateBound } from "../../utils/index.ts";
import { createDiscoveryPage, createSharedWindow, noteSharedWindow } from "../window/sharedWindow.ts";
import { getChromeDataDir, getIsolatedBrowsersFilePath, getIsolatedProfileDir } from "../../config/paths.ts";
import { hostMatchesPattern, isDeclaredMarkerRendered } from "../signIn/blockedPage.ts";
import { CONFIG } from "../../config/settings/configuration.ts";
import type { Clock } from "homebridge-plugin-utils";
import type { Nullable } from "../../types/index.ts";
import { buildLaunchOptions } from "./launchOptions.ts";
import { directvSignIn } from "../../providers/directv/signIn.ts";
import { emulateLayoutSurface } from "../window/surfaceEmulation.ts";
import fs from "node:fs";
import { installStrayOpenTabReaper } from "../window/tabs.ts";
import { launch } from "puppeteer-core";
import { launchWithCaptureExtension } from "../../capture/index.ts";
import { loadDocument } from "../page/navigation.ts";
import { needsSavedLoginApproval } from "../tuning/channelSelection.ts";
import path from "node:path";
import { seedProfilePreferences } from "./profileSeed.ts";
import { terminateChromeInstance } from "./chromeProcesses.ts";

// The page a sign-in check loads: the guide, which a signed-out profile is sent away from to the sign-in page.
const GUIDE_URL = "https://stream.directv.com/guide";

// A channel logo of the guide, which only a signed-in profile is shown.
const GUIDE_LOGO_SELECTOR = "[aria-label^=\"view \"]";

// How long a check waits for the page to read as either, and how often it looks.
const CHECK_CEILING_MS = 45000;
const CHECK_CADENCE_MS = 1000;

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
 * Reads the sign-in off a page that is loading the guide, once.
 * @param page - The page.
 * @param clock - The clock the reads' bounds run on.
 * @returns What it shows, or unknown while it shows neither.
 */
async function readSignInPage(page: Page, clock: Clock): Promise<IsolatedSignIn> {

  if(await isDeclaredMarkerRendered(page, directvSignIn.wall?.selectors ?? [], clock)) {

    return "out";
  }

  const host = URL.canParse(page.url()) ? new URL(page.url()).hostname : "";

  return (hostMatchesPattern(host, "stream.directv.com") && await isDeclaredMarkerRendered(page, [GUIDE_LOGO_SELECTOR], clock)) ? "in" : "unknown";
}

/**
 * Reads whether an isolated browser's profile is signed in to DirecTV Stream, by loading the guide in a muted background tab. Loading it is also what keeps the
 * sign-in in use.
 * @param browser - The browser to read.
 * @param signal - Ends the check early, closing its tab.
 * @param clock - The clock the check runs on.
 * @returns Signed in, signed out, or unknown when the page showed neither in time or the check was ended. It never rejects.
 */
export async function checkIsolatedSignIn(browser: Browser, signal: AbortSignal, clock: Clock): Promise<IsolatedSignIn> {

  let page: Nullable<Page> = null;

  try {

    page = await createDiscoveryPage(browser);

    // The guide plays a channel as it opens. The wrapper runs before the site's own script, so nothing it plays is heard.
    const mutedPage = page;

    await withEvaluateBound(() => mutedPage.evaluateOnNewDocument((): void => {

      // eslint-disable-next-line @typescript-eslint/unbound-method
      const originalPlay = HTMLMediaElement.prototype.play;

      HTMLMediaElement.prototype.play = async function(this: HTMLMediaElement): Promise<void> {

        this.muted = true;

        return originalPlay.call(this);
      };
    }));

    await emulateLayoutSurface(page);

    if(signal.aborted) {

      return "unknown";
    }

    await loadDocument(page, GUIDE_URL, { clock, readiness: "domcontentloaded" });

    const deadline = clock.monotonic() + CHECK_CEILING_MS;

    /* eslint-disable no-await-in-loop, @typescript-eslint/no-unnecessary-condition -- Each look follows the one before it, and the signal can fire between them. */
    while(!signal.aborted && (clock.monotonic() < deadline)) {

      // A page between documents refuses a read, and the next look reads the document it lands on.
      const answer = await readSignInPage(page, clock).catch((): IsolatedSignIn => "unknown");

      if(answer !== "unknown") {

        return answer;
      }

      await clock.delay(CHECK_CADENCE_MS);
    }
    /* eslint-enable no-await-in-loop, @typescript-eslint/no-unnecessary-condition */
  } catch(error) {

    LOG.debug("browser:lifecycle", "A DirecTV sign-in check failed: %s.", formatError(error));
  } finally {

    await page?.close().catch((): void => { /* The page went with its browser. */ });
  }

  return "unknown";
}

/**
 * Loads what was last read of each isolated browser's sign-in.
 * @returns The records by browser number, empty when there is no file or it cannot be read, which asks for each browser to be signed in to again.
 */
export function loadIsolatedRecords(): Map<number, IsolatedRecord> {

  const records = new Map<number, IsolatedRecord>();
  let stored: unknown;

  try {

    stored = JSON.parse(fs.readFileSync(getIsolatedBrowsersFilePath(), "utf8"));
  } catch(error) {

    if((error as NodeJS.ErrnoException).code !== "ENOENT") {

      LOG.warn("The sign-in records of the DirecTV browsers could not be read: %s.", formatError(error));
    }

    return records;
  }

  for(const [ key, value ] of Object.entries((stored ?? {}) as Record<string, unknown>)) {

    const number = Number(key);
    const { checkedAt, signedIn } = (value ?? {}) as Partial<Record<keyof IsolatedRecord, unknown>>;

    if(Number.isInteger(number) && (number > 1) && (typeof checkedAt === "number") && (typeof signedIn === "boolean")) {

      records.set(number, { checkedAt, signedIn });
    }
  }

  return records;
}

/**
 * Saves what was last read of each isolated browser's sign-in. A save that fails is logged, and the records stand for this run.
 * @param records - The records by browser number.
 */
export function saveIsolatedRecords(records: ReadonlyMap<number, IsolatedRecord>): void {

  const file = getIsolatedBrowsersFilePath();

  try {

    fs.writeFileSync(file + ".tmp", JSON.stringify(Object.fromEntries(records), null, 2) + "\n");
    fs.renameSync(file + ".tmp", file);
  } catch(error) {

    LOG.warn("The sign-in records of the DirecTV browsers could not be saved: %s.", formatError(error));
  }
}

// What a copied profile leaves behind: caches Chrome builds again, and the files that tie a profile to the Chrome that has it open.
const UNCOPIED_NAMES: ReadonlySet<string> = new Set([ "Cache", "Code Cache", "Crashpad", "DawnGraphiteCache", "DawnWebGPUCache", "GPUCache", "GrShaderCache",
  "GraphiteDawnCache", "ShaderCache", "SingletonCookie", "SingletonLock", "SingletonSocket", "component_crx_cache" ]);

/**
 * Replaces an isolated browser's profile with a copy of another profile. Neither may be open in a Chrome.
 * @param source - The directory of the profile to copy.
 * @param number - The number of the browser whose profile is replaced.
 * @throws When the copy fails, leaving no profile in its place.
 */
function replaceProfile(source: string, number: number): void {

  const profileDir = getIsolatedProfileDir(CONFIG, number);

  fs.rmSync(profileDir, { force: true, recursive: true });

  try {

    fs.cpSync(source, profileDir, { filter: (entry) => !UNCOPIED_NAMES.has(path.basename(entry)), mode: fs.constants.COPYFILE_FICLONE, recursive: true });
  } catch(error) {

    fs.rmSync(profileDir, { force: true, recursive: true });

    throw error;
  }
}

/**
 * Copies one isolated browser's profile over another's, so the second takes the first's sign-in. Neither may be open.
 * @param from - The number of the browser that is signed in.
 * @param to - The number of the browser that is not.
 * @throws When the copy fails.
 */
export function copyIsolatedProfile(from: number, to: number): void {

  replaceProfile(getIsolatedProfileDir(CONFIG, from), to);
}

/**
 * Makes the profile of each isolated browser that is not signed in from the shared browser's, so one sign-in serves them all. It runs at startup, once stale
 * Chromes have ended and before any is launched, because a profile is safe to copy only while no Chrome has it open. A profile last read signed in is left as it
 * is, and one whose copy fails can still be signed in to by hand.
 * @returns The numbers of the browsers whose profiles were made, for their sign-ins to be checked.
 */
export function seedIsolatedProfiles(): number[] {

  const { directvIsolatedStreams, directvIsolatedStreamsMax } = CONFIG.browser;
  const shared = getChromeDataDir(CONFIG);

  if(!directvIsolatedStreams || !fs.existsSync(shared)) {

    return [];
  }

  const records = loadIsolatedRecords();
  const seeded: number[] = [];

  for(let number = 2; number <= directvIsolatedStreamsMax; number++) {

    if(records.get(number)?.signedIn) {

      continue;
    }

    try {

      replaceProfile(shared, number);
      seeded.push(number);
    } catch(error) {

      LOG.warn("The profile of DirecTV browser %d could not be made from the shared browser's: %s. Sign in to it from the DirecTV browsers page.", number,
        formatError(error));
    }
  }

  if(seeded.length > 0) {

    LOG.info("Copied the shared browser's profile to %d DirecTV browser(s) that had no sign-in.", seeded.length);
  }

  return seeded;
}
