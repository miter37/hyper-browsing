import type { ElementHandle, Page } from "playwright";
import { InputPaused, pacedInput } from "./input-pacing";
import { z } from "zod";
import { LocatorStrategySchema } from "../schema/site";
import { referencesFor, targetFor, type ActionTarget } from "../runtime/references";
import { resolveUnique } from "./locators";
import { riskFromTarget } from "./risk";

const iso = z.string().date();
const ref = z.string().regex(/^@?e\d+$/);
const field = z.union([ref, z.object({ ref }).strict().transform(v => v.ref), LocatorStrategySchema]);
export const calendarRequest = z.object({
  start: iso,
  end: iso.optional(),
  startField: field.optional(),
  endField: field.optional(),
  calendar: z.string().trim().min(1).max(512).optional(),
  maxMoves: z.number().int().min(0).max(24).default(18),
}).strict().refine(v => (!v.end || v.end >= v.start) && (!v.endField || v.end));
type Field = z.infer<typeof field>;
type Node = HTMLElement | SVGElement;

const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const pad = (n: number) => String(n).padStart(2, "0");
const monthKey = (y: number, m: number) => m > 0 && m <= 12 ? y + "-" + pad(m) : "";
const monthIndex = (s: string) => Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7));

/** Never infer a year from today's date or guess the order of ambiguous slash dates. */
function dates(text: string): string[] {
  const found: string[] = [];
  const add = (y: number, m: number, d: number) => {
    const key = monthKey(y, m) + "-" + pad(d);
    if (iso.safeParse(key).success && !found.includes(key)) found.push(key);
  };
  for (const m of text.matchAll(/(?:^|\D)(\d{4})\s*[-./년年]\s*(\d{1,2})\s*[-./월月]\s*(\d{1,2})(?!\d)/g)) {
    add(+m[1], +m[2], +m[3]);
  }
  for (const m of text.toLowerCase().matchAll(/\b(?:([a-z]{3,9})\s+(\d{1,2})|(\d{1,2})\s+([a-z]{3,9}))(?:st|nd|rd|th)?,?\s+(\d{4})\b/g)) {
    add(+m[5], months.indexOf((m[1] || m[4]).slice(0, 3)) + 1, Number(m[2] || m[3]));
  }
  for (const m of text.toLowerCase().matchAll(/\b(\d{1,2}),\s*(?:mon|tues|wednes|thurs|fri|satur|sun)day,\s*([a-z]{3,9})\s+(\d{4})\b/g)) {
    add(+m[3], months.indexOf(m[2].slice(0, 3)) + 1, +m[1]);
  }
  return found;
}

function captionMonth(text: string) {
  const numbers = text.match(/(\d{4})\s*(?:[-./년年]|\s)\s*(\d{1,2})(?!\d)/);
  if (numbers) return monthKey(+numbers[1], +numbers[2]);
  const english = text.toLowerCase().match(/\b([a-z]{3,9})\s+(\d{4})\b/);
  return english ? monthKey(+english[2], months.indexOf(english[1].slice(0, 3)) + 1) : "";
}

interface Cell {
  label: string;
  caption: string;
  day: string;
  disabled: boolean;
  selected: boolean;
  other: boolean;
}

function cellDate(cell: Cell) {
  const explicit = dates(cell.label);
  if (explicit.length) {
    if (explicit.length !== 1) return "";
    const day = cell.day.match(/^(\d{1,2})(?:일|日)?$/);
    return day && +day[1] !== Number(explicit[0].slice(-2)) ? "" : explicit[0];
  }
  const month = captionMonth(cell.caption);
  if (!month || cell.other || !/^(?:[1-9]|[012]\d|3[01])(?:일|日)?$/.test(cell.day)) return "";
  return month + "-" + pad(parseInt(cell.day, 10));
}

// Runs in the page. Keep the observed elements as handles, never click by a later DOM index.
function inspect(root: Element, wanted: string) {
  const nodes: Element[] = [];
  const cells: Cell[] = [];
  const navigation: { index: number; direction: number }[] = [];
  const dom = {
    visible(el: Element) {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility === "visible" && !el.closest('[aria-hidden="true"],[inert]');
    },
    caption(el: Element) {
      const jq = el.closest(".ui-datepicker-group, .ui-datepicker");
      if (jq) {
        const header = jq.querySelector(".ui-datepicker-title");
        const y = header?.querySelector(".ui-datepicker-year");
        const m = header?.querySelector(".ui-datepicker-month");
        if (y && m) return (y instanceof HTMLSelectElement ? y.value : y.textContent) + "-" +
          (m instanceof HTMLSelectElement ? Number(m.value) + 1 : parseInt(m.textContent || "", 10));
      }
      for (let parent = el.parentElement, i = 0; parent && i < 8; parent = parent.parentElement, i++) {
        const title = parent.querySelector(':scope > caption, :scope > h2, :scope > h3, :scope > [role="heading"], :scope > .rdp-month_caption, :scope > .react-datepicker__header .react-datepicker__current-month');
        const label = (parent.getAttribute("aria-labelledby") || "").split(/\s+/).map(id => document.getElementById(id)?.textContent).join(" ");
        const value = [label, parent.getAttribute("aria-label"), title?.textContent].find(s => s && s.length < 80 && /\d{4}/.test(s));
        if (value) return value;
        if (parent === root) break;
      }
      return "";
    },
  };
  const grid = 'td, [role="gridcell"], .flatpickr-day, .react-datepicker__day, [data-day], [data-date], [data-iso]';
  const dayControl = 'button, [role="button"]';
  const control = dayControl + ', a[href]';
  const seen = new Set<Element>();
  for (const item of root.querySelectorAll(grid + ', ' + dayControl + ', time[datetime]')) {
    // A grid cell and its nested date control frequently describe the same day.
    const cell = item.closest('td, [role="gridcell"]') || item.closest(grid) || item;
    const child = cell.querySelector(control) || cell.querySelector('[data-date],[data-day],[data-iso],time[datetime]');
    const el = cell.matches(control) ? cell : child || cell;
    if (seen.has(el) || !dom.visible(el)) continue;
    seen.add(el);
    const day = (el.textContent || "").trim().split("\n")[0].trim();
    const numeric = /^\d{1,2}(일|日)?$/.test(day);
    const labels: string[] = [];
    for (const node of cell === el ? [cell] : [cell, el]) {
      for (const attr of node.attributes) {
        // Custom data keys vary. Only consider complete ISO dates on numbered days.
        if (/^(?:data-iso|data-date|data-day|datetime|aria-label|title)$/.test(attr.name) ||
            (numeric && /^data-.*(?:date|day|iso|value)(?:-|$)/.test(attr.name) && /^\d{4}-\d{2}-\d{2}$/.test(attr.value))) {
          labels.push(attr.value);
        }
      }
    }
    if (numeric) {
      for (const child of el.querySelectorAll("[aria-label]")) {
        const label = child.getAttribute("aria-label") || "";
        if (/\d{4}/.test(label)) labels.push(label);
      }
    }
    const label = labels.join(" ");
    if (!/\d{4}/.test(label) && (!numeric || !cell.closest(grid + ', [role=grid], [data-calendar]'))) continue;
    const jq = cell.matches('td[data-handler="selectDay"][data-year][data-month]');
    const caption = jq ? cell.getAttribute("data-year") + "-" + (Number(cell.getAttribute("data-month")) + 1) : dom.caption(cell);
    if (!caption && !/\d{4}/.test(label)) continue;
    const disabled = !!el.closest(':disabled,[aria-disabled="true"],[data-disabled="true"],.disabled,.ui-state-disabled,.flatpickr-disabled,.react-datepicker__day--disabled');
    const selected = !!el.closest('[aria-selected="true"],[aria-pressed="true"],[data-selected="true"],.ui-datepicker-current-day,.selected,.range-start,.range-end') ||
      /(?:^|[.!]\s*)(?:선택한 체크(?:인|아웃) 날짜|selected (?:check[- ]?(?:in|out)|start|end) date)[.! ]*$/i.test(el.getAttribute("aria-label") || "");
    const other = !!el.closest('.ui-datepicker-other-month,.outside,.prevMonthDay,.nextMonthDay,.react-datepicker__day--outside-month,[data-outside="true"]');
    cells.push({ day, label, caption, disabled, selected, other });
    nodes.push(el);
    if (cells.length > 800) break;
  }
  for (const el of root.querySelectorAll(control + ', [data-handler="next"], [data-handler="prev"], .flatpickr-next-month, .flatpickr-prev-month')) {
    const name = (el.getAttribute("aria-label") || el.getAttribute("title") || el.querySelector("svg[aria-label]")?.getAttribute("aria-label") || el.textContent || "").toLowerCase().trim().replace(/\s+/g, "");
    const monthName = name.replace(/[.!]$/, "")
      .replace(/^moveforwardtoswitchto(?:the)?nextmonth$/, "nextmonth")
      .replace(/^movebackwardtoswitchto(?:the)?previousmonth$/, "previousmonth")
      .replace(/^(?:go|move|switch)to(?:the)?/, "")
      .replace(/로(?:전환|이동|넘기기)(?:하려면(?:앞으로|뒤로)이동)?(?:하세요)?$/, "");
    const next = el.matches('.ui-datepicker-next,.flatpickr-next-month,.react-datepicker__navigation--next') ||
      /^(?:nextmonth|다음달|다음월|翌月|次の月|下个月)$/.test(monthName);
    const prev = el.matches('.ui-datepicker-prev,.flatpickr-prev-month,.react-datepicker__navigation--previous') ||
      /^(?:prev(?:ious)?month|이전달|이전월|지난달|前月|前の月|上个月)$/.test(monthName);
    if (next === prev || !dom.visible(el) || el.closest(':disabled,[aria-disabled="true"],.ui-state-disabled')) continue;
    navigation.push({ index: nodes.push(el) - 1, direction: next ? 1 : -1 });
  }
  // Use actual option values only on a recognised calendar header. A select elsewhere on
  // the page (for example a passenger birth year) must never become a navigation control.
  const jumps: { index: number; year: boolean; value: string }[] = [];
  for (const select of root.querySelectorAll<HTMLSelectElement>(".ui-datepicker-title select, .rdp-caption_dropdowns select, .rdp-dropdowns select, .react-datepicker__header select")) {
    if (select.disabled || select.multiple || !dom.visible(select)) continue;
    const year = /year/i.test(select.className + " " + select.getAttribute("aria-label"));
    const month = /month/i.test(select.className + " " + select.getAttribute("aria-label"));
    if (year === month) continue;
    const matches = Array.from(select.options).filter(option => {
      if (option.disabled || option.selected) return false;
      const label = option.label.trim();
      if (year) return label.replace(/[年년]$/, "") === wanted.slice(0, 4);
      const number = /^\d{1,2}[월月]?$/.test(label) ? parseInt(label, 10)
        : "jan feb mar apr may jun jul aug sep oct nov dec".split(" ").indexOf(label.slice(0, 3).toLowerCase()) + 1;
      return number === Number(wanted.slice(5, 7));
    });
    if (matches.length === 1) jumps.push({ index: nodes.push(select) - 1, year, value: matches[0].value });
  }
  // A sliding grid mounts the incoming month before it accepts another click.
  // Ignore animations elsewhere (including perpetual loading indicators).
  const moving = document.getAnimations().some(animation => {
    const effect = animation.effect;
    if (animation.playState !== "running" || !(effect instanceof KeyframeEffect) ||
        !Number.isFinite(effect.getTiming().iterations)) return false;
    const panel = effect.target;
    return !!panel && nodes.some((node, i) => i < cells.length && panel !== node && panel.contains(node));
  });
  return { cells, navigation, nodes, jumps, moving };
}

class CalendarError extends Error {}
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function withField<T>(page: Page, spec: Field, fn: (target: ActionTarget) => Promise<T>) {
  if (typeof spec === "string") {
    const result = await referencesFor(page).resolve(spec);
    if (!("locator" in result)) throw new CalendarError("stale_ref");
    return fn(result.locator);
  }
  const resolved = await resolveUnique(page, spec, undefined, 400, spec.within);
  if (!("locator" in resolved)) throw new CalendarError("ambiguous" in resolved ? "ambiguous_field" : "field_unavailable");
  const handle = await resolved.locator.elementHandle({ timeout: 800 });
  try { return await fn(targetFor(handle)); }
  finally { await handle.dispose().catch(() => {}); }
}

async function readField(target: ActionTarget) {
  const text = await target.evaluate(el => {
    if (!el.isConnected) return null;
    if (el instanceof HTMLInputElement) {
      if (!["text", "date", "search", "tel"].includes(el.type)) return null;
      return el.value;
    }
    if (!el.matches('button,[role="button"],[role="combobox"]')) return null;
    const display = (el.textContent || "").trim();
    const name = el.getAttribute("aria-label") || "";
    return name.includes(display) ? name : display + " " + name;
  });
  if (text === null) throw new CalendarError("not_a_date_field");
  const short = [...text.matchAll(/(\d{1,2})\s*[월月]\s*(\d{1,2})\s*[일日]/g)]
    .map(m => pad(+m[1]) + "-" + pad(+m[2]));
  return { full: dates(text), short };
}

async function checkControl(target: ActionTarget, context?: 'calendar-day') {
  const safe = await target.evaluate(el => {
    const link = el.closest("a[href]");
    const button = el.closest("button");
    return el.isConnected && !el.closest(':disabled,[aria-disabled="true"],[inert],[download]') && (!el.closest('label') || el instanceof HTMLInputElement) &&
      (!button || button.type === "button" || (!button.form && button.type !== "reset")) &&
      (!link || link.getAttribute("href") === "#") && !el.querySelector('input,button,a[href],[role="button"]');
  });
  if (!safe || await riskFromTarget(target, false, context) !== "read") throw new CalendarError("unsafe_calendar_control");
}

type View = Omit<ReturnType<typeof inspect>, "nodes">;
function resolveStep(view: View, date: string) {
  if (view.moving) return { reason: "calendar_moving" };
  const target = date.slice(0, 7);
  const entries = view.cells.map((cell, index) => ({ ...cell, date: cellDate(cell), index }));
  const matches = entries.filter(e => e.date === date && !e.other);
  const visible = [...new Set(entries.filter(e => e.date && !e.other).map(e => e.date.slice(0, 7)))].sort();
  if (!visible.length) return { reason: "calendar_not_found" };
  if (entries.length > 800) return { reason: "scope_required" };
  if (matches.length > 1) return { reason: "ambiguous_date" };
  if (matches.length) {
    if (matches[0].disabled) return { reason: "date_unavailable" };
    return { index: matches[0].index, selected: matches[0].selected };
  }
  const direction = target < visible[0] ? -1 : target > visible.at(-1)! ? 1 : 0;
  if (!direction) return { reason: "date_not_found" };
  if (visible.length === 1) {
    const diffYear = visible[0].slice(0, 4) !== target.slice(0, 4);
    const jumps = view.jumps.filter(j => j.year === diffYear);
    if (jumps.length === 1) return { index: jumps[0].index, jump: jumps[0].value, position: monthIndex(visible[0]), direction };
  }
  const controls = view.navigation.filter(n => n.direction === direction);
  if (controls.length !== 1) return { reason: controls.length ? "ambiguous_navigation" : "month_unavailable" };
  const position = monthIndex(direction > 0 ? visible.at(-1)! : visible[0]);
  return { index: controls[0].index, direction, position };
}

async function observe(page: Page, calendar: string | undefined, date: string) {
  const root = page.locator(calendar || "xpath=/html").filter({ visible: true });
  const count = await root.count();
  if (!count) return { reason: "calendar_not_found" };
  if (count !== 1) throw new CalendarError("ambiguous_calendar");
  const view = await root.evaluateHandle(inspect, date, { timeout: 700 });
  try {
    const data = await view.evaluate(v => ({ cells: v.cells, navigation: v.navigation, jumps: v.jumps, moving: v.moving }));
    const step = resolveStep(data, date);
    if (step.index === undefined) return step;
    const handle = await view.evaluateHandle((v, i) => v.nodes[i], step.index);
    return { ...step, handle: handle as ElementHandle<Node> };
  } finally {
    await view.dispose().catch(() => {});
  }
}

/** Select dates under the daemon's tab lock. A failed range never replays its first click. */
export async function selectDates(page: Page, input: unknown) {
  const spec = calendarRequest.safeParse(input);
  if (!spec.success) return { ok: false, reason: "invalid_dates", execution: "not_started",
    hint: "Use real YYYY-MM-DD dates, end >= start, and an observed date field or an open calendar." };
  const { start, end, startField, endField, calendar, maxMoves } = spec.data;
  const started = Date.now();
  const deadline = started + 30000;
  let moves = 0;
  let actions = 0;
  let pending = false;
  const picked: string[] = [];
  // Choosing dates changes the trigger's name. Read back only its pinned node in
  // this operation. Future actions still have to pass normal reference checks.
  const readbacks = new Map<string, ActionTarget>();
  const scopes = new Map<string, ElementHandle<Element>>();
  const progress = () => ({ moves, actions, picked, elapsedMs: Date.now() - started });
  const remaining = () => {
    const left = deadline - Date.now();
    if (left <= 0) throw new CalendarError("calendar_timeout");
    return Math.min(left, 1500);
  };
  const perform = async (target: ActionTarget, action: { fill?: string; jump?: string; context?: 'calendar-day' } = {}) => {
    const identity = () => target.evaluate(el => el.isConnected ? JSON.stringify([
      el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("data-date"),
      el.closest('table,[role=grid]')?.getAttribute("aria-label"), el.textContent?.slice(0, 100),
      el instanceof HTMLInputElement ? el.value : null,
    ]) : null);
    const original = await identity();
    return pacedInput(page, async () => {
      if (!original || await identity() !== original) throw new CalendarError("calendar_changed");
      await checkControl(target, action.context);
      const blocked = await target.evaluate(el => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        if (!hit || el.contains(hit)) return false;
        return !!hit.closest('iframe,dialog,[role="dialog"],[aria-modal="true"]') || getComputedStyle(hit).position === "fixed";
      });
      if (blocked) throw new CalendarError("calendar_obstructed");
      const timeout = remaining();
      pending = true;
      if (action.fill) await target.fill(action.fill, { timeout });
      else if (action.jump !== undefined) await target.selectOption({ value: action.jump }, { timeout });
      else await target.click({ timeout });
      pending = false;
      actions++;
    });
  };

  async function pick(date: string, trigger?: Field) {
    if (trigger) {
      const done = await withField(page, trigger, async target => {
        if (typeof trigger === "string") readbacks.set(trigger, target);
        const { full: previous } = await readField(target);
        if (!(end && !endField) && previous.length === 1 && previous[0] === date) return true;
        const native = await target.evaluate(el => el instanceof HTMLInputElement && el.type === "date");
        if (native) {
          const allowed = await target.evaluate((el, value) => {
            const input = el as HTMLInputElement;
            const probe = input.cloneNode() as HTMLInputElement;
            probe.value = value;
            return !input.disabled && !input.readOnly && probe.validity.valid;
          }, date);
          if (!allowed) throw new CalendarError("date_unavailable");
          await perform(target, { fill: date });
          return true;
        }
        await perform(target);
        return false;
      });
      if (done) return;
    }

    let last: { direction: number; position: number; jumped: boolean } | undefined;
    let until = Date.now() + 1800;
    for (;;) {
      remaining();
      const step = await observe(page, calendar, date);
      if ("handle" in step) {
        try {
          if (step.direction === undefined) {
            const container = await step.handle.evaluateHandle(el =>
              el.closest('[role="application"],[role="dialog"],dialog,[data-calendar]') || el.closest('[role="grid"],table'));
            const scope = container.asElement();
            if (scope) {
              await scopes.get(date)?.dispose().catch(() => {});
              scopes.set(date, scope);
            } else await container.dispose();
            await perform(targetFor(step.handle), { context: 'calendar-day' });
            return;
          }
          if (last && !last.jumped && last.direction !== step.direction) throw new CalendarError("month_skipped");
          if (!last || (step.position! - last.position) * last.direction > 0) {
            if (moves >= maxMoves) throw new CalendarError("month_limit");
            await perform(targetFor(step.handle), { jump: step.jump });
            last = { direction: step.direction, position: step.position!, jumped: step.jump !== undefined };
            moves++;
            until = Date.now() + 1800;
            continue;
          }
        } finally { await step.handle.dispose().catch(() => {}); }
      } else if (step.reason === "date_unavailable" || step.reason?.startsWith("ambiguous")) {
        throw new CalendarError(step.reason);
      }
      if (Date.now() >= until) throw new CalendarError(step.reason || "month_not_changed");
      await pause(80);
    }
  }

  async function marked(date: string) {
    const step = await observe(page, calendar, date);
    if ("handle" in step) {
      await step.handle.dispose().catch(() => {});
      return Boolean(step.selected);
    }
    // Some range pickers collapse after checkout but keep their selected grid in
    // the DOM. Read only the original container, never click a hidden control.
    const scope = scopes.get(date);
    if (step.reason !== "calendar_not_found" || !scope) return false;
    const labels = await scope.evaluate(root => {
      if (!root.isConnected) return [];
      const cells = root.querySelectorAll('td[aria-selected=true],[role=gridcell][aria-selected=true],button[aria-pressed=true]');
      return Array.from(cells, el => [el, ...el.querySelectorAll("[aria-label]")]
        .map(n => n.getAttribute("aria-label")).join(" "));
    });
    return labels.map(dates).filter(values => values.length === 1 && values[0] === date).length === 1;
  }

  async function verified(date: string, trigger?: Field) {
    if (!trigger) return marked(date);
    const pinned = typeof trigger === "string" && readbacks.get(trigger);
    const { full, short } = pinned ? await readField(pinned) : await withField(page, trigger, readField);
    const expected = end && !endField ? [start, end] : [date];
    if (full.length) return full.length === expected.length && expected.every((value, i) => full[i] === value);
    // A shortened display such as "9월 10일 — 9월 13일" needs independent evidence of the year.
    if (short.length !== expected.length || !expected.every((value, i) => short[i] === value.slice(5))) return false;
    for (const value of expected) if (!await marked(value)) return false;
    return true;
  }

  try {
    if (startField && end && !endField && await verified(start, startField)) {
      return { ok: true, execution: "completed", outcome: "APPLIED", start, end, ...progress() };
    }
    // A range widget can clear or advance the end field as soon as start is picked.
    // Retain the exact node for observation only. Never click a stale reference.
    if (typeof endField === "string") {
      await withField(page, endField, async target => {
        await readField(target);
        readbacks.set(endField, target);
      });
    }
    await pick(start, startField);
    picked.push(start);
    if (end) {
      const endTarget = typeof endField === "string" && readbacks.get(endField);
      const advanced = endTarget && scopes.has(start) && await endTarget.evaluate(el => {
        if (!el.isConnected) return false;
        if (el.getAttribute("aria-expanded") === "true") return "expanded";
        return el instanceof HTMLInputElement && el.readOnly && !el.value ? "cleared" : false;
      });
      const inRange = advanced === "expanded" || (advanced === "cleared" && await marked(start));
      await pick(end, inRange ? undefined : endField);
      picked.push(end);
    }
    const until = Math.min(deadline, Date.now() + 1600);
    let passed = false;
    do {
      const valid = await verified(start, startField) &&
        (!end || (!endField && !!startField) || await verified(end, endField));
      if (valid && passed) return { ok: true, execution: "completed", outcome: "APPLIED", start, end, ...progress() };
      passed = valid;
      await pause(100);
    } while (Date.now() < until);
    throw new CalendarError("date_not_verified");
  } catch (error) {
    return { ok: false, execution: pending ? "outcome_unknown" : actions ? "partial" : "not_started",
      outcome: "UNKNOWN", reason: error instanceof InputPaused ? error.reason : error instanceof CalendarError ? error.message : "calendar_changed",
      retryAfterMs: error instanceof InputPaused ? error.retryAfterMs : undefined,
      hint: error instanceof CalendarError && error.message === "calendar_obstructed"
        ? "Inspect the covering popup or frame before continuing. Check existing dates first."
        : "Inspect the current fields and calendar. Do not replay a partial range. Narrow the calendar selector if needed.", ...progress() };
  } finally {
    await Promise.all([...scopes.values()].map(handle => handle.dispose().catch(() => {})));
  }
}
