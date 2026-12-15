import {createHash} from 'node:crypto';

// One instance per stdio client. No profile, journal, text, URLs or field values
// are retained. This is response shaping, never a substitute for a browser read.
const MAX_TABS=16, MAX_AGE=90_000, MAX_DELTAS=3;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('base64url');
const reads=new Set(['snapshot','list_items','read_table','read_text']);
export const supportsContext=name=>reads.has(name);

// A wide first snapshot can cost more in repeated keys than in element names.
// Share only the common columns. Keep uncommon flags named next to their control.
function packSnapshot(result) {
  const snap=result.snapshot;
  if (!snap?.observation?.complete || snap.blocked || snap.pageState?.state!=='ready' ||
      !Array.isArray(snap.elements) || snap.elements.length<12) return result;
  const {elements,...metadata}=snap;
  const columns=['ref','role','name','tag'];
  if (elements.some(e=>e.href!==undefined)) columns.push('href');
  const rows=[];
  let hasDetails=false;
  for (const e of elements) {
    if (!/^e\d+$/.test(e.ref) || columns.some(k=>e[k]===null)) return result;
    const row=columns.map(k=>e[k]);
    const details=Object.entries(e).filter(([k,v])=>v!==undefined && !columns.includes(k));
    if (details.length) {
      row.push(Object.fromEntries(details));
      hasDetails=true;
    } else while (row.at(-1)===undefined) row.pop();
    rows.push(row);
  }
  if (hasDetails) columns.push('details');
  const table={columns,rows,hint:'Rows follow columns. Missing cells are null or omitted. Use ref for actions. full:true restores elements.'};
  const size=Buffer.byteLength(JSON.stringify(elements));
  const saved=size-Buffer.byteLength(JSON.stringify(table));
  if (saved<512 || saved<size*0.1 || (saved<1024 && saved<size*0.2)) return result;
  return {...result,snapshot:{...metadata,elementTable:table}};
}

function observation(name,result) {
  if (name==='snapshot') {
    const s=result.snapshot;
    if (!s?.url || s.blocked || s.pageState?.state!=='ready' || !s.observation?.complete ||
        s.truncated || !Array.isArray(s.elements) || s.elements.some(e=>!/^e\d+$/.test(e.ref))) return;
    return {field:'snapshot.elements', rows:s.elements, context:[s.url,s.title,s.viewport,s.queryFilter?.query],
      update:elements=>({...result,snapshot:{...s,elements}})};
  }
  if (name==='list_items' && result.found && result.observationComplete && Array.isArray(result.items)) {
    return {field:'items', rows:result.items, context:[result.container,result.offset],
      update:items=>({...result,items})};
  }
  if (name==='read_table' && result.found && typeof result.tsv==='string') {
    const [header,...rows]=result.tsv.split('\n');
    if (!header || rows.length!==result.returned) return;
    return {field:'tsv',rows,context:[result.table?.index,result.table?.label,header,result.offset,result.order],
      update:visible=>({...result,returned:visible.length,tsv:[header,...visible].join('\n')})};
  }
  if (name==='read_text' && Array.isArray(result.matches) && !result.related) {
    return {field:'matches', rows:result.matches, context:result.missing,
      update:matches=>({...result,matches})};
  }
}

// Keep unchanged rows in order, even when a new panel inserts controls at several
// positions. A moved or changed row is cheaper to resend than to describe twice.
function changes(old,current) {
  const indices=new Map();
  old.forEach((hash,i)=>{
    if (!indices.has(hash)) indices.set(hash,[]);
    indices.get(hash).push(i);
  });
  const at=[], kept=new Set();
  let last=-1;
  current.forEach((hash,i)=>{
    const queue=indices.get(hash);
    while (queue?.length && queue[0]<=last) queue.shift();
    if (!queue?.length) { at.push(i+1); return; }
    last=queue.shift();
    kept.add(last);
  });
  const drop=[];
  old.forEach((_,i)=>{if(!kept.has(i)) drop.push(i+1);});
  return {at,drop,unchanged:kept.size};
}

function compress(tab,name,args,result,view,now) {
  const previous=tab.get(name);
  tab.delete(name);
  if (!view || !result.requestId || result.recovery || result.transportRecovery) return result;
  const part=observation(name,result);
  if (!part || !part.rows.length || part.rows.length>500) return result;
  const size=Buffer.byteLength(JSON.stringify(result));
  if (size<800 || size>512*1024) return result;
  const selection=Object.keys(args).sort().filter(k=>k!=='full').map(k=>[k,args[k]]);
  const key=digest([view,selection,part.context]);
  const current={key,id:result.requestId,hashes:part.rows.map(digest),since:now,depth:0};
  if (name==='snapshot') current.refs=part.rows.map(e=>e.ref);
  tab.set(name,current);
  if (args.full || previous?.key!==key || previous.depth>=MAX_DELTAS || now-previous.since>=MAX_AGE) return result;
  const {at,drop,unchanged}=changes(previous.hashes,current.hashes);
  if (!unchanged) return result;
  const delta={field:part.field,from:previous.id,unchanged,total:part.rows.length,at,drop,
    hint:'Changes only. Apply "drop" to prior rows, then insert these at positions in "at" (1-based). Repeat with full:true to expand.'};
  if (current.refs) {
    const live=new Set(current.refs);
    const gone=previous.refs.filter(ref=>!live.has(ref));
    if (gone.length) delta.missingRefs=gone;
  }
  const shorter={...part.update(at.map(n=>part.rows[n-1])),partial:true,delta};
  const savings=size-Buffer.byteLength(JSON.stringify(shorter));
  if (savings<256 || savings<size*0.2) return result;
  current.since=previous.since;
  current.depth=previous.depth+1;
  return shorter;
}

export function createReadContext(clock=Date.now) {
  const tabs=new Map();
  return {
    clear(){ tabs.clear(); },
    async run(name,args,rpc,runTool) {
      const id=args.sessionId;
      if (name==='session_finish' || name==='browser_doctor') tabs.clear();
      if (!id) return runTool(name,args,rpc);
      if (['session_close','navigate','back'].includes(name)) {
        tabs.delete(id);
        return runTool(name,args,rpc);
      }
      let state=tabs.get(id);
      if (!state) {
        if (tabs.size>=MAX_TABS) tabs.delete(tabs.keys().next().value);
        state={history:new Map(),active:0,overlap:false};
        tabs.set(id,state);
      }
      // Overlapping calls need independent answers. Never assume which result
      // the client saw first, and never serialize unrelated work to save bytes.
      if (state.active>0) { state.overlap=true;state.history.clear(); }
      state.active++;
      const track=reads.has(name) && (name!=='read_text' || args.query || args.queries);
      try {
        const raw=await runTool(name,args,track ? (method,params)=>rpc(method,{...params,mcpView:true,
          ...(name==='snapshot' && args.full && !args.limit?{limit:160}:{})}) : rpc);
        const {mcpView,...result}=track && raw && typeof raw==='object' && !Array.isArray(raw) ? raw : {};
        if (!raw || raw.ok===false || raw.blocked || raw.confirmationRequired || raw.effect?.urlChanged ||
            raw.observationRequired || raw.pageState?.blocked || raw.snapshot?.blocked ||
            (raw.execution && raw.execution!=='completed')) state.history.clear();
        else if (track && mcpView && !state.overlap && state===tabs.get(id)) {
          try {
            const response=compress(state.history,name,args,result,mcpView,clock());
            return name==='snapshot' && !args.full && !response.delta && !response.transportRecovery
              ? packSnapshot(response) : response;
          }
          catch { state.history.clear(); } // Compression failure must never turn a read into an error.
        } else if (track) state.history.delete(name);
        return mcpView ? result : raw;
      } catch(error) {
        state.history.clear();
        throw error;
      } finally {
        state.active--;
        if (!state.active) state.overlap=false;
      }
    }
  };
}
