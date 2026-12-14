import { randomInt } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "playwright";
import { detectBlock } from "./page-state";

// Shared by all profiles in one daemon. Reads and independent hosts do not queue.
type Lane = { tail: Promise<void>; pending: number; ready: number; blockedUntil: number; reason: string };
const lanes = new Map<string, Lane>();
const observed = new WeakSet<Page>();
const localKeys = new WeakMap<Page, string>();
let localId = 0;

function hostOf(url: string) {
  try { return new URL(url).hostname; }
  catch { return ""; }
}

function keyOf(page: Page, url: string) {
  const host = hostOf(url);
  if (host) return host;
  if (!localKeys.has(page)) localKeys.set(page, "local:" + ++localId);
  return localKeys.get(page)!;
}

function laneFor(key: string) {
  const now = Date.now();
  for (const [host, lane] of lanes) {
    if (!lane.pending && lane.ready + 60000 <= now && lane.blockedUntil <= now) lanes.delete(host);
  }
  let lane = lanes.get(key);
  if (!lane) {
    lane = {tail: Promise.resolve(), pending: 0, ready: 0, blockedUntil: 0, reason: ""};
    lanes.set(key, lane);
  }
  return lane;
}

export class InputPaused extends Error {
  readonly execution = "not_started";
  readonly notStarted = true;
  constructor(readonly reason: string, readonly retryAfterMs?: number) {
    super(reason + (retryAfterMs ? " (" + retryAfterMs + " ms)" : ""));
  }
}

export function retryDelay(value?: string, now = Date.now()) {
  const raw = value?.trim() || "";
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
  return Number.isSafeInteger(ms) && ms >= 0 ? Math.max(ms, 1000) : 60000;
}

function pauseHost(key: string, reason: string, ms: number) {
  const lane = laneFor(key);
  const until = Date.now() + ms;
  if (until > lane.blockedUntil) {
    lane.blockedUntil = until;
    lane.reason = reason;
  }
}

function observeResponses(page: Page) {
  if (observed.has(page) || typeof page.on !== "function") return;
  observed.add(page);
  page.on("response", response => {
    const req = response.request();
    if (!["document", "fetch", "xhr"].includes(req.resourceType())) return;
    const key = keyOf(page, response.url());
    if (req.resourceType() === "document") {
      try { if (req.frame() !== page.mainFrame()) return; }
      catch { return; }
    } else if (key !== keyOf(page, page.url())) return;
    const headers = response.headers();
    if (response.status() === 429 || (response.status() === 503 && headers["retry-after"])) {
      pauseHost(key, "rate_limited", retryDelay(headers["retry-after"]));
    } else if (headers["cf-mitigated"] === "challenge") {
      pauseHost(key, "verification_required", 60000);
    }
  });
}

function checkLane(lane: Lane) {
  const remaining = lane.blockedUntil - Date.now();
  if (remaining > 0) throw new InputPaused(lane.reason, remaining);
}

export function checkDestination(url: string) {
  const host = hostOf(url);
  if (host) checkLane(laneFor(host));
}

export function noteChallenge(page: Page) {
  pauseHost(keyOf(page, page.url()), "verification_required", 60000);
}

export async function checkPage(page: Page, key = keyOf(page, page.url())) {
  if (keyOf(page, page.url()) === key && await detectBlock(page)) {
    noteChallenge(page);
    throw new InputPaused("verification_required");
  }
  checkLane(laneFor(key));
}

export function sampleInputDelayMs(draw: (max: number) => number = randomInt): number {
  return draw(2) === 0 ? 0 : 250 + draw(251);
}

// Tests and benchmarks can replace the sampler without bypassing the queue or page checks.
export const inputDelay = { sampleMs: sampleInputDelayMs };

// A sub-action (e.g. Enter after fill) already owns its outer action's lane.
export async function waitBeforeInput(page: Page) {
  const delay = inputDelay.sampleMs();
  if (delay > 0) await sleep(delay);
  await checkPage(page, keyOf(page, page.url()));
}

/** Idle time spent reading state and waiting for rendering counts towards spacing. */
export async function pacedInput<T>(page: Page, run: () => Promise<T>, destination?: string): Promise<T> {
  const key = keyOf(page, destination || page.url());
  observeResponses(page);
  const lane = laneFor(key);
  const queued = Date.now();
  const before = lane.tail;
  let release!: () => void;
  lane.tail = new Promise<void>(resolve => { release = resolve; });
  lane.pending++;
  await before;
  try {
    checkLane(lane);
    const delay = lane.ready ? lane.ready - Date.now() : destination ? 0 : inputDelay.sampleMs();
    if (delay > 0) await sleep(delay);
    if (Date.now() - queued > 15000) throw new InputPaused("input_queue_timeout");
    if (!destination && keyOf(page, page.url()) !== key) throw new InputPaused("page_changed");
    await checkPage(page, key);
    return await run();
  } finally {
    lane.ready = Date.now() + inputDelay.sampleMs();
    lane.pending--;
    release();
  }
}
