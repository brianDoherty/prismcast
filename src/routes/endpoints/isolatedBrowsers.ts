/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedBrowsers.ts: The DirecTV browsers page, where each isolated browser is signed in to, and its status as JSON.
 */

import type { Express, Request, Response } from "express";
import { endLoginMode, isLoginModeActive, startLoginMode } from "../../browser/window/loginMode.ts";
import { escapeHtml, formatError, html, joinMarkup } from "../../utils/index.ts";
import type { IsolatedBrowserStatus } from "../../browser/chrome/isolatedPool.ts";
import type { Markup } from "../../utils/index.ts";
import { directvSignIn } from "../../providers/directv/signIn.ts";
import { generatePageWrapper } from "../kit/pageWrapper.ts";
import { getIsolatedPool } from "../../browser/chrome/isolatedPool.ts";
import { resolveLoginPage } from "../../config/profiles/profiles.ts";
import { stylesheetAddress } from "./stylesheet.ts";

/* The page carries no script: each button is a form that posts and is answered with a redirect back to the page, which the protective headers' form-action allows.
 */

const PAGE_PATH = "/isolated-browsers";

/**
 * Describes a browser's state in words.
 * @param status - The browser.
 * @returns The sentence its row shows.
 */
function describeState(status: IsolatedBrowserStatus): string {

  if(status.streamId !== null) {

    return "Playing " + status.streamId;
  }

  if(status.checking) {

    return "Checking the sign-in";
  }

  return status.running ? "Ready" : "Closed until needed";
}

/**
 * Renders one browser's row.
 * @param status - The browser.
 * @returns The row's markup.
 */
function renderRow(status: IsolatedBrowserStatus): Markup {

  const number = escapeHtml(String(status.number));
  const name = (status.number === 1) ? html("Browser 1 (PrismCast's own)") : html("Browser ", number);
  const signIn = (status.signedIn === null) ? html("On the Services tab") : (status.signedIn ? html("Signed in") : html("Not signed in"));
  const action = (status.signedIn === null) ? html() : html("<form method=\"post\" action=\"", PAGE_PATH, "/", number, "/login\">",
    "<button type=\"submit\" class=\"btn btn-sm btn-primary\">", status.signedIn ? html("Sign in again") : html("Sign in"), "</button></form>");

  return html("<tr><td>", name, "</td><td>", escapeHtml(describeState(status)), "</td><td>",
    signIn, "</td><td>", action, "</td></tr>");
}

/**
 * Sets up the page, its status endpoint and its two actions.
 * @param app - The Express application.
 */
export function setupIsolatedBrowsersEndpoint(app: Express): void {

  // GET /isolated-browsers/status - The browsers a DirecTV stream may use, as JSON.
  app.get(PAGE_PATH + "/status", (_req: Request, res: Response): void => {

    const browsers = getIsolatedPool()?.status() ?? [];

    res.json({ browsers, enabled: browsers.length > 1 });
  });

  // GET /isolated-browsers - The page.
  app.get(PAGE_PATH, (req: Request, res: Response): void => {

    const browsers = getIsolatedPool()?.status() ?? [];
    const error = (typeof req.query["error"] === "string") ? req.query["error"] : "";

    const intro = (browsers.length > 1) ? html("<p>DirecTV Stream plays one channel per browser, so each channel playing at the same time uses its own. PrismCast opens ",
      "them as they are needed and checks each sign-in about once a day. A browser that is not signed in takes browser 1's sign-in when PrismCast restarts, or you can ",
      "sign in to it here.</p>") :
      html("<p>Turn on Isolated DirecTV Stream Browsers in Settings to play more than one DirecTV Stream channel at once.</p>");

    const login = isLoginModeActive() ? html("<p>A Chrome window is open on the computer PrismCast runs on. Sign in there, wait for the guide, then click Done.</p>",
      "<form method=\"post\" action=\"", PAGE_PATH, "/done\"><button type=\"submit\" class=\"btn btn-primary\">Done</button></form>") : html();

    const table = html("<table class=\"channel-table\"><thead><tr><th>Browser</th><th>State</th><th>DirecTV sign-in</th><th></th></tr></thead><tbody>",
      joinMarkup(browsers.map(renderRow)), "</tbody></table>");

    res.type("html").send(generatePageWrapper("DirecTV browsers", stylesheetAddress("landing"), html("<h1>DirecTV browsers</h1>", intro,
      error ? html("<p role=\"alert\">", escapeHtml(error), "</p>") : html(), login, table, "<p><a href=\"/\">Back to PrismCast</a></p>")));
  });

  // POST /isolated-browsers/:number/login - Opens DirecTV's sign-in in one browser.
  app.post(PAGE_PATH + "/:number/login", async (req: Request, res: Response): Promise<void> => {

    const pool = getIsolatedPool();
    const number = Number(req.params["number"]);
    let error = "Isolated DirecTV Stream browsers are not available.";

    if(pool) {

      try {

        const browser = await pool.openForLogin(number);
        const result = await startLoginMode(resolveLoginPage(directvSignIn.startPage), null, { browser, onEnded: (): void => { void pool.checkNow(number); } });

        error = result.success ? "" : (result.error ?? "The sign-in could not be started.");
      } catch(failure) {

        error = formatError(failure);
      }
    }

    res.redirect(303, PAGE_PATH + (error ? ("?error=" + encodeURIComponent(error)) : ""));
  });

  // POST /isolated-browsers/done - Ends the sign-in, which has the browser's sign-in checked.
  app.post(PAGE_PATH + "/done", async (_req: Request, res: Response): Promise<void> => {

    await endLoginMode();
    res.redirect(303, PAGE_PATH);
  });
}
