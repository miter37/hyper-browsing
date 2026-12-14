import { checkKnowledge } from "./knowledge-safety";
import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import type { AppConfig } from "../config";
import { SiteSchema, LocatorStrategySchema } from "../schema/site";
import { initSite } from "../site-scaffold";
import { buildRegistry } from "../registry/build";
import { loadSite, type LoadedSite } from "../engine/site-loader";
import { serial, writeTextAtomic } from "./learning-policy";
import { hostMatches } from "../utils/glob";
import { siteAlias } from "./site-memory";

/**
 * Site knowledge an agent writes on purpose: a guide (SKILL.md sections) and saved actions (site.yaml), for a
 * registered site or a new one. Steps may name a URL or a locator inline; they are turned into the site's URL
 * templates and elements here, so the agent writes what it did and the definition stays in the usual shape.
 */

export type AgentStep =
  | { op: "goto"; url?: string; urlTemplate?: string }
  | { op: "click" | "fill" | "select" | "press"; element?: string; locator?: Record<string, unknown>; value?: string; key?: string }
  | { op: "wait_for"; condition: unknown; timeoutMs?: number }
  | { op: "script"; source: string };

export interface AgentAction {
  description: string;
  risk?: "read" | "local_write" | "external_write" | "irreversible";
  steps: AgentStep[];
  verify?: unknown[];
  /** Input for the trial run before saving (read actions). false: save without a trial. */
  test?: Record<string, unknown> | false;
}

export interface KnowledgeInput {
  host: string;
  siteId?: string;
  name?: string;
  guide?: string;
  urlTemplates?: Record<string, string>;
  elements?: Record<string, unknown>;
  actions?: Record<string, AgentAction>;
  remove?: string[];
}

const ID = /^[a-z0-9][a-z0-9_-]*$/;

/** Folder/id for a site that has no definition yet: blog.example.co.kr -> blog_example_co_kr (www. dropped). */
export function siteIdForHost(host: string): string {
  const id = host.toLowerCase().replace(/^www\./, "").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (!ID.test(id)) throw new Error(`Cannot derive a site id from host ${host}`);
  return id;
}

/** "https://x.test/search?q={query}&page=1" -> "https://x.test/search*": the loaded address, not the exact query. */
export function urlPatternFor(template: string): string {
  const cut = template.split(/[?#]/)[0];
  const glob = cut.replace(/\{[^}]+\}/g, "*");
  return glob.endsWith("*") ? glob : glob + "*";
}

/** Merges guide sections ("## Title" + body) into an existing SKILL.md: same title replaced, new titles appended. */
export function mergeGuide(existing: string, incoming: string, title: string): string {
  const text = incoming.trim();
  if (!text) return existing;
  const withHeading = /^##\s+/m.test(text) ? text : `## Notes\n${text}`;
  const split = (md: string) => {
    const head: string[] = [];
    const sections: Array<{ title: string; lines: string[] }> = [];
    for (const line of md.replace(/\r\n/g, "\n").split("\n")) {
      const h = /^##\s+(.+?)\s*$/.exec(line);
      if (h) sections.push({ title: h[1], lines: [line] });
      else if (sections.length) sections[sections.length - 1].lines.push(line);
      else head.push(line);
    }
    return { head, sections };
  };
  const base = split(existing.trim() ? existing : `# ${title}\n`);
  const add = split(withHeading);
  for (const s of add.sections) {
    const at = base.sections.findIndex((b) => b.title.toLowerCase() === s.title.toLowerCase());
    if (at >= 0) base.sections[at] = s; else base.sections.push(s);
  }
  const body = base.sections.map((s) => s.lines.join("\n").trim()).join("\n\n");
  return `${base.head.join("\n").trim()}\n\n${body}\n`;
}

function knownHost(host: string, hosts: string[]) {
  return hosts.some(pattern => hostMatches(host, pattern) || siteAlias(host) === siteAlias(pattern));
}

function validateTemplate(template: string, hosts: string[]) {
  const url = new URL(template, "https://" + hosts[0].replace(/^\*\./, ""));
  if (!/^https?:$/.test(url.protocol) || !knownHost(url.hostname, hosts) || url.username || url.password) {
    throw new Error("URL is not on this site or contains credentials");
  }
  for (const [name, value] of url.searchParams) {
    if (/(token|secret|password|session|authorization|api[_-]?key|signature)/i.test(name)
      || (/^(q|query|k|keyword|search|search_query|email|phone|address|user_?id)$/i.test(name)
        && value && !/^\{\{?[\w.-]+\}\}?$/.test(value))) {
      throw new Error("Use placeholders for search and personal values. Never save credentials in URL templates.");
    }
  }
}

/** Turns agent steps into schema steps, creating URL templates and elements for inline urls and locators. */
function normalizeAction(doc: any, id: string, action: AgentAction) {
  if (!ID.test(id)) throw new Error(`Action id "${id}" must be lowercase letters, digits, _ or -`);
  if (!action || typeof action.description !== "string" || !action.description.trim()) throw new Error(`Action ${id} needs a description (say what it does and its {inputs})`);
  if (!Array.isArray(action.steps) || !action.steps.length) throw new Error(`Action ${id} needs steps`);
  const steps: any[] = [];
  let gotoN = 0, elN = 0;
  for (const raw of action.steps as any[]) {
    if (raw.op === "goto") {
      let name = raw.urlTemplate;
      if (raw.url) {
        if (!/^https?:\/\//i.test(raw.url)) throw new Error(`Action ${id}: goto url must be http(s)`);
        validateTemplate(raw.url, doc.match.hosts);
        name = gotoN++ ? `${id}_${gotoN}` : id;
        const base = name;
        for (let suffix = 2; Object.hasOwn(doc.urlTemplates, name) && doc.urlTemplates[name] !== raw.url; suffix++) name = base + "_" + suffix;
        doc.urlTemplates[name] = raw.url;
      }
      if (!name || !doc.urlTemplates[name]) throw new Error(`Action ${id}: goto needs url or a known urlTemplate`);
      steps.push({ op: "goto", urlTemplate: name });
    } else if (["click", "fill", "select", "press"].includes(raw.op)) {
      let element = raw.element;
      if (raw.locator) {
        const strategy = LocatorStrategySchema.parse(raw.locator);
        const existing = Object.entries(doc.elements).find(([, e]: any) => e.strategies?.some((s: any) => JSON.stringify(s) === JSON.stringify(strategy)));
        element = existing ? existing[0] : `${id}_${++elN}`;
        if (!existing) {
          while (Object.hasOwn(doc.elements, element)) element = id + "_" + (++elN);
          doc.elements[element] = { strategies: [strategy] };
        }
      }
      if (raw.op !== "press" && (!element || !doc.elements[element])) throw new Error(`Action ${id}: ${raw.op} needs locator or a known element`);
      const step: any = { op: raw.op };
      if (element) step.element = element;
      if (raw.op === "fill" || raw.op === "select") {
        if (typeof raw.value !== "string") throw new Error(`Action ${id}: ${raw.op} needs value (use {name} for an input)`);
        step.value = raw.value;
      }
      if (raw.op === "press") step.key = raw.key || "Enter";
      steps.push(step);
    } else if (raw.op === "wait_for") {
      steps.push({ op: "wait_for", condition: raw.condition, ...(raw.timeoutMs ? { timeoutMs: raw.timeoutMs } : {}) });
    } else if (raw.op === "script") {
      if (typeof raw.source !== "string" || !raw.source.trim()) throw new Error(`Action ${id}: script needs source (the body of an async function of input)`);
      steps.push({ op: "script", source: raw.source });
    } else throw new Error(`Action ${id}: unknown step op ${raw.op}`);
  }
  const hasScript = steps.some((s) => s.op === "script");
  const firstGoto = steps.find((s) => s.op === "goto");
  // Without an explicit check: a script is checked by the data it returns; a page load by its address.
  const verify = Array.isArray(action.verify) && action.verify.length ? action.verify
    : !hasScript && firstGoto ? [{ type: "url_matches", pattern: urlPatternFor(doc.urlTemplates[firstGoto.urlTemplate]) }] : [];
  const previousScope = doc.actions[id]?.knowledge?.scope;
  return {
    description: action.description.trim().slice(0, 300),
    risk: action.risk || "read",
    lifecycle: "candidate",
    knowledge: { capability: id, scope: previousScope?.startsWith("Saved by an agent on ") ? previousScope : "Agent-authored site procedure." },
    implementation: { kind: "declarative", steps },
    verify,
  };
}

/** A trial sees an in-memory candidate. No reader can observe a partially tested definition. */
type Trial = (site: LoadedSite, ids: string[]) => Promise<string[]>;

function prepare(previous: string, input: KnowledgeInput, ids: string[], created: boolean) {
  const doc = YAML.parse(previous);
  for (const k of ["elements", "urlTemplates", "actions"]) doc[k] ??= {};
  const before = { urls: new Set(Object.keys(doc.urlTemplates)), elements: new Set(Object.keys(doc.elements)) };
  const host = input.host.toLowerCase();
  if (!knownHost(host, doc.match.hosts)) throw new Error("Current page is not on this site");
  if (!doc.match.hosts.some((h: string) => hostMatches(host, h))) doc.match.hosts.push(host);
  for (const [name, template] of Object.entries(input.urlTemplates || {})) {
    if (!/^https?:\/\//i.test(template) && !template.startsWith("/")) throw new Error(`URL template ${name} must be an http(s) URL or a path`);
    validateTemplate(template, doc.match.hosts);
    doc.urlTemplates[name] = template;
  }
  for (const [name, el] of Object.entries(input.elements || {})) {
    const strategies = (el as any)?.strategies || [el];
    doc.elements[name] = { strategies: strategies.map((s: unknown) => LocatorStrategySchema.parse(s)) };
  }
  for (const id of ids) doc.actions[id] = normalizeAction(doc, id, input.actions![id]);
  const removed = (input.remove || []).filter(id => Object.hasOwn(doc.actions, id));
  for (const id of removed) delete doc.actions[id];
  doc.site.version = (Number(doc.site.version) || 1) + (created ? 0 : 1);
  const changed = {
    actions: ids, removed,
    urlTemplates: Object.keys(doc.urlTemplates).filter(k => !before.urls.has(k) || input.urlTemplates?.[k]),
    elements: Object.keys(doc.elements).filter(k => !before.elements.has(k) || input.elements?.[k]),
  };
  return { doc, definition: SiteSchema.parse(doc), changed };
}

export async function saveSiteKnowledge(c: AppConfig, input: KnowledgeInput, trial?: Trial) {
  if ((input.guide?.length || 0) > 20000) throw new Error("guide is limited to 20000 characters");
  const host = input.host.toLowerCase();
  const id = input.siteId || siteIdForHost(host);
  if (path.basename(id) !== id || id === "." || id === "..") throw new Error("Invalid site ID");
  const source = c.publicSitesDir ? await loadSite(c, id).catch(e => { if (e.code !== "ENOENT") throw e; return undefined; }) : undefined;
  const dir = path.join(c.sitesDir, source ? path.basename(source.dir) : id);
  const yamlPath = path.join(dir, "site.yaml");
  const ids = Object.keys(input.actions || {});
  const { actions, ...metadata } = input;
  checkKnowledge(c, [metadata, Object.values(actions || {}).map(({ test: _trial, ...action }) => action)]);
  if (ids.some(name => input.remove?.includes(name))) throw new Error("Cannot save and remove the same action");
  const shared = Boolean(Object.keys(input.elements || {}).length || Object.keys(input.urlTemplates || {}).length);
  return serial(yamlPath, async () => {
    const previous = await fs.readFile(yamlPath, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      if (source) return fs.readFile(source.yamlPath, "utf8");
      if (input.siteId) throw error;
      return "";
    });
    const created = !previous;
    const base = previous || YAML.stringify({ site: { id, name: input.name || host, version: 1 }, match: { hosts: [host] } });
    let candidate = prepare(base, input, ids, created);
    const failed = trial && ids.length ? await trial({ definition: candidate.definition, dir, yamlPath }, ids) : [];
    // Named dependencies may be shared. Either publish that batch together or retain the entire last good version.
    if (failed.length) {
      const kept = ids.filter(name => !failed.includes(name));
      if (shared || !kept.length || input.remove?.length) {
        return { site: id, dir, created: false, actions: [], removed: [], urlTemplates: [], elements: [], notKept: ids };
      }
      candidate = prepare(base, input, kept, created);
    }
    if (created) await initSite(c, id, host, input.name || host, true);
    if (source && source.dir !== dir) {
      const guide = await fs.readFile(path.join(source.dir, "SKILL.md"), "utf8").catch(e => {
        if (e.code !== "ENOENT") throw e;
        return undefined;
      });
      if (guide !== undefined) {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, "SKILL.md"), guide, { flag: "wx", mode: 0o600 }).catch(e => {
          if (e.code !== "EEXIST") throw e;
        });
      }
    }
    await writeTextAtomic(yamlPath, YAML.stringify(candidate.doc, { lineWidth: 0 }));
    let guideSections: string[] | undefined;
    if (input.guide?.trim()) {
      const file = path.join(dir, "SKILL.md");
      const incoming = input.guide;
      guideSections = await serial(file, async () => {
        const existing = await fs.readFile(file, "utf8").catch(e => {
          if (e.code === "ENOENT") return "";
          throw e;
        });
        const merged = mergeGuide(existing, incoming, input.name || host);
        await writeTextAtomic(file, merged);
        return [...merged.matchAll(/^##\s+(.+?)\s*$/gm)].map(m => m[1]);
      });
    }
    await buildRegistry(c);
    return { site: id, dir, created, ...candidate.changed, ...(guideSections ? { guideSections } : {}), notKept: failed };
  });
}
