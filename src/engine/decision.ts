import type { Page } from "playwright";
import { actOn } from "./interact";
import { riskFromTarget } from "./risk";
import { referencesFor, type ActionTarget } from "../runtime/references";
import { fieldKey, fieldPlan } from "../runtime/fact-fields";
import { readFacts } from "../runtime/wanted-facts";
import { navigationPreview } from "../runtime/navigation-preview";

type Facts = Extract<Awaited<ReturnType<typeof readFacts>>, {source:string}>;
type Step = NonNullable<Facts["next"]>;
type Panel = Pick<Facts,"found"|"check"|"missing"|"comparison"> & {
  name:string; text?:string; matches?:unknown;
};
const qualified = (field:string,name:string) =>
  field.normalize("NFKC").toLowerCase().startsWith(name.normalize("NFKC").toLowerCase()+" ");

// Only the scanner can nominate a control. The caller's expected name is a
// stale-observation check, never a locator or an instruction to click.
function informational(step:Step) {
  const {name,role}=step.locator;
  if (/\b(?:log ?(?:in|out)|sign ?(?:in|out|up)|disable|enable|cancel|unsubscribe|accept|refuse|allow|deny|reset|install|download|connect|disconnect|remove|join|apply)\b|로그인|로그아웃|해지|탈퇴|설치|인증|승인|취소|동의/i.test(name)) return false;
  return fieldPlan(step.want).every(p =>
    p.panels.some(n=>fieldKey(n)===fieldKey(name)) ||
    (role==="tab" && qualified(p.field,name) && /^[\p{L}\p{N} .+()‐‑–-]{2,48}$/u.test(name)));
}

async function disclosure(target:ActionTarget,step:Step) {
  if (await riskFromTarget(target)!=="read") return false;
  return target.evaluate((el,{role,name})=>{
    if (!(el instanceof HTMLElement) || el.innerText.replace(/\s+/g," ").trim()!==name ||
        el.closest('a,form,[form],[formaction],input,select,label,[contenteditable],[href],[download],[target],[aria-haspopup=true],[disabled],[aria-disabled=true],[onclick],[onmousedown],[onpointerdown],[inert]') ||
        el.matches('[type=submit],[type=reset],[aria-pressed],[aria-checked],[popovertarget],[commandfor]') ||
        el.querySelector('a,button,input,select,[role=link],[onclick]')) return false;
    const id=el.getAttribute("aria-controls")?.trim();
    const region=id && !/\s/.test(id) ? (el.getRootNode() as Document|ShadowRoot).getElementById(id) : null;
    if (region && (region.contains(el) || region.matches('form,dialog,[role=dialog],[role=menu],[role=listbox]'))) return false;
    if (role==="button")
      return !!region && el.matches('button[aria-expanded=false],[role=button][aria-expanded=false]');
    if (!el.matches('[role=tab][aria-selected=false]')) return false;
    const group=el.closest('[role=tablist]');
    return group ? group.querySelectorAll('[role=tab][aria-selected=true]').length===1 : !!region;
  },step.locator);
}

// Stop before making another input once any budget expires. Keep separate
// evidence per panel, including partial results when the next step fails.
export async function resolveFields(page:Page,opts:{
  url:string; panelScope:string; want:string[]; expected?:{role:string;name:string}; heading?:string; activeTab?:string;
}) {
  const panels:Panel[]=[];
  const seen=new Set<string>();
  const refs=referencesFor(page), scope=refs.observationScope;
  const stale=()=>page.url()!==opts.url || refs.observationScope!==scope;
  const deadline=Date.now()+8000;
  const pause=(reason:string,execution="not_started",details?:unknown)=>({
    ok:false,reason,execution,panels,details,observationRequired:true,
  });
  let execution="not_started";
  try {
    if (stale() || opts.panelScope!==scope || !opts.expected) return pause("document_changed");
    const initial=await readFacts(page,{want:opts.want,expand:false});
    if (!("source" in initial)) return pause(initial.unavailable);
    let facts:Facts=initial;
    if (!facts.next || facts.next.locator.name!==opts.expected.name || facts.next.locator.role!==opts.expected.role ||
        facts.activeTab!==opts.activeTab || (opts.heading && facts.heading!==opts.heading)) return pause("observation_changed");
    while (facts.next) {
      if (stale() || facts.incomplete || facts.loading) return pause("observation_changed");
      const step:Step=facts.next;
      const {name,role}=step.locator;
      if (seen.has(fieldKey(name))) return pause("repeated_panel");
      if (seen.size>=3 || Date.now()>=deadline || JSON.stringify(panels).length>=6000) return pause("panel_budget");
      if (!informational(step)) return pause("manual_panel");
      seen.add(fieldKey(name));
      // Carry other explicitly named variants forward, never the old active
      // variant's fields. Re-plan nested disclosures from the new screen.
      const remaining=facts.check.filter(c=>c.reason==="closed_panel" &&
        c.panels?.some(n=>!seen.has(fieldKey(n)) && qualified(c.field,n))).map(c=>c.field);
      const want=[...new Set([...step.want,...remaining])];
      const action=await actOn(page,"click",{locator:step.locator,preview:true,timeoutMs:1800},
        async (target,timeout) => {
          if (stale() || Date.now()>=deadline || !await disclosure(target,step) || stale())
            throw Object.assign(new Error("Panel changed before input"),{notStarted:true});
          execution="outcome_unknown";
          await target.click({timeout});
        },
        async target=>!stale() && await disclosure(target,step) ? undefined :
          {ok:false,reason:"manual_panel",execution:"not_started"});
      const effect=action.effect;
      if (!action.ok || action.execution!=="completed" || action.observationRequired || stale() ||
          effect?.urlChanged || effect?.pageState?.state!=="ready" || effect?.newSessions?.length ||
          effect?.targetChanged?.[role==="tab"?"selected":"expanded"]?.after!==true)
        return pause(action.reason || "panel_unverified",action.execution || execution,
          {name,newSessions:effect?.newSessions,pageState:effect?.pageState,url:effect?.url});
      execution="completed";
      const view=await readFacts(page,{want,expand:false});
      if (!("source" in view)) return pause(view.unavailable,execution,{name});
      if (stale() || view.loading || view.incomplete) return pause("panel_not_ready",execution,{name});
      facts=view;
      const {found,check,missing,comparison}=facts;
      const text=action.preview?.text;
      const excerpts=!text && missing.length ?
        await navigationPreview(page,effect,missing,false,true,true) : undefined;
      if (stale()) return pause("document_changed",execution,{name});
      const matches=excerpts?.matches;
      panels.push({name,found,check,missing,comparison,text,matches});
      if (!text && !matches?.length && !found.length && !comparison && !check.some(c=>c.evidence?.length) && !facts.next)
        return pause("no_panel_evidence",execution,{name});
      execution="not_started";
    }
    return {ok:true,panels,execution:"completed"};
  } catch {
    return pause("panel_interrupted",execution);
  }
}
