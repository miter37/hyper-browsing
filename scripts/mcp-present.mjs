// Pure presentation. Never use a prior observation to infer a current value.
const first=['ok','execution','reason','stop','blocked','observationRequired','confirmationRequired',
  'error','warning','closed','sessionId','url','title','effect','facts','panels','table','preview'];
const tidy=s=>s.replace(/\s+/gu,' ').trim();

function evidence(view) {
  if (!view?.comparison?.rows?.length || !Array.isArray(view.check) || view.incomplete || view.loading) return view;
  const {comparison,found,check,missing,...rest}=view;
  const groups=new Map();
  for (const c of check) if (c.reason==='see_comparison') groups.set(c.field,[]);
  const keep=check.filter(c=>{
    const group=groups.get(c.sameEvidenceAs);
    if (!group || c.panels || c.evidence || c.reason!=='related_only') return true;
    group.push(c.field);
    return false;
  }).map(c=>groups.get(c.field)?.length?{...c,also:groups.get(c.field)}:c);
  return {comparison,found,missing,check:keep,...rest};
}

function preview(p,facts) {
  if (!p || typeof p!=='object') return p;
  const {fields,options,matches,text,...rest}=p;
  // Collapse exact overlap only. Adjacent snippets can carry different
  // restrictions even if the central number or headline is identical.
  let shown=matches;
  if (Array.isArray(matches) && matches.every(s=>typeof s==='string')) {
    const sources=[text,...(facts?.check||[]).flatMap(c=>c.evidence?.map(e=>e.text)||[])].filter(Boolean).map(tidy);
    const seen=new Set();
    shown=matches.filter(s=>{
      const key=tidy(s);
      if (seen.has(key) || (key.length>=40 && sources.some(t=>t.includes(key)))) return false;
      seen.add(key);return true;
    });
  }
  return {fields,options,matches:shown?.length?shown:undefined,text,...rest};
}

export function present(name,args,result) {
  if (args.full || !result || typeof result!=='object' || Array.isArray(result)) return result;
  const r={...result};
  if (r.ok!==false && !r.stop && !r.warning && !r.blocked && !r.confirmationRequired &&
      !r.observationRequired && !r.error && (!r.execution || r.execution==='completed')) {
    if (r.preview) r.preview=preview(r.preview,r.facts);
    if (r.facts) r.facts=evidence(r.facts);
    if (Array.isArray(r.panels)) r.panels=r.panels.map(evidence);
    if ((name==='browse'||name==='lookup_many') && Array.isArray(r.results))
      r.results=r.results.map(row=>present(row.op,{},row));
    if (r.facts?.comparison && !r.facts.missing?.length && !r.facts.next && !r.facts.incomplete &&
        r.facts.check.every(c=>['see_comparison','mentioned_in_comparison'].includes(c.reason)) &&
        r.facts.hint?.startsWith('Use the reported row values.')) delete r.facts.hint;
  }
  const ordered={};
  for (const k of first) if (Object.hasOwn(r,k)) ordered[k]=r[k];
  return {...ordered,...r};
}
