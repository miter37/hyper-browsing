#!/usr/bin/env node
/**
 * Cross-platform entry point for adaptive-web-agent.
 *
 * Usage: node scripts/launcher.mjs <webctl|browserd|bootstrap|self-check> [args...]
 *
 * This replaces the previous bash-only bin/ scripts so the skill runs identically on
 * Windows (cmd.exe, PowerShell, Git Bash), macOS and Linux. It performs the self-check,
 * first-run bootstrap, and browserd supervision that used to live in scripts/*.sh.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveRuntimeDir, claimRuntimeHome } from "./runtime-home.mjs";
import { checkDaemonHealth } from "./rpc-transport.mjs";
import { spawn, spawnSync } from "node:child_process";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WINDOWS = process.platform === "win32";

process.env.WEBAGENT_HOME = process.env.WEBAGENT_HOME || ROOT;

// Decided before WEBAGENT_RUNTIME_DIR is filled in below: only a runtime set by hand is private (never claims).
const RUNTIME_EXPLICIT = Boolean(process.env.WEBAGENT_RUNTIME_DIR) && process.env.WEBAGENT_RUNTIME_RESOLVED !== "1";
const RUNTIME_DIR = resolveRuntimeDir(ROOT);
process.env.WEBAGENT_RUNTIME_DIR = RUNTIME_DIR;
if (!RUNTIME_EXPLICIT) process.env.WEBAGENT_RUNTIME_RESOLVED = "1";
/** Set by the user: the port is then pinned and never auto-selected. */
const PINNED_PORT = process.env.WEBAGENT_PORT ? Number(process.env.WEBAGENT_PORT) : undefined;
const BASE_PORT = PINNED_PORT || 3219;
const PID_FILE = path.join(RUNTIME_DIR, "browserd.pid");
const LOG_FILE = path.join(RUNTIME_DIR, "browserd.log");
const ENDPOINT_FILE = path.join(RUNTIME_DIR, "browserd-endpoint.json");
const START_LOCK = path.join(RUNTIME_DIR, "daemon-start.lock");

function log(message) {
  if (process.env.WEBAGENT_QUIET === "1") return;
  process.stderr.write("[adaptive-web-agent] " + message + "\n");
}

function fail(message, code = 1) {
  process.stderr.write("[adaptive-web-agent] " + message + "\n");
  process.exit(code);
}

/* ------------------------------------------------------------------ *
 * Self-check
 * ------------------------------------------------------------------ */

const REQUIRED_FILES = [
  "SKILL.md",
  "package.json",
  "src/bin/browserd.ts",
  "src/bin/webctl.ts",
  "src/browserd/server.ts",
  "src/browserd/chrome-manager.ts",
  "src/runtime/learning.ts",
  "src/schema/site.ts",
  "scripts/launcher.mjs",
];

function selfCheck() {
  const missing = REQUIRED_FILES.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
  if (missing.length) {
    for (const rel of missing) process.stderr.write("MISSING: " + path.join(ROOT, rel) + "\n");
    process.exit(3);
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * Bootstrap
 * ------------------------------------------------------------------ */

function nodeMajor() {
  return Number(process.versions.node.split(".")[0]);
}

/** Absolute path to tsx's CLI entry, resolved from the installed package. */
function resolveTsx() {
  const pkgPath = path.join(ROOT, "node_modules", "tsx", "package.json");
  if (!fs.existsSync(pkgPath)) return undefined;
  let bin;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    bin = typeof pkg.bin === "string" ? pkg.bin : (pkg.bin && (pkg.bin.tsx || Object.values(pkg.bin)[0]));
  } catch { return undefined; }
  if (!bin) return undefined;
  const abs = path.join(ROOT, "node_modules", "tsx", bin);
  return fs.existsSync(abs) ? abs : undefined;
}

function npmInstall() {
  log("Installing Node dependencies (first use only)...");
  // Node refuses to execute .cmd shims without a shell on Windows.
  const command = IS_WINDOWS ? "npm.cmd" : "npm";
  const result = spawnSync(command, ["install", "--no-audit", "--no-fund"], {
    cwd: ROOT,
    stdio: "inherit",
    windowsHide: true,
    shell: IS_WINDOWS,
  });
  if (result.error || result.status !== 0) {
    fail("npm install failed. Run it manually in " + ROOT + " and retry.", 2);
  }
}

function bootstrap() {
  if (nodeMajor() < 20) fail("Node.js >= 20 is required; found " + process.version + ".", 2);
  for (const dir of [RUNTIME_DIR, path.join(ROOT, ".generated"), path.join(ROOT, "sites")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  let tsx = resolveTsx();
  if (!tsx) {
    npmInstall();
    tsx = resolveTsx();
    if (!tsx) fail("tsx is still missing after npm install; check " + path.join(ROOT, "node_modules") + ".", 2);
  }
  // v0.2+ drives the installed Google Chrome over CDP, so Playwright's bundled Chromium is
  // only downloaded when explicitly requested.
  if (process.env.WEBAGENT_INSTALL_PLAYWRIGHT_CHROMIUM === "1") {
    const marker = path.join(RUNTIME_DIR, ".playwright-browser-ready");
    if (!fs.existsSync(marker)) {
      log("Installing Playwright Chromium...");
      const cli = path.join(ROOT, "node_modules", "playwright", "cli.js");
      const install = fs.existsSync(cli)
        ? spawnSync(process.execPath, [cli, "install", "chromium"], { windowsHide: true, cwd: ROOT, stdio: "inherit" })
        : spawnSync(IS_WINDOWS ? "npx.cmd" : "npx", ["playwright", "install", "chromium"], { windowsHide: true, cwd: ROOT, stdio: "inherit", shell: IS_WINDOWS });
      if (!install.error && install.status === 0) fs.writeFileSync(marker, new Date().toISOString());
    }
  }
  return tsx;
}

/* ------------------------------------------------------------------ *
 * browserd supervision
 * ------------------------------------------------------------------ */

const TOKEN_FILE = path.join(RUNTIME_DIR, "browserd.token");

/** True only when *our* browserd answers on `port`; a foreign listener must not be mistaken for it. */
async function daemonHealthy(port) {
  if (!fs.existsSync(TOKEN_FILE)) return false;
  const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
  if (!token) return false;
  return checkDaemonHealth({ endpoint: "http://127.0.0.1:" + port, token });
}

function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "127.0.0.1");
  });
}

function readEndpointPort() {
  try {
    const port = Number(JSON.parse(fs.readFileSync(ENDPOINT_FILE, "utf8")).port);
    return Number.isFinite(port) && port > 0 ? port : undefined;
  } catch { return undefined; }
}

function writeEndpointPort(port) {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(ENDPOINT_FILE, JSON.stringify({ port, updatedAt: new Date().toISOString() }, null, 2));
  } catch {}
}

/**
 * Pick the port browserd should use.
 *
 * WEBAGENT_PORT pins the port exactly. Otherwise the last known port is reused when a daemon
 * is alive there, and a free port at or after 3219 is chosen when it is not - so an unrelated
 * app already sitting on 3219 cannot block the skill.
 */
async function resolveDaemonPort() {
  if (PINNED_PORT) return PINNED_PORT;

  const recorded = readEndpointPort();
  if (recorded && await daemonHealthy(recorded)) return recorded;

  for (let port = BASE_PORT; port < BASE_PORT + 40; port++) {
    if (await daemonHealthy(port)) return port;
    if (await portIsFree(port)) return port;
  }
  fail("No free port for browserd in range " + BASE_PORT + "-" + (BASE_PORT + 39) + ". Set WEBAGENT_PORT explicitly.");
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function killPid(pid, hard) {
  try {
    if (IS_WINDOWS) {
      spawnSync("taskkill", ["/PID", String(pid), "/T", ...(hard ? ["/F"] : [])], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(pid, hard ? "SIGKILL" : "SIGTERM");
    }
  } catch {}
}

/** Command line of a process, or "" when it cannot be read. */
function commandLineOf(pid) {
  try {
    if (IS_WINDOWS) {
      const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true });
      return (r.stdout || "").trim();
    }
    const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return (r.stdout || "").trim();
  } catch { return ""; }
}

/** Only a process that is this install's browserd may be stopped: never another app, never another install. */
function isOurDaemon(pid) {
  const cmd = commandLineOf(pid).toLowerCase().replace(/\\/g, "/");
  return cmd.includes("browserd") && (cmd.includes(ROOT.toLowerCase().replace(/\\/g, "/")) || cmd.includes("launcher.mjs"));
}

async function stopStaleDaemon() {
  if (!fs.existsSync(PID_FILE)) return;
  const pid = Number(fs.readFileSync(PID_FILE, "utf8").trim());
  // A recycled pid may now belong to anything: stop it only if it is still our browserd.
  if (Number.isFinite(pid) && pid > 0 && processAlive(pid) && isOurDaemon(pid)) {
    killPid(pid, false);
    for (let i = 0; i < 20 && processAlive(pid); i++) await sleep(150);
    if (processAlive(pid)) killPid(pid, true);
  }
  try { fs.rmSync(PID_FILE, { force: true }); } catch {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * One launcher at a time starts the daemon. Callers that arrive meanwhile (the MCP server and a webctl
 * call, two agents at once) wait for the first one and then find its daemon healthy.
 */
async function withStartLock(fn) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const deadline = Date.now() + 90000;
  for (;;) {
    try {
      fs.writeFileSync(START_LOCK, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let stale = false;
      try {
        const held = JSON.parse(fs.readFileSync(START_LOCK, "utf8"));
        stale = !processAlive(Number(held.pid)) || Date.now() - fs.statSync(START_LOCK).mtimeMs > 90000;
      } catch { stale = true; }
      if (stale) { try { fs.rmSync(START_LOCK, { force: true }); } catch {} continue; }
      const recorded = readEndpointPort();
      if (recorded && await daemonHealthy(recorded)) return recorded;
      if (Date.now() > deadline) fail("Another process has been starting browserd for 90s (" + START_LOCK + "). Run: hyper-browsing doctor --fix");
      await sleep(300);
    }
  }
  try { return await fn(); }
  finally { try { fs.rmSync(START_LOCK, { force: true }); } catch {} }
}

/** Starts browserd if it is not already answering, and returns the port it is reachable on. */
async function ensureBrowserd() {
  const recorded = readEndpointPort();
  if (recorded && await daemonHealthy(recorded)) return recorded;
  return withStartLock(startBrowserd);
}

async function startBrowserd() {
  claimRuntimeHome(RUNTIME_DIR);
  const port = await resolveDaemonPort();
  if (await daemonHealthy(port)) {
    writeEndpointPort(port);
    return port;
  }

  // A stale browserd may still hold the pid file while no longer answering RPC.
  await stopStaleDaemon();

  // A port held by anything else (another app, another install's daemon, a reserved Windows range) is left
  // alone: never kill what is not ours, take the next free port instead.
  let chosenPort = port;
  if (!(await portIsFree(chosenPort))) {
    for (let p = BASE_PORT; p < BASE_PORT + 50; p++) {
      if (await portIsFree(p)) {
        chosenPort = p;
        break;
      }
    }
  }

  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.writeFileSync(LOG_FILE, "");
  const out = fs.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, [path.join(ROOT, "scripts", "launcher.mjs"), "browserd"], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
    env: { ...process.env, WEBAGENT_HOME: ROOT, WEBAGENT_RUNTIME_DIR: RUNTIME_DIR, WEBAGENT_PORT: String(chosenPort) },
  });
  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid));
  writeEndpointPort(chosenPort);

  for (let i = 0; i < 240; i++) {
    if (await daemonHealthy(chosenPort)) return chosenPort;
    if (child.exitCode !== null && !processAlive(child.pid)) break;
    await sleep(250);
  }

  let tail = "";
  try { tail = fs.readFileSync(LOG_FILE, "utf8").split(/\r?\n/).slice(-80).join("\n"); } catch {}
  fail("browserd failed to become healthy.\n---- last browserd log ----\n" + tail + "\n---------------------------");
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

const TARGETS = {
  webctl: "src/bin/webctl.ts",
  browserd: "src/bin/browserd.ts",
};

async function main() {
  const [target, ...args] = process.argv.slice(2);

  if (target === "self-check") {
    selfCheck();
    process.stdout.write("adaptive-web-agent self-check: OK\n");
    return;
  }
  if (target === "bootstrap") {
    selfCheck();
    bootstrap();
    log("Runtime ready.");
    return;
  }
  if (!target || !TARGETS[target]) {
    fail("Usage: node scripts/launcher.mjs <webctl|browserd|bootstrap|self-check> [args...]", 64);
  }

  selfCheck();
  const tsx = bootstrap();

  // Only webctl needs the daemon; running browserd here *is* the daemon.
  const offline = args.length === 0 || ['help', '--help', '-h'].includes(args[0]) ||
    (args[0] === 'learning' && ['status', 'finish'].includes(args[1])) ||
    (args[0] === 'request' && args[1] === 'status') ||
    (args[0] === 'site' && args[1] === 'validate') || (args[0] === 'registry' && args[1] === 'build') ||
    ['metrics', 'baseline', 'test'].includes(args[0]);
  if (target === "webctl" && !offline) {
    process.env.WEBAGENT_PORT = String(await ensureBrowserd());
  } else if (target === "browserd") claimRuntimeHome(RUNTIME_DIR);
  if (target === "browserd" && !PINNED_PORT) {
    // Foreground daemon: claim a port and record it so webctl finds this instance.
    const port = await resolveDaemonPort();
    process.env.WEBAGENT_PORT = String(port);
    writeEndpointPort(port);
  }

  if (target === "webctl") {
    // Preserve the CLI child’s working directory, flags and dotenv lookup in this process.
    process.chdir(ROOT);
    process.env.WEBAGENT_HOME = ROOT;
    process.argv = [process.execPath, path.join(ROOT, TARGETS.webctl), ...args];
    const { tsImport } = await import("tsx/esm/api");
    await tsImport(new URL("../src/bin/webctl.ts", import.meta.url).href, import.meta.url);
    return;
  }

  const result = spawnSync(process.execPath, [tsx, path.join(ROOT, TARGETS[target]), ...args], {
    cwd: ROOT,
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, WEBAGENT_HOME: ROOT },
  });
  if (result.error) fail(String(result.error.message || result.error), 1);
  process.exit(result.status === null ? 1 : result.status);
}

main().catch((error) => fail(String((error && error.stack) || error), 1));
