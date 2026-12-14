import { checkKnowledge } from "./knowledge-safety";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import type { AppConfig } from "../config";

const DAY = 86_400_000;
const locks = new Map<string, Promise<unknown>>();
export async function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  locks.set(key, next);
  try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
}
export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await fs.readFile(file, "utf8")); }
  catch (e: any) { if (e.code === "ENOENT") return fallback; throw e; }
}
export async function writeJson(file: string, value: unknown): Promise<void> {
  return writeTextAtomic(file, JSON.stringify(value, null, 2) + "\n");
}
export async function writeTextAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, text, { mode: 0o600 });
    await fs.rename(tmp, file);
  } finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
}
export function safeSession(sessionId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(sessionId)) throw new Error("Invalid session id");
  return sessionId;
}
interface Visit { sessionId: string; host: string; key: string; at: number }
interface TaskBudget { at: number; asset?: string; repair?: boolean; notes: number; noteChars: number }
interface PolicyStore { visits: Visit[]; tasks: Record<string, TaskBudget>; overviews: Record<string, number> }
const empty = (): PolicyStore => ({ visits: [], tasks: {}, overviews: {} });
const storePath = (c: AppConfig) => path.join(c.sharedKnowledgeDir ?? c.runtimeDir, "learning", "policy.json");
async function update<T>(c: AppConfig, fn: (s: PolicyStore) => T, now = Date.now()): Promise<T> {
  return serial(storePath(c), async () => {
    const s = await readJson(storePath(c), empty());
    const before = JSON.stringify(s);
    s.visits = s.visits.filter(v => v.at >= now - 30 * DAY);
    for (const [id, task] of Object.entries(s.tasks)) if (task.at < now - 30 * DAY) delete s.tasks[id];
    const result = fn(s); if (JSON.stringify(s) !== before) await writeJson(storePath(c), s); return result;
  });
}
export async function recordVisit(c: AppConfig, sessionId: string, host: string, key: string, now = Date.now()) {
  safeSession(sessionId);
  return update(c, s => {
    // A host can acquire a registered site id after encoding; migrate existing visits.
    for (const v of s.visits) if (v.host === host && key.startsWith("site:")) v.key = key;
    if (key.startsWith("site:") && s.overviews[`host:${host}`]) {
      s.overviews[key] = Math.max(s.overviews[key] || 0, s.overviews[`host:${host}`]);
      delete s.overviews[`host:${host}`];
    }
    if (!s.visits.some(v => v.sessionId === sessionId && v.key === key)) s.visits.push({ sessionId, host, key, at: now });
    return { key, visits: new Set(s.visits.filter(v => v.key === key).map(v => v.sessionId)).size };
  }, now);
}
export async function sitePolicy(c: AppConfig, key: string, now = Date.now()) {
  const s = await readJson(storePath(c), empty());
  const visits = new Set(s.visits.filter(v => v.key === key && v.at >= now - 30 * DAY && v.at <= now).map(v => v.sessionId)).size;
  const lastOverviewAt = s.overviews[key];
  return { key, visits, actionEligible: visits >= 2, overviewEligible: visits >= 7,
    overviewRefreshAllowed: !lastOverviewAt || now - lastOverviewAt >= 7 * DAY, lastOverviewAt };
}
export async function sessionPolicies(c: AppConfig, sessionId: string) {
  safeSession(sessionId);
  const s = await readJson(storePath(c), empty());
  const visits = s.visits.filter(v => v.sessionId === sessionId && v.at >= Date.now() - 30 * DAY).sort((a, b) => b.at - a.at);
  const keys = [...new Set(visits.map(v => v.key))];
  return Promise.all(keys.map(async key => ({ ...(await sitePolicy(c, key)), hosts: [...new Set(visits.filter(v => v.key === key).map(v => v.host))] })));
}
export async function claimAsset(c: AppConfig, sessionId: string, key: string, kind: "action" | "overview", options: { requested?: boolean; repair?: boolean } = {}) {
  safeSession(sessionId);
  return update(c, s => {
    const task = s.tasks[sessionId] ||= { at: Date.now(), notes: 0, noteChars: 0 };
    if (!options.requested && (options.repair ? task.repair : task.asset)) throw new Error("Asset budget exhausted: finish the user task; retain observations only");
    const visits = new Set(s.visits.filter(v => v.key === key).map(v => v.sessionId)).size;
    if (!options.requested && !options.repair) {
      if (visits < (kind === "action" ? 2 : 7)) throw new Error(`Not eligible: ${kind} requires ${kind === "action" ? 2 : 7} independent tasks within 30 days`);
      if (kind === "overview" && s.overviews[key] && Date.now() - s.overviews[key] < 7 * DAY) throw new Error("Overview cooldown: at most one automatic update per 7 days");
    }
    if (options.repair) task.repair = true;
    else task.asset = kind;
    return { claimed: true, kind, repair: Boolean(options.repair) };
  });
}
export async function markOverviewUpdated(c: AppConfig, key: string) {
  await update(c, s => { s.overviews[key] = Date.now(); });
}

export type NoteScope = "shared" | "profile";
const NoteSchema = z.object({
  capability: z.string().trim().min(1).max(100), conditions: z.string().trim().max(200),
  text: z.string().trim().min(1).max(600), scope: z.enum(["shared", "profile"]).optional(),
});
export interface SiteNote {
  scope?: NoteScope; source?: string; capability: string; conditions: string; text: string; key: string; updatedAt: number;
}
export function noteIsCurrent(note: SiteNote, now = Date.now()) {
  return note.source !== "auto" || now - note.updatedAt <= (note.capability === "blocked" ? DAY : 30 * DAY);
}

export function notesPath(c: AppConfig, scope: NoteScope = "shared") {
  const root = scope === "profile" ? c.runtimeDir : c.sharedKnowledgeDir ?? c.runtimeDir;
  return path.join(root, "learning", "notes.json");
}

export function splitNotes<T extends { capability:string; scope?: NoteScope }>(c: AppConfig, notes: T[]) {
  const groups = new Map<string, T[]>();
  for (const note of notes) {
    if (note.scope !== undefined && !["shared", "profile"].includes(note.scope)) throw new Error("Invalid note scope");
    const file = notesPath(c, note.capability === "blocked" ? "profile" : note.scope);
    if (!groups.has(file)) groups.set(file, []);
    groups.get(file)!.push(note);
  }
  return groups;
}

/** A profile-specific exception hides the general rule only for the same site, capability and conditions. */
export async function visibleNotes(c: AppConfig) {
  const shared = await readJson<SiteNote[]>(notesPath(c), []);
  if (!c.sharedKnowledgeDir) return shared.filter(n => noteIsCurrent(n));
  const local = (await readJson<SiteNote[]>(notesPath(c, "profile"), [])).filter(n => noteIsCurrent(n));
  const id = (note: SiteNote) => JSON.stringify([note.key, note.capability, note.conditions]);
  const overrides = new Set(local.map(id));
  return [
    ...local.map(n => ({ ...n, scope: "profile" as const })),
    ...shared.filter(n => noteIsCurrent(n) && !overrides.has(id(n))).map(n => ({ ...n, scope: "shared" as const })),
  ];
}

export async function saveNotes(c: AppConfig, sessionId: string, key: string, input: unknown) {
  const notes = z.array(NoteSchema).max(3).parse(input);
  checkKnowledge(c, notes);
  const chars = notes.reduce((n, v) => n + v.text.length + v.conditions.length + v.capability.length, 0);
  if (chars > 600) throw new Error("Notes exceed 600 characters per task");
  await update(c, s => {
    const task = s.tasks[safeSession(sessionId)] ||= { at: Date.now(), notes: 0, noteChars: 0 };
    if (task.notes + notes.length > 3 || task.noteChars + chars > 600) throw new Error("Task note budget exhausted");
    task.notes += notes.length; task.noteChars += chars;
  });
  for (const [file, group] of splitNotes(c, notes)) {
    await serial(file, async () => {
      const saved = await readJson<SiteNote[]>(file, []);
      for (const note of group) {
        const i = saved.findIndex(v => v.key === key && v.capability === note.capability && v.conditions === note.conditions);
        const value = { ...note, key, updatedAt: Date.now() };
        if (i < 0) saved.push(value); else saved[i] = value;
      }
      await writeJson(file, saved);
    });
  }
  return { saved: notes.length };
}

export async function readNotes(c: AppConfig, key: string, capability?: string) {
  return (await visibleNotes(c)).filter(v => v.key === key && (!capability || v.capability === capability));
}

export async function migrateNotes(c: AppConfig, host: string, siteId: string) {
  for (const file of new Set([notesPath(c), notesPath(c, "profile")])) {
    await serial(file, async () => {
      const saved = await readJson<SiteNote[]>(file, []);
      let changed = false;
      for (const note of saved) if (note.key === `host:${host}`) { note.key = `site:${siteId}`; changed = true; }
      if (changed) await writeJson(file, saved);
    });
  }
}
const DecisionSchema = z.object({
  taskStatus: z.enum(["succeeded", "failed", "partial", "unknown"]),
  decision: z.enum(["saved", "merged", "skipped", "observed_only"]),
  reason: z.string().trim().min(1).max(300),
  additionalDurationMs: z.number().nonnegative().optional(),
}).strict();
export async function finishLearning(c: AppConfig, sessionId: string, input: unknown) {
  const decision = { ...DecisionSchema.parse(input), at: Date.now() };
  await writeJson(path.join(c.runtimeDir, "observations", `decision-${safeSession(sessionId)}.json`), decision);
  await recordLearningMetric(c, { sessionId, kind: "decision", taskStatus: decision.taskStatus, decision: decision.decision, additionalDurationMs: decision.additionalDurationMs });
  return decision;
}
export async function recordLearningMetric(c: AppConfig, event: Record<string, unknown>) {
  const file = path.join(c.runtimeDir, "learning", "events.jsonl");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify({ at: Date.now(), ...event }) + "\n", { mode: 0o600 }).catch(() => {});
}
export async function readDecision(c: AppConfig, sessionId: string) {
  return readJson<any>(path.join(c.runtimeDir, "observations", `decision-${safeSession(sessionId)}.json`), null);
}
export async function pruneObservations(c: AppConfig, now = Date.now()) {
  const dir = path.join(c.runtimeDir, "observations");
  await serial(dir, async () => {
    const files = await fs.readdir(dir).catch(() => [] as string[]);
    const entries = [];
    for (const name of files) {
      if (!/^(learning|decision|memory)-[\w-]+\.json$/.test(name)) continue;
      const file = path.join(dir, name); const stat = await fs.stat(file).catch(() => null);
      if (stat?.isFile()) entries.push({ file, ...stat });
    }
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let bytes = 0;
    for (const e of entries) {
      if (e.mtimeMs < now - 30 * DAY || bytes + e.size > 10 * 1024 * 1024) await fs.unlink(e.file).catch(() => {});
      else bytes += e.size;
    }
  });
}
