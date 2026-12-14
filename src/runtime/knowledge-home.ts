import path from "node:path";
import { createHash } from "node:crypto";
import type { AppConfig } from "../config";

/** Profile display names are mutable. Keep account observations under a stable opaque directory. */
export function knowledgeHome(config: AppConfig, profile: AppConfig, state?: { userDataDir?: string; profileDirectory?: string }) {
  // Offline/benchmark callers can disable learning without configuring a filesystem.
  if (config.learningDisabled && !config.runtimeDir) return config;
  const root = path.resolve(state?.userDataDir || profile.chromeUserDataDir || profile.profileDir || profile.runtimeDir);
  const identity = [process.platform === "win32" ? root.toLowerCase() : root, state?.profileDirectory || profile.chromeProfileDirectory || "Default"];
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32);
  const runtimeDir = path.join(config.runtimeDir, "knowledge", key);
  const sharedKnowledgeDir = path.join(config.runtimeDir, "knowledge", "shared");
  return { ...config, runtimeDir, sharedKnowledgeDir, sitesDir: path.join(sharedKnowledgeDir, "sites"),
    generatedDir: path.join(sharedKnowledgeDir, "registry"), publicSitesDir: config.sitesDir };
}
