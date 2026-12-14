import fs from "node:fs/promises";
import path from "node:path";
import YAML from "yaml";
import { SiteSchema } from "../schema/site";
import type { AppConfig } from "../config";
import type { RegistryEntry, RegistryFile } from "./types";
import { serial, writeJson } from "../runtime/learning-policy";

async function readLayer(config: AppConfig, root: string, entries: Map<string, RegistryEntry>) {
  const folders = await fs.readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  for (const folder of folders) {
    if (!folder.isDirectory() || folder.name.startsWith("_")) continue;
    const file = path.join(root, folder.name, "site.yaml");
    try {
      const site = SiteSchema.parse(YAML.parse(await fs.readFile(file, "utf8")));
      entries.set(site.site.id, {
        id: site.site.id,
        name: site.site.name,
        path: config.publicSitesDir ? folder.name : path.relative(config.root, path.dirname(file)),
        match: site.match,
      });
    } catch (error: any) {
      if (error?.code !== "ENOENT") process.stderr.write(`[registry] Invalid site definition in ${file}, skipping.\n`);
    }
  }
}

export async function buildRegistry(config: AppConfig): Promise<RegistryFile> {
  const target = path.join(config.generatedDir, "target_sites.json");
  return serial(target, async () => {
    await fs.mkdir(config.sitesDir, { recursive: true });
    const entries = new Map<string, RegistryEntry>();
    if (config.publicSitesDir) await readLayer(config, config.publicSitesDir, entries);
    await readLayer(config, config.sitesDir, entries);
    const registry = {
      generatedAt: new Date().toISOString(),
      entries: [...entries.values()].sort((a, b) => a.id.localeCompare(b.id)),
    };
    await writeJson(target, registry);
    return registry;
  });
}
