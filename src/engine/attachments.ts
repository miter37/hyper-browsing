import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { ElementHandle, FileChooser, Page } from "playwright";
import { z } from "zod";
import { referencesFor, REFERENCE_GUARD, type ActionTarget } from "../runtime/references";
import { checkPage, InputPaused, pacedInput } from "./input-pacing";
import { riskFromTarget } from "./risk";

const request = z.object({
  ref: z.string().regex(/^@?e\d+$/),
  files: z.array(z.string().min(1).max(32767)).min(1).max(100),
  chooser: z.boolean().optional(),
  confirmed: z.literal(true),
}).strict();

class AttachmentError extends Error {}
const risk = "external_write" as const;
const hints = {
  uncertain: "Check the page for a file, progress or a draft. Do not repeat this attachment.",
  selected: "The page received the file selection. Check site progress separately before closing the tab. Publication is a separate action.",
};

type FileInfo = { path: string; name: string; size: number; modified: number };
type NodeHandle = ElementHandle<HTMLElement | SVGElement>;

// Keep file bytes out of RPC arguments and diagnostics. No globbing, directory traversal
// for recursive attachment, or expanding paths supplied by the page.
async function inspectFiles(files: string[]): Promise<FileInfo[]> {
  const seen = new Set<string>();
  const result: FileInfo[] = [];
  for (const file of files) {
    if (!path.isAbsolute(file) || file.includes("\0") || /^[\\/]{2}/.test(file) ||
        (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(":"))))
      throw new AttachmentError("absolute_local_path_required");
    const stat = await lstat(file).catch(() => null);
    if (!stat?.isFile()) throw new AttachmentError("file_unavailable");
    const resolved = await realpath(file).catch(() => "");
    if (!resolved || /^[\\/]{2}/.test(resolved)) throw new AttachmentError("file_unavailable");
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) throw new AttachmentError("duplicate_file");
    seen.add(key);
    result.push({ path: resolved, name: path.basename(resolved), size: stat.size, modified: stat.mtimeMs });
  }
  return result;
}

const media: Record<string, string> = {
  mp4:"video/mp4", mov:"video/quicktime", m4v:"video/x-m4v", webm:"video/webm", avi:"video/x-msvideo",
  mkv:"video/x-matroska", mpg:"video/mpeg", mpeg:"video/mpeg", wmv:"video/x-ms-wmv", flv:"video/x-flv",
  jpg:"image/jpeg", jpeg:"image/jpeg", png:"image/png", gif:"image/gif", webp:"image/webp", svg:"image/svg+xml",
  mp3:"audio/mpeg", wav:"audio/wav", m4a:"audio/mp4", ogg:"audio/ogg", flac:"audio/flac",
  pdf:"application/pdf", txt:"text/plain", csv:"text/csv", json:"application/json", zip:"application/zip",
};

function accepts(accept: string, name: string) {
  const ext = path.extname(name).slice(1).toLowerCase();
  const mime = Object.hasOwn(media, ext) ? media[ext] : "";
  return !accept.trim() || accept.toLowerCase().split(",").some(raw => {
    const type = raw.trim();
    return type === "*/*" || type === "*" || (type.startsWith(".") && name.toLowerCase().endsWith(type)) ||
      (!!mime && (type === mime || type === mime.split("/")[0] + "/*"));
  });
}

/** Hidden upload controls are absent from ordinary visible-only snapshots. Reuse the
 * same reference pool so a stale document, replaced input or another tab cannot match. */
export async function fileInputs(page: Page) {
  const refs = referencesFor(page);
  const { state, generation } = await refs.snapshotState();
  const fields = page.locator('input[type="file" i]');
  const count = await fields.count();
  const inputs = [];
  for (let i = 0; i < Math.min(count, 60); i++) {
    const handle = await fields.nth(i).elementHandle({timeout: 600}) as NodeHandle;
    let retained = false;
    try {
      const info = await handle.evaluate((el, {pool, guardSource}) => {
        if (!el.isConnected || !(el instanceof HTMLInputElement) || el.type !== "file") return null;
        const guard = eval("(" + guardSource + ")")(el);
        let saved = pool.ids.get(el);
        if (!saved || saved.guard !== guard) {
          if (pool.next > pool.max) throw new Error("Reference quota reached");
          saved = {id: pool.next++, guard};
          pool.ids.set(el, saved);
        }
        const name = (el.getAttribute("aria-label") || el.labels?.[0]?.innerText || el.title || el.name || el.id || "").trim().slice(0,120);
        return {ref:"e" + saved.id, guard, name, accept:el.accept.slice(0,500), multiple:el.multiple,
          directory:el.webkitdirectory, disabled:el.matches(":disabled") || !!el.closest("[inert],[aria-disabled=true]"),
          hidden:!el.getClientRects().length || getComputedStyle(el).visibility === "hidden", selected:el.files?.length ?? 0};
      }, { pool: state, guardSource: REFERENCE_GUARD });
      if (!info) continue;
      const {guard, ...input} = info;
      refs.retain(input.ref, handle, guard, {tag:"input",name:input.name,disabled:input.disabled}, generation);
      retained = true;
      inputs.push(input);
    } finally { if (!retained) await handle.dispose().catch(() => {}); }
  }
  return {ok:true, origin:await page.evaluate(() => location.origin), inputs, truncated: count > 60};
}

async function openChooser(page: Page, target: ActionTarget, beforeClick: () => void): Promise<NodeHandle> {
  const permitted = await target.evaluate(el => {
    const button = el.closest("button");
    return el.isConnected && el.matches('button,[role=button],label,input[type=button]') &&
      !el.closest('a[href],:disabled,[aria-disabled=true],[inert]') &&
      (!button || button.type === "button" || (!button.form && button.type !== "reset"));
  });
  if (!permitted || await riskFromTarget(target) !== "read") throw new AttachmentError("unsafe_file_trigger");
  const tab = page.mainFrame().page();
  let resolve!: (event?: FileChooser) => void;
  const event = new Promise<FileChooser | undefined>(done => { resolve = done; });
  const listener = (chooser: FileChooser) => resolve(chooser);
  tab.on("filechooser", listener);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    beforeClick();
    await target.click({timeout: 2500});
    timer = setTimeout(() => resolve(), 3500);
    const chooser = await event;
    if (!chooser) throw new AttachmentError("file_chooser_not_opened");
    const input = chooser.element();
    if (await input.ownerFrame() !== page.mainFrame()) throw new AttachmentError("wrong_file_frame");
    return input as NodeHandle;
  } finally {
    clearTimeout(timer);
    tab.off("filechooser", listener);
  }
}

async function deliver(input: NodeHandle, files: FileInfo[], chooser: boolean, beforeSet: () => void) {
  const state = await input.evaluate(el => {
    if (!(el instanceof HTMLInputElement) || el.type !== "file") return null;
    return {connected:el.isConnected, multiple:el.multiple, directory:el.webkitdirectory, accept:el.accept,
      disabled:el.matches(":disabled") || !!el.closest('[aria-disabled=true],[inert]'), selected:el.files?.length};
  });
  if (!state || (!chooser && !state.connected)) throw new AttachmentError("expected_file_input");
  if (state.disabled || state.directory) throw new AttachmentError("file_input_unavailable");
  if (state.selected) throw new AttachmentError("files_already_selected");
  if (!state.multiple && files.length > 1) throw new AttachmentError("multiple_not_allowed");
  if (files.some(f => !accepts(state.accept, f.name))) throw new AttachmentError("file_type_not_accepted");

  // Some sites clear or remove the input in their change handler. Capture selection
  // before bubbling instead of assuming an empty input means that a retry is safe.
  const evidence = await input.evaluateHandle((el, expected) => {
    const field = el as HTMLInputElement;
    const probe = {
      seen: false,
      matches() {
        const actual = field.files;
        return !!actual && actual.length === expected.length &&
          expected.every((f,i) => f.name === actual[i].name && f.size === actual[i].size);
      },
      observe() { probe.seen ||= probe.matches(); },
      stop() {
        field.removeEventListener("input", probe.observe, true);
        field.removeEventListener("change", probe.observe, true);
      },
    };
    field.addEventListener("input", probe.observe, true);
    field.addEventListener("change", probe.observe, true);
    return probe;
  }, files.map(({name,size}) => ({name,size})));
  try {
    beforeSet();
    await input.setInputFiles(files.map(f => f.path), {timeout: 15000});
    const proof = await evidence.evaluate(probe => probe.matches() ? "file_list" : probe.seen ? "selection_event" : null);
    if (!proof) throw new AttachmentError("selection_not_verified");
    return proof;
  } finally {
    await evidence.evaluate(probe => probe.stop()).catch(() => {});
    await evidence.dispose().catch(() => {});
  }
}

export async function attachFiles(page: Page, args: unknown) {
  if ((args as {confirmed?:unknown})?.confirmed !== true)
    return {ok:false, risk, confirmationRequired:true, execution:"not_started", hint:"File selection can start an upload immediately. Confirm the destination and files."};
  const parsed = request.safeParse(args);
  if (!parsed.success) return {ok:false, risk, execution:"not_started", reason:"invalid_attachment"};
  const {ref, files, chooser = false} = parsed.data;
  let clicked = false;
  let attempted = false;
  try {
    const initial = await inspectFiles(files);
    return await pacedInput(page, async () => {
      const target = await referencesFor(page).resolve(ref);
      if (!("locator" in target)) return {...target, risk};
      const pinned = await target.locator.evaluateHandle(el => el) as NodeHandle;
      let input = pinned;
      try {
        if (await pinned.ownerFrame() !== page.mainFrame()) throw new AttachmentError("wrong_file_frame");
        if (chooser) {
          input = await openChooser(page, target.locator, () => { clicked = true; });
          await checkPage(page);
        }
        const current = await inspectFiles(files);
        if (current.some((f,i) => f.path !== initial[i].path || f.size !== initial[i].size || f.modified !== initial[i].modified))
          throw new AttachmentError("file_changed");
        const proof = await deliver(input, current, chooser, () => { attempted = true; });
        return {ok:true, risk, execution:"completed", outcome:"FILES_SELECTED", proof, count:current.length,
          bytes:current.reduce((n,f) => n + f.size, 0), hint:hints.selected};
      } finally {
        if (input !== pinned) await input.dispose().catch(() => {});
        await pinned.dispose().catch(() => {});
      }
    });
  } catch (error) {
    return {ok:false, risk, execution:attempted ? "outcome_unknown" : clicked ? "partial" : "not_started",
      reason:error instanceof AttachmentError ? error.message : error instanceof InputPaused ? error.reason : "attachment_failed",
      hint:attempted ? hints.uncertain : "Inspect the current upload dialog and file inputs before continuing."};
  }
}
