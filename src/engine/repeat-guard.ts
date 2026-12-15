import { createHash } from "node:crypto";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const inputs = new Set(["page.resolveFields","page.click","page.fill","page.press","page.select","action.run","batch.run","page.selectDates","page.fillTravel","page.attachFiles"]);
const reads = new Set(["page.snapshot","page.forms","page.list","page.table","page.extract","page.goto"]);

/** Per-tab short-lived evidence only. A fresh observation or a different target releases the guard. */
export class RepeatGuard {
  private failed?: { key: string; count: number; at: number; uncertain: boolean };
  private read?: { key: string; count: number; at: number };

  before(method: string, p: any, url: string) {
    if (!inputs.has(method) || !this.failed) return;
    const f = this.failed;
    if (f.key !== hash([method, p, url]) || Date.now() - f.at > 30_000 || (!f.uncertain && f.count < 2)) return;
    return { ok:false, execution:"not_started", reason:"repeat_without_progress", observationRequired:true,
      previousOutcomeUncertain:f.uncertain,
      hint:f.uncertain ? "Verify the previous effect before any new action. Do not replay a possible write."
        : "Repeated input made no progress. Inspect this tab, check for a dialog or frame, and choose a newly observed control." };
  }

  after(method: string, p: any, url: string, r: any) {
    const now = Date.now();
    if (inputs.has(method)) {
      this.read = undefined;
      const uncertain = ["partial","outcome_unknown"].includes(r.execution)
        || (method === "action.run" && r.risk && r.risk !== "read" && !r.ok && r.execution === "completed");
      const stalled = r.ok === false && r.execution === "not_started" && !r.confirmationRequired
        || method === "page.click" && r.effect?.observed === false;
      if (!uncertain && !stalled) { this.failed = undefined; return; }
      const key = hash([method,p,url]);
      const count = this.failed?.key === key && now - this.failed.at <= 30_000 ? this.failed.count + 1 : 1;
      this.failed = {key, count, at:now, uncertain:Boolean(uncertain)};
      if (count >= 2 || uncertain) r.observationRequired = true;
      return;
    }
    if (!reads.has(method)) return;
    if (r.ok !== false && !r.blocked) this.failed = undefined;
    const s = r.snapshot;
    const content = s ? [s.url,s.title,s.headings,s.open,s.textHits,s.pageState?.state,
      p.mcpView ? s.elements : s.elements?.map(({ref, ...el}: any) => el)]
      : [r.status,r.value,r.values,r.rows,r.items,r.forms,r.found,r.reason,r.table,r.tsv,r.matchedRows,r.nextOffset];
    const key = hash([method,p,url,content]);
    const count = this.read?.key === key && now - this.read.at <= 30_000 ? this.read.count + 1 : 1;
    this.read = {key,count,at:now};
    if (count < 2) return;
    r.repetition = {count, hint:method === "page.goto" ? "The same URL was requested repeatedly. Check the current page before reloading."
      : "The same read returned unchanged content. Use a targeted query, wait_for a specific change or use list_items/read_table."};
    // MCP has a per-client, reversible delta and an explicit full read. Do not
    // truncate the source observation before it reaches that layer.
    if (method === "page.snapshot" && !p.mcpView && count >= 3 && !p.query && !p.limit && !p.save && s?.elements?.length > 24) {
      r.repetition.totalControls = s.elements.length;
      s.elements = s.elements.slice(0,24);
      s.truncated = true;
      r.repetition.hint += " Showing 24 controls. Supply a query or explicit limit for more.";
    }
  }
}
