import { hasReadableContent } from "./page-state";
import { pacedInput } from "./input-pacing";
import type { Page } from "playwright";

/**
 * Navigate in a way that survives ad-heavy pages and waiting for heavy SPA/anti-bot checks.
 */
export interface NavigateResult {
  url: string;
  title: string;
  /** "unchecked" means visible content was ready without waiting for network idle. */
  network: "settled" | "busy" | "unchecked";
  /** HTTP status of the main document (503, 403... tell an outage or a block from an empty page). */
  status?: number;
  /**
   * A bot-check interstitial was shown first: "passed" when the real page followed by itself (then `status` is the
   * interstitial's 403/429/503, not the page's), "still" when it was still showing after the wait.
   */
  interstitial?: "passed" | "still";
}

export const DEFAULT_NAV_TIMEOUT_MS = 45000;
export const DEFAULT_SETTLE_MS = 1500;

export async function navigate(page: Page, url: string, options: {
  timeoutMs?: number;
  settleMs?: number;
  allowEarlyRead?: boolean;
} = {}): Promise<NavigateResult> {
  const timeout = options.timeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;

  const response = await pacedInput(page, () => page.goto(url, { waitUntil: "domcontentloaded", timeout }), url);

  // Only ordinary reads can finish early. Saved steps and restored tabs may depend on hydration.
  const readable = options.allowEarlyRead && options.settleMs === undefined &&
    response?.ok() && await hasReadableContent(page);
  let network: NavigateResult["network"] = "unchecked";
  if (!readable) {
    try {
      await page.waitForLoadState("networkidle", { timeout: settleMs });
      network = "settled";
    } catch {
      // An ad or a long poll can keep an otherwise usable page busy.
      network = "busy";
    }
  }

  // Automatic wait for Cloudflare challenge / interstitial loading pages (e.g. "잠시만 기다리십시오…", "Just a moment...")
  const isInterstitial = (title: string) => {
    const t = title.toLowerCase();
    if (t.includes("잠시만") || t.includes("기다리") || t.includes("just a moment") || t.includes("checking your browser") || t.includes("attention required")) return true;
    // A challenge platform answering 403/429/503 with a placeholder title ("Loading <url>") and a challenge token.
    return /__cf_chl|cdn-cgi\/challenge/.test(page.url()) && [403, 429, 503].includes(response?.status() ?? 0);
  };

  let title = await page.title().catch(() => "");
  let interstitial: NavigateResult["interstitial"];
  if (isInterstitial(title)) {
    interstitial = "still";
    const interstitialDeadline = Date.now() + 15000;
    while (Date.now() < interstitialDeadline) {
      // A visible manual verification step cannot progress by waiting. Leave
      // the page untouched and report the block. Passive checks keep their grace period.
      if (options.allowEarlyRead && options.settleMs === undefined && await page.evaluate(() => {
        const prompt = document.body?.innerText.slice(0,1500) || "";
        if (!/verify (?:that )?you are (?:a )?human|not a robot|사람인지 확인|로봇이 아닙니다/i.test(prompt)) return false;
        return [...document.querySelectorAll('input[type=checkbox],[role=checkbox],iframe[title]')].some(el =>
          !!el.getClientRects().length && getComputedStyle(el).visibility === "visible" &&
          (el.tagName !== 'IFRAME' || /captcha|verification|challenge/i.test(el.getAttribute('title')||'')));
      }).catch(()=>false)) break;
      await page.waitForTimeout(1000);
      title = await page.title().catch(() => "");
      if (!isInterstitial(title) && !/^loading\b/i.test(title)) { interstitial = "passed"; break; }
    }
  }

  return { url: page.url(), title, network, status: response?.status(), interstitial };
}
