/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedPool.ts: The pool of isolated browsers that lets a service playing one stream per browser play several at once.
 */

import { LOG, formatError, getStreamContext, runOutsideStreamContext } from "../../utils/index.ts";
import { addIsolatedBrowser, removeIsolatedBrowser } from "./isolatedSet.ts";
import type { Browser } from "puppeteer-core";
import type { Clock } from "homebridge-plugin-utils";
import type { Nullable } from "../../types/index.ts";
import { StreamLimitError } from "../page/streamLimit.ts";
import { TimerRegistry } from "homebridge-plugin-utils";

/* DirecTV Stream plays one stream among all the tabs of a Chrome profile, though the account itself allows more. A second stream therefore needs a second profile,
 * and a second profile needs a Chrome of its own. This pool numbers the browsers a DirecTV stream can use from 1. Browser 1 is the shared browser, which PrismCast
 * runs whatever the pool does, and browsers 2 and up are additional Chromes, each on a profile of its own. A profile that is not signed in is made from the shared
 * browser's at the next start, sign-in included, and a person can sign in to one as well.
 *
 * Only as many Chromes run as are needed, plus one. A stream takes a browser that is already running, and as it does the next signed-in browser is launched, so the
 * tune after it finds a warm one. With nothing playing, the shared browser is that warm one and no additional browser runs. An additional browser nothing uses is
 * closed after IDLE_CLOSE_MS, unless it is the one being kept warm.
 *
 * A profile that is never opened would let its sign-in lapse, so each one is opened about once a day: the check loads the service's guide, reads whether the
 * profile is still signed in, and moves its session cookies' expiry on. A browser is offered to streams only while its last check read it signed in.
 *
 * A profile that is not signed in is repaired from one that is: with both closed, the signed-in profile is copied over it, and a check reads the copy before any
 * stream uses it. The shared browser's profile is never copied while PrismCast runs, because that browser is always open.
 *
 * Every stream of any other service, and every stream while the setting is off, goes to the shared browser through the accessor its caller hands in.
 */

// The host whose streams are isolated, which its subdomains share.
const ISOLATED_DOMAIN = "directv.com";

// The service's name as its errors carry it.
const ISOLATED_LABEL = "DirecTV Stream";

// How long an additional browser stays open with nothing using it.
export const IDLE_CLOSE_MS = 2 * 60 * 1000;

// How long a signed-in profile goes between checks. It is short of a day so the check does not drift later each day.
export const CHECK_INTERVAL_MS = 20 * 60 * 60 * 1000;

// How long the pool waits before it checks again a profile whose check reached no answer.
export const CHECK_RETRY_MS = 60 * 60 * 1000;

// How long the pool waits before it tries again to repair a profile's sign-in.
export const REPAIR_RETRY_MS = 60 * 60 * 1000;

// The wait before the next browser is launched once a stream takes one, which leaves the machine to the tune that is under way.
export const SPARE_DELAY_MS = 3000;

// How often the pool looks for a browser to close, to launch or to check.
export const TICK_MS = 60 * 1000;

const SPARE_KEY = "spare";
const TICK_KEY = "tick";

/**
 * What a check of a profile's sign-in read: signed in, signed out, or no answer.
 */
export type IsolatedSignIn = "in" | "out" | "unknown";

/**
 * What the pool keeps across restarts about one additional browser.
 */
export interface IsolatedRecord {

  // The time of day the profile was last read signed in or out, in milliseconds since the epoch.
  readonly checkedAt: number;

  readonly signedIn: boolean;
}

/**
 * The part of a registered stream the pool reads.
 */
export interface PoolStream {

  readonly id: number;
  readonly page: Nullable<{ browser: () => Browser; isClosed: () => boolean }>;
  readonly streamIdStr: string;
  readonly url: string;
}

/**
 * What the pool is built from.
 */
export interface IsolatedPoolPorts {

  // Moves a running browser's session cookies' expiry on. It never rejects.
  readonly carryCookies: (browser: Browser) => Promise<void>;

  // Reads whether a browser's profile is signed in, ending early once the signal fires. It never rejects.
  readonly checkSignIn: (browser: Browser, signal: AbortSignal) => Promise<IsolatedSignIn>;

  readonly clock: Clock;

  // Replaces the second browser's profile with a copy of the first's, neither being open. It runs to its end before anything else does, and throws when it fails.
  readonly copyProfile: (from: number, to: number) => void;

  // Closes a browser this pool launched.
  readonly close: (browser: Browser, number: number) => Promise<void>;

  readonly getSharedBrowser: () => Nullable<Browser>;
  readonly getStreams: () => readonly PoolStream[];
  readonly isLoginOnScreen: () => boolean;
  readonly isShuttingDown: () => boolean;

  // Launches the browser of a number and resolves once it has proven it can capture.
  readonly launch: (number: number, events: { readonly onDisconnect: () => void; readonly onImpaired: (reason: string) => void }) => Promise<Browser>;

  readonly loadRecords: () => ReadonlyMap<number, IsolatedRecord>;
  readonly readSettings: () => { readonly enabled: boolean; readonly max: number };
  readonly saveRecords: (records: ReadonlyMap<number, IsolatedRecord>) => void;
  readonly terminateStream: (stream: PoolStream, reason: string) => void;
}

/**
 * One browser as the pool reports it.
 */
export interface IsolatedBrowserStatus {

  readonly checkedAt: Nullable<number>;
  readonly checking: boolean;
  readonly number: number;
  readonly running: boolean;

  // Whether the profile is signed in, or null for the shared browser, whose sign-in the rest of PrismCast tracks.
  readonly signedIn: Nullable<boolean>;

  readonly streamId: Nullable<string>;
}

// One additional browser.
interface Slot {

  browser: Nullable<Browser>;

  // The check under way, with the controller that ends it early.
  check: Nullable<{ readonly controller: AbortController; readonly done: Promise<void> }>;

  // Whether a stream failed to tune here since the last check, so the next check comes at once.
  checkSoon: boolean;

  closing: Nullable<Promise<void>>;

  // The monotonic reading from which the browser has had nothing using it, or null while something does.
  idleSince: Nullable<number>;

  // Whether the running browser can no longer capture, so its next use relaunches it.
  impaired: boolean;

  launching: Nullable<Promise<Browser>>;

  // The monotonic reading before which a check that reached no answer is not tried again.
  retryCheckAt: number;

  // The monotonic reading before which the profile's sign-in is not repaired again.
  retryRepairAt: number;

  readonly number: number;
}

// The browser a stream holds. A hold lasts from the stream's acquisition until the stream ends or is found playing elsewhere.
interface Hold {

  readonly number: number;

  // Whether an establishment of the stream is under way in the browser. A stream runs one there at a time, its retries included.
  tuning: boolean;
}

/**
 * The pool's surface.
 */
export interface IsolatedPool {

  readonly acquire: (url: string, getShared: () => Promise<Browser>) => Promise<Browser>;
  readonly capacity: (domain: string) => Nullable<number>;
  readonly checkNow: (number: number) => Promise<void>;
  readonly closeAll: () => Promise<void>;
  readonly holdsIsolatedBrowser: (streamId: string) => boolean;
  readonly noteImpaired: (browser: Browser, reason: string) => boolean;
  readonly requestCheck: (number: number) => void;
  readonly openForLogin: (number: number) => Promise<Browser>;
  readonly settle: (url: string, established: boolean) => void;
  readonly start: () => void;
  readonly status: () => IsolatedBrowserStatus[];
  readonly stop: () => void;
  readonly tick: () => Promise<void>;
}

/**
 * Reads whether a URL's streams are isolated.
 * @param url - The URL a stream tunes.
 * @returns True for a DirecTV Stream URL.
 */
export function isIsolatedUrl(url: string): boolean {

  try {

    return isIsolatedHost(new URL(url).hostname);
  } catch {

    return false;
  }
}

/**
 * Reads whether a host is the isolated service's.
 * @param host - The host or domain.
 * @returns True for DirecTV's domain and its subdomains.
 */
function isIsolatedHost(host: string): boolean {

  return (host === ISOLATED_DOMAIN) || host.endsWith("." + ISOLATED_DOMAIN);
}

/**
 * Builds the pool.
 * @param ports - The collaborators the pool runs on.
 * @returns The pool.
 */
export function createIsolatedPool(ports: IsolatedPoolPorts): IsolatedPool {

  const holds = new Map<string, Hold>();
  const records = new Map<number, IsolatedRecord>(ports.loadRecords());
  const slots = new Map<number, Slot>();
  let timers: Nullable<TimerRegistry> = null;

  // Answers the slot of an additional browser, making its entry at the first ask.
  function slotOf(number: number): Slot {

    let slot = slots.get(number);

    if(!slot) {

      slot = { browser: null, check: null, checkSoon: false, closing: null, idleSince: null, impaired: false, launching: null, number, retryCheckAt: 0,
        retryRepairAt: 0 };
      slots.set(number, slot);
    }

    return slot;
  }

  // The numbers of the additional browsers the settings allow, none while the setting is off.
  function allowedNumbers(): number[] {

    const { enabled, max } = ports.readSettings();

    return enabled ? Array.from({ length: Math.max(0, max - 1) }, (_, index) => index + 2) : [];
  }

  // The numbers of the additional browsers a stream may use: allowed, and signed in when last checked.
  function usableNumbers(): number[] {

    return allowedNumbers().filter((number) => records.get(number)?.signedIn);
  }

  // The number of the browser a page is in, or null for one the pool does not know.
  function numberOf(browser: Browser): Nullable<number> {

    if(browser === ports.getSharedBrowser()) {

      return 1;
    }

    return [...slots.values()].find((slot) => slot.browser === browser)?.number ?? null;
  }

  // Answers the number of the browser an established stream plays the service in, or null when it plays none of its streams or plays them elsewhere.
  function playingIn(stream: PoolStream): Nullable<number> {

    if(!stream.page || stream.page.isClosed() || !isIsolatedUrl(stream.url)) {

      return null;
    }

    return numberOf(stream.page.browser());
  }

  /* Reads which browsers hold a stream, dropping the holds that have ended. A hold stands while its stream is registered and is tuning, has no open page yet, or
   * plays in the browser it holds, so a stream that moved to another service gives its browser up. A stream that plays the service with no hold, begun before the
   * setting was turned on, counts as well.
   */
  function readHeld(exceptStream?: string): Map<number, string> {

    const streams = new Map(ports.getStreams().map((stream) => [ stream.streamIdStr, stream ]));
    const held = new Map<number, string>();

    for(const [ streamId, hold ] of holds) {

      const stream = streams.get(streamId);
      const open = !!stream?.page && !stream.page.isClosed();

      if(!stream || (!hold.tuning && open && (playingIn(stream) !== hold.number))) {

        holds.delete(streamId);

        continue;
      }

      if(streamId !== exceptStream) {

        held.set(hold.number, streamId);
      }
    }

    for(const stream of streams.values()) {

      const number = holds.has(stream.streamIdStr) ? null : playingIn(stream);

      if((number !== null) && (stream.streamIdStr !== exceptStream) && !held.has(number)) {

        held.set(number, stream.streamIdStr);
      }
    }

    return held;
  }

  function saveRecord(number: number, signedIn: boolean): void {

    records.set(number, { checkedAt: ports.clock.now(), signedIn });
    ports.saveRecords(records);
  }

  // Closes an additional browser, joining a close under way. A launch in flight is waited out first, so no Chrome is left behind.
  async function closeSlot(slot: Slot): Promise<void> {

    if(slot.closing) {

      return slot.closing;
    }

    const run = async (): Promise<void> => {

      const browser = slot.browser ?? await slot.launching?.catch(() => null) ?? null;

      if(!browser) {

        return;
      }

      // The slot gives the browser up before the close begins, so the disconnect the close causes finds nothing to act on.
      slot.browser = null;
      slot.idleSince = null;
      slot.impaired = false;
      removeIsolatedBrowser(browser);

      try {

        await ports.close(browser, slot.number);
      } catch(error) {

        LOG.warn("DirecTV browser %d could not be closed cleanly: %s.", slot.number, formatError(error));
      }
    };

    slot.closing = run().finally(() => { slot.closing = null; });

    return slot.closing;
  }

  // Answers an additional browser that can capture, launching it when it is not running and relaunching it when it is impaired. Callers share one launch.
  async function openSlot(slot: Slot): Promise<Browser> {

    if(slot.launching) {

      return slot.launching;
    }

    if(slot.browser?.connected && !slot.impaired && !slot.closing) {

      return slot.browser;
    }

    if(ports.isShuttingDown()) {

      throw new Error("PrismCast is shutting down.");
    }

    const run = async (): Promise<Browser> => {

      // A close waits on the launch in flight, so the close is read before this launch is recorded as one.
      const events = { onDisconnect: (): void => { handleDisconnect(slot); }, onImpaired: (reason: string): void => { markImpaired(slot, reason); } };
      const elapsed = ports.clock.monotonic();

      let browser: Browser;

      try {

        browser = await ports.launch(slot.number, events);
      } catch(error) {

        // The first launch on a new profile can fail its readiness check while Chrome is still setting the profile up, and the next one passes.
        LOG.warn("DirecTV browser %d did not start: %s. Trying once more.", slot.number, formatError(error));

        browser = await ports.launch(slot.number, events);
      }

      slot.browser = browser;
      slot.idleSince = null;
      addIsolatedBrowser(browser);
      LOG.info("DirecTV browser %d is ready. Started in %ss.", slot.number, ((ports.clock.monotonic() - elapsed) / 1000).toFixed(1));

      return browser;
    };

    const settled = slot.closing ?? (slot.browser ? closeSlot(slot) : Promise.resolve());

    slot.launching = runOutsideStreamContext(async () => settled.then(run)).finally(() => { slot.launching = null; });

    return slot.launching;
  }

  function markImpaired(slot: Slot, reason: string): void {

    if(slot.browser && !slot.impaired) {

      slot.impaired = true;
      LOG.warn("DirecTV browser %d can no longer start captures (%s). It is relaunched before its next use.", slot.number, reason);
    }
  }

  // Ends what an additional browser that went away on its own was playing. The streams of every other browser play on.
  function handleDisconnect(slot: Slot): void {

    const browser = slot.browser;

    if(!browser) {

      return;
    }

    const streamId = readHeld().get(slot.number);
    const stream = ports.getStreams().find((entry) => entry.streamIdStr === streamId);

    slot.browser = null;
    slot.idleSince = null;
    slot.impaired = false;
    removeIsolatedBrowser(browser);

    if(ports.isShuttingDown()) {

      return;
    }

    LOG.error("DirecTV browser %d disconnected unexpectedly.", slot.number);

    if(stream) {

      holds.delete(stream.streamIdStr);
      ports.terminateStream(stream, "Chrome disconnect");
    }
  }

  /* Launches the next signed-in browser when every running one holds a stream. The shared browser counts as running throughout, because PrismCast relaunches it
   * whenever it goes away.
   */
  async function ensureSpare(): Promise<void> {

    const held = readHeld();

    if(ports.isShuttingDown() || !held.has(1)) {

      return;
    }

    const free = usableNumbers().filter((number) => !held.has(number)).map(slotOf);

    if(!free.length || free.some((slot) => (slot.launching !== null) || (slot.browser?.connected && !slot.impaired))) {

      return;
    }

    const [next] = free;

    if(next) {

      LOG.debug("browser:lifecycle", "Starting DirecTV browser %d to keep one warm.", next.number);

      try {

        await openSlot(next);
      } catch(error) {

        LOG.warn("DirecTV browser %d could not be started ahead of its use: %s.", next.number, formatError(error));
      }
    }
  }

  function requestSpare(): void {

    timers?.setTimeout(SPARE_KEY, () => { void runOutsideStreamContext(ensureSpare); }, SPARE_DELAY_MS);
  }

  // Ends a check early and waits for it to let the browser go.
  async function endCheck(slot: Slot): Promise<void> {

    slot.check?.controller.abort();
    await slot.check?.done;
  }

  async function acquire(url: string, getShared: () => Promise<Browser>): Promise<Browser> {

    const streamId = getStreamContext()?.streamId;

    if(!streamId || !ports.readSettings().enabled || !isIsolatedUrl(url)) {

      return getShared();
    }

    const tried = new Set<number>();
    let failure: Nullable<Error> = null;

    /* eslint-disable no-await-in-loop -- Each browser is tried only once the one before it could not be opened. */
    for(;;) {

      // From here to the hold's record nothing yields, so two tunes starting together never take the same browser.
      const held = readHeld(streamId);
      const existing = holds.get(streamId);
      const isWarm = (number: number): boolean => (number === 1) || !!(slotOf(number).browser?.connected && !slotOf(number).impaired);
      const rank = (number: number): number => (isWarm(number) ? 0 : (slotOf(number).launching ? 1 : 2)) + ((number > 1) && slotOf(number).check ? 3 : 0);
      const candidates = [ 1, ...usableNumbers() ].filter((number) => !held.has(number) && !tried.has(number)).sort((a, b) => (rank(a) - rank(b)) || (a - b));

      // A stream that already holds a browser keeps it, because its own open tab there is what would stop it from playing in that browser beside another's.
      const number = (existing && candidates.includes(existing.number)) ? existing.number : candidates[0];

      if(number === undefined) {

        holds.delete(streamId);

        // A launch that failed is the reason to give when no browser is left to try, and otherwise every browser holds a stream.
        if(failure !== null) {

          throw failure;
        }

        throw new StreamLimitError(ISOLATED_LABEL);
      }

      const hold: Hold = (existing?.number === number) ? existing : { number, tuning: true };

      hold.tuning = true;
      holds.set(streamId, hold);

      try {

        if(number === 1) {

          const shared = await getShared();

          requestSpare();

          return shared;
        }

        const slot = slotOf(number);

        slot.idleSince = null;
        await endCheck(slot);

        const browser = await openSlot(slot);

        LOG.debug("streaming:setup", "Using DirecTV browser %d.", number);
        requestSpare();

        return browser;
      } catch(error) {

        // The next browser is tried in place of one that could not be opened.
        tried.add(number);
        failure = (error instanceof Error) ? error : new Error(formatError(error));

        if(holds.get(streamId) === hold) {

          holds.delete(streamId);
        }
      }
    }
    /* eslint-enable no-await-in-loop */
  }

  /* Ends an establishment's claim on its browser. One that failed gives the browser up unless the stream still plays there, as it does when a tab replacement
   * fails, and has the profile's sign-in read again, because a profile that was signed out is the one reason for a failure that would meet every later stream.
   */
  function settle(url: string, established: boolean): void {

    const streamId = getStreamContext()?.streamId;
    const hold = streamId ? holds.get(streamId) : undefined;

    if(!streamId || !hold || !isIsolatedUrl(url)) {

      return;
    }

    hold.tuning = false;

    if(established) {

      return;
    }

    const stream = ports.getStreams().find((entry) => entry.streamIdStr === streamId);

    if(stream && (playingIn(stream) === hold.number)) {

      return;
    }

    holds.delete(streamId);

    if(hold.number > 1) {

      slotOf(hold.number).checkSoon = true;
    }
  }

  // Checks one profile's sign-in, launching its browser when it is not running.
  async function check(slot: Slot): Promise<void> {

    if(slot.check) {

      return slot.check.done;
    }

    slot.checkSoon = false;

    const controller = new AbortController();
    const wasRunning = !!slot.browser?.connected;

    const run = async (): Promise<void> => {

      let answer: IsolatedSignIn = "unknown";

      try {

        const browser = await openSlot(slot);

        if(!controller.signal.aborted) {

          answer = await ports.checkSignIn(browser, controller.signal);
        }

        if(answer === "in") {

          await ports.carryCookies(browser);
        }
      } catch(error) {

        LOG.debug("browser:lifecycle", "DirecTV browser %d could not be checked: %s.", slot.number, formatError(error));
      }

      if(controller.signal.aborted) {

        return;
      }

      if(answer === "unknown") {

        slot.retryCheckAt = ports.clock.monotonic() + CHECK_RETRY_MS;
        LOG.debug("browser:lifecycle", "The sign-in of DirecTV browser %d could not be read. It is tried again later.", slot.number);
      } else {

        const before = records.get(slot.number)?.signedIn;

        saveRecord(slot.number, answer === "in");

        if(answer === "in") {

          LOG.info("DirecTV browser %d is signed in.", slot.number);
        } else if(before !== false) {

          LOG.warn("DirecTV browser %d is signed out, so no stream uses it until it is signed in again.", slot.number);
        }
      }
    };

    const done = runOutsideStreamContext(run).finally(() => { slot.check = null; });

    slot.check = { controller, done };
    await done;

    // A browser launched for the check alone closes once it is done, unless a stream took it meanwhile, and that close commits the cookies the check moved on.
    if(!wasRunning && !readHeld().has(slot.number) && !readHeld().has(1) && !ports.isLoginOnScreen()) {

      await closeSlot(slot);
    }
  }

  async function tick(): Promise<void> {

    if(ports.isShuttingDown()) {

      return;
    }

    const now = ports.clock.monotonic();
    const held = readHeld();
    const allowed = new Set(allowedNumbers());
    const usable = new Set(usableNumbers());
    const closes: Promise<void>[] = [];

    // A sign-in on screen may be in any of the browsers, so nothing closes or opens beneath it.
    if(ports.isLoginOnScreen()) {

      return;
    }

    const idle = [...slots.values()].filter((slot) => slot.browser && !held.has(slot.number) && !slot.check && !slot.launching && !slot.closing);

    for(const slot of slots.values()) {

      if(held.has(slot.number)) {

        slot.idleSince = null;
      }
    }

    // The one kept warm: the shared browser while it is free, and otherwise the lowest-numbered idle one a stream could use.
    const warm = held.has(1) ? idle.filter((slot) => usable.has(slot.number) && !slot.impaired).sort((a, b) => a.number - b.number)[0] : undefined;

    for(const slot of idle) {

      slot.idleSince ??= now;

      if(!allowed.has(slot.number) || slot.impaired || ((slot !== warm) && ((now - slot.idleSince) >= IDLE_CLOSE_MS))) {

        LOG.debug("browser:lifecycle", "Closing DirecTV browser %d, which nothing is using.", slot.number);
        closes.push(closeSlot(slot));
      }
    }

    await Promise.all(closes);
    await ensureSpare();

    // One profile is checked at a time, the one whose last check is oldest first. A profile not known to be signed in is checked only when asked for.
    const lastCheck = (number: number): number => records.get(number)?.checkedAt ?? 0;
    const due = [...allowed].filter((number) => slotOf(number).checkSoon || (usable.has(number) && (slotOf(number).retryCheckAt <= now) &&
      ((ports.clock.now() - lastCheck(number)) >= CHECK_INTERVAL_MS))).sort((a, b) => lastCheck(a) - lastCheck(b));

    for(const number of due) {

      if(readHeld().has(number) || ports.isLoginOnScreen() || ports.isShuttingDown() || [...slots.values()].some((slot) => slot.check)) {

        continue;
      }

      // eslint-disable-next-line no-await-in-loop -- One check at a time is the point, so the checks never open several browsers together.
      await check(slotOf(number));
    }

    await repairSignIns();
  }

  // Copies a signed-in profile over each one that is not, one at a time, and checks the copy.
  async function repairSignIns(): Promise<void> {

    for(const number of allowedNumbers()) {

      const slot = slotOf(number);
      const isBusy = (entry: Slot): boolean => !!(entry.check ?? entry.closing ?? entry.launching) || readHeld().has(entry.number);

      if(records.get(number)?.signedIn || isBusy(slot) || (slot.retryRepairAt > ports.clock.monotonic()) || ports.isLoginOnScreen() || ports.isShuttingDown()) {

        continue;
      }

      // eslint-disable-next-line no-await-in-loop -- One repair at a time, so a profile is never both a copy's source and its target.
      await closeSlot(slot);

      // The most recently checked of the closed, signed-in profiles, read after the close and copied with nothing yielding between, so no browser opens on it.
      const source = usableNumbers().map(slotOf).filter((entry) => !entry.browser && !isBusy(entry))
        .sort((a, b) => (records.get(b.number)?.checkedAt ?? 0) - (records.get(a.number)?.checkedAt ?? 0))[0];

      if(!source || isBusy(slot) || slot.browser) {

        continue;
      }

      slot.retryRepairAt = ports.clock.monotonic() + REPAIR_RETRY_MS;

      try {

        ports.copyProfile(source.number, number);
      } catch(error) {

        LOG.warn("The sign-in of DirecTV browser %d could not be copied from browser %d: %s.", number, source.number, formatError(error));

        continue;
      }

      LOG.info("Copied the sign-in of DirecTV browser %d to browser %d.", source.number, number);

      // eslint-disable-next-line no-await-in-loop -- The copy is read before the next one is made.
      await check(slot);

      // A copy that reads signed out puts its source in doubt, so the source is read again.
      if(records.get(number)?.signedIn === false) {

        source.checkSoon = true;
        LOG.warn("DirecTV browser %d is still signed out after the copy. Sign in to it from the DirecTV browsers page at /isolated-browsers.", number);
      }
    }
  }

  function requireAllowed(number: number): Slot {

    if(!allowedNumbers().includes(number)) {

      throw new Error("There is no DirecTV browser " + String(number) + " to use.");
    }

    return slotOf(number);
  }

  return {

    acquire,

    capacity: (domain: string): Nullable<number> => ((ports.readSettings().enabled && isIsolatedHost(domain)) ? (1 + usableNumbers().length) : null),

    checkNow: async (number: number): Promise<void> => check(requireAllowed(number)),

    closeAll: async (): Promise<void> => {

      timers?.dispose();
      timers = null;

      for(const slot of slots.values()) {

        slot.check?.controller.abort();
      }

      await Promise.all([...slots.values()].map(async (slot) => closeSlot(slot)));
      holds.clear();
    },

    holdsIsolatedBrowser: (streamId: string): boolean => (holds.get(streamId)?.number ?? 1) > 1,

    noteImpaired: (browser: Browser, reason: string): boolean => {

      const slot = [...slots.values()].find((entry) => entry.browser === browser);

      if(!slot) {

        return false;
      }

      markImpaired(slot, reason);

      return true;
    },

    openForLogin: async (number: number): Promise<Browser> => {

      const slot = requireAllowed(number);

      if(readHeld().has(number)) {

        throw new Error("DirecTV browser " + String(number) + " is playing a stream.");
      }

      await endCheck(slot);
      slot.idleSince = null;

      return openSlot(slot);
    },

    requestCheck: (number: number): void => { slotOf(number).checkSoon = true; },

    settle,

    start: (): void => {

      timers ??= new TimerRegistry({ clock: ports.clock });
      timers.setInterval(TICK_KEY, () => { void tick(); }, TICK_MS);
    },

    status: (): IsolatedBrowserStatus[] => {

      const held = readHeld();

      return [ 1, ...allowedNumbers() ].map((number) => ({

        checkedAt: records.get(number)?.checkedAt ?? null,
        checking: (number > 1) && !!slotOf(number).check,
        number,
        running: (number === 1) ? !!ports.getSharedBrowser()?.connected : !!slotOf(number).browser?.connected,
        signedIn: (number === 1) ? null : (records.get(number)?.signedIn ?? false),
        streamId: held.get(number) ?? null
      }));
    },

    stop: (): void => {

      timers?.dispose();
      timers = null;
    },

    tick
  };
}

// The installed pool: the one the composition root builds. With none installed, every function below answers as PrismCast does with its shared browser alone.
let installed: Nullable<IsolatedPool> = null;

/**
 * Installs the pool the functions below reach.
 * @param pool - The pool, or null to remove it, which a suite does between tests.
 */
export function installIsolatedPool(pool: Nullable<IsolatedPool>): void {

  installed = pool;
}

/**
 * Answers the installed pool.
 * @returns The pool, or null when none is installed.
 */
export function getIsolatedPool(): Nullable<IsolatedPool> {

  return installed;
}

/**
 * Answers the browser a stream's establishment captures in: one of the pool's for a DirecTV stream while isolated browser streams are on, and the shared browser
 * otherwise. The stream is the one whose context the call runs in.
 * @param url - The URL the establishment tunes.
 * @param getShared - The shared browser's accessor.
 * @returns The browser to open the capture's tab in.
 * @throws StreamLimitError when every browser the stream could use holds another stream, or what the accessor or a browser's launch rejects with.
 */
export async function acquireStreamBrowser(url: string, getShared: () => Promise<Browser>): Promise<Browser> {

  return installed ? installed.acquire(url, getShared) : getShared();
}

/**
 * Tells the pool that an establishment that acquired its browser through acquireStreamBrowser() has ended.
 * @param url - The URL the establishment tuned.
 * @param established - Whether it plays.
 */
export function settleStreamBrowser(url: string, established: boolean): void {

  installed?.settle(url, established);
}

/**
 * Marks an isolated browser unable to start captures, so its next use relaunches it.
 * @param browser - The browser that refused a capture.
 * @param reason - The evidence, for the log.
 * @returns True when the browser is the pool's, false when it is the shared browser or one already gone.
 */
export function noteIsolatedBrowserImpaired(browser: Browser, reason: string): boolean {

  return installed?.noteImpaired(browser, reason) ?? false;
}

/**
 * Reads whether a stream holds a browser other than the shared one, so the loss of the shared browser does not end it.
 * @param streamId - The stream's ID string.
 * @returns True when the stream holds an isolated browser.
 */
export function holdsIsolatedBrowser(streamId: string): boolean {

  return installed?.holdsIsolatedBrowser(streamId) ?? false;
}

/**
 * Reads how many streams of a service the pool can play at once.
 * @param domain - The service's domain.
 * @returns The count, or null when the pool does not isolate the service's streams.
 */
export function readIsolatedCapacity(domain: string): Nullable<number> {

  return installed?.capacity(domain) ?? null;
}
