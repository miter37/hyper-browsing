import type { ElementHandle, Page } from "playwright";
import { InputPaused, pacedInput } from "./input-pacing";
import { z } from "zod";
import { LocatorStrategySchema } from "../schema/site";
import { referencesFor, targetFor, type ActionTarget } from "../runtime/references";
import { resolveUnique } from "./locators";
import { riskFromTarget } from "./risk";
import { calendarRequest, selectDates } from "./calendar";
import { readCounters, readAges, type Counter } from "./travel-controls";

const text = z.string().trim().min(1).max(140);
const field = z.union([z.object({ ref: z.string().regex(/^@?e\d+$/) }).strict(), LocatorStrategySchema]);
const place = z.object({
  kind: z.literal("place"), field, query: text, name: text.optional(), region: text.optional(),
  code: z.string().regex(/^[A-Za-z]{3}$/).optional(),
  options: z.string().trim().min(1).max(300).optional(),
}).strict();
const guests = z.object({
  kind: z.literal("guests"), field: field.optional(), scope: z.string().trim().min(1).max(300).optional(),
  rooms: z.number().int().min(1).max(10).optional(),
  adults: z.number().int().min(1).max(20).optional(),
  children: z.number().int().min(0).max(10).optional(),
  ages: z.array(z.number().int().min(0).max(17)).max(10).optional(),
  infants: z.number().int().min(0).max(10).optional(),
}).strict().refine(v => (v.children === undefined || !v.ages || v.children === v.ages.length) &&
  [v.rooms, v.adults, v.children, v.ages, v.infants].some(x => x !== undefined));
const choice = z.object({ kind: z.literal("choice"), field, label: text }).strict();
const time = z.object({ kind: z.literal("time"), field, value: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/) }).strict();
const request = z.object({
  steps: z.array(z.union([place, guests, choice, time, z.object({
    kind: z.literal("dates"), input: z.unknown().refine(v => calendarRequest.safeParse(v).success),
  }).strict()])).min(1).max(12),
}).strict();

type Field = z.infer<typeof field>;
type Handle = ElementHandle<HTMLElement | SVGElement>;
const clean = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
// A suggestion may put its region on a second line and the selected label on one line.
const placeParts = (s: string) => s.split(/[\r\n,，·|()（）]+/).map(clean).filter(Boolean);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class Stop extends Error {
  constructor(reason: string, readonly details?: unknown) { super(reason); }
}

// One tab lock and action budget. Re-read on every step, never retry a dispatched input.
class TravelForm {
  actions = 0;
  pending = false;
  private deadline = Date.now() + 26000;
  constructor(readonly page: Page) {}

  private async until<T>(read: () => Promise<T | undefined>, reason: string, ms = 1200): Promise<T> {
    const end = Math.min(this.deadline, Date.now() + ms);
    do {
      const value = await read();
      if (value !== undefined) return value;
      await wait(75);
    } while (Date.now() < end);
    throw new Stop(reason);
  }

  private async field<T>(spec: Field, use: (target: ActionTarget) => Promise<T>) {
    if ("ref" in spec) {
      const resolved = await referencesFor(this.page).resolve(spec.ref);
      if (!("locator" in resolved)) throw new Stop("stale_ref");
      return use(resolved.locator);
    }
    const resolved = await resolveUnique(this.page, spec, undefined, 600, spec.within);
    if (!("locator" in resolved)) throw new Stop("ambiguous" in resolved ? "ambiguous_field" : "field_unavailable");
    const node = await resolved.locator.elementHandle({ timeout: 800 });
    try { return await use(targetFor(node)); }
    finally { await node.dispose().catch(() => {}); }
  }

  private async act(target: ActionTarget, action: "click" | "fill" | "select", value = "", guard?: () => Promise<boolean>) {
    return pacedInput(this.page, async () => {
      if (guard && !await guard()) throw new Stop("control_changed");
      await this.dispatch(target, action, value);
    });
  }

  private async dispatch(target: ActionTarget, action: "click" | "fill" | "select", value: string) {
    if (this.actions >= 48 || Date.now() >= this.deadline) throw new Stop("travel_limit");
    const safe = await target.evaluate(el => {
      const button = el.closest("button");
      return el.isConnected && !el.closest('a[href],:disabled,[aria-disabled=true],[inert],[download],[role=link]') &&
        (!button || button.type === "button" || (!button.form && button.type !== "reset")) &&
        !el.matches('input[type=submit],input[type=image],input[type=reset],input[type=password]') &&
        !el.querySelector('a[href],button,input:not([type=hidden]),[role=button]');
    });
    if (!safe || await riskFromTarget(target) !== "read") throw new Stop("unsafe_control");
    this.pending = true;
    if (action === "click") await target.click({ timeout: 1500 });
    if (action === "fill") await target.fill(value, { timeout: 1500 });
    if (action === "select") await target.selectOption({ value }, { timeout: 1500 });
    this.pending = false;
    this.actions++;
  }

  private async select(target: ActionTarget, label: string, age = false) {
    const choices = await target.evaluate(el => {
      if (!(el instanceof HTMLSelectElement) || el.multiple || el.disabled) return [];
      return Array.from(el.options, o => ({ text: o.label, value: o.value, selected: o.selected, disabled: o.matches(":disabled") }));
    });
    const matches = choices.filter(o => !o.disabled && (age ? ageLabel(o.text) === label : clean(o.text) === clean(label)));
    if (matches.length !== 1 || choices.filter(o => o.value === matches[0].value).length !== 1) throw new Stop("option_not_unique");
    const option = matches[0];
    if (!option.selected) await this.act(target, "select", option.value, async () =>
      target.evaluate((el, expected) => {
        if (!(el instanceof HTMLSelectElement)) return false;
        const current = Array.from(el.options).filter(o => o.value === expected.value);
        return current.length === 1 && current[0].label === expected.text && !current[0].matches(":disabled");
      }, option));
    if (await target.inputValue() !== option.value) throw new Stop("option_not_verified");
    return option.text;
  }

  async setTime(spec: z.infer<typeof time>) {
    return this.field(spec.field, async el => {
      const valid = await el.evaluate((node, value) => {
        if (!(node instanceof HTMLInputElement) || node.type !== "time" || node.readOnly || node.disabled) return false;
        const probe = node.cloneNode() as HTMLInputElement;
        probe.value = value;
        return probe.validity.valid;
      }, spec.value);
      if (!valid) throw new Stop("time_unavailable");
      if (await el.inputValue() !== spec.value) await this.act(el, "fill", spec.value);
      await wait(100);
      if (await el.inputValue() !== spec.value) throw new Stop("time_not_verified");
      return spec.value;
    });
  }

  async choose(spec: z.infer<typeof choice>) {
    return this.field(spec.field, target => this.select(target, spec.label));
  }

  async location(spec: z.infer<typeof place>) {
    return this.field(spec.field, async input => {
      const type = await input.evaluate(el => el instanceof HTMLInputElement && !el.readOnly &&
        ["text", "search"].includes(el.type) && !el.autocomplete.match(/password|cc-|email|tel|one-time-code/));
      if (!type) throw new Stop("expected_place_input");
      const open = await input.evaluate(el => document.activeElement === el && el.getAttribute("aria-expanded") === "true");
      if (!open) await this.act(input, "click");
      if (await input.inputValue() !== spec.query) await this.act(input, "fill", spec.query);
      const controls = await input.getAttribute("aria-controls") || await input.getAttribute("aria-owns");
      const options = spec.options ? this.page.locator(spec.options)
        : controls && /^[\w:-]+$/.test(controls)
          ? this.page.locator('[id="' + controls + '"]').locator('[role=option],li:not(:has([role=option]))')
          : this.page.locator('[role=listbox] [role=option], [role=combobox] [role=option], [role=listbox] li:not([role]):not(:has([role=option]))');
      const visible = options.filter({ visible:true });
      const name = placeParts(spec.name || spec.query);
      if (!name.length) throw new Stop("place_not_found");
      const startsWithName = (parts: string[]) => name.every((part, index) => part === parts[index]);
      const code = spec.code?.toLowerCase();
      const region = spec.region && clean(spec.region);
      const matching = (label: string) => {
        const parts = placeParts(label);
        const words = clean(label).split(/[^a-z0-9]+/);
        const exact = startsWithName(parts) || (!!code && name.length === 1 && (name[0] === code || parts.includes(name[0])));
        return exact && (!region || parts.includes(region)) && (!code || words.includes(code));
      };
      let previous = "";
      let candidates: string[] = [];
      const labels = async () => visible.evaluateAll(nodes => nodes.slice(0, 61).map(node =>
        ((node as HTMLElement).innerText || node.getAttribute("aria-label") || "").trim().slice(0, 350)));
      const label = await this.until(async () => {
        candidates = await labels();
        if (candidates.length > 60) throw new Stop("narrow_options");
        const key = JSON.stringify(candidates);
        const stable = previous === key;
        previous = key;
        if (!stable) return;
        const matches = candidates.filter(matching);
        if (matches.length > 1) throw new Stop("ambiguous_place", matches.slice(0, 6));
        return matches[0];
      }, "place_not_found", 3200).catch(error => {
        if (error.message === "place_not_found") throw new Stop(error.message, candidates.slice(0, 6));
        throw error;
      });
      const handles = await visible.elementHandles() as Handle[];
      try {
        const option = handles[candidates.indexOf(label)];
        if (!option || await input.inputValue() !== spec.query ||
            await option.evaluate(el => ((el as HTMLElement).innerText || el.getAttribute("aria-label") || "").trim()) !== label ||
            JSON.stringify(await labels()) !== previous) throw new Stop("options_changed");
        await this.act(targetFor(option), "click", "", async () =>
          await input.inputValue() === spec.query && JSON.stringify(await labels()) === previous &&
          await option.evaluate(el => ((el as HTMLElement).innerText || el.getAttribute("aria-label") || "").trim()) === label);
        const value = await this.until(async () => {
          const display = await input.evaluate(el => el.isConnected ? (el as HTMLInputElement).value : "");
          if (await option.isVisible() && await option.getAttribute("aria-selected") !== "true") return;
          if (await input.getAttribute("aria-expanded") === "true") return;
          const parts = placeParts(display);
          if (!startsWithName(parts) && !(name.length === 1 && parts.includes(name[0])) && !(code && parts.includes(code))) return;
          if (display === spec.query && await input.getAttribute("aria-expanded") !== "false" &&
              await option.getAttribute("aria-selected") !== "true") return;
          return display;
        }, "place_not_verified");
        return { selected: label, value };
      } finally { await Promise.all(handles.map(el => el.dispose().catch(() => {}))); }
    });
  }

  private async counts(scope?: string, change?: { key: Counter; from: number; direction: number }) {
    const rows = await readCounters(this.page, scope);
    if (!rows) throw new Stop("scope_not_unique");
    try {
      const values = await rows.evaluate(items => items.map(({ key, value }) => ({ key, value })));
      const counts: Partial<Record<Counter, number>> = {};
      for (const { key, value } of values) {
        if (counts[key] !== undefined) throw new Stop("ambiguous_counter", key);
        counts[key] = value;
      }
      if (change) {
        if (counts[change.key] !== change.from) throw new Stop("counter_changed", counts);
        const handle = await rows.evaluateHandle((items, { key, direction }) =>
          items.find(row => row.key === key)![direction > 0 ? "plus" : "minus"], change);
        try {
          const target = targetFor(handle as Handle);
          // JS-driven pickers can slide without registering a Web Animation. A click
          // during motion may scroll the document and dismiss the picker.
          await (handle as Handle).waitForElementState("stable", { timeout: 1200 })
            .catch(() => { throw new Stop("counter_not_ready"); });
          if ((await this.counts(scope))[change.key] !== change.from) throw new Stop("counter_changed");
          await this.dispatch(target, "click", "");
        } finally { await handle.dispose().catch(() => {}); }
      }
      return counts;
    } finally { await rows.dispose().catch(() => {}); }
  }

  private async ages(ages: number[], scope?: string) {
    for (const [index, age] of ages.entries()) {
      const fields = await readAges(this.page, scope);
      try {
        if (await fields.evaluate(items => items.length) !== ages.length) throw new Stop("age_fields_not_unique");
        const handle = await fields.evaluateHandle((items, i) => items[i], index);
        try {
          const target = targetFor(handle as Handle);
          if (await target.evaluate(el => el instanceof HTMLSelectElement)) {
            await this.select(target, String(age), true);
          } else if (ageLabel(await target.innerText()) !== String(age)) {
            await this.act(target, "click");
            const options = this.page.locator('[role=option]:visible');
            await this.until(async () => await options.count() || undefined, "age_options_missing");
            const entries = await options.elementHandles();
            try {
              const labels = await Promise.all(entries.map(el => el.innerText()));
              const matches = entries.filter((_, i) => ageLabel(labels[i]) === String(age));
              if (matches.length !== 1) throw new Stop("age_not_unique");
              await this.act(targetFor(matches[0] as Handle), "click");
            } finally { await Promise.all(entries.map(el => el.dispose().catch(() => {}))); }
          }
        } finally { await handle.dispose().catch(() => {}); }
      } finally { await fields.dispose().catch(() => {}); }
    }
    if (ages.length) {
      await this.until(async () => {
        const fields = await readAges(this.page, scope);
        try {
          const labels = await fields.evaluate(items => items.map(el => el instanceof HTMLSelectElement
            ? el.selectedOptions[0]?.label || "" : (el as HTMLElement).innerText));
          return labels.length === ages.length && labels.every((label, i) => ageLabel(label) === String(ages[i])) || undefined;
        } finally { await fields.dispose().catch(() => {}); }
      }, "ages_not_verified");
    }
  }

  async guests(spec: z.infer<typeof guests>) {
    if (spec.field) await this.field(spec.field, async target => {
      const state = await target.evaluate(el => {
        if (!el.matches('button,[role=button],[role=combobox],input[readonly]')) return "unsafe";
        const name = [el.getAttribute("aria-label"), el.textContent, el.getAttribute("placeholder"), el.getAttribute("value")].join(" ");
        if (!/객실|인원|투숙|승객|탑승|성인|여행자|게스트|guest|room|travell?er|adult|passenger|人数|大人/i.test(name)) return "unsafe";
        return el.getAttribute("aria-expanded") === "true" ? "open" : "closed";
      });
      if (state === "unsafe") throw new Stop("expected_guest_control");
      if (state === "closed") await this.act(target, "click");
    });
    const targets = { rooms: spec.rooms, adults: spec.adults, children: spec.children ?? spec.ages?.length, infants: spec.infants };
    const keys = (Object.keys(targets) as Counter[]).filter(k => targets[k] !== undefined);
    let actual = await this.until(async () => {
      const counts = await this.counts(spec.scope);
      return keys.every(k => counts[k] !== undefined) ? counts : undefined;
    }, "counter_not_found");
    for (const key of keys) {
      const wanted = targets[key]!;
      while (actual[key] !== wanted) {
        const from = actual[key]!;
        const direction = Math.sign(wanted - from);
        // Resolve the unique counter after the queue wait. A render may have replaced
        // its buttons in the meantime. Never repeat a click after dispatch.
        await pacedInput(this.page, () => this.counts(spec.scope, { key, from, direction }));
        actual = await this.until(async () => {
          const current = await this.counts(spec.scope);
          if (current[key] === undefined || current[key] === from) return;
          if (current[key] !== from + direction) throw new Stop("unexpected_count", current);
          return current;
        }, "counter_not_changed");
      }
    }
    await wait(140);
    if (spec.ages) await this.ages(spec.ages, spec.scope);
    else if (spec.children) {
      const fields = await readAges(this.page, spec.scope);
      try { if (await fields.evaluate(items => items.length)) throw new Stop("ages_required", actual); }
      finally { await fields.dispose().catch(() => {}); }
    }
    actual = await this.counts(spec.scope);
    if (!keys.every(k => actual[k] === targets[k])) throw new Stop("counts_not_verified", actual);
    return { ...actual, ages: spec.ages };
  }
}

function ageLabel(label: string) {
  if (/^(?:<\s*1|1세 미만|under 1)$/i.test(label.trim())) return "0";
  return label.trim().match(/^(\d{1,2})\s*(?:세|살|歳|years?(?: old)?)?$/i)?.[1];
}

export async function fillTravel(page: Page, input: unknown) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return { ok:false, reason:"invalid_travel_input", execution:"not_started" };
  const form = new TravelForm(page);
  const results: { kind: string; observed: unknown }[] = [];
  const started = Date.now();
  const progress = () => ({ results, actions: form.actions, elapsedMs: Date.now() - started });
  try {
    for (const step of parsed.data.steps) {
      if (Date.now() - started >= 26000) throw new Stop("travel_limit");
      let observed: unknown;
      switch (step.kind) {
        case "place": observed = await form.location(step); break;
        case "guests": observed = await form.guests(step); break;
        case "choice": observed = await form.choose(step); break;
        case "time": observed = await form.setTime(step); break;
        case "dates": {
          const r = await selectDates(page, step.input);
          form.actions += "actions" in r ? r.actions : 0;
          form.pending = r.execution === "outcome_unknown";
          if (!r.ok) throw new Stop(r.reason || "date_not_verified", r);
          observed = r;
        }
      }
      results.push({kind:step.kind, observed});
    }
    return {ok:true, execution:"completed", outcome:"APPLIED", ...progress()};
  } catch (error) {
    return {ok:false, execution:form.pending ? "outcome_unknown" : form.actions ? "partial" : "not_started",
      retryAfterMs:error instanceof InputPaused ? error.retryAfterMs : undefined,
      reason:error instanceof InputPaused ? error.reason : error instanceof Stop ? error.message : "form_changed", details:error instanceof Stop ? error.details : undefined,
      stoppedAt:results.length, hint:"Inspect current fields and continue only unfinished steps. Do not replay uncertain actions.", ...progress()};
  }
}
