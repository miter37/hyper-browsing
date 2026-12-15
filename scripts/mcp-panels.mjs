// Resolve only references to verbatim excerpts. Never promote a nearby number
// to a direct fact, or reuse one variant's snippet for another variant.
const fold=s=>s.normalize('NFKC').toLowerCase().replace(/[\s‐‑–-]+/g,' ').trim();
function labelIn(text,label) {
  const s=fold(text);
  for (let at=s.indexOf(label);at>=0;at=s.indexOf(label,at+1)) {
    const before=s.slice(0,at), after=s.slice(at+label.length);
    if (/[\p{L}\p{N}]$/u.test(before) || /^[\p{L}\p{N}]/u.test(after)) continue;
    if (/^\s*[:：]?\s*[$€£¥₩]?\d/.test(after) || /\d[\d,.×x ]*$/.test(before)) return true;
  }
  return false;
}

function indexExcerpts(view,preview,tab) {
  const name=tab && fold(tab);
  const check=view.check??=[];
  const unresolved=[];
  for (const field of view.missing||[]) {
    const key=fold(field);
    const label=name && key.startsWith(name+' ') ? key.slice(name.length+1) : key;
    if (label.length<2) {unresolved.push(field);continue;}
    const related=check.find(c=>c.evidence?.some(e=>labelIn(e.text,label)));
    if (related) {
      check.push({field,reason:'see_excerpt',sameEvidenceAs:related.field});
      continue;
    }
    const matches=(preview?.matches||[]).filter(s=>labelIn(s,label));
    if (matches.length) {
      check.push({field,reason:'see_excerpt',evidence:matches.map(text=>({text}))});
    } else if (preview?.text && labelIn(preview.text,label)) {
      check.push({field,reason:'see_text'});
    } else unresolved.push(field);
  }
  view.missing=unresolved;
  if (preview?.matches) {
    const quoted=new Set(check.flatMap(c=>c.evidence?.map(e=>e.text)||[]));
    preview.matches=preview.matches.filter(s=>!quoted.has(s));
    if (!preview.matches.length) delete preview.matches;
  }
}

export function organizePanels(result,panels) {
  const {facts,preview}=result;
  result.panels=panels;
  const visited=new Set(panels.map(p=>p.name));
  for (const view of [facts,...panels]) {
    view.check=view.check?.filter(c=>c.reason!=='closed_panel'||!c.panels?.some(n=>visited.has(n)));
    indexExcerpts(view,view===facts?preview:view,view===facts?facts.activeTab:view.name);
  }
  // A later disclosure can contain a general field initially associated
  // with another tab. Preserve its scope, e.g. packaged vs assembled weight.
  for (const c of facts.check) {
    if (c.reason!=='closed_panel') continue;
    const hits=panels.filter(p=>p.text && labelIn(p.text,fold(c.field)));
    if (hits.length===1) {
      c.reason='see_panel_text';
      c.panels=[hits[0].name];
    }
  }
  // Only shorten the lead for a fully indexed comparison. Retain it when a
  // condition, another item, a table, or an unresolved field needs context.
  if (!facts.activeTab || !preview?.text || preview.text.length<1000 || preview.fullVisibleText ||
      preview.links?.length || /(?:\b(?:note|except|only|subject to|depending on)\b|[*†‡]|주의|참고|조건)/i.test(preview.text)) return;
  for (const view of [facts,...panels]) {
    const name=fold(view===facts?facts.activeTab:view.name);
    if (view.missing.length || view.comparison || !view.check.length ||
        view.check.some(c=>!['see_excerpt','related_only'].includes(c.reason) ||
          (!c.evidence?.length && !c.sameEvidenceAs) || !fold(c.field).startsWith(name+' '))) return;
  }
  const cut=preview.text.indexOf('\n',260);
  if (cut>0) {
    preview.text=preview.text.slice(0,cut)+'\n…';
    preview.partial=true;
  }
}
