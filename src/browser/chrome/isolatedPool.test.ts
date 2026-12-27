/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedPool.test.ts: The isolated browsers' pool over recording ports and a virtual clock, so no row starts Chrome.
 */

import { CHECK_INTERVAL_MS, IDLE_CLOSE_MS, REPAIR_RETRY_MS, SHARED_COPY_RETRY_MS, SPARE_DELAY_MS, TICK_MS, createIsolatedPool } from "./isolatedPool.ts";
import type { IsolatedPool, IsolatedRecords, IsolatedSignIn, PoolStream } from "./isolatedPool.ts";
import { LOG, runWithStreamContext } from "../../utils/index.ts";
import { TestClock, settle } from "homebridge-plugin-utils/testing";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { isIsolatedBrowser, listIsolatedBrowsers } from "./isolatedSet.ts";
import type { Browser } from "puppeteer-core";
import { StreamLimitError } from "../page/streamLimit.ts";
import assert from "node:assert/strict";

const DIRECTV = "https://stream.directv.com/guide";
const HULU = "https://www.hulu.com/live";

interface FakeBrowser {

  connected: boolean;
  readonly name: string;
}

// One pool over recording ports, with the streams it reads and the switches a row sets.
interface Rig {

  answer: IsolatedSignIn;

  // Answers for single browsers, ahead of the one above.
  readonly answers: Map<number, IsolatedSignIn>;
  readonly checks: number[];
  readonly clock: TestClock;
  readonly closed: number[];
  readonly copies: string[];
  copyHeals: boolean;
  readonly disconnect: Map<number, () => void>;
  readonly failLaunches: Set<number>;
  readonly launched: number[];
  login: boolean;
  readonly pool: IsolatedPool;
  saved: IsolatedRecords;
  readonly settings: { max: number; services: string[] };
  sharedSignedOut: boolean;
  readonly shared: FakeBrowser;
  readonly streams: PoolStream[];
  readonly terminated: string[];
}

function makeRig(signedIn: readonly number[] = [ 2, 3 ], due: readonly number[] = []): Rig {

  const clock = new TestClock();
  const numbers = new Map<FakeBrowser, number>();
  const shared: FakeBrowser = { connected: true, name: "shared" };
  const rig: Omit<Rig, "pool"> = { answer: "in", answers: new Map(), checks: [], clock, closed: [], copies: [], copyHeals: true,
    disconnect: new Map(), failLaunches: new Set(), launched: [], login: false,
    saved: new Map(), settings: { max: 3, services: ["directv"] }, shared, sharedSignedOut: false, streams: [], terminated: [] };

  const pool = createIsolatedPool({

    carryCookies: async (): Promise<void> => { /* Nothing to carry. */ },
    checkSignIn: async (browser): Promise<IsolatedSignIn> => {

      const number = numbers.get(browser as unknown as FakeBrowser) ?? 0;

      rig.checks.push(number);

      return rig.answers.get(number) ?? rig.answer;
    },
    clock,
    close: async (browser, number): Promise<void> => {

      (browser as unknown as FakeBrowser).connected = false;
      rig.closed.push(number);
    },
    copyProfile: (from, to): void => {

      rig.copies.push(String(from) + ">" + String(to));

      if(rig.copyHeals) {

        rig.answers.delete(to);
      }
    },
    getSharedBrowser: () => shared as unknown as Browser,
    getStreams: () => rig.streams,
    isLoginOnScreen: () => rig.login,
    isSharedSignedOut: () => rig.sharedSignedOut,
    isShuttingDown: () => false,
    launch: async (number, { onDisconnect }): Promise<Browser> => {

      if(rig.failLaunches.has(number)) {

        throw new Error("no start");
      }

      const browser: FakeBrowser = { connected: true, name: String(number) };

      numbers.set(browser, number);
      rig.launched.push(number);
      rig.disconnect.set(number, onDisconnect);

      return browser as unknown as Browser;
    },
    loadRecords: () => new Map(signedIn.map((number) => [ number, new Map(rig.settings.services.map((service) => [ service,
      { checkedAt: clock.now() - (due.includes(number) ? CHECK_INTERVAL_MS : 0), signedIn: true } ])) ])),
    readSettings: () => rig.settings,
    saveRecords: (records): void => { rig.saved = records; },
    serviceName: (service) => service,
    serviceOf: (domain) => ({ "directv.com": "directv", "hulu.com": "hulu" })[domain] ?? null,
    terminateStream: (stream): void => { rig.terminated.push(stream.streamIdStr); }
  });

  pool.start();

  return Object.assign(rig, { pool });
}

// Tunes a stream through the pool as stream setup does, and registers it playing in the browser it was given. Answers the browser's name.
async function tune(rig: Rig, streamId: string, url = DIRECTV): Promise<string> {

  return runWithStreamContext({ streamId }, async () => {

    const entry = { id: rig.streams.length + 1, page: null, streamIdStr: streamId, url };

    rig.streams.push(entry);

    const browser = await rig.pool.acquire(url, async () => rig.shared as unknown as Browser);

    rig.streams[rig.streams.indexOf(entry)] = { ...entry, page: { browser: (): Browser => browser, isClosed: (): boolean => false } };
    rig.pool.settle(url, true);

    return (browser as unknown as FakeBrowser).name;
  });
}

function end(rig: Rig, streamId: string): void {

  rig.streams.splice(rig.streams.findIndex((stream) => stream.streamIdStr === streamId), 1);
}

async function advance(rig: Rig, ms: number): Promise<void> {

  rig.clock.advance(ms);
  await settle();
}

describe("the isolated browsers' pool", () => {

  let rig: Rig;

  beforeEach(() => {

    for(const level of [ "debug", "error", "info", "warn" ] as const) {

      mock.method(LOG, level, () => { /* Quiet. */ });
    }

    rig = makeRig();
  });

  afterEach(async () => {

    await rig.pool.closeAll();
    mock.restoreAll();
  });

  test("runs no additional browser while nothing plays", async () => {

    await advance(rig, 5 * TICK_MS);

    assert.deepEqual(rig.launched, []);
  });

  test("gives the first stream the shared browser and then warms one more", async () => {

    assert.equal(await tune(rig, "a"), "shared");
    assert.deepEqual(rig.launched, []);

    await advance(rig, SPARE_DELAY_MS);

    assert.deepEqual(rig.launched, [2]);
    assert.equal(listIsolatedBrowsers().length, 1);
  });

  test("gives the second stream the warm browser and warms the next", async () => {

    await tune(rig, "a");
    await advance(rig, SPARE_DELAY_MS);

    assert.equal(await tune(rig, "b"), "2");
    assert.deepEqual(rig.launched, [2]);

    await advance(rig, SPARE_DELAY_MS);

    assert.deepEqual(rig.launched, [ 2, 3 ]);
    assert.equal(await tune(rig, "c"), "3");
  });

  test("gives tunes that start together a browser each", async () => {

    const names = await Promise.all([ tune(rig, "a"), tune(rig, "b"), tune(rig, "c") ]);

    assert.deepEqual(names.toSorted(), [ "2", "3", "shared" ]);
  });

  test("refuses a stream past the maximum as the service's own limit", async () => {

    await Promise.all([ tune(rig, "a"), tune(rig, "b"), tune(rig, "c") ]);
    await assert.rejects(tune(rig, "d"), StreamLimitError);

    end(rig, "d");
    end(rig, "b");

    assert.equal(await tune(rig, "e"), "2");
  });

  test("sends every other service's stream, and every stream while off, to the shared browser", async () => {

    await tune(rig, "a");

    assert.equal(await tune(rig, "web", "https://www.cnn.com/live"), "shared");

    rig.settings.services = [];

    assert.equal(await tune(rig, "b"), "shared");
    assert.equal(rig.pool.capacity("directv.com"), null);
  });

  test("uses no browser that is not signed in, and counts the rest", async () => {

    await rig.pool.closeAll();
    rig = makeRig([3]);

    assert.equal(rig.pool.capacity("directv.com"), 2);

    await tune(rig, "a");

    assert.equal(await tune(rig, "b"), "3");
    await assert.rejects(tune(rig, "c"), StreamLimitError);
  });

  test("closes an idle browser once the shared one is free, and keeps one warm while it is not", async () => {

    await tune(rig, "a");
    await advance(rig, SPARE_DELAY_MS);
    await advance(rig, IDLE_CLOSE_MS + (2 * TICK_MS));

    assert.deepEqual(rig.closed, [], "the warm browser stays while the shared one plays");

    end(rig, "a");
    await advance(rig, TICK_MS);
    await advance(rig, IDLE_CLOSE_MS + TICK_MS);

    assert.deepEqual(rig.closed, [2]);
    assert.equal(listIsolatedBrowsers().length, 0);
  });

  test("tries the next browser when one does not start", async () => {

    rig.failLaunches.add(2);
    await tune(rig, "a");

    assert.equal(await tune(rig, "b"), "3");
  });

  test("keeps a stream in its browser across a tab replacement, and frees it when the stream moves to another service", async () => {

    await tune(rig, "a");
    await tune(rig, "b");

    const again = await runWithStreamContext({ streamId: "b" }, async () => rig.pool.acquire(DIRECTV, async () => rig.shared as unknown as Browser));

    assert.equal((again as unknown as FakeBrowser).name, "2");

    await runWithStreamContext({ streamId: "b" }, async () => { rig.pool.settle(DIRECTV, false); });

    assert.equal(rig.pool.holdsIsolatedBrowser("b"), true, "a failed replacement leaves the stream where it plays");

    const at = rig.streams.findIndex((stream) => stream.streamIdStr === "b");
    const moved = rig.streams[at];

    assert.ok(moved);
    rig.streams[at] = { ...moved, page: { browser: (): Browser => rig.shared as unknown as Browser, isClosed: (): boolean => false }, url: "https://www.cnn.com/live" };

    assert.equal(rig.pool.status().find(({ number }) => number === 2)?.services["directv"]?.streamId, null);
  });

  test("frees a browser whose first tune failed and checks its sign-in", async () => {

    await tune(rig, "a");
    rig.streams.push({ id: 9, page: null, streamIdStr: "b", url: DIRECTV });

    await runWithStreamContext({ streamId: "b" }, async () => {

      await rig.pool.acquire(DIRECTV, async () => rig.shared as unknown as Browser);
      rig.pool.settle(DIRECTV, false);
    });

    rig.answer = "out";
    await advance(rig, TICK_MS);

    assert.equal(rig.checks[0], 2);
    assert.deepEqual(rig.copies, ["3>2"], "the signed-out profile is repaired from the other one");
    assert.equal(rig.saved.get(2)?.get("directv")?.signedIn, false);
    assert.equal(rig.pool.capacity("directv.com"), 2, "a signed-out browser is offered no more");
  });

  test("ends only the stream of a browser that disconnects", async () => {

    await tune(rig, "a");
    await tune(rig, "b");
    rig.disconnect.get(2)?.();

    assert.deepEqual(rig.terminated, ["b"]);
    assert.equal(listIsolatedBrowsers().length, 0);
  });

  test("relaunches a browser that can no longer capture before its next use", async () => {

    await tune(rig, "a");
    await tune(rig, "b");

    const [browser] = listIsolatedBrowsers();

    assert.ok(browser && isIsolatedBrowser(browser));
    assert.equal(rig.pool.noteImpaired(browser, "refused"), true);
    assert.equal(rig.pool.noteImpaired(rig.shared as unknown as Browser, "refused"), false);

    end(rig, "b");

    assert.equal(await tune(rig, "c"), "2");
    assert.deepEqual(rig.launched, [ 2, 2 ]);
    assert.deepEqual(rig.closed, [2]);
  });

  test("checks each signed-in profile about daily, one at a time, closing the browser it opened", async () => {

    await advance(rig, CHECK_INTERVAL_MS + TICK_MS);
    await advance(rig, TICK_MS);
    await advance(rig, TICK_MS);

    assert.deepEqual(rig.checks, [ 2, 3 ]);
    assert.deepEqual(rig.closed, [ 2, 3 ]);
  });

  test("asks for the shared browser's relaunch when no additional profile is signed in, copies it then, and offers each copy once checked", async () => {

    await rig.pool.closeAll();
    rig = makeRig([]);

    assert.equal(rig.pool.wantsSharedCopy(), true);

    await rig.pool.copySharedProfile();

    assert.deepEqual(rig.copies, [ "1>2", "1>3" ]);
    assert.equal(rig.pool.wantsSharedCopy(), false);
    assert.equal(rig.pool.capacity("directv.com"), 1);
    assert.deepEqual(rig.pool.serviceStatus("directv"), { ready: 1, total: 3 });

    await advance(rig, TICK_MS);

    assert.deepEqual(rig.checks, [ 2, 3 ]);
    assert.equal(rig.pool.capacity("directv.com"), 3);
  });

  test("asks for no relaunch while the shared browser is signed out, and asks once a day when its copies are, until a person signs in", async () => {

    await rig.pool.closeAll();
    rig = makeRig([]);
    rig.sharedSignedOut = true;

    assert.equal(rig.pool.wantsSharedCopy(), false);

    rig.sharedSignedOut = false;
    rig.answer = "out";
    await rig.pool.copySharedProfile();
    await advance(rig, TICK_MS);

    assert.equal(rig.pool.wantsSharedCopy(), false);

    await advance(rig, SHARED_COPY_RETRY_MS);

    assert.equal(rig.pool.wantsSharedCopy(), true);

    await rig.pool.copySharedProfile();
    await advance(rig, TICK_MS);
    rig.pool.noteSharedLogin();

    assert.equal(rig.pool.wantsSharedCopy(), true);
  });

  test("leaves a signed-in profile alone when the shared one is copied", async () => {

    await rig.pool.closeAll();
    rig = makeRig([2]);
    await rig.pool.copySharedProfile();

    assert.deepEqual(rig.copies, ["1>3"]);
  });

  test("plays a stream of each of two services in one browser, and none of them twice", async () => {

    rig.settings.services = [ "directv", "hulu" ];

    assert.equal(await tune(rig, "a"), "shared");
    assert.equal(await tune(rig, "b", HULU), "shared");
    assert.equal(await tune(rig, "c"), "2");
    await assert.rejects(tune(rig, "d", HULU), StreamLimitError, "no additional browser is signed in to the second service");
  });

  test("repairs a signed-out profile from a closed one that is signed in", async () => {

    await rig.pool.closeAll();
    rig = makeRig([ 2, 3 ], [3]);

    rig.answers.set(3, "out");
    await advance(rig, TICK_MS);

    assert.deepEqual(rig.copies, ["2>3"]);
    assert.deepEqual(rig.checks, [ 3, 3 ]);
    assert.equal(rig.pool.capacity("directv.com"), 3);
  });

  test("copies no profile that is open, and repairs once it closes", async () => {

    await rig.pool.closeAll();
    rig = makeRig([ 2, 3 ], [3]);

    await tune(rig, "a");
    await advance(rig, SPARE_DELAY_MS);
    rig.answers.set(3, "out");
    await advance(rig, TICK_MS);

    assert.deepEqual(rig.copies, [], "browser 2 is open as the warm one");

    end(rig, "a");
    await advance(rig, TICK_MS);
    await advance(rig, IDLE_CLOSE_MS + TICK_MS);
    await advance(rig, TICK_MS);

    assert.deepEqual(rig.copies, ["2>3"]);
  });

  test("waits before another repair when the copy is signed out too, and reads its source again", async () => {

    await rig.pool.closeAll();
    rig = makeRig([ 2, 3 ], [3]);

    rig.copyHeals = false;
    rig.answers.set(3, "out");
    await advance(rig, TICK_MS);
    await advance(rig, TICK_MS);
    await advance(rig, TICK_MS);

    assert.deepEqual(rig.copies, ["2>3"]);
    assert.ok(rig.checks.includes(2));

    await advance(rig, REPAIR_RETRY_MS);

    assert.equal(rig.copies.length, 2);
  });

  test("leaves everything as it is while a sign-in is on screen", async () => {

    rig.login = true;
    await advance(rig, CHECK_INTERVAL_MS + TICK_MS);

    assert.deepEqual(rig.launched, []);
  });

  test("closes the browsers the settings no longer allow once nothing plays in them", async () => {

    await tune(rig, "a");
    await tune(rig, "b");
    rig.settings.max = 1;
    await advance(rig, TICK_MS);

    assert.deepEqual(rig.closed, []);

    end(rig, "b");
    await advance(rig, TICK_MS);

    assert.deepEqual(rig.closed, [2]);
  });
});
