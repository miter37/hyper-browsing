import { hasReadableContent } from "./page-state";
import { readFacts } from "../runtime/wanted-facts";
import { pacedInput } from "./input-pacing";
import type { Page } from "playwright";

/**
 * Navigate in a way that survives ad-heavy pages and waiting for heavy SPA/anti-bot checks.
 */
export interface NavigateResult {
  earlyRead?: true;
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

// A deferred script can hold DOMContentLoaded long after an article's data
// tables are readable. This path is restricted to disposable field lookups.
async function staticTableReady(page:Page,want:string[]) {
  const url=page.url();
  const eligible=await page.evaluate(()=>{
    if (document.readyState!=="interactive" || document.querySelector(
      'meta[http-equiv="refresh" i],dialog[open],[role=dialog],[aria-modal=true],input[type=password]')) return false;
    const root=document.querySelector("main,[role=main],article");
    if (!root?.querySelector("h1") || !root.querySelector("table,dl") ||
        root.querySelector("form,input,select,textarea,[contenteditable],[role=tab],[aria-expanded=false],[aria-live],[role=alert],[role=status],[itemtype*=Product]")) return false;
    return !!root.closest("article,[role=article]") || !!root.querySelector("article,section h2");
  }).catch(()=>false);
  if (!eligible || !await hasReadableContent(page)) return false;
  const facts=await readFacts(page,{want,expand:false});
  if (!("source" in facts) || facts.source!==url || page.url()!==url || facts.loading ||
      facts.incomplete || facts.next || facts.missing.length || !facts.heading) return false;
  if (!facts.found.every(f=>f.via==="row" || f.via==="definition")) return false;
  const compared=new Set(facts.check.filter(c=>c.reason==="see_comparison").map(c=>c.field));
  return facts.found.length+facts.check.length===want.length &&
    facts.check.every(c=>compared.has(c.field) || !!c.sameEvidenceAs && compared.has(c.sameEvidenceAs));
}

export async function navigate(page: Page, url: string, options: {
  timeoutMs?: number;
  settleMs?: number;
  allowEarlyRead?: boolean;
  lookupFields?: string[];
} = {}): Promise<NavigateResult> {
  const timeout = options.timeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;

  const fields=options.lookupFields;
  const probe=options.allowEarlyRead && options.settleMs===undefined && Array.isArray(fields) && fields.length>=2;
  let earlyRead: true|undefined;
  const response = await pacedInput(page, async () => {
    if (!probe) return page.goto(url,{waitUntil:"domcontentloaded",timeout});
    const end=Date.now()+timeout;
    const result=await page.goto(url,{waitUntil:"commit",timeout});
    const remaining=()=>Math.max(1,end-Date.now());
    if (result?.ok() && result.url()===page.url() && new URL(page.url()).origin===new URL(url).origin) {
      try {
        await page.waitForLoadState("domcontentloaded",{timeout:Math.min(350,remaining())});
        return result;
      } catch (err) {
        if (!(err instanceof Error) || err.name!=="TimeoutError") throw err;
      }
      if (page.url()===result.url() && await staticTableReady(page,fields)) {
        earlyRead=true;
        return result;
      }
    }
    await page.waitForLoadState("domcontentloaded",{timeout:remaining()});
    return result;
  }, url);

  // Only ordinary reads can finish early. Saved steps and restored tabs may depend on hydration.
  const readable = earlyRead || options.allowEarlyRead && options.settleMs === undefined &&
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

  return { url: page.url(), title, network, status: response?.status(), interstitial, ...(earlyRead?{earlyRead}:{}) };
}
