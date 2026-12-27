/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedPool.ts: The pool of isolated browsers that lets a service playing one stream per browser play several at once.
 */

import { LOG, extractDomain, formatError, getStreamContext, runOutsideStreamContext } from "../../utils/index.ts";
import { addIsolatedBrowser, removeIsolatedBrowser } from "./isolatedSet.ts";
import type { Browser } from "puppeteer-core";
import type { Clock } from "homebridge-plugin-utils";
import type { Nullable } from "../../types/index.ts";
import { StreamLimitError } from "../page/streamLimit.ts";
import { TimerRegistry } from "homebridge-plugin-utils";

/* Some services play one stream among all the tabs of a Chrome profile, though the account itself allows more. A second stream therefore needs a second profile,
 * and a second profile needs a Chrome of its own. A person turns this on for a service with its Separate Chrome profiles switch on the Services tab.
 *
 * The browsers a stream can use are numbered from 1. Browser 1 is the shared browser, which PrismCast runs whatever the pool does, and browsers 2 and up are
 * additional Chromes, each on a profile of its own, as many as Max Concurrent Streams allows. A browser plays one stream of each such service at a time, and a
 * stream of any other service, and of every service whose switch is off, goes to the shared browser through the accessor its caller hands in.
 *
 * Only as many Chromes run as are needed, plus one. A stream takes a browser that is already running, and as it does the next one is launched, so the tune after it
 * finds a warm one. With nothing playing, the shared browser is that warm one and no additional browser runs. An additional browser nothing uses is closed after
 * IDLE_CLOSE_MS, unless it is the one being kept warm.
 *
 * One sign-in serves them all, because the additional profiles are copies. A profile that lacks a service's sign-in is copied from an additional one that has it
 * while both are closed. When none has it, the shared browser's own profile is the source, which can be copied only between two of its launches, so the pool asks
 * for its relaunch, which waits for a quiet moment, and copies as that launch begins. Each copy is checked before a stream uses it, by the guide read that proves
 * any login, and again about once a day, which keeps its sign-in in use and its session cookies from expiring.
 */

// The most browsers a service may use, whatever Max Concurrent Streams allows, since each one is a profile on disk and a daily check.
export const MAX_BROWSERS = 10;

// How long an additional browser stays open with nothing using it.
export const IDLE_CLOSE_MS = 2 * 60 * 1000;

// How long a signed-in profile goes between checks. It is short of a day so the check does not drift later each day.
export const CHECK_INTERVAL_MS = 20 * 60 * 60 * 1000;

// How long the pool waits before it checks again a profile whose check reached no answer.
export const CHECK_RETRY_MS = 60 * 60 * 1000;

// How long the pool waits before it tries again to repair a profile's sign-in from another's.
export const REPAIR_RETRY_MS = 60 * 60 * 1000;

// How long the pool waits before it asks for another copy of the shared browser's profile, unless a person signs in meanwhile.
export const SHARED_COPY_RETRY_MS = 24 * 60 * 60 * 1000;

// The wait before the next browser is launched once a stream takes one, which leaves the machine to the tune that is under way.
export const SPARE_DELAY_MS = 3000;

// How often the pool looks for a browser to close, to launch, to check or to repair.
export const TICK_MS = 60 * 1000;

const SPARE_KEY = "spare";
const TICK_KEY = "tick";

/**
 * What a check of a profile's sign-in read: signed in, signed out, or no answer.
 */
export type IsolatedSignIn = "in" | "out" | "unknown";

/**
 * What the pool keeps across restarts about one service's sign-in in one additional browser.
 */
export interface IsolatedRecord {

  // The time of day the profile was last read signed in or out, in milliseconds since the epoch.
  readonly checkedAt: number;

  readonly signedIn: boolean;
}

/**
 * The records, by browser number and then by service tag.
 */
export type IsolatedRecords = Map<number, Map<string, IsolatedRecord>>;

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

  // Reads whether a browser's profile is signed in to a service, ending early once the signal fires. It never rejects.
  readonly checkSignIn: (browser: Browser, service: string, signal: AbortSignal) => Promise<IsolatedSignIn>;

  readonly clock: Clock;

  // Closes a browser this pool launched.
  readonly close: (browser: Browser, number: number) => Promise<void>;

  // Replaces the second browser's profile with a copy of the first's, neither being open. It runs to its end before anything else does, and throws when it fails.
  readonly copyProfile: (from: number, to: number) => void;

  readonly getSharedBrowser: () => Nullable<Browser>;
  readonly getStreams: () => readonly PoolStream[];
  readonly isLoginOnScreen: () => boolean;

  // Reads whether the shared browser is known to need a login to a service.
  readonly isSharedSignedOut: (service: string) => boolean;

  readonly isShuttingDown: () => boolean;

  // Launches the browser of a number and resolves once it has proven it can capture.
  readonly launch: (number: number, events: { readonly onDisconnect: () => void; readonly onImpaired: (reason: string) => void }) => Promise<Browser>;

  readonly loadRecords: () => IsolatedRecords;

  // The most streams PrismCast plays at once, and the tags of the services whose switch is on.
  readonly readSettings: () => { readonly max: number; readonly services: readonly string[] };

  readonly saveRecords: (records: IsolatedRecords) => void;

  // A service's name, for the log and the errors.
  readonly serviceName: (service: string) => string;

  // The tag of the service a domain belongs to, or null for none the pool could isolate.
  readonly serviceOf: (domain: string) => Nullable<string>;

  readonly terminateStream: (stream: PoolStream, reason: string) => void;
}

/**
 * Where a service's browsers stand, for the Services tab.
 */
export interface IsolatedServiceStatus {

  // How many streams of the service can play at once now.
  readonly ready: number;

  // How many can once every browser is set up.
  readonly total: number;
}

/**
 * One browser as the pool reports it.
 */
export interface IsolatedBrowserStatus {

  readonly number: number;
  readonly running: boolean;

  // Each service whose switch is on: whether the profile is signed in to it, null for the shared browser, and the stream of it the browser plays.
  readonly services: Readonly<Record<string, { readonly checkedAt: Nullable<number>; readonly signedIn: Nullable<boolean>; readonly streamId: Nullable<string> }>>;
}

// What the pool remembers of one service in one additional browser for this run alone.
interface ServiceMarks {

  // Whether the next look checks the sign-in at once: a stream failed to tune here, or the profile was just copied.
  checkSoon: boolean;

  // The monotonic readings before which a check that reached no answer, and a repair, are not tried again.
  retryCheckAt: number;
  retryRepairAt: number;
}

// One additional browser.
interface Slot {

  browser: Nullable<Browser>;

  // The check under way, with the controller that ends it early.
  check: Nullable<{ readonly controller: AbortController; readonly done: Promise<void> }>;

  closing: Nullable<Promise<void>>;

  // The monotonic reading from which the browser has had nothing using it, or null while something does.
  idleSince: Nullable<number>;

  // Whether the running browser can no longer capture, so its next use relaunches it.
  impaired: boolean;

  launching: Nullable<Promise<Browser>>;
  readonly marks: Map<string, ServiceMarks>;
  readonly number: number;
}

// The browser a stream holds for a service. A hold lasts from the stream's acquisition until the stream ends or is found playing elsewhere.
interface Hold {

  readonly number: number;
  readonly service: string;

  // Whether an establishment of the stream is under way in the browser. A stream runs one there at a time, its retries included.
  tuning: boolean;
}

/**
 * The pool's surface.
 */
export interface IsolatedPool {

  readonly acquire: (url: string, getShared: () => Promise<Browser>) => Promise<Browser>;
  readonly capacity: (domain: string) => Nullable<number>;
  readonly closeAll: () => Promise<void>;

  // Copies the shared browser's profile to each additional one that lacks a sign-in. The shared browser's launch awaits it before it starts Chrome.
  readonly copySharedProfile: () => Promise<void>;

  readonly holdsIsolatedBrowser: (streamId: string) => boolean;
  readonly noteImpaired: (browser: Browser, reason: string) => boolean;

  // Lets the next copy of the shared browser's profile come at once, because a person has just signed in.
  readonly noteSharedLogin: () => void;

  readonly serviceStatus: (service: string) => IsolatedServiceStatus;
  readonly settle: (url: string, established: boolean) => void;
  readonly start: () => void;
  readonly status: () => IsolatedBrowserStatus[];
  readonly stop: () => void;
  readonly tick: () => Promise<void>;

  // Whether a relaunch of the shared browser is wanted, so its profile can be copied.
  readonly wantsSharedCopy: () => boolean;
}

/**
 * Builds the pool.
 * @param ports - The collaborators the pool runs on.
 * @returns The pool.
 */
export function createIsolatedPool(ports: IsolatedPoolPorts): IsolatedPool {

  const holds = new Map<string, Hold>();
  const records = ports.loadRecords();
  const slots = new Map<number, Slot>();
  let sharedCopyAfter = 0;
  let ticking: Nullable<Promise<void>> = null;
  let timers: Nullable<TimerRegistry> = null;

  // Answers the slot of an additional browser, making its entry at the first ask.
  function slotOf(number: number): Slot {

    let slot = slots.get(number);

    if(!slot) {

      slot = { browser: null, check: null, closing: null, idleSince: null, impaired: false, launching: null, marks: new Map(), number };
      slots.set(number, slot);
    }

    return slot;
  }

  function marksOf(number: number, service: string): ServiceMarks {

    const { marks } = slotOf(number);
    let mark = marks.get(service);

    if(!mark) {

      mark = { checkSoon: false, retryCheckAt: 0, retryRepairAt: 0 };
      marks.set(service, mark);
    }

    return mark;
  }

  const services = (): readonly string[] => ports.readSettings().services;
  const recordOf = (number: number, service: string): IsolatedRecord | undefined => records.get(number)?.get(service);
  const isSignedIn = (number: number, service: string): boolean => recordOf(number, service)?.signedIn === true;

  // The tag of the service a URL's streams are isolated for, or null when its switch is off or it is none the pool could isolate.
  function serviceOfUrl(url: string): Nullable<string> {

    return serviceOfDomain(extractDomain(url));
  }

  function serviceOfDomain(domain: string): Nullable<string> {

    const service = ports.serviceOf(domain);

    return ((service !== null) && services().includes(service)) ? service : null;
  }

  // The numbers of the additional browsers the settings allow, none while every switch is off.
  function allowedNumbers(): number[] {

    const { max } = ports.readSettings();

    return services().length ? Array.from({ length: Math.max(0, Math.min(max, MAX_BROWSERS) - 1) }, (_, index) => index + 2) : [];
  }

  // The numbers of the additional browsers a service's stream may use: allowed, and signed in when last checked.
  function usableNumbers(service: string): number[] {

    return allowedNumbers().filter((number) => isSignedIn(number, service));
  }

  // Each allowed browser with each service whose switch is on.
  function pairs(): { readonly number: number; readonly service: string }[] {

    return allowedNumbers().flatMap((number) => services().map((service) => ({ number, service })));
  }

  // The number of the browser a page is in, or null for one the pool does not know.
  function numberOf(browser: Browser): Nullable<number> {

    if(browser === ports.getSharedBrowser()) {

      return 1;
    }

    return [...slots.values()].find((slot) => slot.browser === browser)?.number ?? null;
  }

  // Answers the browser an established stream plays a service in, or null when it plays none of the isolated ones or its page is gone.
  function playingIn(stream: PoolStream): Nullable<Pick<Hold, "number" | "service">> {

    const service = serviceOfUrl(stream.url);

    if((service === null) || !stream.page || stream.page.isClosed()) {

      return null;
    }

    const number = numberOf(stream.page.browser());

    return (number === null) ? null : { number, service };
  }

  /* Reads which browsers hold a stream of which service, dropping the holds that have ended. A hold stands while its stream is registered and is tuning, has no open
   * page yet, or plays in the browser it holds, so a stream that moved to another service gives its browser up. A stream that plays a service with no hold, begun
   * before its switch was turned on, counts as well.
   */
  function readHolds(exceptStream?: string): { readonly number: number; readonly service: string; readonly streamId: string }[] {

    const streams = new Map(ports.getStreams().map((stream) => [ stream.streamIdStr, stream ]));
    const held = [];

    for(const [ streamId, hold ] of holds) {

      const stream = streams.get(streamId);
      const open = !!stream?.page && !stream.page.isClosed();
      const playing = (stream && open) ? playingIn(stream) : null;

      if(!stream || (!hold.tuning && open && ((playing?.number !== hold.number) || (playing.service !== hold.service)))) {

        holds.delete(streamId);

        continue;
      }

      if(streamId !== exceptStream) {

        held.push({ number: hold.number, service: hold.service, streamId });
      }
    }

    for(const stream of streams.values()) {

      const playing = holds.has(stream.streamIdStr) ? null : playingIn(stream);

      if(playing && (stream.streamIdStr !== exceptStream)) {

        held.push({ ...playing, streamId: stream.streamIdStr });
      }
    }

    return held;
  }

  // The browsers holding a stream of one service.
  function readHeld(service: string, exceptStream?: string): Set<number> {

    return new Set(readHolds(exceptStream).filter((hold) => hold.service === service).map(({ number }) => number));
  }

  // The browsers holding a stream of any service.
  function readBusy(): Set<number> {

    return new Set(readHolds().map(({ number }) => number));
  }

  // Whether something is using, opening, closing or checking an additional browser, so its profile is not the pool's to move.
  function isOccupied(slot: Slot): boolean {

    return (slot.check !== null) || (slot.closing !== null) || (slot.launching !== null) || readBusy().has(slot.number);
  }

  const isWarm = (slot: Slot): boolean => !!slot.browser?.connected && !slot.impaired;

  function saveRecord(number: number, service: string, signedIn: boolean): void {

    const byService = records.get(number) ?? new Map<string, IsolatedRecord>();

    byService.set(service, { checkedAt: ports.clock.now(), signedIn });
    records.set(number, byService);
    ports.saveRecords(records);
  }

  // Marks a just-copied profile: what was read of the one before it no longer holds, so no stream uses it until each service's check reads it signed in.
  function noteCopied(number: number): void {

    records.delete(number);
    ports.saveRecords(records);

    for(const service of services()) {

      marksOf(number, service).checkSoon = true;
    }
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

        LOG.warn("Browser %d could not be closed cleanly: %s.", slot.number, formatError(error));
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

      const events = { onDisconnect: (): void => { handleDisconnect(slot); }, onImpaired: (reason: string): void => { markImpaired(slot, reason); } };
      const startedAt = ports.clock.monotonic();

      let browser: Browser;

      try {

        browser = await ports.launch(slot.number, events);
      } catch(error) {

        // The first launch on a new profile can fail its readiness check while Chrome is still setting the profile up, and the next one passes.
        LOG.warn("Browser %d did not start: %s. Trying once more.", slot.number, formatError(error));

        browser = await ports.launch(slot.number, events);
      }

      slot.browser = browser;
      slot.idleSince = null;
      addIsolatedBrowser(browser);
      LOG.info("Browser %d is ready. Started in %ss.", slot.number, ((ports.clock.monotonic() - startedAt) / 1000).toFixed(1));

      return browser;
    };

    // A close under way, or the close of an impaired browser, ends before the launch begins, since both want the profile.
    const settled = slot.closing ?? (slot.browser ? closeSlot(slot) : Promise.resolve());

    slot.launching = runOutsideStreamContext(async () => settled.then(run)).finally(() => { slot.launching = null; });

    return slot.launching;
  }

  function markImpaired(slot: Slot, reason: string): void {

    if(slot.browser && !slot.impaired) {

      slot.impaired = true;
      LOG.warn("Browser %d can no longer start captures (%s). It is relaunched before its next use.", slot.number, reason);
    }
  }

  // Ends what an additional browser that went away on its own was playing. The streams of every other browser play on.
  function handleDisconnect(slot: Slot): void {

    const browser = slot.browser;

    if(!browser) {

      return;
    }

    const lost = new Set(readHolds().filter(({ number }) => number === slot.number).map(({ streamId }) => streamId));
    const streams = ports.getStreams().filter((stream) => lost.has(stream.streamIdStr));

    slot.browser = null;
    slot.idleSince = null;
    slot.impaired = false;
    removeIsolatedBrowser(browser);

    if(ports.isShuttingDown()) {

      return;
    }

    LOG.error("Browser %d disconnected unexpectedly.", slot.number);

    for(const stream of streams) {

      holds.delete(stream.streamIdStr);
      ports.terminateStream(stream, "Chrome disconnect");
    }
  }

  /* Launches the next browser of each service whose running ones all hold a stream of it. The shared browser counts as running throughout, because PrismCast
   * relaunches it whenever it goes away.
   */
  async function ensureSpare(): Promise<void> {

    for(const service of services()) {

      const held = readHeld(service);

      if(ports.isShuttingDown() || !held.has(1)) {

        continue;
      }

      const free = usableNumbers(service).filter((number) => !held.has(number)).map(slotOf);
      const [next] = free;

      if(!next || free.some((slot) => (slot.launching !== null) || isWarm(slot))) {

        continue;
      }

      LOG.debug("browser:lifecycle", "Starting browser %d to keep one warm for %s.", next.number, ports.serviceName(service));

      try {

        // eslint-disable-next-line no-await-in-loop -- A browser one service's spare opens may serve the next service as well, so the next looks once it is ready.
        await openSlot(next);
      } catch(error) {

        LOG.warn("Browser %d could not be started ahead of its use: %s.", next.number, formatError(error));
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
    const service = serviceOfUrl(url);

    if(!streamId || (service === null)) {

      return getShared();
    }

    const tried = new Set<number>();
    let failure: Nullable<Error> = null;

    /* eslint-disable no-await-in-loop -- Each browser is tried only once the one before it could not be opened. */
    for(;;) {

      // From here to the hold's record nothing yields, so two tunes starting together never take the same browser.
      const held = readHeld(service, streamId);
      const current = holds.get(streamId);
      const existing = (current?.service === service) ? current : undefined;

      // The shared browser and a warm one come first, then one that is launching, then a closed one, each ahead of one whose sign-in is being checked.
      const rank = (number: number): number => {

        if(number === 1) {

          return 0;
        }

        const slot = slotOf(number);

        return (isWarm(slot) ? 0 : (slot.launching ? 1 : 2)) + (slot.check ? 3 : 0);
      };

      const candidates = [ 1, ...usableNumbers(service) ].filter((number) => !held.has(number) && !tried.has(number)).sort((a, b) => (rank(a) - rank(b)) || (a - b));

      // A stream that already holds a browser keeps it, because its own open tab there is what would stop it from playing in that browser beside another's.
      const number = (existing && candidates.includes(existing.number)) ? existing.number : candidates[0];

      if(number === undefined) {

        holds.delete(streamId);

        // A launch that failed is the reason to give when no browser is left to try, and otherwise every browser holds a stream.
        if(failure !== null) {

          throw failure;
        }

        throw new StreamLimitError(ports.serviceName(service));
      }

      const hold: Hold = (existing?.number === number) ? existing : { number, service, tuning: true };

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

        LOG.debug("streaming:setup", "Using browser %d.", number);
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

    if(!streamId || !hold) {

      return;
    }

    if(serviceOfUrl(url) !== hold.service) {

      return;
    }

    hold.tuning = false;

    if(established) {

      return;
    }

    const stream = ports.getStreams().find((entry) => entry.streamIdStr === streamId);

    if(stream && (playingIn(stream)?.number === hold.number)) {

      return;
    }

    holds.delete(streamId);

    if(hold.number > 1) {

      marksOf(hold.number, hold.service).checkSoon = true;
    }
  }

  // Checks one profile's sign-in to one service, launching its browser when it is not running.
  async function check(slot: Slot, service: string): Promise<void> {

    if(slot.check) {

      return slot.check.done;
    }

    const mark = marksOf(slot.number, service);
    const name = ports.serviceName(service);
    const controller = new AbortController();

    mark.checkSoon = false;

    const run = async (): Promise<void> => {

      let answer: IsolatedSignIn = "unknown";

      try {

        const browser = await openSlot(slot);

        if(!controller.signal.aborted) {

          answer = await ports.checkSignIn(browser, service, controller.signal);
        }

        if(answer === "in") {

          await ports.carryCookies(browser);
        }
      } catch(error) {

        LOG.debug("browser:lifecycle", "Browser %d could not be checked: %s.", slot.number, formatError(error));
      }

      if(controller.signal.aborted) {

        // A check a stream ended is owed still.
        mark.checkSoon = !isSignedIn(slot.number, service);

        return;
      }

      if(answer === "unknown") {

        mark.checkSoon = !isSignedIn(slot.number, service);
        mark.retryCheckAt = ports.clock.monotonic() + CHECK_RETRY_MS;
        LOG.debug("browser:lifecycle", "Browser %d's %s sign-in could not be read. It is tried again later.", slot.number, name);

        return;
      }

      const before = recordOf(slot.number, service)?.signedIn;

      saveRecord(slot.number, service, answer === "in");

      if(answer === "in") {

        LOG.info("Browser %d is signed in to %s.", slot.number, name);
      } else if(before === true) {

        LOG.warn("Browser %d is signed out of %s, so no %s stream uses it until it is signed in again.", slot.number, name, name);
      } else {

        LOG.debug("browser:lifecycle", "Browser %d is not signed in to %s.", slot.number, name);
      }
    };

    const done = runOutsideStreamContext(run).finally(() => { slot.check = null; });

    slot.check = { controller, done };
    await done;
  }

  // Checks the sign-ins that are due, one at a time, the ones read longest ago first. A browser opened for its checks alone closes once they are done.
  async function checkSignIns(): Promise<void> {

    const now = ports.clock.monotonic();
    const lastCheck = ({ number, service }: { readonly number: number; readonly service: string }): number => recordOf(number, service)?.checkedAt ?? 0;
    const due = pairs().filter((pair) => {

      const mark = marksOf(pair.number, pair.service);

      return (mark.retryCheckAt <= now) && (mark.checkSoon || (isSignedIn(pair.number, pair.service) &&
        ((ports.clock.now() - lastCheck(pair)) >= CHECK_INTERVAL_MS)));
    }).sort((a, b) => lastCheck(a) - lastCheck(b));

    /* eslint-disable no-await-in-loop -- One check at a time is the point, so the checks never open several browsers together. */
    for(const { number, service } of due) {

      const slot = slotOf(number);

      if(readHeld(service).has(number) || slot.check || ports.isLoginOnScreen() || ports.isShuttingDown()) {

        continue;
      }

      const wasRunning = isWarm(slot);

      await check(slot, service);

      // The close commits the cookies the check moved on. A browser a stream took meanwhile, or one that may serve as the warm one, stays.
      if(!wasRunning && !readBusy().has(number) && !readBusy().has(1)) {

        await closeSlot(slot);
      }
    }
    /* eslint-enable no-await-in-loop */
  }

  // Copies a signed-in profile over each one that lacks a sign-in, one at a time, and checks the copy.
  async function repairSignIns(): Promise<void> {

    for(const { number, service } of pairs()) {

      const slot = slotOf(number);
      const mark = marksOf(number, service);

      if(isSignedIn(number, service) || mark.checkSoon || isOccupied(slot) || (mark.retryRepairAt > ports.clock.monotonic()) || ports.isLoginOnScreen() ||
        ports.isShuttingDown()) {

        continue;
      }

      // A copy replaces the whole profile, so its source has the sign-in that is missing and every one the profile already holds.
      const needed = services().filter((entry) => (entry === service) || isSignedIn(number, entry));
      const findSource = (): Slot | undefined => usableNumbers(service).filter((entry) => needed.every((tag) => isSignedIn(entry, tag))).map(slotOf)
        .filter((entry) => !entry.browser && !isOccupied(entry))
        .sort((a, b) => (recordOf(b.number, service)?.checkedAt ?? 0) - (recordOf(a.number, service)?.checkedAt ?? 0))[0];

      if(!findSource()) {

        continue;
      }

      // eslint-disable-next-line no-await-in-loop -- One repair at a time, so a profile is never both a copy's source and its target.
      await closeSlot(slot);

      // The source is read again after the close, and copied with nothing yielding between, so no browser opens on either profile.
      const source = findSource();

      if(!source || isOccupied(slot) || slot.browser) {

        continue;
      }

      mark.retryRepairAt = ports.clock.monotonic() + REPAIR_RETRY_MS;

      try {

        ports.copyProfile(source.number, number);
      } catch(error) {

        LOG.warn("Browser %d's profile could not be copied to browser %d: %s.", source.number, number, formatError(error));

        continue;
      }

      LOG.info("Copied browser %d's sign-in to browser %d.", source.number, number);
      noteCopied(number);

      // eslint-disable-next-line no-await-in-loop -- The copy is read before the next one is made.
      await checkSignIns();

      // A copy that reads signed out puts its source in doubt, so the source is read again.
      if(recordOf(number, service)?.signedIn === false) {

        marksOf(source.number, service).checkSoon = true;
      }
    }
  }

  // The services no additional browser is signed in to, and which the shared browser is not known to need a login to.
  function servicesWithoutSource(): string[] {

    return services().filter((service) => !ports.isSharedSignedOut(service) && !allowedNumbers().some((number) => isSignedIn(number, service) ||
      marksOf(number, service).checkSoon));
  }

  function wantsSharedCopy(): boolean {

    return (allowedNumbers().length > 0) && (ports.clock.monotonic() >= sharedCopyAfter) && (servicesWithoutSource().length > 0);
  }

  async function copySharedProfile(): Promise<void> {

    // A profile keeps what it has while it is signed in to every service, and one that holds a sign-in the shared browser is known to lack is left to the repair.
    const targets = allowedNumbers().map(slotOf).filter(({ number }) => services().some((service) => !isSignedIn(number, service) &&
      !ports.isSharedSignedOut(service)) && !services().some((service) => isSignedIn(number, service) && ports.isSharedSignedOut(service)));

    if(!targets.length || ports.isShuttingDown()) {

      return;
    }

    sharedCopyAfter = ports.clock.monotonic() + SHARED_COPY_RETRY_MS;

    let copied = 0;

    for(const slot of targets) {

      if(isOccupied(slot)) {

        continue;
      }

      // eslint-disable-next-line no-await-in-loop -- Each profile is closed and copied in turn.
      await closeSlot(slot);

      if(isOccupied(slot) || slot.browser) {

        continue;
      }

      try {

        ports.copyProfile(1, slot.number);
        noteCopied(slot.number);
        copied++;
      } catch(error) {

        LOG.warn("The shared browser's profile could not be copied to browser %d: %s.", slot.number, formatError(error));
      }
    }

    if(copied > 0) {

      LOG.info("Copied PrismCast's Chrome profile for %d additional browser(s). Each is checked before a stream uses it.", copied);
    }
  }

  // Runs one look at the pool at a time, since a round of checks can outlast the wait for the next.
  async function tick(): Promise<void> {

    ticking ??= look().finally(() => { ticking = null; });

    return ticking;
  }

  async function look(): Promise<void> {

    // A sign-in on screen is in the shared browser, whose profile the additional ones may be about to copy, so nothing opens or closes beside it.
    if(ports.isShuttingDown() || ports.isLoginOnScreen()) {

      return;
    }

    const now = ports.clock.monotonic();
    const allowed = new Set(allowedNumbers());
    const busy = readBusy();

    // The ones kept warm: for each service whose stream holds the shared browser, the lowest-numbered idle one a stream of it could use.
    const warm = new Set(services().flatMap((service) => {

      const held = readHeld(service);

      return held.has(1) ? usableNumbers(service).filter((number) => !held.has(number) && isWarm(slotOf(number))).slice(0, 1) : [];
    }));

    const closes: Promise<void>[] = [];

    for(const slot of slots.values()) {

      if(!slot.browser || busy.has(slot.number)) {

        slot.idleSince = null;

        continue;
      }

      if(isOccupied(slot)) {

        continue;
      }

      slot.idleSince ??= now;

      if(!allowed.has(slot.number) || slot.impaired || (!warm.has(slot.number) && ((now - slot.idleSince) >= IDLE_CLOSE_MS))) {

        LOG.debug("browser:lifecycle", "Closing browser %d, which nothing is using.", slot.number);
        closes.push(closeSlot(slot));
      }
    }

    await Promise.all(closes);
    await ensureSpare();
    await checkSignIns();
    await repairSignIns();
  }

  function stop(): void {

    timers?.dispose();
    timers = null;
  }

  return {

    acquire,

    capacity: (domain: string): Nullable<number> => {

      const service = serviceOfDomain(domain);

      return (service === null) ? null : (1 + usableNumbers(service).length);
    },

    closeAll: async (): Promise<void> => {

      stop();

      for(const slot of slots.values()) {

        slot.check?.controller.abort();
      }

      await Promise.all([...slots.values()].map(async (slot) => closeSlot(slot)));
      holds.clear();
    },

    copySharedProfile,
    holdsIsolatedBrowser: (streamId: string): boolean => (holds.get(streamId)?.number ?? 1) > 1,

    noteImpaired: (browser: Browser, reason: string): boolean => {

      const slot = [...slots.values()].find((entry) => entry.browser === browser);

      if(!slot) {

        return false;
      }

      markImpaired(slot, reason);

      return true;
    },

    noteSharedLogin: (): void => { sharedCopyAfter = 0; },

    serviceStatus: (service: string): IsolatedServiceStatus => ({ ready: 1 + usableNumbers(service).length, total: 1 + allowedNumbers().length }),

    settle,

    start: (): void => {

      timers ??= new TimerRegistry({ clock: ports.clock });
      timers.setInterval(TICK_KEY, () => { void tick(); }, TICK_MS);
    },

    status: (): IsolatedBrowserStatus[] => {

      const held = readHolds();

      return [ 1, ...allowedNumbers() ].map((number) => ({

        number,
        running: (number === 1) ? !!ports.getSharedBrowser()?.connected : !!slotOf(number).browser?.connected,
        services: Object.fromEntries(services().map((service) => [ service, {

          checkedAt: recordOf(number, service)?.checkedAt ?? null,
          signedIn: (number === 1) ? null : isSignedIn(number, service),
          streamId: held.find((hold) => (hold.number === number) && (hold.service === service))?.streamId ?? null
        } ]))
      }));
    },

    stop,
    tick,
    wantsSharedCopy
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
 * Answers the browser a stream's establishment captures in: one of the pool's for a service whose Separate Chrome profiles switch is on, and the
 * shared browser otherwise. The stream is the one whose context the call runs in.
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
