import fs from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "../config";
import { buildRegistry } from "./build";
import type { RegistryFile } from "./types";

// Refresh the public layer once per daemon start, even if the private index survived an update.
const initialized = new Set<string>();

export async function loadRegistry(config: AppConfig): Promise<RegistryFile> {
  const file = path.join(config.generatedDir, "target_sites.json");
  if (config.publicSitesDir && !initialized.has(file)) {
    initialized.add(file);
    try { return await buildRegistry(config); }
    catch (e) { initialized.delete(file); throw e; }
  }
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as RegistryFile;
  } catch (error: any) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) {
      return buildRegistry(config);
    }
    throw error;
  }
}
