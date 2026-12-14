import { pacedInput, checkPage } from '../engine/input-pacing';
import type { Page } from "playwright";
import { captureSnapshot, type PageSnapshot, type SnapshotElement } from "./snapshot";
import { DEEP_WALK_JS, settle } from "../engine/page-state";

export interface AnnoyanceResult {
  dismissedCount: number;
  actions: string[];
  // Dismiss-like buttons left alone because nothing showed they belong to a consent banner or a popup.
  skipped: string[];
  // Keyword-matched fixed overlays that were found but not hidden (hidden only with consent text or forceHide).
  overlays: string[];
}

const DISMISS_MARK = "data-hb-dismiss";

// Page script for pass 1 (a source string: tsx would wrap named inner functions in `__name`, absent in the page).
const DISMISS_SCAN_SCRIPT = `(mark) => {
    const ACCEPT = ["동의", "모두 동의", "동의합니다", "수락", "확인", "accept", "accept all", "accept all cookies",
      "i agree", "agree", "allow all", "allow all cookies", "ok", "got it"];
    const DISMISS = ["닫기", "다음에", "나중에 하기", "오늘 하루 보지 않기", "close", "dismiss", "not now", "maybe later",
      "no thanks", "×", "✕"];
    const CONSENT_TEXT = /cookie|consent|gdpr|privacy|tracking|쿠키|개인정보|동의/i;
    const DIALOG = "dialog, [role=dialog], [role=alertdialog], [aria-modal=true]";
    const CLOSE_LABEL_KO = /(창|팝업|레이어|배너|알림|안내|모달|대화상자|메시지)\\s*닫기\\.?$/;
    const CLOSE_LABEL_EN = /^(close|dismiss)( (the|this))?( [\\w-]+){0,3} (dialog|modal|popup|pop-up|window|banner|message|notification|overlay|panel|info|information|prompt|tooltip|ad)\\.?$/i;
    const clean = (s) => (s || "").replace(/\\s+/g, " ").trim();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
    };
    const overlayOf = (el) => {
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        if (n.matches(DIALOG)) return n;
        const pos = getComputedStyle(n).position;
        if (pos === "fixed" || pos === "sticky") return n;
      }
      return null;
    };
    const hasUserInput = (root) => Array.from(root.querySelectorAll("input, textarea, select")).some((f) =>
      (f.type === "checkbox" || f.type === "radio") ? false : f.type !== "hidden" && f.type !== "submit" && f.type !== "button" && Boolean(f.value));
    const describe = (el, text) => \`\${el.tagName.toLowerCase()} "\${text.slice(0, 40)}"\`;

    const clicks = [];
    const skipped = [];
    const buttons = Array.from(document.querySelectorAll("button, [role=button], a, input[type=button], input[type=submit]"));
    for (const el of buttons) {
      if (!visible(el)) continue;
      const text = clean(el.innerText || el.value || "");
      const aria = clean(el.getAttribute("aria-label"));
      const phrase = (text || aria).toLowerCase();
      const isAccept = ACCEPT.includes(phrase);
      const exactClose = DISMISS.includes(phrase) || DISMISS.includes(aria.toLowerCase()) ||
        el.matches(".modal-close, .popup-close, [data-testid='close-button']");
      // A descriptive close label ("Close sign-in info dialog", "혜택 안내 창 닫기.") names the thing it closes.
      // It counts only inside a real dialog, never on a sticky bar, and never for "Close account"-style actions.
      const label = aria || text;
      const labelledClose = label.length <= 60 && (CLOSE_LABEL_KO.test(label) || CLOSE_LABEL_EN.test(label));
      const isClose = exactClose || labelledClose;
      if (!isAccept && !isClose) continue;
      const overlay = overlayOf(el);
      if (!isAccept && !exactClose && !(overlay && overlay.matches(DIALOG))) continue;
      const consent = Boolean(overlay && CONSENT_TEXT.test(clean(overlay.innerText).slice(0, 2000)));
      if (isAccept && !consent) {
        if (!isClose) { skipped.push(\`\${describe(el, text || aria)}: no cookie/consent overlay around it\`); continue; }
      }
      if (!overlay) { skipped.push(\`\${describe(el, text || aria)}: not inside a dialog or fixed overlay\`); continue; }
      if (!consent && hasUserInput(overlay)) { skipped.push(\`\${describe(el, text || aria)}: its overlay holds filled fields\`); continue; }
      el.setAttribute(mark, String(clicks.length));
      clicks.push({ id: clicks.length, what: \`\${consent ? "consent" : "popup"} \${describe(el, text || aria)}\` });
    }
    return { clicks, skipped };
}`;

// Page script for pass 2: keyword-matched fixed overlays; hide consent ones (or all with forceHide), report the rest.
const OVERLAY_SCAN_SCRIPT = `(forceHide) => {
    const overlayKeywords = ["cookie", "consent", "gdpr", "modal", "dialog", "popup", "banner", "overlay", "backdrop"];
    const CONSENT_TEXT = /cookie|consent|gdpr|privacy|tracking|쿠키|개인정보|동의/i;
    let hidden = 0;
    const reported = [];
    for (const el of Array.from(document.querySelectorAll("div, section, aside"))) {
      const style = window.getComputedStyle(el);
      const isFixedOrAbsolute = style.position === "fixed" || (style.position === "absolute" && parseInt(style.zIndex, 10) > 100);
      if (!isFixedOrAbsolute || style.display === "none") continue;
      const idClass = (el.id + " " + el.className).toLowerCase();
      if (!overlayKeywords.some((kw) => idClass.includes(kw))) continue;
      const consent = CONSENT_TEXT.test((el.innerText || "").slice(0, 2000));
      const box = el.getBoundingClientRect();
      const inert = box.width * box.height < 1 || style.opacity === "0" || style.visibility === "hidden" || style.pointerEvents === "none";
      if (inert && !forceHide) continue;
      if (forceHide || consent) {
        // Some consent managers mount a separate full-screen shield beside the banner.
        // Only hide a decorative sibling owned by this consent container.
        const owner = el.parentElement;
        if (consent && owner && owner !== document.body && /cookie|consent|gdpr/i.test(owner.id + " " + owner.className)) {
          for (const layer of owner.children) {
            if (layer === el || !(layer instanceof HTMLDivElement) || layer.childElementCount ||
                layer.textContent.trim() || layer.matches('[role],[tabindex],[aria-label]') ||
                !/backdrop|dark-filter|scrim/i.test(layer.className)) continue;
            const bounds = layer.getBoundingClientRect();
            if (getComputedStyle(layer).position === "fixed" && bounds.left <= 0 && bounds.top <= 0 &&
                bounds.right >= document.documentElement.clientWidth && bounds.bottom >= document.documentElement.clientHeight) {
              layer.style.display = "none";
              hidden++;
            }
          }
        }
        el.style.display = "none";
        hidden++;
      } else {
        reported.push(\`\${el.tagName.toLowerCase()}\${el.id ? "#" + el.id : ""} .\${String(el.className).split(/\\s+/).slice(0, 2).join(".")}\`);
      }
    }
    // A modal's scroll lock is released only when something was actually hidden.
    if (hidden > 0 && document.body.style.overflow === "hidden") document.body.style.overflow = "auto";
    return { hidden, reported: reported.slice(0, 20) };
}`;

/**
 * 1. dismissAnnoyances
 * Closes cookie banners and popups, acting only on page evidence:
 * - an accept button ("Accept all", "동의", "확인", ...) is clicked only inside an overlay whose text is about
 *   cookies/consent/privacy;
 * - a close button ("Close", "닫기", "Not now", ...) is clicked only inside an overlay (dialog, aria-modal,
 *   fixed/sticky) that holds no field the user has already filled;
 * - button text must equal the phrase ("Close account" is not "Close").
 * Keyword-matched overlays are hidden only when they show consent text, or with forceHide; otherwise reported.
 */
export async function dismissAnnoyances(page: Page, options: { forceHide?: boolean; fast?: boolean } = {}): Promise<AnnoyanceResult> {
  await checkPage(page);
  const actions: string[] = [];

  // Pass 1: mark evidence-backed consent / close buttons in the page, then click them with real input.
  const found = await page.evaluate(`(${DISMISS_SCAN_SCRIPT})(${JSON.stringify(DISMISS_MARK)})`)
    .catch(() => ({ clicks: [] as Array<{ id: number; what: string }>, skipped: [] as string[] })) as
    { clicks: Array<{ id: number; what: string }>; skipped: string[] };

  for (const c of found.clicks) {
    const el = page.locator(`[${DISMISS_MARK}="${c.id}"]`).first();
    if (!(await el.isVisible().catch(() => false))) continue; // an earlier click already closed it
    const ok = await pacedInput(page, async () => {
      if (!(await el.isVisible())) return false;
      return el.click({ timeout: 500 }).then(() => true).catch(() => false);
    });
    if (ok) {
      actions.push(`Clicked: ${c.what}`);
      await page.waitForTimeout(options.fast ? 150 : 300);
    }
  }
  await page.evaluate((mark) => document.querySelectorAll(`[${mark}]`).forEach((el) => el.removeAttribute(mark)), DISMISS_MARK).catch(() => {});

  // Pass 2: remaining keyword-matched fixed overlays. Hide only consent overlays (or everything with forceHide).
  const pass2 = await page.evaluate(`(${OVERLAY_SCAN_SCRIPT})(${Boolean(options.forceHide)})`)
    .catch(() => ({ hidden: 0, reported: [] as string[] })) as { hidden: number; reported: string[] };

  if (pass2.hidden > 0) {
    actions.push(`Hid ${pass2.hidden} overlay elements (${options.forceHide ? "forceHide" : "cookie/consent text"})`);
  }

  return {
    dismissedCount: actions.length,
    actions,
    skipped: found.skipped.slice(0, 20),
    overlays: pass2.reported,
  };
}

export interface FormFieldInfo {
  tag: string;
  name?: string;
  id?: string;
  type?: string;
  label?: string;
  // fieldset legend / group name around the field
  group?: string;
  placeholder?: string;
  required: boolean;
  value?: string;
  selectedText?: string;
  checked?: boolean;
  role?: string;
  hidden?: true;
}

export interface FormInfo {
  formId?: string;
  formName?: string;
  action?: string;
  method?: string;
  fields: FormFieldInfo[];
  submitButton?: { tag: string; text?: string; role?: string };
}

// Page script for analyzeForms (a source string: tsx would wrap named inner functions in `__name`).
// Walks open shadow roots too; lists custom comboboxes ([role=combobox], aria-haspopup=listbox) with their shown value.
const FORMS_SCRIPT = `(() => {
  ${DEEP_WALK_JS}
  function clean(s) { return (s || "").replace(/\\s+/g, " ").trim(); }
  function shown(el) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none";
  }
  function labelText(label) {
    const clone = label.cloneNode(true);
    clone.querySelectorAll("input, select, textarea, button, option").forEach((c) => c.remove());
    return clean(clone.textContent);
  }
  function byIds(el, attr) {
    const ids = (el.getAttribute(attr) || "").split(/\\s+/).filter(Boolean);
    const root = el.getRootNode();
    return clean(ids.map((id) => { const t = root.getElementById ? root.getElementById(id) : document.getElementById(id); return t ? t.textContent : ""; }).join(" "));
  }
  const containers = [];
  const byContainer = new Map();
  deepWalk((el) => {
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE") return false;
    const native = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
    const custom = !native && (el.getAttribute("role") === "combobox" || el.getAttribute("aria-haspopup") === "listbox");
    if (!native && !custom) return;
    if (native && el.type === "hidden") return;
    const form = el.closest("form") || null;
    if (!byContainer.has(form)) { byContainer.set(form, []); containers.push(form); }
    const label = clean(el.getAttribute("aria-label")) || (el.getAttribute("aria-labelledby") ? byIds(el, "aria-labelledby") : "") ||
      (el.labels && el.labels[0] ? labelText(el.labels[0]) : "") || undefined;
    const groupEl = el.closest("fieldset, [role=group], [role=radiogroup]");
    const group = groupEl ? (clean((groupEl.querySelector(":scope > legend") || {}).textContent) || clean(groupEl.getAttribute("aria-label")) || undefined) : undefined;
    const auto = String(el.getAttribute("autocomplete") || "").toLowerCase();
    const secret = el.type === "password" || auto.startsWith("cc-") || auto === "one-time-code" || /\\b(cvc|cvv|otp|ssn)\\b/i.test((el.name || "") + " " + (el.id || ""));
    const field = {
      tag: tag.toLowerCase(),
      role: custom ? "combobox" : undefined,
      name: el.name || undefined,
      id: el.id || undefined,
      type: native ? (el.type || undefined) : undefined,
      label,
      group: group ? group.slice(0, 80) : undefined,
      placeholder: el.getAttribute("placeholder") || undefined,
      required: Boolean(el.required || el.getAttribute("aria-required") === "true"),
      value: custom ? (clean(el.value || el.textContent).slice(0, 80) || undefined)
        : secret ? (el.value ? "[HIDDEN]" : undefined) : (el.value || undefined),
      selectedText: tag === "SELECT" ? (Array.from(el.selectedOptions).map((o) => clean(o.textContent)).filter(Boolean).join(", ") || undefined) : undefined,
      checked: el.type === "checkbox" || el.type === "radio" ? Boolean(el.checked) : undefined,
      hidden: shown(el) ? undefined : true,
    };
    byContainer.get(form).push(field);
  });
  return containers.map((form) => {
    const fields = byContainer.get(form);
    const root = form || document.body;
    const btn = root.querySelector("button[type='submit'], input[type='submit'], button");
    return {
      formId: form ? (form.id || undefined) : "implicit_form",
      formName: form ? (form.getAttribute("name") || form.getAttribute("aria-label") || undefined) : undefined,
      action: form ? (form.action || undefined) : undefined,
      method: form ? (form.method || undefined) : undefined,
      fields,
      submitButton: btn ? { tag: btn.tagName.toLowerCase(), text: clean(btn.innerText) || btn.getAttribute("value") || btn.getAttribute("aria-label") || undefined, role: btn.getAttribute("role") || undefined } : undefined,
    };
  });
})()`;

/**
 * 2. analyzeForms
 * Inspects input forms (including inside open shadow roots and custom comboboxes): fields, labels, groups,
 * current values (secret ones hidden), and submit buttons.
 */
export async function analyzeForms(page: Page): Promise<{ formsCount: number; forms: FormInfo[] }> {
  const forms = (await page.evaluate(FORMS_SCRIPT).catch(() => [])) as FormInfo[];
  return {
    formsCount: forms.length,
    forms,
  };
}

export interface ListItem { title?: string; href?: string; text: string }

// Page script for listItems: the largest run of same-shaped siblings that each hold a link or a heading
// (result cards, table rows, list items), read item by item. Walks open shadow roots.
const LIST_SCRIPT = `(roots, opts) => {
  if (roots.length !== 1) return { ok: false, reason: roots.length ? "ambiguous" : "no_match", execution: "not_started" };
  ${DEEP_WALK_JS}
  function clean(s) { return (s || "").replace(/\\s+/g, " ").trim(); }
  function shown(el) {
    const st = getComputedStyle(el);
    if (st.display === "contents") return Array.from(el.shadowRoot ? el.shadowRoot.children : el.children).some((c) => shown(c));
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return st.visibility !== "hidden" && st.display !== "none";
  }
  function shape(el) { return el.tagName + "." + Array.from(el.classList).slice(0, 2).sort().join("."); }
  // Items may be web components whose content lives in their own shadow root.
  // An item is a unit: one element, or the sibling rows that together form one record.
  function q(u, sel) {
    for (const k of u) { const hit = k.matches(sel) ? k : k.querySelector(sel) || (k.shadowRoot ? k.shadowRoot.querySelector(sel) : null); if (hit) return hit; }
    return null;
  }
  function links(u) {
    const out = [];
    for (const k of u) { if (k.matches("a[href]")) out.push(k); out.push(...k.querySelectorAll("a[href]")); if (k.shadowRoot) out.push(...k.shadowRoot.querySelectorAll("a[href]")); }
    return out;
  }
  // The accessible name a screen reader gives the item: heading, then the main link's name, then the card's.
  function nameOf(n) {
    if (!n) return "";
    const root = n.getRootNode();
    const byIds = (n.getAttribute("aria-labelledby") || "").split(/\\s+/).filter(Boolean)
      .map((id) => root.getElementById ? (root.getElementById(id) || {}).innerText || "" : "").join(" ");
    return clean(n.getAttribute("aria-label") || byIds || "");
  }
  // First visible line: drops visually hidden helper text such as "opens in a new window".
  function firstLine(n) { return n ? clean(((n.innerText || n.textContent || "").split("\\n").find((l) => l.trim())) || "") : ""; }
  function titleOf(u, h, a) {
    if (h) return nameOf(h) || firstLine(h);
    // An item often links to its page twice, through an image ("이미지 보기", "View image") and through its name:
    // among the links to the item's own address, the longest name is the title.
    const all = links(u);
    const main = all.find((l) => /^https?:/.test(l.href) && !/^(#|javascript:)/i.test(l.getAttribute("href") || ""));
    const named = all.filter((l) => !main || l.href === main.href)
      .map((l) => nameOf(l) || firstLine(l) || clean(l.getAttribute("title"))).filter((t) => t.length > 1)
      .sort((x, y) => y.length - x.length);
    if (named.length) return named[0];
    for (const l of all) { const t = nameOf(l) || firstLine(l) || clean(l.getAttribute("title")); if (t.length > 1) return t; }
    for (const k of u) { const t = nameOf(k); if (t) return t.replace(/,\\s*[^,]{1,12}$/, ""); }
    const img = q(u, "img[alt]");
    return img && clean(img.getAttribute("alt")) ? clean(img.getAttribute("alt")) : (a ? firstLine(a) : firstLine(u[0]));
  }
  function textOf(u) { return clean(u.map((k) => k.innerText || (k.shadowRoot ? k.shadowRoot.textContent : "")).join(" ")); }
  function headingOf(k) { return q(k, "h1, h2, h3, h4, h5, h6, [role=heading]"); }
  const query = (opts.query || "").toLowerCase();
  const CHROME = "nav, header, footer, aside, [role=navigation], [role=banner], [role=contentinfo], [role=complementary], [role=menu], [role=menubar]";
  const groups = [];
  const controlRoots = new Set();
  deepWalk((el) => {
    if (controlRoots.has(el)) return false;
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "HEAD") return false;
    // Site chrome (nav menus, header, footer, sidebars) repeats links too, but is never the result list.
    if (el.matches(CHROME) || el.closest(CHROME)) return false;
    // Only rendered siblings count: zero-height spacers and slots repeat more often than the cards around them.
    const kids = Array.from(el.children).filter((k) => shown(k));
    if (kids.length < 3) return;
    const counts = {};
    for (const k of kids) counts[shape(k)] = (counts[shape(k)] || 0) + 1;
    const repeated = Object.keys(counts).filter((s) => counts[s] >= 3).sort((a, b) => counts[b] - counts[a]);
    if (!repeated.length) return;
    const candidates = repeated.map((s) => kids.filter((k) => shape(k) === s).map((k) => [k]));
    // Striped records: one item spread over a repeating run of sibling shapes (a title row followed by a
    // details row and a spacer). Reading one shape alone would return the details rows without their titles.
    const stripe = repeated.filter((s) => Math.abs(counts[s] - counts[repeated[0]]) <= 2);
    if (stripe.length > 1) {
      const seq = kids.filter((k) => stripe.includes(shape(k)));
      const period = stripe.length;
      let periodic = 0;
      for (let i = period; i < seq.length; i++) if (shape(seq[i]) === shape(seq[i - period])) periodic++;
      if (seq.length > period && periodic / (seq.length - period) >= 0.8) {
        const anchor = shape(seq[0]);
        const units = [];
        for (const k of seq) {
          if (shape(k) === anchor) units.push([k]);
          else if (units.length && units[units.length - 1].length < period) units[units.length - 1].push(k);
        }
        candidates.unshift(units);
      }
    }
    for (const units of candidates) {
      // Result rows may hold no link or heading (a flight row opens on click): a control or enough text also counts.
      const items = units.filter((u) => !u.some(k => controlRoots.has(k)) && (q(u, "a[href], h1, h2, h3, h4, h5, h6, [role=heading], button, [role=button], [role=link], [tabindex]") || textOf(u).length >= 40));
      if (items.length < 3) continue;
      const hits = query ? items.filter((k) => textOf(k).toLowerCase().includes(query)).length : 0;
      if (query && !hits) continue;
      const sample = items.slice(0, 5);
      const textLen = sample.reduce((sum, k) => sum + textOf(k).length, 0) / sample.length;
      const inMain = Boolean(el.closest("main, [role=main]"));
      // Filter and facet panels repeat too, but their rows are form controls. Result cards link to distinct places.
      const controlSelector = "input[type=checkbox], input[type=radio], input[type=range], [role=checkbox], [role=radio], [role=switch], [role=slider]";
      const controlCounts = items.map((u) => u.reduce((sum, k) => sum + k.querySelectorAll(controlSelector).length + (k.shadowRoot ? k.shadowRoot.querySelectorAll(controlSelector).length : 0), 0));
      const controlRows = controlCounts.filter((n) => n > 0).length / items.length;
      const optionPanels = controlCounts.filter((n) => n > 1).length / items.length;
      const linkedContent = items.filter((u) => { const h = headingOf(u); return q(u, "a[href] img") || (h && (h.closest("a[href]") || h.querySelector("a[href]"))); }).length / items.length;
      const hrefs = items.map((u) => { const l = links(u)[0]; return l ? l.href : ""; }).filter(Boolean);
      const distinctLinks = hrefs.length ? new Set(hrefs).size / items.length : 0;
      // A selectable record can have a short title; independent item links distinguish it from multi-option panels.
      const facetRows = controlRows >= 0.5 && !(linkedContent >= 0.5 || (distinctLinks >= 0.8 && optionPanels < 0.5));
      if (facetRows) { for (const unit of items) for (const node of unit) controlRoots.add(node); continue; }
      const weight = (inMain ? 2 : 1) * (distinctLinks >= 0.8 ? 1.5 : 1);
      groups.push({ el, items, score: ((query ? hits * 100 : 0) + items.length * Math.min(textLen, 400)) * weight });
    }
  }, undefined, roots[0]);
  groups.sort((a, b) => b.score - a.score);
  if (!groups.length) return { found: false, observationComplete: walkDiagnostics.complete };
  const g = groups[0];
  // With a query, return only the items that hold it (the group was already chosen for holding it).
  const kept = query ? g.items.filter((k) => textOf(k).toLowerCase().includes(query)) : g.items;
  const items = kept.slice(opts.offset, opts.offset + opts.limit).map((k) => {
    const h = headingOf(k);
    // Without a heading, an icon-only first link (vote arrow, thumbnail) is not the item's title link.
    const all = links(k);
    const named = all.find((l) => clean(l.innerText || l.textContent).length > 1);
    const a = h || !all.length || clean(all[0].innerText || all[0].textContent) ? all[0] : (named || all[0]);
    return {
      title: (titleOf(k, h, a) || "").slice(0, 120) || undefined,
      // "#" and javascript: links are click handlers, not addresses.
      href: a && !/^(#|javascript:)/i.test(a.getAttribute("href") || "") ? a.href : undefined,
      text: textOf(k).slice(0, 500),
    };
  });
  const c = g.el;
  return {
    found: true,
    container: c.tagName.toLowerCase() + (c.id ? "#" + c.id : "") + (c.classList.length ? "." + Array.from(c.classList).slice(0, 2).join(".") : ""),
    total: kept.length,
    offset: opts.offset,
    nextOffset: opts.offset + items.length < kept.length ? opts.offset + items.length : undefined,
    observationComplete: walkDiagnostics.complete,
    items,
    otherGroups: groups.length - 1,
  };
}`;

interface ListResult {
  found?: boolean;
  total?: number;
  items?: { title?: string; href?: string; text: string }[];
  offset?: number;
  nextOffset?: number;
  observationComplete?: boolean;
  container?: string;
  otherGroups?: number;
  ok?: boolean;
  reason?: string;
  execution?: string;
  hint?: string;
}

/** Reads a repeated list (search results, cards, rows) as items: {title, href, text}. */
export async function listItems(page: Page, options: { query?: string; limit?: number; offset?: number; selector?: string } = {}): Promise<ListResult> {
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) return { ok: false, reason: "invalid_target", execution: "not_started", hint: "Use a non-negative integer offset." };
  const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit) || 10), 200));
  const opts = { query: options.query || "", offset, limit };
  if (options.selector) {
    // A string passed directly to evaluateAll is evaluated as an expression, not invoked on the matches.
    type Reader = (roots: Element[], options: typeof opts) => ListResult;
    const reader = await page.evaluateHandle<Reader>(`(${LIST_SCRIPT})`);
    try {
      return await page.locator(options.selector).evaluateAll((roots, args) => args.reader(roots, args.opts), { reader, opts });
    } finally {
      await reader.dispose().catch(() => {});
    }
  }
  return page.evaluate<ListResult>(`(${LIST_SCRIPT})([document.documentElement], ${JSON.stringify(opts)})`);
}

export interface SnapshotDiff {
  urlChanged: boolean;
  oldUrl: string;
  newUrl: string;
  titleChanged: boolean;
  oldTitle: string;
  newTitle: string;
  addedElements: SnapshotElement[];
  removedElements: SnapshotElement[];
  // Same element (by tag/role/name/text/testId), different checked/selected/expanded/pressed/disabled state.
  stateChanges: Array<{ element: string; before: Record<string, unknown>; after: Record<string, unknown> }>;
  alertOrErrors: string[];
}

const STATE_FIELDS = ["checked", "selected", "selectedText", "expanded", "pressed", "disabled"] as const;

function stateOf(e: SnapshotElement): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  for (const f of STATE_FIELDS) if (e[f] !== undefined) s[f] = e[f];
  return s;
}

/**
 * 3. compareSnapshots
 * Diffs two snapshots (before and after an action) to pinpoint what changed and if errors appeared.
 */
export function compareSnapshots(before: PageSnapshot, after: PageSnapshot): SnapshotDiff {
  const elKey = (e: SnapshotElement) => `${e.tag}|${e.role || ""}|${e.name || ""}|${e.text || ""}|${e.testId || ""}`;

  const beforeMap = new Set(before.elements.map(elKey));
  const afterMap = new Set(after.elements.map(elKey));

  const addedElements = after.elements.filter((e) => !beforeMap.has(elKey(e)));
  const removedElements = before.elements.filter((e) => !afterMap.has(elKey(e)));

  // Keys that occur once on each side can be paired safely; repeated keys cannot.
  const uniqueByKey = (elements: SnapshotElement[]) => {
    const map = new Map<string, SnapshotElement | null>();
    for (const e of elements) map.set(elKey(e), map.has(elKey(e)) ? null : e);
    return map;
  };
  const beforeUnique = uniqueByKey(before.elements);
  const stateChanges: SnapshotDiff["stateChanges"] = [];
  for (const [key, a] of uniqueByKey(after.elements)) {
    const b = beforeUnique.get(key);
    if (!a || !b) continue;
    const sb = stateOf(b), sa = stateOf(a);
    if (JSON.stringify(sb) !== JSON.stringify(sa)) {
      stateChanges.push({ element: `${a.tag}${a.role ? `[${a.role}]` : ""} ${a.name || a.text || a.testId || ""}`.trim(), before: sb, after: sa });
    }
  }

  // Identify new alert/error messages
  const alertOrErrors: string[] = [];
  for (const el of addedElements) {
    if (el.role === "alert" || el.testId?.includes("error") || el.name?.includes("오류") || el.name?.includes("실패") || el.name?.includes("Error")) {
      alertOrErrors.push(el.text || el.name || JSON.stringify(el));
    }
  }

  return {
    urlChanged: before.url !== after.url,
    oldUrl: before.url,
    newUrl: after.url,
    titleChanged: before.title !== after.title,
    oldTitle: before.title,
    newTitle: after.title,
    addedElements: addedElements.slice(0, 50),
    removedElements: removedElements.slice(0, 50),
    stateChanges: stateChanges.slice(0, 50),
    alertOrErrors,
  };
}

export interface ApiSniffResult {
  endpoint: string;
  method: string;
  status: number;
  contentType: string;
  dataPreview: any;
}

/**
 * 4. sniffApi
 * Sniffs backend API calls (JSON responses) during a specified quiet window.
 */
export async function sniffApi(page: Page, durationMs = 2500): Promise<{ count: number; apis: ApiSniffResult[] }> {
  const captured: ApiSniffResult[] = [];

  const onResponse = async (res: any) => {
    try {
      const url = res.url();
      const contentType = res.headers()["content-type"] || "";
      if (contentType.includes("application/json") || url.includes("/api/") || url.includes(".json")) {
        const text = await res.text().catch(() => "");
        let dataPreview: any = text;
        try {
          const parsed = JSON.parse(text);
          dataPreview = Array.isArray(parsed) ? parsed.slice(0, 3) : parsed;
        } catch {}

        captured.push({
          endpoint: url,
          method: res.request().method(),
          status: res.status(),
          contentType,
          dataPreview,
        });
      }
    } catch {}
  };

  page.on("response", onResponse);
  await page.waitForTimeout(durationMs);
  page.off("response", onResponse);

  return {
    count: captured.length,
    apis: captured.slice(0, 20),
  };
}

/**
 * 5. waitForIdle
 * Intelligently waits for DOM mutations and network calls to settle.
 */
export async function waitForIdle(page: Page, timeoutMs = 10000, minQuietMs = 500): Promise<{ settled: boolean; elapsedMs: number }> {
  const start = Date.now();
  // Network-idle rarely happens on ad/analytics-heavy sites, so it only gets a short look; the DOM going quiet
  // is what tells that rendering has finished.
  await page.waitForLoadState("networkidle", { timeout: Math.min(timeoutMs, 1000) }).catch(() => {});
  const quiet = await settle(page, { quietMs: minQuietMs, maxMs: Math.max(minQuietMs, timeoutMs - (Date.now() - start)) });
  return { settled: quiet.settled, elapsedMs: Date.now() - start };
}

/** Scroll a single viewport or container and report the actual displacement, including a stopped edge. */
export async function scrollPage(
  page: Page,
  options: { direction?: "down" | "up"; distance?: number; times?: number; selector?: string; delayMs?: number; overlap?: boolean } = {}
) {
  const sign = options.direction === "up" ? -1 : 1;
  const times = Math.max(1, Math.min(Math.trunc(options.times || 1), 20));
  let totalDistance = 0;
  let steps = 0;
  let atEdge = false;
  for (let i = 0; i < times; i++) {
    const move = (nodes: Element[], args: { sign: number; distance: number; overlap: boolean; viewport: boolean }) => {
      if (nodes.length !== 1) return { error: nodes.length ? "ambiguous" : "no_match" } as const;
      const el = args.viewport ? document.scrollingElement || nodes[0] : nodes[0];
      const before = el.scrollTop;
      const amount = args.overlap ? Math.max(1, Math.floor(el.clientHeight * 0.8)) : args.distance;
      el.scrollBy({ top: args.sign * amount, behavior: "instant" });
      const atEdge = args.sign < 0 ? el.scrollTop <= 1 : el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
      return { delta: Math.abs(el.scrollTop - before), atEdge };
    };
    const args = { sign, distance: Math.abs(options.distance || 800), overlap: Boolean(options.overlap), viewport: !options.selector };
    const result = await pacedInput(page, () => page.locator(options.selector || "xpath=/html").evaluateAll(move, args))
      .catch(error => ({error: error.reason || "scroll_failed", retryAfterMs: error.retryAfterMs} as const));
    if (!("delta" in result) || result.delta === undefined) return {
      ok: false, reason: result.error, retryAfterMs: "retryAfterMs" in result ? result.retryAfterMs : undefined, execution: steps ? "partial" : "not_started",
      scrolled: totalDistance > 0, times: steps, totalDistance,
    };
    steps++;
    totalDistance += result.delta;
    atEdge = result.atEdge;
    if (!result.delta || i === times - 1) break;
    await page.waitForTimeout(Math.max(0, Math.min(options.delayMs ?? 300, 2000)));
  }
  if (totalDistance) await page.waitForTimeout(200);
  return { scrolled: totalDistance > 0, atEdge, times: steps, totalDistance };
}

/** Positive waits match any suitable node. Negative waits require every match to disappear. */
export async function waitForElement(
  page: Page,
  options: { css?: string; text?: string; timeoutMs?: number; state?: "visible" | "attached" | "hidden" | "detached" } = {}
) {
  const start = Date.now();
  const timeout = options.timeoutMs ?? 5000;
  const state = options.state ?? "visible";
  if (Boolean(options.css?.trim()) === Boolean(options.text?.trim()) ||
      !["visible", "attached", "hidden", "detached"].includes(state) ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > 30000) {
    return { ok: false, found: false, reason: "invalid_target", execution: "not_started",
      hint: "Supply exactly one nonempty css or text, a valid state and a timeout of 1–30000 ms." };
  }
  const selector = options.css || `text=${options.text}`;
  const matches = options.css?.trim() ? page.locator(options.css) : page.getByText(options.text!);
  const candidates = state === "visible" || state === "hidden" ? matches.filter({ visible: true }) : matches;
  const absent = state === "hidden" || state === "detached";
  try {
    await candidates.first().waitFor({ timeout, state: absent ? "detached" : "attached" });
    return { found: true, satisfied: true, state, selector, elapsedMs: Date.now() - start };
  } catch (error) {
    const reason = page.isClosed() ? "page_closed" : error instanceof Error && error.name === "TimeoutError" ? "wait_timeout" : "wait_failed";
    return { found: false, satisfied: false, reason, state, selector, elapsedMs: Date.now() - start };
  }
}
