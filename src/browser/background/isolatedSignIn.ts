/* Copyright(C) 2024-2026, HJD (https://github.com/hjdhjd). All rights reserved.
 *
 * isolatedSignIn.ts: The check of whether an isolated browser is signed in to a service.
 */

import { LOG, formatError } from "../../utils/index.ts";
import type { Browser } from "puppeteer-core";
import type { IsolatedSignIn } from "../chrome/isolatedPool.ts";
import { classifyBlockedPage } from "../signIn/blockedPage.ts";
import { defaultPrecachingDeps } from "./precachingDeps.ts";
import { getProviderBySlug } from "../tuning/channelSelection.ts";
import { withProviderGuidePage } from "./lineup/guideWalk.ts";

/**
 * Reads whether an isolated browser is signed in to a service, by the guide read that proves any login: the service's guide is loaded in a muted background tab of
 * that browser, where finding its channels proves the sign-in and a login page disproves it. The read moves no health state, since that state is the shared
 * browser's, and the lineup it leaves in the provider's cache is the account's own, whichever browser read it.
 * @param browser - The browser to read.
 * @param service - The service's tag.
 * @param signal - Ends the read early, closing its tab.
 * @returns Signed in, signed out, or unknown when the read reached neither. It never rejects.
 */
export async function checkIsolatedSignIn(browser: Browser, service: string, signal: AbortSignal): Promise<IsolatedSignIn> {

  const provider = getProviderBySlug(service);

  if(!provider) {

    return "unknown";
  }

  const { clock } = defaultPrecachingDeps;
  let answer: IsolatedSignIn = "unknown";

  try {

    await withProviderGuidePage(provider, {

      afterWalk: async (page, { channels, classification }) => {

        if(channels.length > 0) {

          answer = "in";

          return;
        }

        const read = classification ?? await classifyBlockedPage(page, { clock, indicators: provider.signIn.wall, requestedUrl: provider.guideUrl });

        answer = (read.kind === "authWall") ? "out" : "unknown";
      },
      signal
    }, { ...defaultPrecachingDeps, getCurrentBrowser: async (): Promise<Browser> => browser });
  } catch(error) {

    LOG.debug("browser:lifecycle", "The %s sign-in check failed: %s.", provider.label, formatError(error));
  }

  return answer;
}
