import type { Frame, Page, ElementHandle, JSHandle, Locator } from "playwright";
import type { SnapshotElement } from "./snapshot";
import type { LocatorStrategy } from "../schema/site";

export type ActionTarget = Pick<Locator, "evaluate" | "evaluateHandle" | "boundingBox" | "click" | "hover" | "fill" | "press" | "selectOption" | "inputValue" | "getAttribute" | "innerText" | "scrollIntoViewIfNeeded" | "isVisible" | "count">;
export const REFERENCE_GUARD = `(el) => {
  const clean = value => (value || '').replace(/\\s+/g, ' ').trim().slice(0,240);
  const labelled = node => (node.getAttribute('aria-labelledby') || '').split(/\\s+/).filter(Boolean).map(id => clean(node.getRootNode().getElementById?.(id)?.textContent));
  const context = [];
  for (let parent = el.parentElement, depth = 0; parent && depth < 5 && parent.tagName !== 'BODY'; parent = parent.parentElement, depth++) {
    const heading = parent.querySelector('h1,h2,h3,h4,h5,h6,[role="heading"]');
    context.push({id:parent.id,key:parent.getAttribute('data-key'),item:parent.getAttribute('data-id'),name:parent.getAttribute('aria-label'),labelled:labelled(parent),heading:clean(heading?.textContent)});
  }
  return JSON.stringify({tag:el.tagName,id:el.id,item:el.getAttribute('data-id'),key:el.getAttribute('data-key'),role:el.getAttribute('role'),name:el.getAttribute('aria-label'),labelled:labelled(el),href:el.getAttribute('href'),testId:el.getAttribute('data-testid'),placeholder:el.getAttribute('placeholder'),type:el.getAttribute('type'),
    file:el.matches('input[type=file]') ? [el.accept,el.multiple,el.webkitdirectory,el.name,el.form?.action] : undefined,
    text:/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)?null:clean(el.textContent),label:clean(el.labels?.[0]?.textContent),context});
}`;
let nextBlock = 1;
const stores = new WeakMap<Page, Map<Frame, ElementReferences>>();
// Each store issues refs from its own block of a million numbers, so a ref names its store (a page or a frame).
const BLOCK = 1_000_000;
export function normalizeReference(ref: string): string { return /^@?e\d+$/.test(ref) ? ref.replace(/^@/, '') : ref; }

export function targetFor(handle: ElementHandle<HTMLElement | SVGElement>): ActionTarget {
  return {
    evaluate: handle.evaluate.bind(handle), evaluateHandle: handle.evaluateHandle.bind(handle), boundingBox: handle.boundingBox.bind(handle), click: handle.click.bind(handle), hover: handle.hover.bind(handle),
    fill: handle.fill.bind(handle), press: handle.press.bind(handle), selectOption: handle.selectOption.bind(handle),
    inputValue: handle.inputValue.bind(handle), getAttribute: handle.getAttribute.bind(handle), innerText: handle.innerText.bind(handle),
    scrollIntoViewIfNeeded: handle.scrollIntoViewIfNeeded.bind(handle), isVisible: handle.isVisible.bind(handle),
    count: async () => await handle.evaluate(el => el.isConnected).catch(() => false) ? 1 : 0,
  };
}

export class ElementReferences {
  // Scoped to one frame document. A reload at the same URL is a new observation scope.
  private documentId = crypto.randomUUID();
  get observationScope() { return this.documentId; }
  private state?: JSHandle;
  private generation = 0;
  private entries = new Map<string, { handle: ElementHandle<HTMLElement | SVGElement>; guard: string; metadata: SnapshotElement }>();
  constructor(private page: Page) {}

  static forPage(page: Page) {
    const frame = page.mainFrame();
    const tab = frame.page();
    let frames = stores.get(tab);
    if (!frames) {
      const active = new Map<Frame, ElementReferences>();
      stores.set(tab, active);
      frames = active;
      tab.on("framenavigated", f => active.get(f)?.invalidate());
      tab.on("framedetached", f => {
        active.get(f)?.invalidate();
        active.delete(f);
      });
      tab.once("close", () => {
        for (const store of active.values()) store.invalidate();
        active.clear();
      });
    }
    let store = frames.get(frame);
    if (!store) {
      store = new ElementReferences(page);
      frames.set(frame, store);
    }
    return store;
  }

  private invalidate() {
    this.documentId = crypto.randomUUID();
    this.generation++;
    for (const entry of this.entries.values()) void entry.handle.dispose().catch(() => {});
    this.entries.clear();
    if (this.state) void this.state.dispose().catch(() => {});
    this.state = undefined;
  }
  async snapshotState() {
    const generation = this.generation;
    if (!this.state) {
      const base = nextBlock; nextBlock += BLOCK;
      const state = await this.page.evaluateHandle(base => ({ ids: new WeakMap(), next: base, max: base + 999999 }), base);
      if (generation !== this.generation) { await state.dispose(); throw new Error("Snapshot document changed; observe again"); }
      this.state = state;
    }
    return { state: this.state, generation };
  }
  retain(ref: string, handle: ElementHandle<HTMLElement | SVGElement>, guard: string, metadata: SnapshotElement, generation: number) {
    ref = normalizeReference(ref);
    if (generation !== this.generation) { void handle.dispose().catch(() => {}); return; }
    const old = this.entries.get(ref);
    if (old) void old.handle.dispose().catch(() => {});
    this.entries.delete(ref);
    this.entries.set(ref, { handle, guard, metadata });
    // Bound live handles without recycling IDs or resolving evicted references heuristically.
    while (this.entries.size > 1200) {
      const oldest = this.entries.keys().next().value!;
      void this.entries.get(oldest)!.handle.dispose().catch(() => {}); this.entries.delete(oldest);
    }
  }
  metadata(ref: string): SnapshotElement | undefined { return this.entries.get(normalizeReference(ref))?.metadata; }
  // Bind only a unique input that still has its observed accessible label.
  // Use the same node identity, generation and guard as snapshot references.
  async fieldRef(field:{role:string;label:string;locator?:{label?:string;placeholder?:string}}) {
    const spec=field.locator;
    if (!spec || !(spec.placeholder || spec.label)) return;
    const locator=spec.placeholder ? this.page.getByPlaceholder(spec.placeholder,{exact:true}) :
      this.page.getByLabel(spec.label!,{exact:true});
    const {state,generation}=await this.snapshotState();
    const handles=await locator.elementHandles();
    let kept:typeof handles[number]|undefined;
    try {
      if (handles.length!==1) return;
      const node=handles[0];
      const saved=await node.evaluate((el,{state,guardSource,label})=>{
        if (!(el instanceof HTMLInputElement) || !['text','search'].includes(el.type) ||
            el.disabled || el.readOnly || !el.getClientRects().length || el.closest('[hidden],[inert],[aria-hidden=true]')) return;
        const current=el.getAttribute('aria-label') || el.labels?.[0]?.innerText || el.placeholder;
        if (current.replace(/\s+/g,' ').trim()!==label) return;
        const guard=eval('('+guardSource+')')(el);
        let entry=state.ids.get(el);
        if (!entry || entry.guard!==guard) {
          if (state.next>state.max) return;
          entry={id:state.next++,guard};
          state.ids.set(el,entry);
        }
        return {ref:'e'+entry.id,guard};
      },{state:state as JSHandle<any>,guardSource:REFERENCE_GUARD,label:field.label});
      if (!saved || generation!==this.generation) return;
      this.retain(saved.ref,node as ElementHandle<HTMLInputElement>,saved.guard,{tag:'input',ref:saved.ref,role:field.role,name:field.label,...spec},generation);
      kept=node;
      return saved.ref;
    } finally {await Promise.all(handles.filter(h=>h!==kept).map(h=>h.dispose().catch(()=>{})));}
  }
  semanticLocator(ref: string): LocatorStrategy | undefined {
    const e = this.metadata(ref); if (!e) return undefined;
    const scope = e.context ? { within: e.context } : {};
    if (e.testId) return { testId: e.testId, ...scope };
    if (e.role && e.name) return { role: e.role, name: e.name, exact: true, ...scope };
    if (e.placeholder) return { placeholder: e.placeholder, exact: true, ...scope };
    if (e.label) return { label: e.label, exact: true, ...scope };
    if (e.name) return { text: e.name, exact: true, ...scope };
    return undefined;
  }
  async resolve(ref: string): Promise<{ locator: ActionTarget; resolvedBy: "reference" } | { ok: false; reason: "stale_ref"; execution: "not_started"; hint: string }> {
    ref = normalizeReference(ref);
    const entry = this.entries.get(ref);
    // Only the top document may infer a child frame, and only inside this tab.
    if (!entry && this.page.mainFrame().page() === this.page) {
      for (const store of stores.get(this.page)?.values() ?? []) {
        if (store !== this && store.entries.has(ref)) return store.resolve(ref);
      }
    }
    const stale = { ok: false as const, reason: "stale_ref" as const, execution: "not_started" as const, hint: "The observed element is no longer valid. Take a fresh snapshot; do not substitute a similar element." };
    if (!entry) return stale;
    const valid = await entry.handle.evaluate((el, guard) => el.isConnected ? eval(`(${guard})`)(el) : null, REFERENCE_GUARD).catch(() => null);
    if (valid !== entry.guard) { this.entries.delete(ref); await entry.handle.dispose().catch(() => {}); return stale; }
    return { locator: targetFor(entry.handle), resolvedBy: "reference" };
  }
}
export function referencesFor(page: Page) {
  return ElementReferences.forPage(page);
}
