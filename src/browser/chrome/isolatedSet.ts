/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedSet.ts: The set of isolated browsers now running, read by the modules that would otherwise know only the shared browser.
 */

import type { Browser } from "puppeteer-core";

/* The running isolated browsers. The pool in isolatedPool.ts is the one writer: it adds a browser once its launch has proven it can capture, and removes it before
 * the browser is closed or as it disconnects. It is a module of its own, importing nothing of PrismCast's, so the shared window can read it without importing the
 * pool. It is empty whenever isolated browser streams are off, so every reader then behaves as it does with the shared browser alone.
 */
const running = new Set<Browser>();

/**
 * Adds a browser to the running set.
 * @param browser - The isolated browser that is ready.
 */
export function addIsolatedBrowser(browser: Browser): void {

  running.add(browser);
}

/**
 * Removes a browser from the running set. Removing one that is not in it changes nothing.
 * @param browser - The isolated browser that is closing or gone.
 */
export function removeIsolatedBrowser(browser: Browser): void {

  running.delete(browser);
}

/**
 * Reads whether a browser is a running isolated one.
 * @param browser - The browser to look up.
 * @returns True for a running isolated browser, false for the shared browser and for any other.
 */
export function isIsolatedBrowser(browser: Browser): boolean {

  return running.has(browser);
}

/**
 * Lists the running isolated browsers.
 * @returns The browsers, in the order they became ready.
 */
export function listIsolatedBrowsers(): Browser[] {

  return [...running];
}
