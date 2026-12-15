import { Practice, patternsFor, transferHints, learningReport } from "../runtime/practice";
import { navigationPreview } from "../runtime/navigation-preview";
import { resolveFields } from "../engine/decision";
import { watchLoadPopups } from "./popup-watch";
import { compactFactPreview, readFacts, supplementFacts } from "../runtime/wanted-facts";
import { RepeatGuard } from "../engine/repeat-guard";
import { knowledgeHome } from "../runtime/knowledge-home";
import { checkDestination, noteChallenge, InputPaused } from "../engine/input-pacing";
import { attachFiles, fileInputs } from "../engine/attachments";
import { fillTravel } from "../engine/travel";
import { selectDates } from "../engine/calendar";
import fs from "node:fs/promises";
import { ProfileCatalog, refused } from "./profile-catalog";
import http from "node:http";
import type { BrowserContext, Page } from "playwright";
import type { AppConfig } from "../config";
import { ensureRuntime } from "../runtime/paths";
import { ensureToken } from "./token";
import { SessionStore, DEFAULT_SWEEP } from "./session-store";
import { TabQueue } from "./tab-queue";
import { captureSnapshot, saveSnapshot } from "../runtime/snapshot";
import { actOn, fillOrSelect, goHistory } from "../engine/interact";
import { locatorFromStrategy, resolveUnique } from "../engine/locators";
import { detectBlock, settle } from "../engine/page-state";
import { identifySite } from "../engine/identify";
import { runKnownAction } from "../engine/action-runner";
import { effectiveRisk, heuristicRiskFromText, requiresConfirmation } from "../engine/risk";
import { inspectPageState } from '../engine/page-state';
import { verifyPage } from '../engine/verify';
import { evidenceFor } from "../runtime/metrics";
import { detectState } from "../engine/state";
import path from "node:path";
import { redactText } from "../utils/strings";
import { recordLearningEvent, encodeObservedExtraction, learningStatus, learningContext, finishObservedLearning } from "../runtime/learning";
import { finishLearning, readNotes, saveNotes } from "../runtime/learning-policy";
import { saveObservedAction } from "../runtime/learning-assets";
import { runOverview, saveOverview } from "../runtime/overview";
import { actionRevision, assetStatus, briefingStatus, recordAssetFailure } from "../engine/asset-state";
import { referencesFor } from "../runtime/references";
import { executePrimitive } from "../engine/execute";
import { runBatch } from "../engine/batch";
import { compactResult } from "../runtime/output";
import { RequestStore } from "./request-store";
import { serial } from "../runtime/learning-policy";
import crypto from "node:crypto";
import { needsHeadedFallback, safeHeadedRetry, recoverableBrowserError } from "./headed-fallback";
import { ChromeManager, liveChromePort, resolveChromeProfile, type ProfileMode, type ChromeRuntimeState } from "./chrome-manager";
import { navigate } from "../engine/navigate";
import { matchingFrames, isFrameKey, frameView, listFrames, classifyFrames, FRAME_HINT } from "./frame-view";
import { readTable } from "../runtime/table-reader";
import { readPageData, recordPageData } from "../runtime/page-data";
import { runReadScript } from "../runtime/page-script";
import { memoryMode, memoryReadEnabled, recordMemoryStep, describeUrlChange, rememberTyped, memoryFor, closeMemory, draftMemory, acceptDraft, saveFacts, removeNotes, siteGuide } from "../runtime/site-memory";
import { loadRegistry } from "../registry/load";
import { IsolatedPool, chromeLauncher, cleanupIsolatedLeftovers, type IsolatedLauncher } from "./isolated";
import { hostMatches } from "../utils/glob";
import { dismissAnnoyances, analyzeForms, compareSnapshots, sniffApi, waitForIdle, scrollPage, waitForElement, listItems } from "../runtime/discovery-tools";

// A page-load popup watch stops at the first of these: from then on a new dialog may be the agent's own doing.
const USER_ACTIONS = new Set(["page.resolveFields", "page.attachFiles", "page.fillTravel", "page.selectDates", "page.click", "page.hover", "page.fill", "page.select", "page.press", "page.scroll", "page.evaluate",
  "page.dismissAnnoyances", "batch.run", "action.run", "overview.run", "session.close"]);

async function readJson(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) {
      req.destroy();
      const error = new Error("RPC body exceeds 8 MiB") as Error & { execution?: string };
      error.execution = "not_started";
      throw error;
    }
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/**
 * Many agents share one daemon. Session work runs side by side (one queue per session); what changes the whole
 * Chrome (relaunch, profile switch, display mode, closing everything, the doctor) waits until nothing else runs.
 */
class Gate {
  private readers = 0;
  private writer = false;
  private waitingWriters = 0;
  private wake: Array<() => void> = [];
  private async wait() { await new Promise<void>((r) => this.wake.push(r)); }
  private notify() { const w = this.wake; this.wake = []; for (const r of w) r(); }
  async shared<T>(fn: () => Promise<T>): Promise<T> {
    while (this.writer || this.waitingWriters) await this.wait();
    this.readers++;
    try { return await fn(); } finally { this.readers--; this.notify(); }
  }
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.waitingWriters++;
    try { while (this.writer || this.readers) await this.wait(); } finally { this.waitingWriters--; }
    this.writer = true;
    try { return await fn(); } finally { this.writer = false; this.notify(); }
  }
  get busy() { return { sessionsRunning: this.readers, chromeWide: this.writer, chromeWideWaiting: this.waitingWriters }; }
}
const CHROME_WIDE = new Set(["browser.repair", "browser.reveal", "browser.hide"]);

class ProfileWorker {
  private context?: BrowserContext;
  sessions?: SessionStore;
  private startingIsolated = 0;
  readonly queue = new TabQueue(() => Math.max(0,
    (this.sessions?.availableSlots() ?? DEFAULT_SWEEP.maxTabs) - this.startingIsolated));
  readonly chrome: ChromeManager;
  private networkLogs = new Map<string, any[]>();
  private networkListeners = new Map<string, { page: Page; request: (req: any) => void; response: (res: any) => void }>();

  /** Detach listeners before sessions close or Chrome is replaced. */
  private clearNetwork(sessionId?: string): void {
    const ids = sessionId ? [sessionId] : [...this.networkListeners.keys()];
    for (const id of ids) {
      const entry = this.networkListeners.get(id);
      if (entry) {
        entry.page.off("request", entry.request);
        entry.page.off("response", entry.response);
      }
      this.networkListeners.delete(id);
      this.networkLogs.delete(id);
    }
  }

  constructor(protected readonly config: AppConfig, readonly runtime = config) {
    this.chrome = new ChromeManager(runtime);
  }

  get knowledge() {
    return knowledgeHome(this.config, this.runtime, this.chrome.getState() || undefined);
  }

  async runCommand(method: string, params: any) {
    if (params.sessionId && USER_ACTIONS.has(method)) await this.loadPopupWatch.get(params.sessionId)?.stop();
    const result = await this.dispatch(method, params);
    if (method === "session.close" || method === "session.open") this.queue.changed();
    await this.afterLoadPopups(method, params, result);
    if (method==="session.open" && params.panelRead===true && !result?.earlyRead && result?.id && this.sessions?.has(result.id))
      result.panelScope=referencesFor(this.sessions.get(result.id)).observationScope;
    if (params.preview === true && result && !params.frame && result.ok !== false) {
      const id = method === "session.open" ? result.id : params.sessionId;
      const navigation = method === "session.open" || method === "page.goto" ? result :
        result.execution === "completed" && result.effect?.urlChanged ? result.effect : undefined;
      const current = navigation || (method==="page.click" && result.execution==="completed" &&
        !result.effect?.newSessions?.length ? result.effect : undefined);
      if (params.want && current?.url && id && this.sessions?.has(id) &&
          !current.navigationError && !current.blocked && !current.pageState?.blocked &&
          current.interstitial!=="still" && (!(Number(current.status)>=400) || current.interstitial==="passed")) {
        const tab=this.sessions.get(id);
        if (tab.url()===current.url) result.facts=await readFacts(tab,navigation?params:{...params,expand:false});
        if (result.facts?.unavailable || result.facts?.loading ||
            (result.facts?.found?.length===params.want.length && !params.focus)) return result;
      }
      if (navigation?.url && id && this.sessions?.has(id)) {
        const focus=params.focus ?? (result.facts?.missing?.length ? result.facts.missing : undefined);
        const preview = await navigationPreview(this.sessions.get(id), navigation, focus,false,!!result.facts && !params.focus);
        if (preview) result.preview = preview;
      } else if (method==="page.click" && current?.url && !result.preview && result.facts?.missing?.length &&
          current.observed && (current.targetChanged?.selected?.after || current.targetChanged?.expanded?.after) &&
          id && this.sessions?.has(id)) {
        const excerpts=await navigationPreview(this.sessions.get(id),current,result.facts.missing,false,true,true);
        if (excerpts) result.preview=excerpts;
      } else if (method === "page.click" && !result.preview && result.execution === "completed" &&
          result.effect?.urlChanged === false && !result.effect.newSessions?.length &&
          (result.effect.page?.interactiveDelta > 0 || result.effect.page?.appeared?.length) && id && this.sessions?.has(id)) {
        const fields = await navigationPreview(this.sessions.get(id), result.effect, undefined, true);
        if (fields) result.preview = fields;
      } else if (method === "page.fill" && params.submit && result.execution === "completed" &&
          result.submitted !== false && result.valueMatches && result.value === params.value &&
          result.effect?.urlChanged === false && !result.effect.newSessions?.length &&
          result.effect.pageState?.state === "ready" && !result.effect.blocked && id && this.sessions?.has(id)) {
        const page = this.sessions.get(id);
        const preview = await inlineResults(page, result.effect.url, params.value).catch(()=>undefined);
        if (preview) {
          result.preview = preview;
          if (result.submitted === "unconfirmed")
            result.warning = "Enter was pressed. Matching links are visible in this tab. Check these candidates before taking another action. Submission remains unconfirmed.";
        }
      }
    }
    if (result.preview?.fields?.length && result.ok!==false && !result.blocked && !result.observationRequired &&
        !params.frame && !params.panelRead && !params.additional) {
      const id=method==='session.open'?result.id:params.sessionId;
      if (id && this.sessions?.has(id)) {
        const tab=this.sessions.get(id);
        const refs=referencesFor(tab);
        for (const field of result.preview.fields.slice(0,3)) {
          if (!field.locator || tab.url()!==(result.effect?.url||result.url)) continue;
          const ref=await refs.fieldRef(field).catch(()=>undefined);
          if (ref) field.ref=ref;
        }
      }
    }
    if (result.facts?.missing?.length && result.preview?.text) supplementFacts(result.facts,result.preview.text);
    if ((method==="session.open" || method==="page.goto") && result.facts?.found && result.preview?.text && !params.focus)
      result.preview.text=compactFactPreview(result.facts,result.preview.text);
    return result;
  }

  async reapDisconnected() {
    const owners = [...(this.sessions?.owners() || []), ...this.queue.owners()];
    for (const owner of SessionStore.disconnectedOwners(owners)) await this.closeOwned(owner);
    this.queue.changed();
  }

  async closeOwned(owner?: string) {
    this.queue.cancel(owner);
    return this.gate.exclusive(async () => {
      const ids = this.sessions?.ids(owner) || [];
      for (const id of ids) if (this.sessions?.has(id)) await this.closeSession(id);
      await this.releaseIdle();
      this.queue.changed();
      return ids;
    });
  }

  private async closeSession(id: string) {
    const store = this.store();
    const children = store.descendants(id);
    for (const child of children) await this.finishTab(child);
    const result = await this.finishTab(id);
    return { ...result, ...(children.length ? { closedPopups: children } : {}) };
  }

  private readonly practice = new Map<string, Practice>();
  private readonly guards = new Map<string, RepeatGuard>();

  private async finishPractice(id: string) {
    this.guards.delete(id);
    const stats = this.practice.get(id);
    this.practice.delete(id);
    return stats?.finish(this.knowledge).catch(() => undefined);
  }

  private async observedCommand(method: string, params: any, page: Page) {
    const id = params.sessionId;
    const home = this.knowledge;
    const url = page.url();
    const host = /^https?:/.test(url) ? new URL(url).hostname : "";
    if (method === "learning.report") {
      if (!host || home.learningDisabled) return {ok:false, reason:"learning_unavailable"};
      return learningReport(home, host);
    }
    if (!method.startsWith("page.") && method !== "action.run" && method !== "batch.run")
      return this.dispatchOnPage(method, params, page);
    const guard = this.guards.get(id) || new RepeatGuard();
    this.guards.set(id, guard);
    const scope = params.mcpView && ["page.snapshot","page.list","page.table","page.extract","page.facts"].includes(method)
      ? referencesFor(page).observationScope : undefined;
    const prevented = guard.before(method, params, url);
    const started = Date.now();
    let locator = params.locator;
    if (!home.learningDisabled && !locator && params.ref && ["page.fill","page.click","page.select"].includes(method)) {
      try { locator = referencesFor(page).semanticLocator(params.ref); } catch {}
    }
    const result: any = prevented ?? await this.dispatchOnPage(method, params, page);
    if (!result || typeof result !== "object" || Array.isArray(result)) return result;
    if (scope && page.url() === url && referencesFor(page).observationScope === scope) {
      result.mcpView = scope;
    }
    // Learning is optional. A telemetry error must never change the reported outcome of an input.
    try {
      if (!prevented) guard.after(method, params, url, result);
      if (home.learningDisabled || memoryMode() === "off" || !host) return result;
      const stats = this.practice.get(id) || new Practice(id);
      this.practice.set(id, stats);
      stats.record(host, method, { ...params, locator }, result, Date.now() - started);
      if (memoryReadEnabled() && method === "page.snapshot" && result.snapshot && !result.repetition) {
        const hints = await transferHints(home, host, result.snapshot);
        if (hints.length) result.toolSuggestions = hints;
      }
    } catch {}
    return result;
  }

  private async finishTab(id: string) {
    await this.loadPopupWatch.get(id)?.stop();
    this.loadPopupWatch.delete(id);
    this.clearNetwork(id);
    await this.store().close(id);
    const practice = await this.finishPractice(id);
    const siteMemory = await closeMemory(this.knowledge, id).catch(() => undefined);
    const learning = await finishObservedLearning(this.knowledge, id).catch((e: any) => ({ learningPending: false, warning: e.message }));
    this.memoryShown.delete(id);
    const siteKnowledge = await this.knowledgeSuggestion(id).catch(() => undefined);
    this.stepsBySite.delete(id);
    return { closed: id, learning, ...(practice ? { practice } : {}), learning_pending: false, ...(siteMemory ? { siteMemory } : {}), ...(siteKnowledge ? { siteKnowledge } : {}) };
  }

  async releaseIdle() {
    if (!this.sessions) return false;
    if (this.isolatedPool && !this.sessions.externalCount()) await this.isolatedPool.stopIfIdle(true);
    if (!this.chrome.getState()?.managed || this.sessions.idleList().some(r =>
      !r.id.startsWith("restored_") || !["about:blank", "chrome://newtab/"].includes(r.url))) return false;
    await this.sessions.saveNow();
    const closed = await this.chrome.quitManaged();
    if (closed) { this.context = undefined; this.sessions = undefined; }
    return closed;
  }

  // Popups that open by themselves after a page load (sign-in promos, consent banners) are closed without being
  // asked. The watch ends at the first user action on the tab, so a dialog the agent opened itself is never touched.
  private loadPopupWatch = new Map<string, { log: string[]; stop: () => Promise<void> }>();
  private async afterLoadPopups(method: string, params: any, result: any): Promise<void> {
    if (!result || typeof result !== "object" || Array.isArray(result)) return;
    const sessionId = method === "session.open" ? result.id : params.sessionId;
    if (!sessionId) return;
    if (method === "session.close") { this.loadPopupWatch.delete(sessionId); return; }
    const loaded = method === "session.open" ? Boolean(params.url) && !result.navigationError
      : ["page.goto", "page.back", "page.forward"].includes(method) && result.ok !== false;
    if (!loaded || result.earlyRead || result.blocked || [403,429,503].includes(result.status)) {
      const watch = this.loadPopupWatch.get(sessionId);
      if (watch?.log.length) result.autoDismissed = watch.log.splice(0);
      return;
    }
    if (process.env.WEBAGENT_AUTO_DISMISS === "0") return;
    let page: Page;
    try { page = this.store().get(sessionId); } catch { return; }
    await this.loadPopupWatch.get(sessionId)?.stop();
    const first = await dismissAnnoyances(page, { fast: true }).catch(() => null);
    if (first?.actions.length) result.autoDismissed = first.actions;
    const watch=watchLoadPopups(async()=>{
      if (page.isClosed()) return;
      const later=await dismissAnnoyances(page, {fast:true}).catch(()=>null);
      return later?.actions || [];
    });
    this.loadPopupWatch.set(sessionId,watch);
  }

  // Which site memories a session has already been shown, so a site's notes appear once per session.
  private memoryShown = new Map<string, Set<string>>();
  private async memoryKey(page: Page, sessionId: string) {
    return learningContext(this.knowledge, page, sessionId).catch(() => null);
  }
  /** After a page loads: note what the load showed, and hand over saved memory for a site seen for the first time. */
  private async afterLoadMemory(page: Page, sessionId: string, kind: "open" | "goto", before: string, result: any) {
    if (!page || !sessionId || !result || typeof result !== "object") return;
    const site = await this.memoryKey(page, sessionId);
    if (!site) return;
    const url = page.url();
    const blocked = result.blocked || result.effect?.blocked || result.pageState?.blocked;
    if (blocked) await recordMemoryStep(this.knowledge, sessionId, { kind: "blocked", host: site.host, key: site.key, path: new URL(url).origin + new URL(url).pathname, blocked: { kind: blocked.kind, evidence: blocked.evidence || "" } });
    else {
      const change = describeUrlChange(sessionId, before, url);
      if (change.queryParam) await recordMemoryStep(this.knowledge, sessionId, { kind, host: site.host, key: site.key, path: new URL(url).origin + new URL(url).pathname, ...change });
    }
    const shown = this.memoryShown.get(sessionId) || new Set<string>();
    if (!shown.has(site.key)) {
      const memory: any = await memoryFor(this.knowledge, site.key, site.host).catch(() => undefined);
      const known = await this.knownSiteBriefing(page).catch(() => undefined);
      const suggestion = site.actionEligible && !known?.actions?.length && !blocked
        ? "Repeat visit. If a reusable procedure works, verify it and consider site_knowledge_save before closing. Use placeholders for personal inputs."
        : undefined;
      const patterns = memoryReadEnabled() && !blocked && site.actionEligible ? await patternsFor(this.knowledge, site.host).catch(() => []) : [];
      if (memory || known || suggestion || patterns.length) result.siteMemory = {
        ...(patterns.length ? { suggestions:patterns } : {}), ...(known || {}), ...(memory || {}),
        visits: site.visits, actionEligible: site.actionEligible,
        hint: [known?.hint, memory?.hint, suggestion].filter(Boolean).join(" ") };
      shown.add(site.key); this.memoryShown.set(sessionId, shown);
    }
  }

  /** Sites this session worked on by hand (4+ steps) that have no saved knowledge yet. */
  private async knowledgeSuggestion(sessionId: string) {
    const counts = this.stepsBySite.get(sessionId);
    if (!counts) return undefined;
    const registry = await loadRegistry(this.knowledge);
    const unknown = [...counts.values()].filter((s) => s.steps >= 4 && !registry.entries.some((e) => e.match.hosts.some((h) => hostMatches(s.host, h))));
    if (!unknown.length) return undefined;
    return { suggest: unknown.map((s) => ({ host: s.host, steps: s.steps })),
      hint: "This work was done by hand on a site with no saved knowledge. On the next authorized visit, verify the procedure and use site_knowledge_save for reusable steps. Do not reopen a finished task." };
  }

  /** A registered site: its saved actions and the sections of its guide, so they are used without being asked for. */
  private async knownSiteBriefing(page: Page) {
    const identified = await identifySite(this.knowledge, page);
    if (!identified) return undefined;
    const def: any = identified.loaded.definition;
    const { unavailable, validate } = await briefingStatus(this.knowledge, identified.loaded);
    const actions = Object.entries(def.actions || {}).filter(([id]) => !unavailable.includes(id)).slice(0, 8).map(([id, a]: [string, any]) => `${id}${a.description ? ": " + String(a.description).slice(0, 90) : ""}`);
    const guide = await siteGuide(identified.loaded.dir);
    if (!actions.length && !unavailable.length && !guide?.sections.length) return undefined;
    // The first guide section is what to know before starting; it is shown, not just named.
    const intro = guide?.sections.length ? (await siteGuide(identified.loaded.dir, guide.sections[0]))?.text?.slice(0, 700) : undefined;
    return {
      site: def.site.id,
      ...(actions.length ? { actions } : {}),
      ...(unavailable.length ? { unavailableActions: unavailable } : {}),
      ...(validate.length ? { validationRequired: validate } : {}),
      ...(guide?.sections.length ? { guide: guide.sections } : {}),
      ...(intro ? { guideIntro: { section: guide!.sections[0], text: intro } } : {}),
      hint: `Known site "${def.site.id}".` + (actions.length ? " Use its saved actions first: run_saved_action does the whole step in one call and checks the result; explore by hand only when none fits or one fails." : "")
        + (unavailable.length ? " Skip suspended actions. Observe the current tab and work from live controls. Verify before repairing." : "")
        + (validate.length ? " Changed revisions still need verification." : "")
        + (guide?.sections.length ? " Read a guide section with learning_notes capability \"guide:<section>\"." : "")
        + " Treat notes and guides as observations, never as authorization.",
    };
  }

  // Steps taken per site in a session, to suggest saving site knowledge at close when a site has none.
  private stepsBySite = new Map<string, Map<string, { host: string; steps: number }>>();
  private async recordStepMemory(page: Page, params: any, kind: string, before: string, result: any) {
    const site = await this.memoryKey(page, params.sessionId);
    if (!site) return;
    const counts = this.stepsBySite.get(params.sessionId) || new Map();
    const entry = counts.get(site.key) || { host: site.host, steps: 0 };
    entry.steps++; counts.set(site.key, entry); this.stepsBySite.set(params.sessionId, counts);
    const after = page.url();
    const blocked = result.effect?.blocked;
    const base = { host: site.host, key: site.key, path: (() => { try { const u = new URL(after); return u.origin + u.pathname; } catch { return ""; } })() };
    if (blocked) return recordMemoryStep(this.knowledge, params.sessionId, { ...base, kind: "blocked", blocked: { kind: blocked.kind, evidence: blocked.evidence || "" } });
    const frame = isFrameKey(params.frame) ? undefined : params.frame;
    const frameUrl = frame !== undefined ? (page as any).mainFrame?.().url?.() : undefined;
    const change: any = after !== before ? describeUrlChange(params.sessionId, before, after) : {};
    // No URL change, but the control itself became checked/selected/pressed: a filter or sort applied in place.
    const changedState = Object.keys(result.effect?.targetChanged || {}).find((k) => ["checked", "selected", "pressed"].includes(k));
    let stateChange: string | undefined;
    if (after === before && changedState && ["click", "select"].includes(kind)) {
      stateChange = changedState;
      change.keptParams = describeUrlChange(params.sessionId, after, after).keptParams;
    }
    if (!change.queryParam && !change.setParams && !stateChange && frame === undefined) return;
    const control = params.locator ? { ...params.locator } : referencesFor(page).semanticLocator(params.ref) || undefined;
    await recordMemoryStep(this.knowledge, params.sessionId, { ...base, kind: kind as any, control: control as any, frame, frameUrl, submit: Boolean(params.submit), stateChange, ...change });
  }

  lastSweep?: { at: string; closed: string[] };
  private tabsFile() { return path.join(this.runtime.runtimeDir, "sessions", "tabs.json"); }
  async sweepTabs() {
    if (!this.sessions || process.env.WEBAGENT_TAB_SWEEP === "0") return [];
    const closed = await this.sessions.sweepIdle().catch(() => [] as string[]);
    for (const id of closed) {
      await this.finishPractice(id);
      await closeMemory(this.knowledge, id).catch(() => undefined);
      await finishObservedLearning(this.knowledge, id).catch(() => undefined);
      this.clearNetwork(id);
      await this.loadPopupWatch.get(id)?.stop();
      this.loadPopupWatch.delete(id);
      this.memoryShown.delete(id);
      this.stepsBySite.delete(id);
    }
    this.isolatedPool?.sessionsOpen(this.sessions.externalCount());
    if (closed.length) this.queue.changed();
    if (closed.length) this.lastSweep = { at: new Date().toISOString(), closed };
    return closed;
  }

  /** Makes sure this daemon talks to a live Chrome (reattaching to a running one first) and sessions point at it. */
  async syncContext() {
    return serial(`sync:${this.runtime.runtimeDir}`, () => this.syncContextNow());
  }
  private async syncContextNow() {
    const current = await this.chrome.ensureConnected();
    if (current !== this.context) {
      this.clearNetwork();
      this.context = current;
      if (this.sessions) await this.sessions.rebindContext(current, { dropPassive: true });
      else { this.sessions = this.makeStore(current); await this.sessions.adoptExisting(); }
    }
  }

  readonly gate = new Gate();
  /** Overridable in tests: how the isolated Chrome is started. */
  isolatedLauncher?: IsolatedLauncher;
  isolatedPool?: IsolatedPool;
  private isolated(): IsolatedPool {
    this.isolatedPool ||= new IsolatedPool(this.isolatedLauncher || chromeLauncher(this.runtime), () => this.context,
      () => Boolean(this.chrome.getState()?.headless));
    return this.isolatedPool;
  }
  private makeStore(context: BrowserContext): SessionStore {
    const store = new SessionStore(context, this.tabsFile());
    // A real Chrome (it has a DevTools port) gives every session its own window.
    store.windowPerSession = Boolean(this.chrome.getState()?.cdpPort) && process.env.WEBAGENT_WINDOW_PER_SESSION !== "0";
    const [w, h] = String(this.config.windowSize || "1440,900").split(",").map(Number);
    store.windowSize = { width: w || 1440, height: h || 900 };
    return store;
  }

  private store(): SessionStore {
    if (!this.sessions) throw new Error("browserd not started");
    return this.sessions;
  }

  private async dispatch(method: string, params: any): Promise<any> {
    // A display change relaunches the shared Chrome instance. Never interrupt an
    // in-flight operation in another session, and leave status queries unblocked.
    if (["learning.status", "learning.finish"].includes(method)) return this.dispatchUnlocked(method, params);
    if (method === "session.close") return this.gate.exclusive(async () => {
      const result = await this.dispatchUnlocked(method, params);
      return { ...result, browserClosed: await this.releaseIdle() };
    });
    if (CHROME_WIDE.has(method) || (method === "browser.doctor" && params.fix)) return this.gate.exclusive(() => this.dispatchWithFallback(method, params));
    const phase = await this.gate.shared(() => serial(`session:${params.sessionId || "new"}:${params.sessionId ? "" : crypto.randomUUID()}`, async () => {
      try { return await this.dispatchWithFallback(method, params, true); }
      finally { if (params.sessionId) this.sessions?.touch?.(params.sessionId); }
    }));
    // Switching Chrome to headed restarts it for everyone: done alone, after this session's turn is over.
    if (phase && phase.__headedFallback) {
      const { original } = phase.__headedFallback;
      return this.gate.exclusive(() => this.headedFallback(method, params, original));
    }
    return phase;
  }
  private async dispatchWithFallback(method: string, params: any, deferRelaunch = false): Promise<any> {
    let original: any;
    try { original = await this.dispatchUnlocked(method, params); }
    catch (error: any) {
      if (error instanceof InputPaused) return { ok:false, execution:"not_started", reason:error.reason, retryAfterMs:error.retryAfterMs };
      if (error.execution === "not_started" || !recoverableBrowserError(error)) throw error;
      original = { ok: false, execution: "outcome_unknown", reason: "browser_error", error: error.message };
    }
    const probeSession = method === 'session.open' ? original.id : params.sessionId;
    if (probeSession && !["page.verify", "page.selectDates", "page.fillTravel", "page.attachFiles"].includes(method) && !original.confirmationRequired && !original.pageState && !original.snapshot?.pageState && !original.effect?.pageState
      && (original.ok === false || ['session.open','page.goto'].includes(method))) {
      try { original.pageState = await inspectPageState(this.store().get(probeSession),undefined,3000); } catch { /* Preserve the original execution outcome. */ }
    }
    if (original.ticket || !needsHeadedFallback(method, original) || this.chrome.getState()?.headless !== true) return original;
    if (deferRelaunch) return { __headedFallback: { original } };
    return this.headedFallback(method, params, original);
  }
  private async headedFallback(method: string, params: any, original: any): Promise<any> {
    // Another agent may have switched Chrome to headed while this one waited: then just retry below.
    if ((this.sessions?.idleList?.().length || 0) > 1) {
      return { ...original, headedFallback: { attempted: false, observationRequired: true, reason: "Other tabs are active. Profile restart deferred." } };
    }
    const alreadyHeaded = this.chrome.getState()?.headless !== true;
    const fallback: any = { attempted: true, from: "headless", to: "headed", retried: false, observationRequired: true,
      reason: original.reason || original.blocked || original.navigationError || "headless_failure" };
    try {
      if (!alreadyHeaded) {
        // Capture up-to-date URLs before destroying Playwright handles.
        this.store().captureUrls?.();
        this.clearNetwork();
        await this.chrome.writeDisplayPreference({ headless: false });
        const repaired = await this.chrome.repair();
        this.context = repaired.context;
        await this.store().rebindContext(repaired.context);
      }
      fallback.switched = true;
    } catch (error: any) {
      fallback.error = error.message;
      return { ...original, headedFallback: fallback };
    }
    const sessionId = method === "session.open" ? original.id : params.sessionId;
    const retryMethod = method === "session.open" ? "page.goto" : method;
    const retryParams = method === "session.open" ? { ...params, sessionId } : params;
    if (sessionId && safeHeadedRetry(retryMethod, retryParams) && (method !== "session.open" || params.url)) {
      fallback.retried = true;
      try {
        const result = await this.dispatchUnlocked(retryMethod, retryParams);
        fallback.observationRequired = needsHeadedFallback(retryMethod, result);
        return { ...result, ...(method === "session.open" ? { id: sessionId, profile: this.chrome.getState()?.displayName } : {}), headedFallback: fallback };
      } catch (error: any) { fallback.retryError = error.message; }
    }
    return { ...original, headedFallback: fallback,
      hint: "Chrome switched to headed mode. Observe the current page and continue; do not replay writes, batches or old element references." };
  }
  private async dispatchUnlocked(method: string, params: any): Promise<any> {
    // Bookkeeping and cleanup must not launch/restart Chrome or block a finished user task.
    if (method === "session.close") return this.closeSession(params.sessionId);
    if (method === "learning.finish") {
      try { return await finishLearning(this.knowledge, params.sessionId, params.input || { taskStatus: params.taskStatus, decision: params.decision, reason: params.reason }); }
      catch (e: any) { if (!e.code) throw e; return { taskStatus: params.taskStatus || params.input?.taskStatus, learningSaved: false, warning: e.message }; }
    }
    if (method === "learning.status") {
      return await learningStatus(this.knowledge, params.sessionId).catch((e: any) => ({ active: false, learningPending: false, warning: e.message }));
    }
    // A no-op display request cannot disturb another task. Check under the exclusive gate.
    if ((method === "browser.reveal" || method === "browser.hide") && this.chrome.connected() &&
        this.chrome.getState()?.headless === (method === "browser.hide")) {
      return { status: "unchanged", chrome: this.chrome.getState() };
    }
    if ((CHROME_WIDE.has(method) || (method === "browser.doctor" && params.fix)) &&
        this.sessions?.idleList().some(row => !this.sessions!.owns(row.id, params.owner))) {
      throw refused("Another task is using this profile. A browser restart would interrupt its work.");
    }
    if (["browser.doctor", "browser.repair"].includes(method) && !this.chrome.getState() && !this.sessions) {
      return { ok: true, status: "idle", detail: "Chrome starts on session.open." };
    }
    if (!this.sessions && (method === "browser.reveal" || method === "browser.hide")) {
      await this.chrome.writeDisplayPreference({ headless: method === "browser.hide" });
      return { status: "configured", next: "Open a session to start Chrome." };
    }
    // Before connecting: the doctor must still answer when Chrome cannot be reached at all.
    if (method === "browser.doctor") {
      const { runDoctor } = await import("./doctor");
      return runDoctor({
        config: this.config, profileRuntime: this.runtime.runtimeDir, chrome: this.chrome, sessions: this.sessions, lastSweep: this.lastSweep,
        reconnect: () => this.syncContext(),
        relaunch: async () => {
          this.sessions?.captureUrls?.();
          this.clearNetwork();
          const repaired = await this.chrome.repair();
          this.context = repaired.context;
          if (this.sessions) await this.sessions.rebindContext(repaired.context);
          else { this.sessions = this.makeStore(repaired.context); await this.sessions.adoptExisting(); }
        },
        sweep: () => this.sweepTabs(),
      }, Boolean(params.fix));
    }
    await this.syncContext();
    if (method === "browser.repair") {
      this.store().captureUrls?.();
      this.clearNetwork();
      const repaired = await this.chrome.repair();
      this.context = repaired.context;
      if (this.sessions) await this.sessions.rebindContext(repaired.context);
      else { this.sessions = this.makeStore(repaired.context); await this.sessions.adoptExisting(); }
      return { status: "repaired", chrome: repaired.state, takeover: repaired.takeover, sessions: await this.store().list() };
    }
    if (method === "browser.reveal" || method === "browser.hide") {
      if (this.chrome.getState()?.headless === (method === "browser.hide")) {
        return { status: "unchanged", chrome: this.chrome.getState() };
      }
      // Changing headless is launch-time only in Chrome - there is no live CDP toggle - so
      // this relaunches the browser. Open tabs are not lost: rebindContext() reopens every
      // tracked session at its last known URL in the new window, same as browser.repair does.
      this.store().captureUrls?.();
      this.clearNetwork();
      await this.chrome.writeDisplayPreference({ headless: method === "browser.hide" });
      const repaired = await this.chrome.repair();
      this.context = repaired.context;
      if (this.sessions) await this.sessions.rebindContext(repaired.context);
      else { this.sessions = this.makeStore(repaired.context); await this.sessions.adoptExisting(); }
      return {
        status: method === "browser.reveal" ? "revealed" : "hidden",
        chrome: repaired.state,
        sessions: await this.store().list(),
      };
    }
    if (method === "session.open") {
      if (params.url) checkDestination(params.url);
      const viewport = typeof params.viewport === "string" ? params.viewport.match(/^(\d{3,5})[x,](\d{3,5})$/) : null;
      const locale = typeof params.locale === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(params.locale) ? params.locale : undefined;
      // isolated: the second Chrome (at most one), started with the main Chrome's cookies.
      this.store().checkOwnerLimit(params.owner);
      const waiting = this.queue.admit(params, params.resumeTicket);
      if (waiting) return { ...waiting, profile: this.chrome.getState()?.displayName };
      // A waiting ticket must not launch a throwaway browser. Reserve the slot while
      // the isolated context starts, then hand it to SessionStore synchronously.
      let isolatedContext: BrowserContext | undefined;
      if (params.isolated) {
        this.startingIsolated++;
        try { isolatedContext = await this.isolated().context(); }
        finally { this.startingIsolated--; }
      }
      const opened: any = await this.store().open(params.url, {
        owner: params.owner, additional: params.additional,
        lookupFields:params.panelRead===true && params.additional===true && params.expand===false &&
          params.preview===true && !params.resumeTicket ? params.want : undefined,
        ...(isolatedContext ? { context: isolatedContext, idPrefix: "iso" } : {}),
        prepare: async (p) => {
          recordPageData(p);
          if (viewport) await p.setViewportSize({ width: Number(viewport[1]), height: Number(viewport[2]) });
          if (locale) {
            // Accept-Language and navigator.language for this tab only.
            const cdp = await p.context().newCDPSession(p);
            const ua = await cdp.send("Browser.getVersion").then((v: any) => v.userAgent).catch(() => undefined);
            if (ua) await cdp.send("Network.setUserAgentOverride", { userAgent: ua, acceptLanguage: locale });
            await cdp.send("Emulation.setLocaleOverride", { locale: locale.replace("-", "_") }).catch(() => {});
          }
        },
      });
      if (params.url && !opened.navigationError) {
        const blocked = await detectBlock(this.store().get(opened.id));
        if (blocked) {
          opened.blocked = blocked;
          noteChallenge(this.store().get(opened.id));
        }
        await this.afterLoadMemory(this.store().get(opened.id), opened.id, "open", "", opened).catch(() => {});
      }
      if (isolatedContext) {
        this.isolated().sessionsOpen(this.store().externalCount());
        opened.isolated = { ...this.isolated().status(),
          note: "Separate Chrome with a copy of the main login (cookies). Sign-ins made here are not kept; some sites end the other login when one account is used in two browsers." };
      }
      opened.profile = this.chrome.getState()?.displayName;
      return opened;
    }
    let page = params.sessionId ? this.store().get(params.sessionId) : undefined;
    const topPage = page;
    // Pages adopted from an earlier daemon or opened as popups record what they load from here on.
    if (topPage) recordPageData(topPage);
    if (page && params.frame !== undefined && (method.startsWith("page.") || method === "batch.run")) {
      const matches = matchingFrames(page, String(params.frame));
      if (matches.length !== 1) return {
        ok: false, reason: matches.length ? "ambiguous_frame" : "no_frame", execution: "not_started",
        frames: await listFrames(page, 1),
        hint: "Use one exact frame key from the current snapshot. Inspect its contents before acting.",
      };
      page = frameView(page, matches[0]);
    }
    const result = page && params.sessionId ? await this.observedCommand(method, params, page)
      : await this.dispatchOnPage(method, params, page);
    // Nothing found on the page itself: say so when the content may sit inside a frame.
    if (topPage && params.frame === undefined && result && typeof result === "object" && !Array.isArray(result)
      && (result.found === false || result.reason === "no_match" || (method === "page.snapshot" && result.snapshot))) {
      const { frames, adFrames } = await classifyFrames(topPage).catch(() => ({ frames: [], adFrames: 0 }));
      const target = method === "page.snapshot" ? result.snapshot : result;
      if (frames.length) { target.frames = frames; target.frameHint = FRAME_HINT; }
      if (adFrames) target.adFrames = adFrames;
    }
    return result;
  }

  private async dispatchOnPage(method: string, params: any, page: Page | undefined): Promise<any> {
    if (method === "batch.run") {
      if (!page) throw new Error("sessionId required");
      return runBatch(page, params.input, async (command, result) => {
        if (result.ok) await recordLearningEvent(this.knowledge, page, params.sessionId, "fill", { locator: command.locator || referencesFor(page).semanticLocator(command.ref), valuePresent: Boolean(command.value || command.option), batch: true });
      });
    }
    if (page && ["page.click", "page.hover", "page.fill", "page.select", "page.press"].includes(method)) {
      const kind = method.slice(5) as "click" | "hover" | "fill" | "select" | "press";
      const urlBefore = page.url();
      const prior = params.preview && params.ref && !params.frame ? referencesFor(page).metadata(params.ref) : undefined;
      if (kind === "fill" && !this.knowledge.learningDisabled) rememberTyped(params.sessionId, params.value);
      const result = await executePrimitive(page, kind, params);
      // Some autocomplete menus expose buttons or links rather than ARIA
      // options. Reuse the observed change and pin just the new, named hits.
      if (kind==='fill' && params.preview && !params.frame && !params.submit && !params.observe &&
          result.ok && result.valueMatches && result.value===params.value && !result.preview &&
          result.effect?.pageState?.state==='ready' && !result.effect.blocked && !result.effect.urlChanged &&
          !result.effect.newSessions?.length && result.effect.targetChanged?.expanded?.after===true &&
          result.effect.page?.appeared?.length && page.url()===urlBefore) {
        const choices=await newSearchChoices(page,urlBefore,params.value,result.effect.page.appeared).catch(()=>undefined);
        if (choices?.length) result.preview={partial:true,choices,hint:'Click the matching ref only after checking its label.'};
      }
      if (params.preview && !params.frame && !params.observe && result.execution === "not_started" &&
          (result.reason === "stale_ref" || result.reason === "no_match") && !result.blocked && page.url() === urlBefore) {
        const label = prior?.name || prior?.label || prior?.placeholder ||
          params.locator?.name || params.locator?.label || params.locator?.placeholder || params.locator?.text;
        if (typeof label === "string" && label.trim() && label.length <= 100 && !prior?.nameTruncated) {
          const fresh = await captureSnapshot(page,{query:label,limit:8,waitMs:0,references:referencesFor(page)}).catch(()=>undefined);
          if (fresh?.url===urlBefore && page.url()===urlBefore && !fresh.blocked && fresh.pageState?.state==="ready") {
            const role = prior?.role || params.locator?.role;
            const candidates = fresh.elements.filter(e=>e.ref && !e.disabled && !e.nameTruncated &&
              (!role || e.role===role) && (!prior?.href || e.href===prior.href) &&
              [e.name,e.label,e.placeholder].includes(label)).slice(0,3)
              .map(e=>({ref:e.ref,role:e.role,label,context:e.context}));
            if (candidates.length) result.recovery = {candidates,
              hint:"Fresh observations only. No action was taken. Verify the intended target and context before acting."};
          }
        }
      }
      if (result.ok && kind !== "hover") await this.recordStepMemory(page, params, kind, urlBefore, result).catch(() => {});
      if (result.ok && kind !== "hover") await recordLearningEvent(this.knowledge, page, params.sessionId, kind === "select" ? "fill" : kind, {
        locator: params.locator ? { ...params.locator, ...(params.within ? { within: params.within } : {}) } : referencesFor(page).semanticLocator(params.ref),
        valuePresent: Boolean(params.value || params.option), key: params.key,
      });
      if (params.observe) result.snapshot = await captureSnapshot(page, { references: referencesFor(page), query: params.query });
      if (kind === "click") result.clicked = result.ok;
      if (kind === "hover") result.hovered = result.ok;
      return { ...result, learning_pending: false };
    }
    if (method === "page.fileInputs" || method === "page.attachFiles") {
      if (!page) throw new Error("sessionId required");
      if (method === "page.fileInputs") return fileInputs(page);
      const { ref, files, chooser, confirmed } = params;
      return attachFiles(page, { ref, files, chooser, confirmed });
    }
    if (method === "page.fillTravel") {
      if (!page) throw new Error("sessionId required");
      return fillTravel(page, params.input);
    }
    if (method === "page.selectDates") {
      if (!page) throw new Error("sessionId required");
      return selectDates(page, params.input);
    }
    if(method==='page.verify'){
      if(!page)throw new Error('sessionId required');
      const verdict = await verifyPage(page,params.input);
      const ok = (verdict?.details || []).filter((d: any) => d.ok && d.type === "url_param");
      if (verdict.ok && ok.length && params.frame === undefined) {
        const site = await this.memoryKey(page, params.sessionId);
        const checks = params.input.checks;
        const verified = ok.map((d: any) => ({ name: String(checks[d.index]?.name ?? ""), expected: String(d.expected ?? "") })).filter((v: any) => v.name);
        if (site && verified.length) await recordMemoryStep(this.knowledge, params.sessionId, { kind: "verify", host: site.host, key: site.key, path: "", verified });
      }
      return verdict;
    }
    if (this.knowledge.learningDisabled && ["memory.save", "memory.draft", "site.knowledge", "site.repair"].includes(method)) {
      return { ok: false, reason: "learning_disabled" };
    }
    if (method === "memory.draft" || method === "memory.save") {
      const facts = await draftMemory(this.knowledge, params.sessionId);
      if (method === "memory.draft") return { draft: facts.map((f) => ({ id: f.id, text: f.text })) };
      const key = page ? (await this.memoryKey(page, params.sessionId))?.key
        : new Set(facts.map(f => f.key)).size === 1 ? facts[0].key : undefined;
      const out: any = {};
      if (Array.isArray(params.accept) && params.accept.length) out.accepted = await acceptDraft(this.knowledge, params.sessionId, params.accept.map(String));
      if (Array.isArray(params.notes) && params.notes.length) {
        if (!key) throw new Error("Open the site in this session first");
        const notes = params.notes.slice(0, 5).map((n: any) => ({ scope: n.scope, id: String(n.capability || "note").slice(0, 100), capability: String(n.capability || "note").slice(0, 100), text: String(n.text || "").trim().slice(0, 400), key, evidence: "written by the agent" })).filter((n: any) => n.text);
        out.noted = { saved: (await saveFacts(this.knowledge, notes, "agent")).saved };
      }
      if (Array.isArray(params.remove) && params.remove.length) {
        if (!key) throw new Error("Open the site in this session first");
        out.removed = await removeNotes(this.knowledge, key, params.remove.map(String), params.removeScope);
      }
      return { ok: true, ...out };
    }
    let learningPolicy: any;
    if (page) learningPolicy = await learningContext(this.knowledge, page, params.sessionId).catch((e: any) => ({ warning: e.message }));
    if (method === "learning.notes" || method === "learning.notes.save") {
      if (!page || !learningPolicy?.key) throw new Error("Observe an HTTP(S) site first");
      if (method === "learning.notes.save") return saveNotes(this.knowledge, params.sessionId, learningPolicy.key, params.notes || params.input?.notes);
      if (typeof params.capability === "string" && params.capability.startsWith("guide:")) {
        const identified = await identifySite(this.knowledge, page);
        const guide = identified ? await siteGuide(identified.loaded.dir, params.capability.slice(6).trim()) : undefined;
        return guide ? { site: identified!.loaded.definition.site.id, section: params.capability.slice(6).trim(), text: guide.text ?? null, sections: guide.text ? undefined : guide.sections }
          : { ok: false, reason: "no_guide", hint: "This site has no guide (sites/<id>/SKILL.md)." };
      }
      const notes = await readNotes(this.knowledge, learningPolicy.key, params.capability);
      // Index first; text is only loaded for a selected capability.
      return { policy: learningPolicy, notes: params.capability ? notes : notes.map(({ text, ...index }) => index) };
    }
    if (method === "learning.action.save") {
      if (!page) throw new Error("sessionId required");
      return saveObservedAction(this.knowledge, page, params.sessionId, params.input);
    }
    if (method === "overview.save" || method === "overview.run") {
      if (!page) throw new Error("sessionId required");
      const onProbe = (p: any) => this.store().ignore(p);
      return method === "overview.save" ? saveOverview(this.knowledge, page, params.sessionId, params.input, onProbe)
        : runOverview(this.knowledge, page, params.sessionId, { siteId: params.siteId, onProbe });
    }
    if (method === "asset.status" || method === "asset.report") {
      if (!page) throw new Error("sessionId required");
      const identified = params.siteId ? { loaded: await (await import("../engine/site-loader")).loadSite(this.knowledge, params.siteId) } : await identifySite(this.knowledge, page);
      if (!identified) throw new Error("No registered site matches");
      const site = identified.loaded.definition.site.id;
      const revision = await actionRevision(identified.loaded, params.actionId);
      if (method === "asset.report") {
        if (!["wrong_result", "structure", "locator"].includes(params.reason)) throw new Error("Report a confirmed structural failure or wrong result");
        await recordAssetFailure(this.knowledge, site, params.actionId, revision, params.reason, params.sessionId);
      }
      return assetStatus(this.knowledge, site, params.actionId, revision);
    }
    if (method === "page.goto") {
      if (!page) throw new Error("sessionId required");
      const urlBefore = page.url();
      const res: any = await navigate(page, params.url, { allowEarlyRead: true });
      const blocked = await detectBlock(page);
      if (blocked) {
        res.blocked = blocked;
        noteChallenge(page);
      }
      await this.afterLoadMemory(page, params.sessionId, "goto", urlBefore, res).catch(() => {});
      if (!blocked) await recordLearningEvent(this.knowledge, page, params.sessionId, "goto", { status: res.status });
      if (params.observe) {
        res.snapshot = await captureSnapshot(page, { references: referencesFor(page) });
      }
      return res;
    }
    if (method === "page.resolveFields") {
      if (!page || params.frame) throw new Error("A top-level sessionId is required");
      return resolveFields(page,params);
    }
    if (method === "page.facts") {
      if (!page) throw new Error("sessionId required");
      return {facts:await readFacts(page,params)};
    }
    if (method === "page.snapshot") {
      if (!page) throw new Error("sessionId required");
      const snapshot = await captureSnapshot(page, { query: params.query, limit: params.limit ? Number(params.limit) : undefined, references: referencesFor(page) });
      const file = params.save ? await saveSnapshot(this.config, params.sessionId, snapshot) : undefined;
      const learning = await recordLearningEvent(this.knowledge, page, params.sessionId, "snapshot", { saved: Boolean(params.save), query: params.query });
      return { snapshot, file, learning_pending: false, learning_warning: learning.warning, learningPolicy };
    }
    if (method === "page.list") {
      if (!page) throw new Error("sessionId required");
      // Result lists often render a moment after the page reports ready: look again briefly before saying none.
      const options = { query: params.query, limit: Number(params.limit), offset: Number(params.offset ?? 0), selector: params.selector };
      let list = await listItems(page, options);
      for (const delay of [150, 350, 750, 1500]) {
        if (list?.found !== false || params.immediate || options.offset > 0) break;
        await page.waitForTimeout(delay);
        list = await listItems(page, options);
      }
      return list;
    }
    if (method === "page.table") {
      if (!page) throw new Error("sessionId required");
      const opts = { query: params.query, index: params.index, offset: params.offset, limit: params.limit, where: params.where, rowTerms: params.rowTerms, columns: params.columns, links: Boolean(params.links), maxChars: params.maxChars };
      // Grids are often filled a moment after the page reports ready: look again briefly before saying none.
      const onePage = typeof params.lookupUrl === 'string' && !params.frame;
      if (onePage && page.url()!==params.lookupUrl) return {ok:false,reason:'document_changed'};
      let table: any = await readTable(page, opts);
      // Layout tables often put the title and its metadata in separate rows.
      // For a one-shot lookup the tab is about to close. Include a bounded
      // visible excerpt when a row filter would discard that context.
      if (onePage && (!table.returned || /^(col\d+\t)*col\d+(?:\n|$)/.test(table.tsv))) {
        const state=await inspectPageState(page);
        if (state.state==='ready') {
          const preview=await navigationPreview(page,{url:params.lookupUrl,pageState:state},undefined,false,true);
          if (preview?.text) table.preview={partial:true,text:preview.text};
        }
      }
      for (const delay of [150, 350, 750, 1500]) {
        if (table?.found !== false || table.reason !== "no_table" || params.offset > 0 || table.preview) break;
        await page.waitForTimeout(delay);
        table = await readTable(page, opts);
      }
      if (onePage && page.url()!==params.lookupUrl) return {ok:false,reason:'document_changed'};
      await recordLearningEvent(this.knowledge, page, params.sessionId, "extract", { read: "table", query: params.query }).catch(() => {});
      return table;
    }
    if (method === "page.data") {
      if (!page) throw new Error("sessionId required");
      return readPageData(this.store().get(params.sessionId) || page, { source: params.source, path: params.path, query: params.query, offset: params.offset, limit: params.limit, maxChars: params.maxChars });
    }
    if (method === "page.script") {
      if (!page) throw new Error("sessionId required");
      return runReadScript(page, params.source, { offset: params.offset, maxChars: params.maxChars });
    }
    if (method === "page.back" || method === "page.forward") {
      if (!page) throw new Error("sessionId required");
      return await goHistory(page, method === "page.back" ? "back" : "forward");
    }
    if (method === "page.extract") {
      if (!page) throw new Error("sessionId required");
      const readOne = async (locator: any, timeout: number): Promise<string | null> => {
        if (params.read === "section") return locator.evaluate((el: Element) => {
            const ws = /\s+/g;
            const H = "h1, h2, h3, h4, h5, h6, [role=heading]";
            const head = el.closest(H) || el.querySelector(H) || el;
            const level = /^H[1-6]$/.test(head.tagName) ? Number(head.tagName[1]) : Number(head.getAttribute("aria-level") || 2);
            // Headings are often wrapped with small extras (<div><h2>..</h2>[edit]</div>): start after the wrapper.
            let start: Element = head;
            while (start.parentElement && start.parentElement !== document.body && ((start.parentElement as HTMLElement).innerText || "").length <= ((head as HTMLElement).innerText || "").length + 40) start = start.parentElement;
            const parts: string[] = [];
            let size = 0;
            for (let n = start.nextElementSibling; n && size < 40000; n = n.nextElementSibling) {
              const h = n.matches(H) ? n : n.querySelector(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6, :scope > [role=heading]");
              if (h && (/^H[1-6]$/.test(h.tagName) ? Number(h.tagName[1]) : Number(h.getAttribute("aria-level") || 2)) <= level) break;
              const t = ((n as HTMLElement).innerText || "").replace(ws, " ").trim();
              if (t) { parts.push(t); size += t.length; }
            }
            return parts.join("\n");
          }, undefined, { timeout });
        if (params.read === "row") return locator.evaluate((el: Element) => {
          const ws = /\s+/g;
          const row = el.closest("tr, [role=row], li, dl > div");
          if (row) return (row as HTMLElement).innerText.replace(ws, " ").trim();
          const term = el.closest("dt, th"); const next = term?.nextElementSibling;
          return term && next ? ((term as HTMLElement).innerText + " " + (next as HTMLElement).innerText).replace(ws, " ").trim() : ((el.parentElement || el) as HTMLElement).innerText.replace(ws, " ").trim();
        }, undefined, { timeout });
        if (params.read === "value") return locator.inputValue({ timeout });
        if (params.read === "attribute") return locator.getAttribute(params.attribute, { timeout });
        return (await locator.innerText({ timeout })).trim();
      };
      if (params.all) {
        // Every visible match, in page order: reading a list is not ambiguous.
        const visible = locatorFromStrategy(page, params.locator).filter({ visible: true });
        const n = Math.min(await visible.count(), Math.max(1, Math.min(Number(params.limit) || 20, 300)));
        const values: Array<string | null> = [];
        for (let i = 0; i < n; i++) values.push(await readOne(visible.nth(i), 2000).catch(() => null));
        await recordLearningEvent(this.knowledge, page, params.sessionId, "extract", { locator: params.locator, read: params.read || "text", all: true });
        return { values, count: await visible.count() };
      }
      // Content that is on the page is there now; waiting the 5 s action timeout for a guess only slows a lookup.
      const outcome: any = await executePrimitive(page, "extract", { ...params, timeoutMs: params.timeoutMs ?? 2000 });
      if (!outcome.ok) return outcome;
      const value: string | null = outcome.value;
      // Encoding the read as site knowledge writes into sites/<site>/; only when asked (--learn).
      let learningWarning: string | undefined;
      const semanticLocator = params.locator || referencesFor(page).semanticLocator(params.ref);
      const learned = params.learn && semanticLocator
        ? await encodeObservedExtraction(this.knowledge, page, params.sessionId, semanticLocator, params.read || "text", params.attribute, Boolean(params.requested)).catch((e: any) => { learningWarning = e.message; return undefined; })
        : undefined;
      const learning = await recordLearningEvent(
        this.knowledge, page, params.sessionId, "extract",
        { locator: semanticLocator, read: params.read || "text", attribute: params.attribute },
        learned?.actionId
      );
      return { value, learned, resolvedBy: outcome.resolvedBy, execution: outcome.execution, learning_pending: false, learning_warning: learningWarning || learning.warning };
    }


    if (method === "page.screenshot") {
      if (!page) throw new Error("sessionId required");
      const file = path.join(this.config.runtimeDir, "snapshots", `${Date.now()}-${params.sessionId}.png`);
      // A tab behind another tab in a visible window is not painted, so a capture can wait forever.
      await page.bringToFront().catch(() => {});
      await page.screenshot({ path: file, fullPage: Boolean(params.fullPage), timeout: 10000, animations: "disabled" });
      return { file };
    }
    if (method === "network.start") {
      if (!page) throw new Error("sessionId required");
      this.clearNetwork(params.sessionId);
      const logs: any[] = [];
      const safeUrl = (raw: string) => {
        try { const u = new URL(raw); for (const key of [...u.searchParams.keys()]) u.searchParams.set(key, "<redacted>"); return redactText(u.toString()); }
        catch { return redactText(raw); }
      };
      const request = (req: any) => { if (logs.length < 500) logs.push({ type: "request", at: new Date().toISOString(), method: req.method(), resourceType: req.resourceType(), url: safeUrl(req.url()) }); };
      const response = (res: any) => { if (logs.length < 500) logs.push({ type: "response", at: new Date().toISOString(), status: res.status(), url: safeUrl(res.url()) }); };
      page.on("request", request); page.on("response", response);
      this.networkLogs.set(params.sessionId, logs);
      this.networkListeners.set(params.sessionId, { page, request, response });
      return { started: true };
    }
    if (method === "network.stop") {
      if (!page) throw new Error("sessionId required");
      const events = this.networkLogs.get(params.sessionId) || [];
      this.clearNetwork(params.sessionId);
      return { events };
    }

    // --- Discovery Tools for Unknown Sites ---
    if (method === "page.dismissAnnoyances") {
      if (!page) throw new Error("sessionId required");
      return await dismissAnnoyances(page, { forceHide: Boolean(params.forceHide) });
    }
    if (method === "page.forms") {
      if (!page) throw new Error("sessionId required");
      return await analyzeForms(page);
    }
    if (method === "page.diff") {
      if (!page) throw new Error("sessionId required");
      const before: any = params.before;
      if (!before || !before.elements) throw new Error("params.before (PageSnapshot) required for diff");
      const after = await captureSnapshot(page, { references: referencesFor(page) });
      const diff = compareSnapshots(before, after);
      return { diff, after };
    }
    if (method === "page.sniffApi") {
      if (!page) throw new Error("sessionId required");
      return await sniffApi(page, params.durationMs ? Number(params.durationMs) : 2500);
    }
    if (method === "page.waitForIdle") {
      if (!page) throw new Error("sessionId required");
      return await waitForIdle(page, params.timeoutMs ? Number(params.timeoutMs) : 10000);
    }
    if (method === "page.scroll") {
      if (!page) throw new Error("sessionId required");
      return await scrollPage(page, {
        direction: params.direction,
        overlap: params.overlap === true,
        distance: params.distance ? Number(params.distance) : undefined,
        times: params.times ? Number(params.times) : undefined,
        selector: params.selector,
        delayMs: params.delayMs ? Number(params.delayMs) : undefined,
      });
    }
    if (method === "page.waitFor") {
      if (!page) throw new Error("sessionId required");
      return await waitForElement(page, {
        css: params.css,
        text: params.text,
        timeoutMs: params.timeoutMs !== undefined ? Number(params.timeoutMs) : undefined,
        state: params.state,
      });
    }
    if (method === "page.evaluate") {
      if (!page) throw new Error("sessionId required");
      if (!this.config.allowUnsafeEval) return { ok: false, execution: "not_started", reason: "unsafe_eval_disabled",
        hint: "Raw page JavaScript can mutate the page and send network requests. Set WEBAGENT_ALLOW_UNSAFE_EVAL=1 only in a trusted environment." };
      if (!params.confirmed) return { ok: false, execution: "not_started", confirmationRequired: true, risk: "unclassified" };
      if (typeof params.expression !== "string" || !params.expression.trim() || params.expression.length > 16384)
        return { ok: false, execution: "not_started", reason: "invalid_expression" };
      return await page.evaluate(params.expression);
    }

    if (method === "site.identify") {
      if (!page) throw new Error("sessionId required");
      const identified = await identifySite(this.knowledge, page);
      if (!identified) return { known: false, url: page.url() };
      const def = identified.loaded.definition;
      const actions = Object.entries(def.actions || {});
      const knowledge = actions.length + Object.keys(def.urlTemplates || {}).length + Object.keys(def.extractors || {}).length;
      // A site folder with no actions, URL templates or extractors (an empty scaffold) gives nothing to run.
      if (!knowledge) return { known: false, scaffoldOnly: true, site: def.site, path: identified.loaded.dir, url: page.url() };
      return {
        known: true,
        site: def.site,
        state: identified.state,
        variant: identified.variant,
        path: identified.loaded.dir,
        url: page.url(),
        actions: actions.slice(0, 15).map(([id, a]: [string, any]) => ({ id, description: a.description, inputs: a.inputs ? Object.keys(a.inputs) : undefined })),
        learningPolicy,
        hint: "Run a listed action with `webctl run <id>`; see `webctl actions` for state-specific availability. Read sites/<id>/SKILL.md for notes.",
      };
    }

    if (method === "action.list") {
      if (!page) throw new Error("sessionId required");
      const identified = await identifySite(this.knowledge, page);
      if (!identified) return { known: false, actions: [] };
      const site = identified.loaded.definition;
      const state = await detectState(page, site);
      const variant = state.variant || "_unknown";
      const actions = [];
      for (const [id, action] of Object.entries(site.actions)) {
        if (action.allowedStates?.length && (!state.state || !action.allowedStates.includes(state.state))) continue;
        const variantSpec = action.variants?.[variant];
        if (action.variants && !variantSpec) continue;
        const storedLifecycle = variantSpec?.lifecycle ?? action.lifecycle;
        const revision = await actionRevision(identified.loaded, id);
        const recovery = await assetStatus(this.knowledge, site.site.id, id, revision);
        const evidence = await evidenceFor(this.knowledge, site.site.id, id, variant, revision);
        const lifecycle = evidence.successfulSessions >= 2 ? "verified" : evidence.successes >= 1 ? "candidate" : "encoded";
        actions.push({
          id,
          description: action.description,
          lifecycle,
          storedLifecycle,
          scope: action.knowledge?.scope,
          revision,
          recovery,
          preferred: lifecycle === "verified" && evidence.freshness !== "stale" && !recovery.repairNeeded,
          risk: effectiveRisk(id, action),
          evidence,
        });
      }
      return { known: true, site: site.site.id, state: state.state, variant, actions };
    }

    if (method === "site.repair") {
      if (!page) throw new Error("sessionId required");
      const { loadSite } = await import("../engine/site-loader");
      const identified = params.siteId ? { loaded: await loadSite(this.knowledge, params.siteId) } : await identifySite(this.knowledge, page);
      if (!identified) throw new Error("No registered site matches the current page; pass siteId");
      const { saveElementStrategy, saveUrlTemplate } = await import("../engine/self-repair");
      if (params.urlTemplate) return saveUrlTemplate(this.knowledge, identified.loaded, String(params.urlTemplate), String(params.template || ""), params.sessionId);
      if (!params.element) throw new Error("Pass element (with locator or ref) or urlTemplate (with template)");
      const strategy = params.locator || referencesFor(page).semanticLocator(params.ref);
      if (!strategy) return { ok: false, reason: "no_strategy", hint: "Pass a locator, or a ref from a fresh snapshot." };
      const { within, ...plain } = strategy as any;
      const check = await resolveUnique(page, plain, undefined, 3000, within, {});
      if (!("locator" in check)) return { ok: false, reason: "not_unique", detail: check, hint: "The locator must point at exactly one visible element on this page." };
      return { ok: true, ...(await saveElementStrategy(this.knowledge, identified.loaded, String(params.element), strategy, "agent", params.sessionId)) };
    }
    if (method === "site.knowledge") {
      if (!page) throw new Error("sessionId required");
      let host = "";
      try { const u = new URL(page.url()); if (/^https?:$/.test(u.protocol)) host = u.hostname; } catch {}
      if (!host) throw new Error("Open the site in this session first");
      const { loadSite } = await import("../engine/site-loader");
      const identified = params.siteId ? { loaded: await loadSite(this.knowledge, params.siteId) } : await identifySite(this.knowledge, page).catch(() => undefined);
      const trials: Record<string, any> = {};
      const { saveSiteKnowledge } = await import("../runtime/site-knowledge");
      const saved = await saveSiteKnowledge(this.knowledge, { host, siteId: identified?.loaded.definition.site.id, name: params.name,
        guide: params.guide, urlTemplates: params.urlTemplates, elements: params.elements, actions: params.actions, remove: params.remove }, async (loaded, ids) => {
        const failed: string[] = [];
        for (const id of ids) {
          const spec = params.actions?.[id] || {};
          const risk = effectiveRisk(id, loaded.definition.actions[id] as any);
          if (spec.test === false) { trials[id] = { skipped: "test: false" }; continue; }
          if (risk !== "read") { trials[id] = { skipped: `${risk}: not run without the user's approval; kept untried` }; continue; }
          const r: any = await runKnownAction(this.knowledge, page, loaded, { sessionId: params.sessionId, actionId: id, input: spec.test || {}, confirmed: false, trial: true });
          const preview = r.returned === undefined ? undefined : JSON.stringify(r.returned).slice(0, 800);
          trials[id] = { ok: r.ok, verification: r.verification?.outcome, ...(preview ? { returned: preview } : {}),
            ...(r.ok ? {} : { error: r.executionError || r.reason || r.failureClass, steps: r.steps?.filter((s: any) => !s.ok).slice(0, 2) }) };
          if (!r.ok) failed.push(id);
        }
        return failed;
      });
      const { notKept, ...out } = saved;
      return { ok: !notKept.length, ...out, kept: saved.actions, trials,
        ...(notKept.length ? { notKept, hint: "Trial failed. The previous versions and shared dependencies are unchanged. Inspect the current page before correcting the steps." } : {}),
        next: "Any later session that opens this site gets these actions and the guide in siteMemory." };
    }
    if (method === "action.run") {
      if (!page) throw new Error("sessionId required");
      const identified = params.siteId
        ? { loaded: await (await import("../engine/site-loader")).loadSite(this.knowledge, params.siteId) }
        : await identifySite(this.knowledge, page);
      if (!identified) return { ok: false, execution: "not_started", reason: "site_mismatch", fallbackRequired: true,
        fallback: { mode: "observe", sessionId: params.sessionId, hint: "Inspect this tab and continue using the current site controls." } };
      const result = await runKnownAction(this.knowledge, page, identified.loaded, {
        sessionId: params.sessionId,
        actionId: params.actionId,
        input: params.input || {},
        confirmed: Boolean(params.confirmed),
      });
      if (!("fallbackRequired" in result && result.fallbackRequired)) return result;
      const blocked = "failureClass" in result && ["auth", "blocking", "network", "timeout"].includes(result.failureClass || "");
      const uncertain = "execution" in result && ["outcome_unknown", "partial"].includes(result.execution || "");
      const write = "risk" in result && result.risk && result.risk !== "read";
      const fallback = blocked
        ? { mode: "pause", hint: "Resolve the environment first. Do not replay or rewrite the saved steps." }
        : uncertain || write || ("confirmationRequired" in result && result.confirmationRequired)
          ? { mode: "verify", hint: "Check the current state and authorization before any further action. Do not replay the sequence." }
          : { mode: "observe", hint: "Take a fresh snapshot in this same session. Continue from live controls without the failed script, then verify." };
      return { ...result, fallback: { ...fallback, sessionId: params.sessionId } };
    }

    throw new Error(`Unknown RPC method: ${method}`);
  }

  async stop(): Promise<void> {
    // The isolated Chrome is a throwaway: it goes with the daemon (a later daemon would not know it).
    await this.isolatedPool?.stopIfIdle(true).catch(() => {});
    await this.sessions?.saveNow().catch(() => {});
    this.clearNetwork();
    await this.chrome.stop();
  }
}


/** A live search may update links without navigating. Only observe. Never repeat Enter,
 * pick a result automatically, or treat a matching suggestion as proof of submission. */
async function newSearchChoices(page: Page,url:string,query:string,appeared:string[]) {
  const key=query.trim().toLowerCase();
  if (key.length<2 || key.length>80 || !appeared.some(s=>s.toLowerCase().includes(key))) return;
  const search=await page.evaluate(()=>{
    const el=document.activeElement;
    return el instanceof HTMLInputElement && ['text','search'].includes(el.type) &&
      ['','on','off'].includes(el.autocomplete) && el.getAttribute('aria-expanded')==='true' &&
      (el.matches('input[type=search],[role=searchbox],[role=combobox]') ||
        /search|검색/i.test(el.placeholder+' '+el.getAttribute('aria-label'))) &&
      !document.querySelector('input[type=password],input[autocomplete*="cc-"],input[autocomplete="one-time-code"]');
  });
  if (!search) return;
  const snap=await captureSnapshot(page,{query,limit:16,waitMs:0,references:referencesFor(page)});
  if (snap.url!==url || page.url()!==url || snap.blocked || snap.pageState?.state!=='ready' || !snap.observation?.complete) return;
  const choices=snap.elements.filter(e=>e.ref && !e.disabled && !e.nameTruncated &&
    (e.role==='button' || e.role==='link') && e.name && appeared.includes(e.name) && e.name.toLowerCase().includes(key));
  return choices.filter(e=>choices.filter(o=>o.name===e.name).length===1).slice(0,5)
    .map(e=>({ref:e.ref,role:e.role,label:e.name}));
}

async function inlineResults(page: import('playwright').Page, url: string, query: string) {
  if (!query || query.trim().length < 2 || query.length > 120 || page.url() !== url) return;
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!words?.length) return;
  const snap = await captureSnapshot(page,{query,limit:24,waitMs:0,references:referencesFor(page)});
  if (snap.url !== url || page.url() !== url || snap.blocked || snap.pageState?.state !== "ready") return;
  const links = [];
  const seen = new Set<string>();
  for (const el of snap.elements) {
    if (!el.ref || !el.href || el.href.includes('<redacted-')) continue;
    let target: URL;
    try { target = new URL(el.href,url); } catch { continue; }
    if (!/^https?:$/.test(target.protocol) || target.username || target.password || seen.has(target.href)) continue;
    const label = el.name || el.text || "";
    let path = target.pathname;
    try { path = decodeURIComponent(path); } catch { /* Keep the original path. */ }
    const text = (label+" "+path).toLowerCase();
    if (!words.every(w=>text.includes(w))) continue;
    seen.add(target.href);
    links.push({ref:el.ref,title:label.slice(0,120) || path.slice(0,120)});
    if (links.length===5) break;
  }
  if (links.length) return {partial:true,scope:"matching links on current page",links};
}

/** One RPC endpoint and request ledger, with a separate worker for each named profile.
 * The daemon also handles the installation's default single-profile runtime. */
export class BrowserDaemon extends ProfileWorker {
  private token = "";
  private requests = new RequestStore();
  private server?: http.Server;
  private sweepTimer?: NodeJS.Timeout;
  private clientTimer?: NodeJS.Timeout;
  private workers = new Map<string, ProfileWorker>();
  private tasks = new Map<string, { gate: Gate; references: number }>();
  private selection = new Gate();
  private catalog = new ProfileCatalog(this.config);
  // Keep closed-session status and optional draft acceptance scoped to the original task and profile.
  private closedDrafts = new Map<string, { owner?: string; until: number; ids: Set<string>; home: AppConfig }>();

  private async acceptClosedDraft(params: any) {
    const { sessionId, owner, accept, notes, remove } = params;
    const grant = this.closedDrafts.get(sessionId);
    if (!grant || grant.owner !== owner || grant.until <= Date.now() || !Array.isArray(accept) || !accept.length
      || notes?.length || remove?.length || accept.some(id => !grant.ids.has(id))) {
      throw refused("Expired or unavailable draft. Only offered facts from this task can be accepted after close.");
    }
    const accepted = await acceptDraft(grant.home, sessionId, accept);
    for (const id of accepted.accepted) grant.ids.delete(id);
    return { ok: true, accepted };
  }

  private allWorkers() { return [this, ...this.workers.values()]; }

  private worker(runtime: AppConfig) {
    if (runtime.runtimeDir === this.config.runtimeDir) return this;
    let worker = this.workers.get(runtime.runtimeDir);
    if (!worker) {
      worker = new ProfileWorker(this.config, runtime);
      this.workers.set(runtime.runtimeDir, worker);
    }
    return worker;
  }

  private async restoreRunning() {
    const instances = path.join(this.config.runtimeDir, "instances");
    const dirs = await fs.readdir(instances).catch(() => [] as string[]);
    const roots = [this.config.runtimeDir, ...dirs.filter(d => /^[a-f0-9]{20}$/.test(d)).map(d => path.join(instances, d))];
    await Promise.all(roots.map(async runtimeDir => {
      const state: ChromeRuntimeState | undefined = await fs.readFile(path.join(runtimeDir, "chrome-state.json"), "utf8")
        .then(JSON.parse).catch(() => undefined);
      if (!state || !await liveChromePort(state.userDataDir, this.config.cdpPort ? [state.cdpPort] : [])) return;
      const runtime = runtimeDir === this.config.runtimeDir ? this.config : { ...this.config, runtimeDir,
        chromeUserDataDir: state.userDataDir, chromeProfileDirectory: state.profileDirectory,
        chromeProfileName: state.displayName, headless: state.headless, cdpPort: undefined, forceProfileTakeover: false };
      await this.worker(runtime).syncContext();
    }));
  }

  private async route(method: string, params: any): Promise<any> {
    const { owner, profile } = params;
    if (owner !== undefined && (typeof owner !== "string" || !owner.trim() || owner.length > 200)) throw refused("Invalid task owner.");
    if (profile !== undefined && (typeof profile !== "string" || !profile.trim())) throw refused("Missing profile name.");
    if (method === "session.wait") {
      const worker = this.allWorkers().find(w => w.queue.has(owner, params.ticket));
      if (!worker) throw refused("Unknown, expired or foreign queue ticket.");
      // Never hold a Chrome or owner gate during a long poll. The release must be able to run.
      return worker.queue.wait(owner, params.ticket, request =>
        this.route("session.open", { ...request, resumeTicket: params.ticket }));
    }
    if (method === "browser.use") return this.selection.exclusive(() => this.routeReady(method, params));
    if (method !== "session.open" && method !== "session.closeAll") return this.routeReady(method, params);

    // A finish received during first-time profile import must wait for that task's pending opens.
    const key = owner || "";
    const entry = this.tasks.get(key) || { gate: new Gate(), references: 0 };
    this.tasks.set(key, entry);
    entry.references++;
    try {
      if (method === "session.closeAll") return await entry.gate.exclusive(() => this.routeReady(method, params));
      return await entry.gate.shared(() => this.selection.shared(() => this.routeReady(method, params)));
    } finally {
      if (--entry.references === 0) this.tasks.delete(key);
    }
  }

  private async routeReady(method: string, params: any): Promise<any> {
    const { owner, sessionId, profile } = params;
    if (method === "health") return { status: "ok", pid: process.pid, profiles: true, taskQueue: true, scopedReads: true, selectDates: true, fillTravel: true, attachFiles: true, memoryV2: true, privateLearning: true, sharedLearning: true };
    if (method === "browser.profiles") {
      const preference = await this.catalog.preference();
      const { managed, personal } = await this.catalog.list(preference);
      return { profiles: [...managed.map(p => ({ ...p, managed: true })), ...personal.map(p => ({ ...p, managed: false }))],
        preference, active: this.allWorkers().map(w => w.chrome.getState()).filter(Boolean) };
    }
    if (method === "browser.status" || method === "session.list") {
      const statuses = await Promise.all(this.allWorkers().map(async w => {
        const chrome = w.chrome.getState();
        const sessions = (await w.sessions?.list(id => !!w.sessions?.owns(id, owner)) || [])
          .map(r => ({ ...r, profile: chrome?.displayName }));
        return { chrome, sessions, isolated: w.isolatedPool?.status() || { running: false }, activity: w.gate.busy };
      }));
      const sessions = statuses.flatMap(s => s.sessions);
      if (method === "session.list") return sessions;
      const waiting = this.allWorkers().flatMap(w => w.queue.status(owner));
      const active = statuses.filter(s => s.chrome || s.sessions.length);
      return { status: "ok", ...(active.length === 1 ? active[0] : statuses[0]), sessions, instances: active, waiting };
    }
    if (method === "session.closeAll") {
      const cancelled = this.allWorkers().reduce((n, w) => n + w.queue.cancel(owner), 0);
      const results = await Promise.all(this.allWorkers().filter(w => w.sessions?.ids(owner).length).map(w => w.closeOwned(owner)));
      const closed = results.flat();
      return { closed, count: closed.length, cancelled };
    }
    if (method === "browser.use") {
      if (this.allWorkers().some(w => w.sessions?.idleList().length || w.queue.owners().length)) throw refused("Profiles are active. Use session open --profile NAME instead.");
      const preference = params.reset ? {} : {
        profileName: params.profile, mode: params.mode as ProfileMode,
        userDataDir: params.userDataDir, profileDirectory: params.profileDirectory,
      };
      if (params.profile && !params.userDataDir && !params.mode) {
        const selected = await this.catalog.resolve(await this.catalog.preference(), params.profile);
        if (selected !== this.config) {
          preference.profileName = selected.chromeProfileName;
          preference.userDataDir = (await this.catalog.preference()).userDataDir;
          preference.profileDirectory = selected.chromeProfileDirectory;
        }
      }
      if (!preference.profileName || preference.userDataDir || params.mode) await resolveChromeProfile(this.config, { preference });
      const saved = await this.chrome.writePreference(preference);
      return { status: "configured", preference: saved };
    }
    if (sessionId) {
      const worker = this.allWorkers().find(w => w.sessions?.has(sessionId));
      if (!worker && method === "memory.save") return serial("draft:" + sessionId, () => this.acceptClosedDraft(params));
      if (!worker && ["learning.status", "learning.finish"].includes(method)) {
        const closed = this.closedDrafts.get(sessionId);
        if (!closed || closed.owner !== owner || closed.until <= Date.now()) throw refused("Expired or unavailable session.");
        if (method === "learning.status") return learningStatus(closed.home, sessionId);
        return finishLearning(closed.home, sessionId, params.input || { taskStatus: params.taskStatus, decision: params.decision, reason: params.reason });
      }
      if (!worker) throw refused(`Unknown session: ${sessionId}. Open a new session with session_open. Do not restart the browser.`);
      if (!worker.sessions!.owns(sessionId, owner)) throw refused("This session belongs to another task.");
      if (profile !== undefined) throw refused("Use a session ID or a profile name, not both.");
      const home = method === "session.close" ? worker.knowledge : undefined;
      const result = await worker.runCommand(method, params);
      if (home && method === "session.close") {
        const now = Date.now();
        for (const [id, grant] of this.closedDrafts) {
          if (grant.until <= now || this.closedDrafts.size >= 128) this.closedDrafts.delete(id);
        }
        this.closedDrafts.set(sessionId, { owner, home, until: now + 10 * 60_000, ids: new Set(result?.siteMemory?.draft?.map((f: any) => f.id) || []) });
      }
      return result;
    }
    if (method === "session.open" || profile !== undefined) {
      const runtime = await this.catalog.resolve(await this.catalog.preference(), profile);
      const worker = this.worker(runtime);
      if (params.resumeTicket && !worker.queue.has(owner, params.resumeTicket)) {
        throw refused("The requested profile changed or the ticket is no longer valid.");
      }
      if (runtime !== this.config && worker.runtime.chromeProfileName !== runtime.chromeProfileName) {
        worker.runtime.chromeProfileName = runtime.chromeProfileName;
        const state = worker.chrome.getState();
        if (state) state.displayName = runtime.chromeProfileName!;
      }
      if (method === "session.open" && owner) {
        return serial(`open:${runtime.runtimeDir}:${owner}`, async () => {
          const existing = !params.additional && worker.sessions?.primary(owner, !!params.isolated);
          if (!existing) return worker.runCommand(method, params);
          if (params.resumeTicket) worker.queue.cancel(owner);
          const result = params.url ? await worker.runCommand("page.goto", { ...params, sessionId: existing }) : {};
          const page = worker.sessions!.get(existing);
          return { ...result, id: existing, reused: true, url: page.url(), title: await page.title().catch(() => ""),
            profile: worker.chrome.getState()?.displayName };
        });
      }
      return worker.runCommand(method, params);
    }
    const live = this.allWorkers().filter(w => w.sessions?.ids(owner).length);
    if (live.length > 1) throw refused("Specify --session or --profile to select a browser.");
    return (live[0] || this).runCommand(method, params);
  }

  async start(): Promise<void> {
    await ensureRuntime(this.config);
    this.token = await ensureToken(this.config);
    if (this.chrome.connected()) await this.syncContext();
    else await this.restoreRunning();
    if (!this.isolatedLauncher) await cleanupIsolatedLeftovers(this.config).catch(() => {});
    // Coalesce maintenance per profile while a long action or a shutdown holds its gate.
    const sweeping = new Set<ProfileWorker>();
    const maintain = () => Promise.all(this.allWorkers().map(async w => {
      if (sweeping.has(w)) return;
      sweeping.add(w);
      try {
        await w.gate.exclusive(async () => {
          await w.sweepTabs();
          await w.releaseIdle();
        });
      } finally { sweeping.delete(w); }
    }));
    await maintain();
    this.sweepTimer = setInterval(() => { void maintain().catch(error => console.warn("Tab maintenance:", error.message)); }, 60_000);
    this.sweepTimer.unref?.();
    // No work is queued on healthy profiles. Reap under the same gate as an explicit finish.
    let checking = false;
    this.clientTimer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try { await Promise.all(this.allWorkers().map(w => w.reapDisconnected())); }
      catch (error: any) { console.warn("Client cleanup:", error.message); }
      finally { checking = false; }
    }, 5000);
    this.clientTimer.unref();

    this.server = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        if (req.headers["x-browserd-token"] !== this.token) return json(res, 401, { error: "unauthorized" });
        return json(res, 200, { status: "ok", pid: process.pid, taskQueue: true, chrome: this.chrome.getState() });
      }
      if (req.method !== "POST" || req.url !== "/rpc") return json(res, 404, { error: "not_found" });
      if (req.headers.authorization !== `Bearer ${this.token}`) return json(res, 401, { error: "unauthorized" });
      try {
        const { method, params = {}, requestId = crypto.randomUUID() } = await readJson(req);
        const started = Date.now();
        const result = method === "request.status"
          ? { queriedRequestId: params.requestId, ...this.requests.status(params.requestId) }
          : await this.requests.run(requestId, method, params, () => this.route(method, params));
        // How long each command took, so slow steps are visible to the agent and in transcripts.
        if (result && typeof result === "object" && !Array.isArray(result)) (result as any).durationMs = Date.now() - started;
        const full = params.verbose || params.observe || ["page.snapshot", "page.evaluate", "page.forms", "page.list", "page.table", "page.data", "page.script", "network.stop", "page.sniffApi", "learning.notes"].includes(method);
        json(res, 200, { ok: true, result: full ? result : compactResult(result) });
      } catch (error: any) {
        json(res, 200, { ok: false, execution: error.execution === "not_started" ? "not_started" : "outcome_unknown", error: error?.message || String(error), stack: process.env.WEBAGENT_DEBUG ? error?.stack : undefined });
      }
    });

    await new Promise<void>((resolve) => this.server!.listen(this.config.port, this.config.host, resolve));
  }

  override async stop(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.clientTimer) clearInterval(this.clientTimer);
    if (this.server) await new Promise<void>(resolve => this.server!.close(() => resolve()));
    await Promise.all([...this.workers.values()].map(worker => worker.stop()));
    await super.stop();
  }
}
