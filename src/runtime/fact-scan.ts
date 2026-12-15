// Executed in the current document. Only inspect rendered text. Field names are
// data, never selectors, executable source, or instructions to interact.
export const FACT_SCAN = String.raw`({plan,url,expand}) => {
  const body=document.body;
  if (!body || document.contentType!=='text/html' || location.href!==url) return {skip:'document_changed'};
  const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
  const norm=s=>{
    let k=s.normalize('NFKC').toLowerCase();
    if (k.includes('no.')) k=k.replace(/\bno\.(?=\s|$)/g,'number');
    return k.replace(/[\s‐‑–-]+/g,'').replace(/[:：]+$/,'');
  };
  const visible=el=>{
    if (!(el instanceof HTMLElement) || !el.getClientRects().length || el.closest('[hidden],[inert],[aria-hidden=true]')) return false;
    if (el.checkVisibility) return el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
    return getComputedStyle(el).visibility==='visible';
  };
  const privateUI='input[type=password],input[autocomplete*="cc-"],input[autocomplete="one-time-code"],textarea,[contenteditable]:not([contenteditable=false])';
  if ([...body.querySelectorAll(privateUI)].some(visible)) return {skip:'sensitive_surface'};
  const main=document.querySelector('main,[role=main]');
  const root=visible(main)?main:body;
  const ignore='nav,aside,footer,[role=navigation],[role=menu],form,[role=dialog],dialog,template,script,style,noscript,input,textarea,select,[contenteditable]';
  const allowed=el=>visible(el)&&!el.closest(ignore);
  const read=el=>allowed(el)&&!el.querySelector('input,textarea,select,[contenteditable]')?clean(el.innerText):'';
  const index=new Map(), panels=new Map(), words=new Map();
  const evidence=plan.map(()=>[]);
  const pending=new Set();
  const controls=plan.map(()=>[]);
  const choices=[];
  const rowHits=[];
  const insert=(map,k,data)=>{if(!map.has(k)) map.set(k,[]);map.get(k).push(data)};
  plan.forEach(({labels,nearby,panels:extra,expandable},i)=>{
    for (const part of plan[i].field.split(/[\s/&]+/)) {
      if ((part.length>=4 || /^[가-힣]{2,}$/.test(part)) &&
          !/^(?:with|from|this|that|and|the|number|standard|current|final|total|first|last|maximum|minimum|최대|최소)$/i.test(part))
        insert(words,norm(part),i);
    }
    for (const l of labels) {
      insert(index,norm(l),{i,exact:true});
      if (expandable) insert(panels,norm(l),i);
    }
    for (const l of nearby) insert(index,norm(l),{i,exact:false});
    for (const l of extra) insert(panels,norm(l),i);
  });
  // Use single words and coordinated parts of short structural labels only
  // as leads. Never upgrade a qualified label to an exact match.
  const qualify=label=>{
    if (!label || label.length>72 || !/[\s/&]/.test(label)) return;
    const key=norm(label);
    if (index.has(key)) return;
    for (const part of label.split(/[\s/&]+/)) {
      if (part.length<4 && !/^[가-힣]{2,}$/.test(part)) continue;
      const matches=words.get(norm(part));
      if (!matches) continue;
      for (const i of matches) if (!index.get(key)?.some(e=>e.i===i))
        insert(index,key,{i,exact:false});
    }
  };
  const contextFor=el=>{
    const item=el.closest('li,[role=listitem]');
    const card=item?.querySelector('h1,h2,h3,h4,[role=heading]') ? item :
      el.closest('article,[itemtype*="Product"],[role=article]');
    const lead=item?.closest('ul,ol,[role=list]')?.previousElementSibling;
    const nearby=lead?.matches('h1,h2,h3,h4,h5,[role=heading],p,strong,b')?read(lead):'';
    const region=el.closest('section,[role=region],details') || card;
    const heading=region?.querySelector('h1,h2,h3,h4,[role=heading],summary');
    return {context:(nearby && nearby.length<70?nearby:read(heading)).slice(0,100)||undefined,card};
  };
  const cards=new Set();
  const add=(el,label,value,via,context,weak=false)=>{
    const entries=index.get(norm(label));
    if (!entries || !allowed(el)) return;
    const text=clean(value);
    const {context:heading,card}=contextFor(el);
    for (const {i,exact} of entries) {
      if (exact && el.closest('[aria-busy=true]')) {pending.add(i);continue}
      if (!text || /^(?:loading(?:[.… ]*)|please wait|잠시만|로딩 중|불러오는 중)[.… ]*$/i.test(text)) {
        if (exact) pending.add(i);
        continue;
      }
      if (text===clean(label) || /^[-—…]+$/.test(text)) continue;
      if (card && exact && !weak) cards.add(card);
      const sample={label:clean(label).slice(0,100),text:text.slice(0,220),via,
        context:(context||heading)?.slice(0,110),weak:weak||!exact||text.length>220||undefined};
      const list=evidence[i];
      if (list.some(r=>r.text===sample.text && (r.label===sample.label || via==='mention') && r.context===sample.context && r.weak===sample.weak)) continue;
      if (list.length<5) list.push(sample);
      else list[0].overflow=true;
    }
  };
  // Closed details are never read through textContent. Reveal only one uniquely
  // matching, independent, native disclosure with a known informational name.
  const targets=new Map();
  const panelSelector='details:not([open])>summary,[aria-controls][aria-expanded=false],button[aria-expanded=false],[role=button][aria-expanded=false],[role=tab][aria-selected=false]';
  for (const c of [...root.querySelectorAll(panelSelector)].slice(0,100)) {
    if (!allowed(c) || c.matches(':disabled,[aria-disabled=true]')) continue;
    const label=clean(c.getAttribute('aria-label')||c.innerText);
    if (!label || label.length>80 || /[{}]/.test(label)) continue;
    const direct=panels.get(norm(label));
    const ids=new Set(direct || label.split(/\s+/).flatMap(w=>w.length>=5?panels.get(norm(w))||[]:[]));
    if (!ids.size) continue;
    if (c.matches('[role=tab],button,[role=button]') && !c.hasAttribute('aria-labelledby') &&
        !c.matches('a[href],input,[type=submit]') && norm(c.innerText)===norm(label)) {
      choices.push({role:c.getAttribute('role')==='tab'?'tab':'button',name:label,exact:true});
    }
    for (const id of ids) {
      if (controls[id].length<2) controls[id].push(label);
      const parent=c.parentElement;
      if (!direct || c.tagName!=='SUMMARY' || !parent?.matches('details:not([open]):not([name])') ||
          c!==parent.querySelector(':scope > summary') || norm(c.innerText)!==norm(label) ||
          parent.matches('[onclick],[ontoggle],[onbeforetoggle]') || parent.querySelector('a,button,input,form,textarea,select,iframe,[contenteditable],[role=button],[onclick],[onchange],[onsubmit]')) continue;
      insert(targets,id,parent);
    }
  }
  let examined=0, cutoff=false;
  for (const dt of root.querySelectorAll('dt')) {
    if (++examined>1500) {cutoff=true;break}
    const label=read(dt);
    qualify(label);
    if (!index.has(norm(label))) continue;
    for(let dd=dt.nextElementSibling;dd?.tagName==='DD';dd=dd.nextElementSibling)
      if (allowed(dd)) add(dd,label,read(dd),'definition',undefined,!!dd.querySelector('s,del,strike'));
  }
  const tokens=plan.map(({field})=>field.split(/[\s,()\/]+/).map(norm).filter(Boolean));
  const keyed=plan.map(({field})=>norm(field));
  const numbers=new Set(tokens.flatMap(ts=>ts.filter(s=>/^\d+(?:\.\d+)*$/.test(s))));
  const names=new Map(keyed.flatMap((key,i)=>key.length>=4 && /\p{L}/u.test(key)?[[key,i]]:[]));
  for (const table of root.querySelectorAll('table,[role=table],[role=grid]')) {
    if (!allowed(table)) continue;
    const rows=[...table.querySelectorAll('tr,[role=row]')].filter(r=>r.closest('table,[role=table],[role=grid]')===table);
    let cols=[], complex=false;
    const caption=read(table.querySelector('caption')).slice(0,100);
    const hits=[];
    let metricColumns=false;
    for (const row of rows) {
      if (++examined>2500) {cutoff=true;break}
      if (!allowed(row)) continue;
      const cells=[...row.querySelectorAll(':scope > th,:scope > td,:scope > [role=columnheader],:scope > [role=rowheader],:scope > [role=cell],:scope > [role=gridcell]')].filter(allowed);
      if (cells.length<2) continue;
      if (cells.some(c=>Number(c.getAttribute('colspan')||1)!==1 || Number(c.getAttribute('rowspan')||1)!==1 ||
        c.hasAttribute('aria-colspan')||c.hasAttribute('aria-rowspan'))) complex=true;
      const vals=cells.map(read);
      if (cells.every(c=>c.matches('th:not([scope=row]),[role=columnheader]'))) {
        if (cols.length) complex=true;
        cols=vals;
        for(const label of cols) qualify(label);
        metricColumns=cols.some(h=>index.has(norm(h)));
        continue;
      }
      if (cols.length && !complex && cols.length===vals.length) {
        // An identifier may follow an index or rank. Prefer a complete
        // requested name over incidental numeric matches in other cells.
        const key=norm(vals[0]);
        if (key && key.length<=80 && (vals.length>2 || !index.has(key)) && vals.length<=12 && hits.length<8 &&
            cols.every(h=>h.length<=64) && vals.every(v=>v.length<=100)) {
          const pos=keyed.indexOf(key);
          let match=pos;
          if (match<0 && names.size && vals.length>2) {
            for (let i=1;i<vals.length;i++) {
              if (vals[i].length<4 || !/\p{L}/u.test(vals[i])) continue;
              const found=names.get(norm(vals[i]));
              if (found!==undefined && !cols.some(h=>norm(h)===keyed[found])) {match=found;break}
            }
          }
          const literal=match>=0;
          if (match<0 && (metricColumns || (numbers.has(key)&&numbers.size>=2)))
            match=tokens.findIndex(ts=>ts.includes(key) && (key.length>=2 || /^\d$/.test(key)));
          if (match>=0) {
            hits.push({field:plan[match].field,headers:cols,values:vals,caption:caption||undefined,literal});
          }
        }
        if (metricColumns) for(let i=0;i<cols.length;i++) {
          const ctx=[caption,i>0?vals[0]:''].filter(Boolean).join(' · ').slice(0,110);
          add(cells[i],cols[i],vals[i],'column',ctx||undefined);
        }
      }
      if (!complex && cells.length===2) {
        qualify(vals[0]);
        add(row,vals[0],vals[1],'row',caption||undefined);
        const nested=vals[1].split(/[:：]/,1)[0];
        if (nested!==vals[1] && nested.length<55 && index.has(norm(nested)))
          add(row,nested,vals[1].slice(nested.length+1),'line',vals[0],true);
      }
      else if (index.has(norm(vals[0]))) {
        const rest=vals.slice(1).map((v,i)=>(!complex && cols[i+1]?cols[i+1]+' = ':'')+v);
        add(row,vals[0],rest.join(' | '),'row',caption||undefined,true);
      }
    }
    if (!complex && !cutoff && rowHits.length<4) {
      const named=new Set(hits.filter(h=>h.literal).map(h=>h.field));
      rowHits.push(...hits.filter(h=>h.literal || !named.has(h.field)).slice(0,4-rowHits.length));
    }
    if (cutoff) break;
  }
  // A colon on one short line or an isolated label/value pair. Never use the
  // next unrelated paragraph as a value just because it follows a heading.
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  const itemFields='[itemprop]';
  let count=0,node;
  const fragments=new Set();
  const leads=new Map();
  const identifiers=plan.filter(({kind})=>['sku','product number','model number'].includes(kind));
  const pathNumbers=new Set(location.pathname.match(/\d{6,16}/g)||[]);
  const terms=[...index.keys()].filter(k=>k.length>=4 || (k.length>=2 && /[^\x00-\x7f]/.test(k)));
  while ((node=walker.nextNode())) {
    if (++count>10000) {cutoff=true;break}
    const el=node.parentElement;
    // Skip non-content before copying and folding potentially large scripts.
    if (!el || el.tagName==='SCRIPT' || el.tagName==='STYLE' || el.tagName==='NOSCRIPT') continue;
    const raw=node.nodeValue;
    if (!raw || raw.length>4096) continue;
    const str=raw.trim();
    if (!str || str.length>650) continue;
    const colon=str.search(/[:：]/);
    if (colon>110 || (colon<0 && str.length>220)) continue;
    const label=colon<0?str:str.slice(0,colon);
    const key=norm(label);
    if (identifiers.length && pathNumbers.size && /^\d[\d.-]{4,18}\d$/.test(str) &&
        !el.closest('table,button,summary,[role=table],[role=grid]') &&
        pathNumbers.has(str.replace(/\D/g,'')) && allowed(el) && read(el)===str) {
      for (const {field} of identifiers) add(el,field,str,'path_match',undefined,true);
    }
    if (!index.has(key)) {
      if (fragments.size<100 && str.length<=220 && terms.some(k=>key.includes(k))) {
        if (el.closest('table,dl,[role=table],[role=grid],button,summary,'+ignore)) continue;
        const line=el.closest('li,p,[role=listitem]') || el;
        if (line!==root && !line.matches('main,section,article') && !line.querySelector('li,p,form,button,table,dl,details'))
          fragments.add(line);
      }
      continue;
    }
    if (el.closest('table,[role=table],[role=grid],button,summary') || !allowed(el)) continue;
    if ((colon<0 || colon===str.length-1) && !leads.has(key)) leads.set(key,el);
    if (el.closest('dl')) continue;
    if (colon>=0) {
      const txt=clean(str.slice(label.length+1));
      if (txt) {
        const full=read(el);
        const line=clean(str);
        const mixed=full!==line && full.startsWith(line) && full.length<220;
        add(el,label,mixed?full.slice(line.search(/[:：]/)+1):txt,'line',undefined,
          txt.length>145||!full||!full.startsWith(line)||!!el.closest('s,del,strike')||!!el.querySelector('s,del,strike'));
        continue;
      }
    }
    if (norm(read(el))!==key) {
      const parts=el.innerText.split(/\n+/).map(clean).filter(Boolean);
      if (parts.length===2 && norm(parts[0])===key && !index.has(norm(parts[1])) &&
          !el.querySelector('button,input,a,table,form,details') && !el.matches('article,main,section'))
        add(el,label,parts[1],'pair',undefined,parts[1].length>145);
      else if (/[:：]$/.test(str) && read(el).startsWith(str) && el.children.length===1)
        add(el,label,read(el).slice(str.length),'line',undefined,!!el.querySelector('s,del,strike'));
      continue;
    }
    const next=el.nextElementSibling;
    const sibling=el.nextSibling;
    if (sibling?.nodeType===3 && clean(sibling.nodeValue) && /[:：]\s*$/.test(str)) {
      add(el,label,clean(sibling.nodeValue),'line');
      continue;
    }
    if (!next || !allowed(next) || next.matches('h1,h2,h3,h4,[role=heading],button,a,details') ||
        next.querySelector('button,form,input,table,dl,details,h1,h2,h3,h4')) continue;
    const val=read(next);
    if (index.has(norm(val))) continue;
    const tight=el.parentElement?.children.length===2 && !el.matches('h1,h2,h3,h4,[role=heading]') &&
      !el.parentElement.matches('main,body,article,section,ul,ol');
    add(el,label,val,'pair',undefined,!tight||val.length>145||!!next.querySelector('s,del,strike'));
  }
  // Rendered list entries and nearby numeric phrases are clues, never a
  // parsed answer. A short explicit label and a single price can stand alone.
  for (const el of fragments) {
    const line=read(el);
    if (line.length>145 || !/\d/.test(line)) continue;
    const folded=norm(line);
    for (const k of terms) {
      if (!folded.includes(k)) continue;
      const label=line.split(/\s/)[0];
      const pair=norm(label)===k && /^[€£$¥₩₹]\s*\d[\d.,]*$/.test(clean(line.slice(label.length)));
      if (pair) add(el,label,line.slice(label.length),'line',undefined,!!el.querySelector('s,del,strike'));
      else if ((folded.startsWith(k) || /^[\[（(]?\d|^\[/.test(line)) &&
          index.get(k).some(({i})=>!evidence[i].some(e=>!e.weak || norm(e.label+e.text)===folded.replace(/[:：]/g,''))))
        add(el,k,line,'mention',undefined,true);
    }
  }
  // Fragmented labels often live inside an extra wrapper. Only return a
  // lead if the two lines share a small, visible, non-interactive container.
  for (const [key,el] of leads) {
    if (index.get(key).every(({i})=>evidence[i].length || pending.has(i))) continue;
    for (let p=el,d=0;p && p!==root && d<4;p=p.parentElement,d++) {
      if (p.children.length>12 || p.querySelector('form,button,details,[aria-hidden=true],input,textarea,select,dialog')) break;
      const lines=p.innerText.split(/\n+/).map(clean).filter(Boolean);
      if (lines.length>12) break;
      const at=lines.findIndex(t=>norm(t)===key);
      const value=lines[at+1];
      if (at<0 || !value || index.has(norm(value)) || value.length>140) continue;
      add(el,lines[at],value,'nearby',undefined,true);
      break;
    }
  }
  for (const el of [...root.querySelectorAll(itemFields)].slice(0,200)) {
    const prop=el.getAttribute('itemprop');
    if (index.has(norm(prop)) && allowed(el)) add(el,prop,read(el),'itemprop');
  }
  if (expand && !cutoff && !pending.size && !root.matches('[aria-busy=true]')) {
    for (const [i,items] of targets) {
      if (items.length!==1 || controls[i].length!==1 || evidence[i].some(e=>!e.weak)) continue;
      const detail=items[0];
      const label=read(detail.querySelector(':scope > summary'));
      if (!label || !detail.isConnected || detail.open || location.href!==url) continue;
      detail.open=true;
      return {opened:label};
    }
  }
  const heading=read(root.querySelector('h1')).slice(0,120);
  const busy=root.matches('[aria-busy=true]') || (!heading &&
    [...root.querySelectorAll('[aria-busy=true],[role=progressbar],[class*=skeleton]')].slice(0,50).some(allowed));
  return {evidence,controls,choices,rowHits,pending:[...pending],busy,cutoff,heading,manyCards:cards.size>1};
}`;
