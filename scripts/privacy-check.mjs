import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const checks = [
  ["home directory", /(?:\b[a-z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/)(?![<{.$%])[\w.-]+[\\/]/i],
  ["private key", /-----BEGIN (?:\w+ )?PRIVATE KEY-----/],
  ["credential", /\b(?:gh[pousr]_[\w]{24,}|github_pat_[\w]{24,}|sk-[\w-]{24,}|bearer\s+[\w.-]{20,})/i],
  ["credential value", /\b(?:password|access_token|refresh_token|api[_-]?key|client_secret)\b["']?\s*[:=]\s*["'][\w.-]{8,}["']|[?&](?:sessionid|access_token|refresh_token|api[_-]?key|client_secret|password)=[\w.-]{8,}/i],
];
export function privacyFindings(file, additions) {
  const risks = new Set();
  if (/^(?:sites|\.generated)\//i.test(file) && /\.(?:sqlite|har|log|zip|png|jpg|webp|mp4)$/i.test(file)) risks.add("private capture");
  if (/(?:^|\/)(?:\.runtime|browser-profile|\.env(?!\.example$)|cookies?\.json|storageState\.json|notes\.json|asset-state\.json|memory-[\w-]+\.json)(?:$|\/)/i.test(file))
    risks.add("private runtime data");
  for (const line of additions) {
    for (const [name, pattern] of checks) if (pattern.test(line)) risks.add(name);
    if (/^(?:sites\/|\.generated\/)/.test(file)) {
      if (/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i.test(line)) risks.add("email");
      if (/[?&](?:q|query|search|keyword|email|phone|address|token|auth|session|user_id)=(?![{$<])[\w%+.-]+/i.test(line)) risks.add("literal URL input");
      if (/\b(?:profileDirectory|chromeProfileName|userDataDir|--profile)\b\s*["']?[:= ]+\s*["']?[\w-]+/i.test(line)) risks.add("Chrome profile");
    }
  }
  return [...risks];
}

export function checkStaged() {
  const names = git("diff", "--cached", "--no-renames", "--name-only", "-z", "--diff-filter=ACM").split("\0").filter(Boolean);
  let failures = 0;
  for (const name of names) {
    const diff = git("--literal-pathspecs", "diff", "--cached", "--no-renames", "--no-ext-diff", "--no-textconv", "-U0", "--", name);
    const lines = diff.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++ ")).map(line => line.slice(1));
    const risks = privacyFindings(name, lines);
    if (!risks.length) continue;
    failures++;
    console.error(JSON.stringify(name) + " (" + risks.join(", ") + ")");
  }
  if (failures) throw new Error("Review flagged staged changes. Values are omitted for privacy.");
  console.log("Privacy check passed for " + names.length + " staged files.");
}

function install() {
  const hook = git("rev-parse", "--git-path", "hooks/pre-commit").trim();
  const text = '#!/bin/sh\nexec node scripts/privacy-check.mjs\n';
  if (fs.existsSync(hook) && fs.readFileSync(hook, "utf8") === text) return;
  if (git("config", "--list", "--name-only").split("\n").includes("core.hookspath"))
    throw new Error("Custom hook directory. Add node scripts/privacy-check.mjs to the existing pre-commit hook.");
  fs.mkdirSync(path.dirname(hook), {recursive:true});
  fs.writeFileSync(hook, text, {flag:"wx", mode:0o755});
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--install")) install();
  else checkStaged();
}
