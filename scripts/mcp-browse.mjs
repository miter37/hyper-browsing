// A single client turn, using the same validated tools, owner and RPCs as individual calls.
const operations = ['read_text','read_table','list_items','read_facts','snapshot','run_script',
  'click','fill','select','press','wait_for'];
const inputs = new Set(['click','fill','select','press']);
const maxSteps = 8;
const maxResponse = 12000;
const maxTime = 30000;

export const browseSteps = {
  type:'array', minItems:1, maxItems:maxSteps,
  description:'Ordered steps. Each is {op, ...normal tool arguments} without sessionId, frame or confirmed. For read_text use queries, for read_table use rowTerms, for click use locator. No nested calls.',
  items:{type:'object', required:['op'], properties:{
    op:{type:'string',enum:operations}, locator:{type:'object'}, ref:{type:'string'},
    value:{type:'string'}, option:{type:'string'}, submit:{type:'boolean'}, key:{type:'string'},
    query:{type:'string'}, queries:{type:'array',items:{type:'string'}},
    rowTerms:{type:'array',items:{type:'string'}}, want:{type:'array',items:{type:'string'}},
    source:{type:'string'}, limit:{type:'integer'}, text:{type:'string'}, css:{type:'string'},
  }, additionalProperties:true},
};

function validateStep(step, validate) {
  if (!step || typeof step!=='object' || !operations.includes(step.op))
    throw new Error('Expected op from '+operations.join(', '));
  const {op,...args}=step;
  for (const key of ['sessionId','frame','confirmed','full']) {
    if (Object.hasOwn(args,key)) throw new Error('Omit '+key+' inside steps');
  }
  validate(op,{...args,sessionId:'current'});
  if (op==='press' && !args.locator && !args.ref) throw new Error('Target press with locator or ref');
  if (args.locator) {
    for (const [k,v] of Object.entries(args.locator)) {
      if (k==='exact' ? typeof v!=='boolean' :
          !['role','name','text','testId','label','placeholder','css','within','hasText'].includes(k) ||
          typeof v!=='string' || !v.trim()) throw new Error('Invalid locator field '+k);
    }
    if ((args.locator.hasText && !args.locator.css) || (args.locator.name && !args.locator.role))
      throw new Error('Use hasText with css and name with role');
  }
  if (op==='read_table') {
    if (args.columns?.some(c=>typeof c!=='string' || !c.trim())) throw new Error('Invalid table column');
    if (args.where?.some(w=>!w || typeof w.column!=='string' || !w.column.trim() ||
        !['>','>=','<','<=','=','!=','contains'].includes(w.op) || !['string','number'].includes(typeof w.value)))
      throw new Error('Invalid table filter');
  }
  if (op==='run_script' && (!args.source.trim() || args.source.length>8000)) throw new Error('Invalid read script length');
}

// Validate the entire shape before even opening Chrome. Live target, script and risk checks
// remain with the daemon at the point of execution.
export function validateBrowse({url,sessionId,steps},validate) {
  if ((url!==undefined)===(sessionId!==undefined)) throw new Error('Use exactly one of url or sessionId');
  if (url!==undefined) {
    validate('session_open',{url});
    if (!URL.canParse(url)) throw new Error('Invalid browse URL');
  } else if (!sessionId.trim()) throw new Error('Invalid sessionId');
  if (!steps.length || steps.length>maxSteps) throw new Error('Use 1 to '+maxSteps+' steps');
  steps.forEach((step,i)=>{
    try { validateStep(step,validate); }
    catch (e) { throw new Error('Step '+(i+1)+': '+e.message+'. No steps sent.'); }
  });
}

function stopReason(op,r) {
  if (!r || typeof r!=='object' || Array.isArray(r)) return 'empty_result';
  const state=r.pageState || r.effect?.pageState || r.snapshot?.pageState;
  if (r.execution==='outcome_unknown') return 'outcome_unknown';
  if (r.confirmationRequired) return 'confirmation_required';
  if (r.blocked || r.snapshot?.blocked || r.effect?.blocked || state?.blocked || state?.state==='blocked' ||
      r.interstitial==='still' || (r.status>=400 && r.interstitial!=='passed') || r.effect?.status>=400) return 'access_or_http_error';
  if (r.ok===false || r.error || r.navigationError || (r.execution && r.execution!=='completed'))
    return r.reason || 'step_failed';
  if (r.observationRequired || r.headedFallback?.observationRequired || r.effect?.newSessions?.length ||
      r.snapshot?.observation?.complete===false || r.observationComplete===false || r.facts?.check?.length ||
      (state?.state && state.state!=='ready') || r.warning || r.suspended) return 'observation_required';
  if (inputs.has(op)) {
    if (r.execution!=='completed' || r.valueMatches===false || r.submitted===false ||
        r.submitted==='unconfirmed' || (!r.effect?.observed && !r.valueMatches && !r.selected))
      return 'unverified_action';
  }
  if (op==='wait_for' && !r.satisfied) return r.reason || 'condition_not_met';
  if (r.found===false || r.returned===0 || r.matches?.length===0 || r.missing?.length ||
      r.facts?.unavailable || r.facts?.loading || r.facts?.incomplete || r.facts?.missing?.length ||
      (op==='read_facts' && !r.facts?.found?.length && !r.facts?.comparison) ||
      (op==='read_text' && !r.matches?.length && !r.values?.length && !r.value) ||
      (op==='run_script' && r.value==null) || (op==='read_table' && !r.tsv) ||
      (op==='list_items' && !r.items?.length) || (op==='snapshot' && !r.snapshot))
    return r.reason || 'missing_evidence';
}

// Do not echo intermediate field values or send unrelated navigation previews.
function stepArgs({op,...args},sessionId,last) {
  if (!last && ['click','fill','press'].includes(op) && !args.want && !args.focus)
    args.preview ??= false;
  if (op==='snapshot' || op==='read_table') args.limit ??= 12;
  if (op==='list_items') args.limit ??= 6;
  return {...args,sessionId};
}

export async function runBrowse({url,sessionId,steps},invoke) {
  const start=Date.now(), results=[];
  let size=0, step=0, reviewBeforeInput=false, siteMemory;
  const result=()=>({sessionId,url,results,...(siteMemory?{siteMemory}:{})});
  const pause=(reason,detail)=>({
    ...result(),ok:false,stoppedAt:step,reason,detail,
    execution:reason==='outcome_unknown'?'outcome_unknown':
      (results.length || detail?.execution==='completed' || (url && sessionId))?'partial':'not_started',
    ...(detail?.requestId?{requestId:detail.requestId}:{}),
    ...(detail?.confirmationRequired?{confirmationRequired:true}:{}),
    hint:reason==='outcome_unknown'?'Check request_status if available. Do not replay the action.':
      reason==='confirmation_required'?'Stop. Only the user can approve this action. Do not resubmit the plan.':
      reason==='access_or_http_error'?'Stop at the access limit or error. Inspect detail.':
      'Inspect detail and the current tab. Do not repeat completed steps.',
  });
  try {
    if (url) {
      const opened=await invoke('session_open',{url,preview:false});
      if (opened?.ticket) return {...opened,stepsStarted:false,
        next:'Use session_wait with this ticket, then browse with the returned sessionId and the same steps. No steps were saved.'};
      sessionId=opened?.sessionId;
      const reason=stopReason('session_open',opened);
      if (reason || !sessionId) return pause(reason || 'no_session',opened);
      siteMemory=opened.siteMemory;
      if (opened.url) {
        reviewBeforeInput=new URL(opened.url).origin!==new URL(url).origin;
        url=opened.url;
      }
    }
    for (const spec of steps) {
      step++;
      const op=spec.op;
      if (Date.now()-start>=maxTime || size>=maxResponse) return pause('browse_budget',{op,execution:'not_started'});
      if (reviewBeforeInput && inputs.has(op)) return pause('navigation_requires_review',{op,execution:'not_started'});
      const reply=await invoke(op,stepArgs(spec,sessionId,step===steps.length));
      const observedUrl=reply?.effect?.url || reply?.snapshot?.url || reply?.facts?.source;
      if (reply?.effect?.urlChanged || (url && observedUrl && url!==observedUrl)) reviewBeforeInput=true;
      url=observedUrl || url;
      if (reply?.siteMemory) siteMemory=reply.siteMemory;
      const reason=stopReason(op,reply);
      if (reason) return pause(reason,reply);
      const {durationMs,requestId,siteMemory:memory,...evidence}=reply;
      const data=inputs.has(op) ? {
        observed:reply.effect?.observed,valueMatches:reply.valueMatches,selected:reply.selected,
        ...(reply.effect?.urlChanged?{url}:{}),preview:reply.preview,facts:reply.facts,
      } : evidence;
      const entry={step,op,...data};
      results.push(entry);
      size+=JSON.stringify(entry).length;
    }
    return {...result(),ok:true,execution:'completed'};
  } catch (error) {
    return pause('outcome_unknown',{error:String(error.message || error),execution:'outcome_unknown'});
  }
}
