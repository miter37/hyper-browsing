import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { AppConfig } from "../config";
import { listChromeProfiles, liveChromePort, resolveChromeProfile, resolveHeadless, type ChromeProfileCandidate, type ProfilePreference } from "./chrome-manager";
import { serial } from "../runtime/learning-policy";

export function refused(message: string): Error {
  return Object.assign(new Error(message), { execution: "not_started" });
}

const normalize = (name: string) => name.trim().normalize("NFC").toLowerCase();
const safeDirectory = (name: string) => !!name && !/[\\/:\0]/.test(name) && name !== "." && name !== "..";

export function selectProfile(profiles: ChromeProfileCandidate[], requested: string) {
  if (typeof requested !== "string" || !requested.trim()) throw refused("A Chrome profile name is required.");
  const match = profiles.filter(p => [p.directory, p.displayName].some(n => normalize(n) === normalize(requested)));
  if (match.length !== 1) {
    const reason = match.length ? "Ambiguous" : "Unknown";
    throw refused(`${reason} Chrome profile "${requested}". Use browser profiles to check the exact name or directory.`);
  }
  return match[0];
}

// Chrome locks the entire user-data root, even for different --profile-directory values.
// Seed a private, persistent root once. Never refresh it over a newer login or copy personal Chrome.
const transient = new Set(["Cache", "Code Cache", "GPUCache", "DawnGraphiteCache", "DawnWebGPUCache",
  "Sessions", "Session Storage", "Current Session", "Last Session", "Last Tabs", "Current Tabs",
  "ShaderCache", "GrShaderCache", "CacheStorage", "LOCK", "SingletonLock", "SingletonCookie", "SingletonSocket"]);

async function seedProfile(source: ChromeProfileCandidate, dest: string) {
  const dir = source.directory;
  if (!safeDirectory(dir)) throw refused("Unsafe Chrome profile directory.");
  if (await fs.stat(dest).catch(() => undefined)) {
    const existing = await fs.stat(path.join(dest, dir)).catch(() => undefined);
    if (!existing?.isDirectory()) throw refused("The managed profile is incomplete. Check browser doctor before opening.");
    return;
  }
  if (await liveChromePort(source.root)) throw refused("The original managed Chrome is still open. Finish its work before the first profile import.");
  const state = JSON.parse(await fs.readFile(path.join(source.root, "Local State"), "utf8"));
  const info = state.profile?.info_cache?.[dir];
  if (!info || normalize(info.name || dir) !== normalize(source.displayName)) throw refused("Chrome profile changed during discovery.");
  state.profile = { ...state.profile, info_cache: { [dir]: info }, last_used: dir, last_active_profiles: [dir],
    profiles_order: [dir], show_picker_on_startup: false };
  const tmp = dest + ".import-" + randomUUID();
  await fs.mkdir(tmp, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(path.join(tmp, "Local State"), JSON.stringify(state), { mode: 0o600 });
    const from = path.join(source.root, dir);
    if ((await fs.lstat(from)).isSymbolicLink()) throw refused("Profile links cannot be imported.");
    await fs.cp(from, path.join(tmp, dir), {
      recursive: true,
      filter: async file => !transient.has(path.basename(file)) && !(await fs.lstat(file)).isSymbolicLink(),
    });
    await fs.rename(tmp, dest);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export class ProfileCatalog {
  constructor(private config: AppConfig) {}

  async preference(): Promise<ProfilePreference> {
    try { return JSON.parse(await fs.readFile(path.join(this.config.runtimeDir, "profile-preference.json"), "utf8")); }
    catch (error: any) { if (error.code === "ENOENT") return {}; throw error; }
  }

  private async managedRoots(preference: ProfilePreference) {
    const base = path.join(this.config.runtimeDir, "chrome-profiles");
    const dirs = await fs.readdir(base, { withFileTypes: true }).catch(() => []);
    const roots = dirs.filter(d => d.isDirectory() && d.name.endsWith("-user-data")).map(d => path.join(base, d.name));
    const explicit = preference.userDataDir || this.config.chromeUserDataDir;
    if (explicit) {
      const rel = path.relative(this.config.runtimeDir, explicit);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !roots.includes(path.resolve(explicit))) roots.push(path.resolve(explicit));
    }
    return roots;
  }

  async list(pref: ProfilePreference) {
    const roots = await this.managedRoots(pref);
    const managed = (await listChromeProfiles(roots)).filter(p => safeDirectory(p.directory));
    return { managed, personal: await listChromeProfiles() };
  }

  async resolve(pref: ProfilePreference, requested?: string): Promise<AppConfig> {
    const explicit = pref.userDataDir || this.config.chromeUserDataDir;
    const name = requested ?? pref.profileName ?? this.config.chromeProfileName;
    const { managed, personal } = await this.list(pref);
    const preferred = explicit ? managed.filter(p => path.resolve(p.root) === path.resolve(explicit)) : [];
    const directory = pref.profileDirectory || this.config.chromeProfileDirectory || "Default";
    let source: ChromeProfileCandidate | undefined;
    if (requested !== undefined || (name && !explicit)) {
      const matches = managed.filter(p => [p.displayName, p.directory].some(n => normalize(n) === normalize(name!)));
      if (matches.length) source = selectProfile(matches, name!);
      else if (requested !== undefined) {
        // A matching directory number alone says nothing about which account is signed in.
        selectProfile(personal, requested);
        throw refused("This name exists only in personal Chrome. Create or select its managed profile and sign in first.");
      }
    } else if (preferred.length) {
      source = preferred.find(p => p.directory === directory);
      if (!source) throw refused("The configured Chrome profile directory is missing.");
    } else if (!explicit) {
      source = managed.find(p => path.basename(p.root) === "Default-user-data" && p.directory === "Default");
    }
    if (!source) return this.config;
    const siblings = managed.filter(p => p.root === source.root);
    const key = createHash("sha256").update(JSON.stringify([source.root, source.directory])).digest("hex").slice(0, 20);
    const runtimeDir = path.join(this.config.runtimeDir, "instances", key);
    const chromeUserDataDir = path.join(runtimeDir, "profile");
    // Once split, keep using the persistent instance even if the other source profiles disappear.
    if (siblings.length === 1 && !await fs.stat(chromeUserDataDir).catch(() => undefined)) {
      // The configured default might itself have a custom name. Resolve its physical
      // directory before deciding to split, otherwise the second open can fork its login.
      const current = await resolveChromeProfile(this.config, { preference: pref }).catch(() => undefined);
      if (current && path.resolve(current.userDataDir) === path.resolve(source.root)
          && current.profileDirectory === source.directory) return this.config;
    }
    const selected = source;
    await serial("import:" + key, () => seedProfile(selected, chromeUserDataDir));
    return { ...this.config, runtimeDir, chromeUserDataDir, chromeProfileDirectory: source.directory,
      chromeProfileName: source.displayName, headless: await resolveHeadless(this.config), cdpPort: undefined,
      forceProfileTakeover: false };
  }
}
