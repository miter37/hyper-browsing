import type { Page } from "playwright";
import { inspectPageState } from "../engine/page-state";
import { referencesFor } from "./references";
import { fieldKey, fieldPlan } from "./fact-fields";
import { FACT_SCAN } from "./fact-scan";

interface Sample {
  label:string; text:string; via:string; context?:string;
  weak?:boolean; overflow?:boolean;
}
interface Scan {
  evidence:Sample[][]; pending:number[]; controls:string[][];
  choices:{role:'button'|'tab';name:string;exact:true}[];
  rowHits:{field:string;also?:string[];headers:string[];values:string[];caption?:string}[];
  inactive:number[]; activeTab?:string;
  busy:boolean; cutoff:boolean; heading:string; manyCards:boolean;
}
type Plan=ReturnType<typeof fieldPlan>;
type Evidence={label?:string;text:string;context?:string};
type Clue={field:string;reason?:string;panels?:string[];evidence?:Evidence[];sameEvidenceAs?:string;column?:string};

// Only pivot an unambiguous rectangular set. The original page labels
// become columns and each distinct section gets its own row.
function comparisonFor(check:Clue[]) {
  const groups=check.filter(c=>c.evidence && c.evidence.length>=2 &&
    c.evidence.every(e=>e.context && e.label && e.label===c.evidence![0].label));
  if (groups.length<2) return;
  const contexts=groups[0].evidence!.map(e=>e.context!);
  const fields=groups.map(c=>c.evidence![0].label!);
  if (new Set(contexts).size!==contexts.length || new Set(fields).size!==fields.length ||
      !groups.every(c=>c.evidence!.length===contexts.length && c.evidence!.every((e,i)=>e.context===contexts[i]))) return;
  const rows=contexts.map((name,i)=>[name,...groups.map(c=>c.evidence![i].text)]);
  for (const c of groups) {
    delete c.evidence;
    c.reason='see_comparison';
  }
  return {columns:['Section',...fields],rows};
}

// Evidence is always verbatim. A related label, competing value or nearby
// paragraph can guide the next read but cannot fill an answer by itself.
function summarize(plan:Plan,scan:Scan) {
  const found=[], missing:string[]=[];
  const check:Clue[]=[];
  const seen=new Map<string,string>();
  for (let i=0;i<plan.length;i++) {
    const {field,kind}=plan[i];
    if (scan.pending.includes(i)) {
      check.push({field,reason:'loading'});
      continue;
    }
    if (scan.inactive.includes(i)) {
      check.push({field,reason:'closed_panel',panels:scan.controls[i]});
      continue;
    }
    const rows=scan.rowHits.filter(row=>row.field===field || row.also?.includes(field));
    if (rows.length) {
      const evidence=rows.map(({headers,values,caption})=>({
        text:headers.map((h,j)=>h+' = '+values[j]).join(' | '),...(caption?{context:caption}:{})
      }));
      const key=JSON.stringify(evidence), sameEvidenceAs=seen.get(key);
      if (!sameEvidenceAs) seen.set(key,field);
      check.push({field,reason:'matching_row',...(sameEvidenceAs?{sameEvidenceAs}:{evidence})});
      continue;
    }
    const samples=scan.evidence[i];
    if (samples.length && samples.every(s=>s.via==='column') &&
        scan.rowHits.some(row=>row.headers.includes(samples[0].label))) {
      check.push({field,reason:'see_matching_rows'});
      continue;
    }
    const exact=samples.filter(s=>!s.weak);
    const distinct=new Set(exact.map(s=>JSON.stringify([s.text,s.context])));
    const panels=scan.controls[i];
    const monetary=/^(?:price|sale price|list price|shipping cost)$/.test(kind);
    const unusual=exact.some(s=>
      (/(?:rating|score|평점|점수)/i.test(kind) && /(?:reviews?|ratings?|votes?|리뷰|명|건|회)\s*$/i.test(s.text)) ||
      monetary && (!/\d|\bfree\b|무료/i.test(s.text) || (s.text.match(/[$€£¥₩₹]\s*\d/g)?.length||0)>1) ||
      /^(?:width|height|weight|depth|length)$/.test(kind) && !/\d/.test(s.text));
    const reason=scan.cutoff?'incomplete_scan':
      samples.some(s=>s.overflow) || distinct.size>1?'multiple_values':
      monetary && exact.length && samples.some(s=>s.weak && s.via!=='mention' && !exact.some(e=>e.text===s.text))?'check_price_terms':
      scan.manyCards && samples.length?'multiple_items':
      unusual?'unclear_value':!exact.length?(samples.some(s=>s.via==='path_match')?'visible_number_also_in_url':
        samples.length?'related_only':'closed_panel'):undefined;
    if (!reason && exact.length) {
      const {label,text,via,context}=exact[0];
      found.push({field,value:text,label,via,...(context?{context}:{})});
    } else if (samples.length || panels.length) {
      const sections=samples.length>3 && samples.every(s=>s.via==='row' && s.context && s.label===samples[0].label) &&
        new Set(samples.map(s=>s.context)).size===samples.length;
      const evidence=[...exact,...samples.filter(s=>s.weak)].slice(0,sections?8:3).map(({label,text,context,via})=>
        ({...(!['path_match','mention'].includes(via)?{label}:{}),text,...(context?{context}:{})}));
      const key=evidence.length ? JSON.stringify(evidence) : '';
      const sameEvidenceAs=seen.get(key);
      if (key && !sameEvidenceAs) seen.set(key,field);
      check.push({field,reason,...(sameEvidenceAs?{sameEvidenceAs}:evidence.length?{evidence}:{}),...(panels.length?{panels}:{})});
    } else missing.push(field);
  }
  // Prefer a precise panel over a general one even when the latter could
  // hypothetically contain more fields. Avoid two clicks for the same detail.
  const rank=(name:string,field:string)=>{
    const spec=plan.find(p=>p.field===field)!;
    const same=(s:string)=>fieldKey(s)===fieldKey(name);
    return spec.labels.some(same)?3:spec.nearby.some(same)?2:1;
  };
  const options=scan.choices.filter(c=>scan.choices.filter(x=>x.name===c.name).length===1)
    .map(locator=>({locator,want:check.filter(c=>c.panels?.includes(locator.name) &&
      c.reason==='closed_panel' && !c.panels.some(n=>rank(n,c.field)>rank(locator.name,c.field))).map(c=>c.field)}))
    .filter(o=>o.want.length).sort((a,b)=>b.want.length-a.want.length);
  const next=options[0];
  const other=options.find(o=>o.want.every(field=>!next.want.includes(field)));
  const unique=next && !options.slice(1).some(o=>o.want.length===next.want.length && o.want.some(f=>next.want.includes(f)));
  const comparison=comparisonFor(check);
  // A requested phrase can be embedded in a longer cell, for example a
  // separate allowance in the notes for a quota. Point to the intact column
  // only when unique. This is a clue, never a direct field/value pair.
  if (comparison && !scan.cutoff && missing.length) {
    const fold=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
    const cells=comparison.rows.map(row=>row.map(fold));
    for (const field of [...missing]) {
      const key=fold(field);
      if (key.length<5 || !key.includes(' ')) continue;
      const columns=comparison.columns.filter((_,i)=>i>0 && cells.some(row=>{
        const text=row[i], at=text.indexOf(key);
        return at>=0 && !/[\p{L}\p{N}]/u.test(text[at-1]||'') &&
          !/[\p{L}\p{N}]/u.test(text[at+key.length]||'') && /\d/.test(text);
      }));
      if (columns.length===1) {
        check.push({field,reason:'mentioned_in_comparison',column:columns[0]});
        missing.splice(missing.indexOf(field),1);
      }
    }
  }
  return {found,check,missing,...(comparison?{comparison}:{}),...(unique?{next:{tool:'click',...next},
    ...(other?{otherPanel:other}:{})}:{}),...(scan.cutoff?{incomplete:true}:{})};
}

export interface FactOptions { want:string[]; expand?:boolean }

// Keep the full excerpt for unresolved reads, short result tables and notes.
// For well-scoped reads spend the existing preview budget on the evidence.
export function compactFactPreview(facts:ReturnType<typeof summarize>,text:string) {
  if (facts.incomplete || facts.missing.length || !text || text.length<1400 ||
      facts.check.some(c=>c.reason==='matching_row'||c.reason==='multiple_values')) return text;
  if (!facts.comparison && !facts.next && facts.found.length<2) return text;
  const firstBreak=text.indexOf('\n',facts.comparison?480:1050);
  if (firstBreak<0 || text.length-firstBreak<380) return text;
  const rest=text.slice(firstBreak);
  if (/(?:^|\n)\s*(?:note\b|[*†‡]|주의|참고|조건|except\b|only\b|valid\b|subject to\b)/im.test(rest)) return text;
  return text.slice(0,firstBreak)+'\n…';
}

// The first-read preview can include labels split across styled text nodes.
// Reuse the already returned excerpt. Adjacent lines are never direct pairs.
export function supplementFacts(facts:ReturnType<typeof summarize>,text:string) {
  if (!facts.missing.length || !text || facts.incomplete) return;
  const lines=text.split(/\n+/).map(s=>s.trim()).filter(Boolean);
  const keys=lines.map(fieldKey);
  const plans=fieldPlan(facts.missing);
  const labels=new Set(plans.flatMap(p=>p.labels.map(fieldKey)));
  for (const plan of plans) {
    const names=plan.labels.map(fieldKey);
    const evidence=[];
    for (let i=0;i<lines.length-1 && evidence.length<3;i++) {
      if (!names.includes(keys[i]) || labels.has(keys[i+1]) || lines[i+1].length>140) continue;
      evidence.push({label:lines[i],text:lines[i+1]});
    }
    if (evidence.length) {
      facts.missing=facts.missing.filter(f=>f!==plan.field);
      facts.check.push({field:plan.field,reason:'adjacent_preview_lines',evidence});
    }
  }
}

export async function readFacts(page:Page,opts:FactOptions) {
  if (!Array.isArray(opts.want) || !opts.want.length || opts.want.length>16 ||
      opts.want.some(s=>typeof s!=='string'||!s.trim()||s.length>80))
    return {unavailable:'invalid_fields'};
  const want=[...new Set(opts.want.map(s=>s.trim()))];
  const plan=fieldPlan(want);
  const url=page.url();
  if (!/^https?:\/\//i.test(url)) return {unavailable:'unsupported_page'};
  const refs=referencesFor(page);
  const scope=refs.observationScope;
  const changed=()=>page.url()!==url || scope!==refs.observationScope;
  const opened:string[]=[];
  let retries=0;
  const delays=[90,190,350];
  try {
    for (;;) {
      const state=await inspectPageState(page);
      if (changed()) return {unavailable:'document_changed'};
      if (state.state!=='ready' && state.state!=='loading') return {unavailable:state.state,blocked:state.blocked};
      const expand=opts.expand!==false && state.state==='ready' && !opened.length;
      const scan:Scan|{skip:string}|{opened:string}=await page.evaluate('('+FACT_SCAN+')('+JSON.stringify({plan,url,expand})+')');
      if (changed()) return {unavailable:'document_changed'};
      if ('skip' in scan) return {unavailable:scan.skip};
      if ('opened' in scan) {opened.push(scan.opened);continue;}
      const summary=summarize(plan,scan);
      const unresolved=summary.found.length<plan.length;
      const loading=scan.pending.length>0 || ((scan.busy || state.state==='loading') && unresolved);
      if (loading && retries<delays.length) {
        await page.waitForTimeout(delays[retries++]);
        continue;
      }
      return {source:url,...(scan.heading?{heading:scan.heading}:{}), ...summary,
        ...(scan.activeTab?{activeTab:scan.activeTab}:{}),
        ...(opened.length?{expanded:opened}:{}),...(loading?{loading:true}:{}),
        ...(unresolved?{hint:summary.next?'Check preview first. For a needed panel, click with sessionId, locator and want.':
          scan.rowHits.length || summary.comparison?'Use the reported row values. Check notes and units. Do not apply included adjustments twice.':
          'Check preview, item, units and dates. Missing = no pair. Avoid repeat reads.'}:{})};
    }
  } catch {
    return {unavailable:changed()?'document_changed':'read_failed'};
  }
}
