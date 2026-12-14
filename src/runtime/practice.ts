import path from "node:path";
import { createHash } from "node:crypto";
import type { AppConfig } from "../config";
import { serial, readJson, writeJson } from "./learning-policy";
import { baseDomain } from "./site-memory";
import type { PageSnapshot } from "./snapshot";

const DAY = 86_400_000;
const digest = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const file = (c: AppConfig) => path.join(c.sharedKnowledgeDir ?? c.runtimeDir, "learning", "practice.json");
const siteKey = (host: string) => digest(host.toLowerCase().replace(/^www\./, ""));
const domainKey = (host: string) => digest(baseDomain(host));
const methods = {
  "page.selectDates": "select_dates", "page.fillTravel": "fill_travel",
  "page.attachFiles": "attach_files", "page.table": "read_table", "page.list": "list_items",
} as const;
type Tool = typeof methods[keyof typeof methods];
type Step = "search" | "submit_search" | "sort" | "filter" | "next" | "read" | Tool;
type Counts = { calls: number; ms: number; savedRuns: number; savedOK: number; savedMs: number;
  fallbacks: number; suspendedSkips: number; repairs: number; failures: number; prevented: number; repeatedReads: number };
type Sample = {
  at: number; site: string; domain: string; session: string; counts: Counts;
  patterns: string[]; tools: Tool[];
};
function counters(): Counts {
  return { calls:0, ms:0, savedRuns:0, savedOK:0, savedMs:0, fallbacks:0, suspendedSkips:0,
    repairs:0, failures:0, prevented:0, repeatedReads:0 };
}
function sample(host: string, id: string): Sample {
  return { at:Date.now(), site:siteKey(host), domain:domainKey(host), session:digest(id),
    counts:counters(), patterns:[], tools:[] };
}

function successfulTool(method: string, r: any): Tool | undefined {
  const tool = methods[method as keyof typeof methods];
  if (!tool || r.ok === false || r.found === false) return;
  if (tool === "read_table") return r.rows?.length ? tool : undefined;
  if (tool === "list_items") return r.items?.length ? tool : undefined;
  if (tool === "attach_files") return r.ok && r.outcome === "FILES_SELECTED" ? tool : undefined;
  return r.ok && r.outcome === "APPLIED" ? tool : undefined;
}

// Persist only this closed vocabulary. Never serialize the locator, raw text, input, URL or file metadata.
function operation(method: string, p: any, r: any, previous?: Step): Step | undefined {
  const tool = successfulTool(method, r);
  if (tool) return tool;
  if (method === "page.extract" && p.read !== "value"
    && (r.values?.some((v: unknown) => v != null && v !== "") || (r.value != null && r.value !== ""))) return "read";
  if (!r.ok || r.risk && r.risk !== "read" || r.effect?.observed === false) return;
  const l = p.locator || {};
  const label = [l.name, l.label, l.placeholder, l.text, l.role].join(" ");
  if (method === "page.fill" && /search|검색|찾기|検索/i.test(label)) return "search";
  if (method === "page.press" && p.key === "Enter" && previous === "search") return "submit_search";
  if (method !== "page.click" && method !== "page.select") return;
  if (/sort|lowest|highest|정렬|낮은가격|높은가격|並び替え/i.test(label)) return "sort";
  if (/filter|필터|絞り込/i.test(label)) return "filter";
  if (/next page|다음 페이지|次のページ/i.test(label)) return "next";
  if (previous === "search" && /search|검색|찾기|検索/i.test(label)) return "submit_search";
}

const draft: Record<Step, object> = {
  search:{op:"fill", target:"search field", value:"{query}"},
  submit_search:{op:"activate", target:"observed search submission"},
  filter:{op:"choose", target:"filter", value:"{filter}"},
  sort:{op:"choose", target:"sort", value:"{order}"},
  next:{op:"click", target:"next page"},
  read:{op:"extract", target:"result", verify:"requested fields"},
  list_items:{tool:"list_items", verify:"expected items"},
  read_table:{tool:"read_table", verify:"requested columns"},
  select_dates:{tool:"select_dates", start:"{start}", end:"{end}"},
  fill_travel:{tool:"fill_travel", steps:"{fields}"},
  attach_files:{tool:"attach_files", approvalRequired:true},
};

function proposals(samples: Sample[]) {
  const evidence = new Map<string, Set<string>>();
  for (const s of samples) for (const signature of s.patterns) {
    const sessions = evidence.get(signature) || new Set();
    sessions.add(s.session);
    evidence.set(signature, sessions);
  }
  return [...evidence].filter(([, ids]) => ids.size >= 3)
    .sort((a,b) => b[1].size - a[1].size || b[0].length - a[0].length).slice(0, 3)
    .map(([signature, ids]) => ({
      sessions:ids.size, executable:false,
      steps:signature.split(" ").map(key => draft[key as Step]),
      hint:"Observed sequence only. Check the live targets and result, bind placeholders, then save a verified read procedure with site_knowledge_save. Never replay a write.",
    }));
}

async function recent(c: AppConfig) {
  const rows = await readJson<Sample[]>(file(c), []);
  return rows.filter(s => s.at > Date.now() - 30 * DAY).slice(-600);
}

export async function patternsFor(c: AppConfig, host: string) {
  if (c.learningDisabled) return [];
  return proposals((await recent(c)).filter(s => s.site === siteKey(host)));
}

/** Only suggest tools for controls visible now. Evidence crosses domains as counts, never as locators. */
export async function transferHints(c: AppConfig, host: string, snapshot: PageSnapshot) {
  if (c.learningDisabled || snapshot.pageState?.blocked) return [];
  const cues = new Set<Tool>();
  for (const el of snapshot.elements || []) {
    if (el.disabled) continue;
    const name = [el.name, el.label, el.placeholder, el.hint].join(" ");
    if (/check[- ]?in|check[- ]?out|calendar|departure date|arrival date|체크인|체크아웃|날짜|출발일|달력|日付|出発日/i.test(name)) cues.add("select_dates");
    if (/guests?|passengers?|adults?|destination|occupancy|투숙객|여행객|승객|성인|목적지|宿泊人数|大人/i.test(name)) cues.add("fill_travel");
    if (/upload|attach file|choose files?|파일 (첨부|선택)|업로드|ファイルを選択/i.test(name)) cues.add("attach_files");
    if (el.tag === "table" || el.role === "grid" || el.role === "table") cues.add("read_table");
  }
  if ((snapshot.elements || []).filter(el => el.role === "link" && el.context).length >= 3) cues.add("list_items");
  if (!cues.size) return [];
  const others = (await recent(c)).filter(s => s.domain !== domainKey(host));
  return [...cues].flatMap(tool => {
    const domains = new Set(others.filter(s => s.tools.includes(tool)).map(s => s.domain)).size;
    return domains ? [{ tool, domains, hint: tool === "attach_files"
      ? "Inspect file_inputs and confirm authorization and files first. Selection may upload immediately."
      : "Similar controls worked elsewhere. Inspect this page's fields and verify the result." }] : [];
  });
}

export class Practice {
  private readonly samples = new Map<string, Sample>();
  private active?: Sample;
  private steps: Step[] = [];
  constructor(private readonly id: string) {}

  record(host: string, method: string, params: any, result: any, ms: number) {
    if (!host || (!method.startsWith("page.") && !["action.run","batch.run"].includes(method))) return;
    const key = siteKey(host);
    if (this.active?.site !== key) {
      this.steps = [];
      if (!this.samples.has(key) && this.samples.size >= 32) return;
      this.active = this.samples.get(key) || sample(host, this.id);
      this.samples.set(key, this.active);
    }
    const row = this.active;
    const counts = row.counts;
    if (result.reason === "repeat_without_progress") { counts.prevented++; this.steps = []; return; }
    if (result.repetition) counts.repeatedReads++;
    counts.calls++;
    counts.ms += ms;
    if (method === "action.run" && !result.confirmationRequired) {
      if (result.reason === "suspended_revision") counts.suspendedSkips++;
      else if (result.execution && result.applicable !== false && result.stage !== "preflight") {
        counts.savedRuns++;
        counts.savedMs += ms;
        if (result.ok) counts.savedOK++;
        if (result.repaired?.some((r: any) => r.repaired)) counts.repairs++;
      }
      if (result.fallbackRequired) counts.fallbacks++;
    }
    if (result.ok === false && !result.confirmationRequired && result.reason !== "suspended_revision") counts.failures++;
    if (result.ok === false || result.blocked || result.effect?.blocked || result.confirmationRequired ||
        result.pageState?.blocked || result.snapshot?.pageState?.blocked || params.frame !== undefined ||
        ["action.run","batch.run","page.goto","page.evaluate","page.script","page.attachFiles"].includes(method)) {
      this.steps = [];
      if (successfulTool(method,result) === "attach_files" && !row.tools.includes("attach_files")) row.tools.push("attach_files");
      return;
    }
    const tool = successfulTool(method,result);
    if (tool && !row.tools.includes(tool)) row.tools.push(tool);
    if (["page.snapshot","page.forms","page.waitFor","page.scroll","page.hover"].includes(method)) return;
    const step = operation(method,params,result,this.steps.at(-1));
    if (step) this.steps.push(step);
    else if (method !== "page.verify") { this.steps = []; return; }
    if (this.steps.length > 6) this.steps.shift();
    if ((method === "page.verify" && result.ok) || (step && ["read","list_items","read_table"].includes(step))) {
      const signature = this.steps.join(" ");
      if (this.steps.length >= 2 && new Set(this.steps).size > 1 && row.patterns.length < 8 && !row.patterns.includes(signature))
        row.patterns.push(signature);
      this.steps = [];
    }
  }

  async finish(c: AppConfig) {
    if (c.learningDisabled || !this.samples.size) return;
    return serial(file(c), async () => {
      const rows = await recent(c);
      const added = [...this.samples.values()];
      const retained = rows.filter(r => !added.some(a => a.session === r.session && a.site === r.site));
      const all = [...retained, ...added].slice(-600);
      await writeJson(file(c), all);
      const found = added.length === 1 && added[0].patterns.length
        ? proposals(all.filter(s => s.site === added[0].site)).filter(p => p.sessions === 3)
        : [];
      return found.length ? { suggestions:found.slice(0,3), hint:"Review on the next authorized visit. Do not reopen this tab." } : undefined;
    });
  }
}

export async function learningReport(c: AppConfig, host: string) {
  const rows = (await recent(c)).filter(s => s.site === siteKey(host));
  const totals = counters();
  for (const s of rows) for (const name of Object.keys(totals) as (keyof Counts)[]) totals[name] += s.counts[name];
  const mean = (sum: number, count: number) => count ? Math.round(sum / count * 10) / 10 : null;
  return { windowDays:30, maxSamples:600, scope:"shared", completedSessions:rows.length, ...totals,
    successPercent:mean(totals.savedOK * 100, totals.savedRuns),
    meanCallsPerSession:mean(totals.calls,rows.length), meanCommandMs:mean(totals.ms,totals.calls),
    meanSavedRunMs:mean(totals.savedMs,totals.savedRuns), suggestions:proposals(rows) };
}
