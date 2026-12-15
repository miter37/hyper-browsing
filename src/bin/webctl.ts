#!/usr/bin/env node
import "dotenv/config";
import fs from "node:fs/promises";
import { getConfig } from "../config";
import { BrowserdClient } from "../browserd/client";
import type { PageSnapshot } from "../runtime/snapshot";

const config = getConfig();
const client = new BrowserdClient(config);
const argv = process.argv.slice(2);

function flag(name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}
function boolFlag(name: string): boolean { return argv.includes(`--${name}`); }
function required(name: string): string {
  const v = flag(name);
  if (!v) throw new Error(`Missing --${name}`);
  return v;
}
function locatorFromFlags() {
  const ref = flag("ref");
  if (ref) {
    if (["role", "testid", "text", "label", "placeholder", "css", "nth", "within"].some(x => flag(x) !== undefined) || boolFlag("all")) throw new Error("Use --ref alone; do not index/scope it or combine with --all");
    return undefined;
  }
  const role = flag("role");
  const name = flag("name");
  const testId = flag("testid");
  const text = flag("text");
  const label = flag("label");
  const placeholder = flag("placeholder");
  const css = flag("css");
  const primary = [role, testId, text, label, placeholder, css].filter(Boolean);
  if (primary.length !== 1) throw new Error("Specify exactly one of --role, --testid, --text, --label, --placeholder, --css");
  return { role, name, testId, text, label, placeholder, css, exact: boolFlag("exact") };
}
function nthFlag(): number | undefined {
  const v = flag("nth");
  return v === undefined ? undefined : Number(v);
}
// Common to click/hover/fill/select/press/extract: which match, within which section, how long to wait.
function targetFlags() {
  if (boolFlag('ref') && (!flag('ref') || flag('ref')!.startsWith('--'))) throw new Error("Missing --ref value. Use --ref e27 or quote the legacy '@e27' in PowerShell.");
  return { locator: locatorFromFlags(), ref: flag("ref"), nth: nthFlag(), within: flag("within"), timeoutMs: timeoutFlag() };
}
function timeoutFlag(): number | undefined {
  const v = flag("timeout-ms");
  return v === undefined ? undefined : Number(v);
}
// --input-file avoids shell JSON quoting (PowerShell strips the inner quotes of --input '{"a":"b"}').
async function actionInput(): Promise<Record<string, unknown>> {
  const file = flag("input-file");
  if (file) return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  const raw = flag("input");
  return raw ? JSON.parse(raw) : {};
}
function print(value: unknown) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
  if (value && typeof value === "object" && "ok" in value && value.ok === false) process.exitCode = 1;
}

function help() {
  console.log(`Adaptive Web Agent CLI

Daemon/session:
  webctl health
  webctl browser status
  webctl browser repair
  webctl browser profiles
  webctl browser use (--profile NAME | --auto | --managed | --real | --user-data-dir DIR)
  webctl browser reveal               # open a visible Chrome window (for login/CAPTCHA/help)
  webctl browser hide                 # go back to headless (the default)
  webctl session open [--profile NAME] [--owner TASK] [--new-tab] [--url URL] [--viewport 1440x900] [--locale en-US] [--isolated]
  webctl session wait --ticket TICKET
  webctl session list
  webctl session close --session ID
  webctl session close --all           # close only this task’s tabs across profiles

Discovery primitives (same browser session):
  webctl snapshot --session ID [--save] [--query TEXT] [--limit N]
  webctl file-inputs --session ID [--frame KEY]
  webctl attach-files --session ID --ref e12 (--file ABSOLUTE_PATH | --input-file files.json) [--chooser] [--frame KEY] --confirm
  webctl fill-travel --session ID --input-file trip.json [--frame KEY]
  webctl select-dates --session ID --input-file dates.json [--frame KEY]
  webctl verify --session ID --input-file checks.json
  webctl screenshot --session ID [--full-page]
  webctl network start --session ID
  webctl network stop --session ID
  webctl goto --session ID --url URL
  webctl click --session ID <locator flags> [--confirm] [--force] [--observe]
  webctl hover --session ID <locator flags> [--observe] [--query TEXT]   # open hover menus / collapsed sub-lists
  webctl back --session ID
  webctl forward --session ID
  webctl fill --session ID <locator flags> --value TEXT [--submit]     # reads the value back; on a <select> it selects
  webctl select --session ID <locator flags> --option "Text"            # native <select> or custom dropdown
  webctl press --session ID [<locator flags>] --key KEY
  webctl extract --session ID <locator flags> [--read text|value|attribute] [--attribute NAME] [--all [--limit N]] [--learn]
  webctl list --session ID [--query TEXT] [--selector CSS] [--offset N] [--limit N]                    # repeated items (results, cards, rows)
  webctl dismiss-annoyances --session ID [--force-hide]
  webctl forms --session ID
  webctl diff --session ID --before SNAPSHOT_FILE_OR_JSON
  webctl api-sniff --session ID [--duration-ms MS]
  webctl wait-for --session ID (--css CSS | --text TEXT) [--state visible|hidden|attached|detached] [--timeout-ms MS]
  --frame KEY    scope element actions and reads to a frame listed in snapshot
  webctl wait-idle --session ID [--timeout-ms MS]

Knowledge/known mode:
  webctl identify --session ID
  webctl actions --session ID
  webctl run ACTION --session ID [--input JSON | --input-file FILE] [--confirm] [--site SITE_ID]
  webctl site init --id SITE_ID (--host HOST | --session ID) [--name NAME]
  webctl registry build
  webctl site validate [--id SITE_ID]
  webctl learning status --session ID
  webctl learning finish --session ID --input-file FILE
  webctl learning notes --session ID [--capability NAME]
  webctl learning notes save --session ID --input-file FILE
  webctl learning action save --session ID --input-file FILE
  webctl overview save --session ID --input-file FILE
  webctl overview run --session ID --site SITE_ID
  webctl asset status ACTION --session ID [--site SITE_ID]
  webctl asset report ACTION --session ID --reason wrong_result|structure|locator [--site SITE_ID]
  webctl metrics summary
  webctl baseline record --task NAME --duration-ms N --success true|false [--site SITE] [--llm-calls N] [--browser-actions N] [--notes TEXT]
  webctl baseline summary
  webctl batch --session ID --input-file commands.json
  webctl request status --id REQUEST_ID [--verbose]
  webctl test snapshot --site SITE_ID --file SNAPSHOT_JSON

Locator flags:
  --ref @e27    current observed element; never combine with locator flags or persist as site knowledge
  --role button --name Save
  --testid save-button
  --text "Save changes"
  --label Email
  --placeholder Search
  --css "button[type=submit]"
  --exact
  --nth N        pick the N-th visible match (0-based) when a locator is ambiguous
  --within TEXT  only matches whose card heading / form / landmark contains TEXT
  --timeout-ms N give up after N ms (default 5000) instead of Playwright's 30 s
  --verbose      include full effects and trace details (default output is compact)
`);
}

async function main() {
  const [a, b, c] = argv;
  if (!a || a === "help" || a === "--help" || a === "-h") return help();

  if (boolFlag("profile") && (!flag("profile") || flag("profile")!.startsWith("--"))) throw new Error("Missing --profile value.");
  const scope = { profile: flag("profile"), sessionId: flag("session") };
  if (a === "health") return print(await client.call("health"));
  if (a === "browser" && b === "status") return print(await client.call("browser.status"));
  if (a === "browser" && b === "doctor") return print(await client.call("browser.doctor", { ...scope, fix: argv.includes("--fix") }));
  if (a === "browser" && b === "repair") return print(await client.call("browser.repair", scope));
  if (a === "browser" && b === "reveal") return print(await client.call("browser.reveal", scope));
  if (a === "browser" && b === "hide") return print(await client.call("browser.hide", scope));
  if (a === "browser" && b === "profiles") return print(await client.call("browser.profiles"));
  if (a === "browser" && b === "use") {
    // --auto clears any pinned profile and goes back to "first profile, best available mode".
    const reset = boolFlag("auto");
    const mode = boolFlag("managed") ? "managed" : boolFlag("real") ? "real" : undefined;
    const profile = flag("profile");
    const userDataDir = flag("user-data-dir");
    if (!reset && !mode && !profile && !userDataDir) {
      throw new Error("Usage: webctl browser use (--profile NAME | --auto | --managed | --real | --user-data-dir DIR)");
    }
    return print(await client.call("browser.use", {
      reset, mode, profile, userDataDir, profileDirectory: flag("profile-directory"),
    }));
  }

  if (a === "session" && b === "open") return print(await client.call("session.open", { profile: flag("profile"), additional: boolFlag("new-tab") || undefined, url: flag("url"), viewport: flag("viewport"), locale: flag("locale"), isolated: argv.includes("--isolated") || undefined }));
  if (a === "session" && b === "wait") return print(await client.call("session.wait", { ticket: required("ticket") }));
  if (a === "session" && b === "list") return print(await client.call("session.list"));
  if (a === "session" && b === "close" && boolFlag("all")) return print(await client.call("session.closeAll"));
  if (a === "session" && b === "close") return print(await client.call("session.close", { sessionId: required("session") }));

  if (a === "snapshot") return print(await client.call("page.snapshot", { sessionId: required("session"), save: boolFlag("save"), query: flag("query"), limit: flag("limit") }));
  if (a === "file-inputs") return print(await client.call("page.fileInputs", {sessionId:required("session")}));
  if (a === "attach-files") {
    const ref = required("ref");
    locatorFromFlags();
    if ([flag("file"),flag("input"),flag("input-file")].filter(Boolean).length !== 1)
      throw new Error("Use exactly one of --file, --input-file or --input.");
    const files = flag("file") ? [flag("file")] : (await actionInput()).files;
    return print(await client.call("page.attachFiles", {sessionId:required("session"), ref, files,
      chooser:boolFlag("chooser"), confirmed:boolFlag("confirm")}));
  }
  if (a === "fill-travel") return print(await client.call("page.fillTravel", { sessionId: required("session"), input: await actionInput() }));
  if (a === "select-dates") return print(await client.call("page.selectDates", { sessionId: required("session"), input: await actionInput() }));
  if (a === 'verify') return print(await client.call('page.verify',{sessionId:required('session'),input:flag('input')||flag('input-file')?await actionInput():{checks:[]}}));
  if (a === "screenshot") return print(await client.call("page.screenshot", { sessionId: required("session"), fullPage: boolFlag("full-page") }));
  if (a === "network" && b === "start") return print(await client.call("network.start", { sessionId: required("session") }));
  if (a === "network" && b === "stop") return print(await client.call("network.stop", { sessionId: required("session") }));
  if (a === "goto") return print(await client.call("page.goto", { sessionId: required("session"), url: required("url"), observe: boolFlag("observe") }));
  if (a === "click") return print(await client.call("page.click", { sessionId: required("session"), ...targetFlags(), confirmed: boolFlag("confirm"), force: boolFlag("force"), observe: boolFlag("observe") }));
  if (a === "hover") return print(await client.call("page.hover", { sessionId: required("session"), ...targetFlags(), force: boolFlag("force"), observe: boolFlag("observe"), query: flag("query") }));
  if (a === "back") return print(await client.call("page.back", { sessionId: required("session") }));
  if (a === "forward") return print(await client.call("page.forward", { sessionId: required("session") }));
  if (a === "fill") {
    // An empty --value is allowed (clears the field).
    const value = argv.includes("--value") ? (flag("value") ?? "") : required("value");
    return print(await client.call("page.fill", { sessionId: required("session"), ...targetFlags(), value, submit: boolFlag("submit"), observe: boolFlag("observe") }));
  }
  if (a === "select") return print(await client.call("page.select", { sessionId: required("session"), ...targetFlags(), option: required("option"), observe: boolFlag("observe") }));
  if (a === "list") return print(await client.call("page.list", { sessionId: required("session"), offset: flag("offset"), selector: flag("selector"), query: flag("query"), limit: flag("limit") }));
  if (a === "press") {
    const hasTarget = ["role", "testid", "text", "label", "placeholder", "css", "ref"].some(x=>argv.includes('--'+x));
    return print(await client.call("page.press", { sessionId: required("session"), ...(hasTarget?targetFlags():{timeoutMs:timeoutFlag()}), key: required("key"), confirmed: boolFlag("confirm"), observe: boolFlag("observe") }));
  }
  if (a === "extract") return print(await client.call("page.extract", {
    sessionId: required("session"), ...targetFlags(), read: flag("read") || "text", attribute: flag("attribute"),
    all: boolFlag("all"), limit: flag("limit"), learn: boolFlag("learn"), requested: boolFlag("requested")
  }));

  // Discovery tools for unknown sites
  if (a === "dismiss-annoyances") return print(await client.call("page.dismissAnnoyances", { sessionId: required("session"), forceHide: boolFlag("force-hide") }));
  if (a === "forms") return print(await client.call("page.forms", { sessionId: required("session") }));
  if (a === "diff") {
    const rawBefore = required("before");
    let beforeObj: any;
    if (rawBefore.startsWith("{")) {
      beforeObj = JSON.parse(rawBefore);
    } else {
      const fsSync = await import("node:fs");
      beforeObj = JSON.parse(fsSync.readFileSync(rawBefore, "utf8"));
    }
    return print(await client.call("page.diff", { sessionId: required("session"), before: beforeObj }));
  }
  if (a === "api-sniff") return print(await client.call("page.sniffApi", { sessionId: required("session"), durationMs: flag("duration-ms") }));
  if (a === "wait-idle") return print(await client.call("page.waitForIdle", { sessionId: required("session"), timeoutMs: flag("timeout-ms") }));
  if (a === "scroll") return print(await client.call("page.scroll", {
    sessionId: required("session"),
    direction: flag("direction") || "down",
    distance: flag("distance"),
    times: flag("times"),
    selector: flag("selector"),
    delayMs: flag("delay-ms"),
  }));
  if (a === "wait-for") return print(await client.call("page.waitFor", {
    sessionId: required("session"),
    css: flag("css"),
    text: flag("text"),
    timeoutMs: flag("timeout-ms"),
    state: flag("state"),
  }));
  if (a === "eval") return print(await client.call("page.evaluate", {
    sessionId: required("session"),
    expression: required("expr"),
    confirmed: boolFlag("confirm"),
  }));

  if (a === "identify") return print(await client.call("site.identify", { sessionId: required("session") }));
  if (a === "batch") return print(await client.call("batch.run", { sessionId: required("session"), input: await actionInput() }));
  if (a === "request" && b === "status") return print(await client.call("request.status", { requestId: required("id") }));
  if (a === "actions") return print(await client.call("action.list", { sessionId: required("session") }));
  if (a === "run") {
    const actionId = b;
    if (!actionId) throw new Error("Usage: webctl run ACTION --session ID");
    const input = await actionInput();
    return print(await client.call("action.run", {
      sessionId: required("session"), actionId, input, confirmed: boolFlag("confirm"), siteId: flag("site")
    }));
  }

  if (a === "learning" && b === "status") {
    const { learningStatus } = await import("../runtime/learning");
    return print(await learningStatus(config, required("session")));
  }
  if (a === "learning" && b === "finish") {
    const { finishLearning } = await import("../runtime/learning-policy");
    return print(await finishLearning(config, required("session"), await actionInput()));
  }
  if (a === "learning" && b === "report") return print(await client.call("learning.report", { sessionId: required("session") }));
  if (a === "learning" && b === "notes") return print(await client.call(c === "save" ? "learning.notes.save" : "learning.notes", {
    sessionId: required("session"), capability: flag("capability"), input: c === "save" ? await actionInput() : undefined,
  }));
  if (a === "learning" && b === "action" && c === "save") return print(await client.call("learning.action.save", { sessionId: required("session"), input: await actionInput() }));
  if (a === "overview" && (b === "save" || b === "run")) return print(await client.call(`overview.${b}`, {
    sessionId: required("session"), siteId: b === "run" ? required("site") : undefined, input: b === "save" ? await actionInput() : undefined,
  }));
  if (a === "asset" && (b === "status" || b === "report")) {
    if (!c) throw new Error("asset status/report requires an action id");
    return print(await client.call(`asset.${b}`, { sessionId: required("session"), siteId: flag("site"), actionId: c, reason: b === "report" ? required("reason") : undefined }));
  }
  if (a === "registry" && b === "build") {
    const { buildRegistry } = await import("../registry/build");
    return print(await buildRegistry(config));
  }
  if (a === "site" && b === "init") {
    let host = flag("host");
    if (!host && flag("session")) {
      const snap: any = await client.call("page.snapshot", { sessionId: flag("session"), save: false });
      host = new URL(snap.snapshot.url).hostname;
    }
    if (!host) throw new Error("site init requires --host or --session");
    const { initSite } = await import("../site-scaffold");
    return print(await initSite(config, required("id"), host, flag("name")));
  }
  if (a === "site" && b === "validate") {
    const { validateSites } = await import("../site-validate");
    return print(await validateSites(config, flag("id")));
  }
  if (a === "metrics" && b === "summary") {
    const { metricsSummary } = await import("../runtime/metrics");
    return print(await metricsSummary(config));
  }
  if (a === "baseline" && b === "record") {
    const { recordBaseline } = await import("../runtime/baseline");
    return print(await recordBaseline(config, {
      task: required("task"), site: flag("site"), durationMs: Number(required("duration-ms")),
      llmCalls: flag("llm-calls") ? Number(flag("llm-calls")) : undefined,
      browserActions: flag("browser-actions") ? Number(flag("browser-actions")) : undefined,
      success: required("success").toLowerCase() === "true", notes: flag("notes")
    }));
  }
  if (a === "baseline" && b === "summary") {
    const { baselineSummary } = await import("../runtime/baseline");
    return print(await baselineSummary(config));
  }

  if (a === "test" && b === "snapshot") {
    const { loadSite } = await import("../engine/site-loader");
    const { detectStateOffline } = await import("../engine/offline");
    const site = await loadSite(config, required("site"));
    const snapshot = JSON.parse(await fs.readFile(required("file"), "utf8")) as PageSnapshot;
    return print({ site: site.definition.site.id, ...detectStateOffline(snapshot, site.definition) });
  }

  throw new Error(`Unknown command: ${argv.join(" ")}`);
}

main().catch((error: any) => {
  console.error(JSON.stringify({ ok: false, error: error?.message || String(error) }, null, 2));
  process.exitCode = 1;
});
