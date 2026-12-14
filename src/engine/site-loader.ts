import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { pathToFileURL } from "node:url";
import type { AppConfig } from "../config";
import { SiteSchema, type SiteDefinition } from "../schema/site";
import type { SiteActionModule } from "../sdk/types";
import { loadRegistry } from "../registry/load";
import { serial, writeTextAtomic } from "../runtime/learning-policy";
import { scanActionFile } from "../security/action-scan";

export interface LoadedSite {
  definition: SiteDefinition;
  dir: string;
  yamlPath: string;
  codeDir?: string;
}

interface SiteCacheEntry {
  mtimeMs: number;
  size: number;
  loaded: LoadedSite;
}

interface ActionCacheEntry {
  mtimeMs: number;
  size: number;
  module: SiteActionModule;
}

const siteCache = new Map<string, SiteCacheEntry>();
const actionCache = new Map<string, ActionCacheEntry>();

export async function loadSite(config: AppConfig, sitePathOrId: string): Promise<LoadedSite> {
  try { return await loadFolder(config, sitePathOrId); }
  catch (error: any) {
    if (error.code !== "ENOENT" || !config.publicSitesDir || path.basename(sitePathOrId) !== sitePathOrId) throw error;
    // Existing catalogs may use a domain as the folder and a normalized id in the YAML.
    const entry = (await loadRegistry(config)).entries.find(item => item.id === sitePathOrId);
    if (!entry || entry.path === sitePathOrId) throw error;
    return loadFolder(config, entry.path);
  }
}

async function loadFolder(config: AppConfig, sitePathOrId: string): Promise<LoadedSite> {
  const dir = sitePathOrId.includes("/") || sitePathOrId.includes("\\")
    ? path.resolve(config.root, sitePathOrId)
    : path.join(config.sitesDir, sitePathOrId);
  const sitesRoot = path.resolve(config.sitesDir);
  // Registry paths may be "sites/foo", but must never escape the site directory.
  if (dir === sitesRoot || !dir.startsWith(sitesRoot + path.sep)) throw new Error("Site path is outside sites directory");
  const yamlPath = path.join(dir, "site.yaml");
  if (config.publicSitesDir) {
    if (path.dirname(dir) !== sitesRoot) throw new Error("Invalid site folder");
    const local = await fs.lstat(dir).catch(e => {
      if (e.code !== "ENOENT") throw e;
      return null;
    });
    if (local?.isSymbolicLink()) throw new Error("Linked knowledge folders are not supported");
    if (!local || !await fs.stat(yamlPath).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; })) {
      return loadFolder({ ...config, sitesDir: config.publicSitesDir, publicSitesDir: undefined }, path.basename(dir));
    }
  }

  try {
    // Also reject symlinks that point outside the approved tree.
    const [actualRoot, actualDir] = await Promise.all([fs.realpath(sitesRoot), fs.realpath(dir)]);
    if (!actualDir.startsWith(actualRoot + path.sep)) throw new Error("Site directory symlink escapes sites directory");
    const stat = await fs.stat(yamlPath);
    const cached = siteCache.get(yamlPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.loaded;
    }

    const raw = await fs.readFile(yamlPath, "utf8");
    const definition = SiteSchema.parse(YAML.parse(raw));
    const codeDir = config.publicSitesDir ? path.join(config.publicSitesDir, path.basename(dir)) : undefined;
    const loaded: LoadedSite = { definition, dir, yamlPath, codeDir };
    siteCache.set(yamlPath, { mtimeMs: stat.mtimeMs, size: stat.size, loaded });
    return loaded;
  } catch (error) {
    siteCache.delete(yamlPath);
    throw error;
  }
}

/** Create a private copy only on the first edit. Trusted code always stays in its original module tree. */
export async function writableSite(c: AppConfig, loaded: LoadedSite): Promise<LoadedSite> {
  if (!c.publicSitesDir || path.dirname(loaded.dir) === c.sitesDir) return loaded;
  const id = path.basename(loaded.dir);
  const dir = path.join(c.sitesDir, id);
  const target = path.join(dir, "site.yaml");
  await serial(target, async () => {
    await fs.mkdir(dir, { recursive: true });
    const [root, actual] = await Promise.all([fs.realpath(c.sitesDir), fs.realpath(dir)]);
    if (path.dirname(actual) !== root) throw new Error("Invalid private site directory");
    if (await fs.stat(target).then(() => true, e => { if (e.code !== "ENOENT") throw e; return false; })) return;
    const guide = await fs.readFile(path.join(loaded.dir, "SKILL.md"), "utf8").catch(e => {
      if (e.code !== "ENOENT") throw e;
      return undefined;
    });
    if (guide !== undefined) await writeTextAtomic(path.join(dir, "SKILL.md"), guide);
    await writeTextAtomic(target, await fs.readFile(loaded.yamlPath, "utf8"));
  });
  return loadSite(c, id);
}

export async function loadActionModule(site: LoadedSite): Promise<SiteActionModule> {
  const file = path.join(site.codeDir || site.dir, "actions.ts");
  try {
    const stat = await fs.stat(file);
    const cached = actionCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.module;
    }

    await scanActionFile(file);
    const url = pathToFileURL(file);
    url.searchParams.set("v", String(Date.now()));
    const mod = await import(url.href);
    const actions = (mod.actions ?? mod.default ?? {}) as SiteActionModule;
    actionCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, module: actions });
    return actions;
  } catch {
    actionCache.delete(file);
    return {};
  }
}
