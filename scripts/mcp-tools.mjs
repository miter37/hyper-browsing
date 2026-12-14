/**
 * Hyper-Browsing MCP tool contract. Thin adapter: all mutations and confirmation
 * checks are performed by the existing authenticated BrowserDaemon RPC.
 */
const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const B = (description) => ({ type: 'boolean', description });
const N = (description, minimum = 1, maximum = 50) => ({ type: 'integer', minimum, maximum, description });
const O = (description) => ({ type: 'object', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const tool = (name, description, properties, required, readOnly = false) => ({
  name, description, inputSchema: schema(properties, required),
  annotations: { readOnlyHint: readOnly, openWorldHint: true },
});
const sessionId = S('Session ID returned by session_open or session_list.');
const locator = O('One locator such as {"role":"button","name":"Search","exact":true} or {"css":"button.save"}.');
const ref = S('Current snapshot element reference, e.g. e27. Never reuse after navigation.');
const nth = { type: 'integer', minimum: 0, maximum: 500, description: 'With locator only: pick the N-th visible match (0-based), using the index from the candidates of an ambiguous result.' };
const within = S('With locator only: keep matches whose card heading, form or landmark contains this text.');
const frame = S('Optional: work inside this frame (iframe). A name or URL part from the frames list of snapshot or a failed lookup.');
const target = { locator, ref, nth, within, frame };
const confirmation = B('Set true ONLY after the user explicitly approved this external write. Never infer approval.');
const targetMessage = 'Provide exactly one of locator or ref, never both. Ambiguous targets are rejected with candidates; narrow with nth or within, or take a new snapshot.';

export const TOOLS = [
  tool('browser_profiles', 'List exact Chrome names and directories without starting a browser.', {}, [], true),
  tool('session_wait', 'Wait up to 15 seconds for the queued profile. When your turn arrives, open the original URL once and return sessionId. If still queued use the same ticket again.', {ticket:S('Ticket from session_open.')}, ['ticket']),
  tool('session_finish', 'End this task. Close its tabs and popups on every profile. Call before returning the final answer.', {}, []),
  tool('browser_status', 'Inspect local Chrome/browser daemon status and current sessions.', {}, [], true),
  tool('browser_doctor', 'When the browser does not work (startup failed, daemon unreachable, Chrome not answering, unauthorized, repeated errors): diagnose and, with fix: true, repair it safely - reattach to the running Chrome, relaunch only if it is dead, clear stale locks, close idle tabs, restore the login from backup. Call this ONCE instead of killing processes, changing ports or touching profile folders yourself.', {fix:B('Repair what is wrong (safe steps only).'), sessionId}, []),
  tool('session_open', 'Start or reuse the primary tab for this profile. Use navigate for sequential work. When queued, continue with session_wait using the returned ticket. Always finish with session_finish.', { profile:S('Exact managed profile name or directory.'), additional:B('Only for a second site that must remain open concurrently.'), url: S('HTTP(S) URL to open.'), locale: S('Optional locale, e.g. ko-KR.'), viewport: S('Optional viewport, e.g. 1440x900.'), isolated: B('Run in a separate Chrome (at most one extra) that starts with a copy of the main login. For work that must not share the main browser (heavy pages, risky flows). Sign-ins made there are not kept, and some sites end the other login when one account is used in two browsers.') }, ['url']),
  tool('session_list', 'List open browser tabs/sessions.', {}, [], true),
  tool('navigate', 'Load a URL in an existing session tab and return the resulting page state.', {sessionId, url:S('HTTP(S) URL to load.')}, ['sessionId','url']),
  tool('back', 'Go back one step in the session tab history.', {sessionId}, ['sessionId']),
  tool('session_close', 'Close this tab and its popups. The last task closes its managed Chrome.', {sessionId}, ['sessionId']),
  tool('snapshot', 'Compact observation of current page with short-lived element references. If the result lists frames, that content is inside iframes: pass frame to look inside.', {sessionId, query:S('Optional query for relevant controls.'), limit:N('Maximum elements to show.',1,100), frame}, ['sessionId'], true),
  tool('list_items', 'Extract repeated result cards and their titles/links (text holds the rest of each card: price, rating, date). otherGroups counts other repeated lists on the page; narrow with query if the wrong list came back. For rows and columns use read_table.', {sessionId, query:S('Optional text filter.'), limit:N('Results per read.',1,100), offset:N('Skip this many items (paging; see nextOffset).',0,1000), frame}, ['sessionId'], true),
  tool('read_table', 'Read a data table or grid as rows and columns (TSV), with paging and a row filter run in the page. Works for HTML tables and ARIA grids, including grids drawn on a canvas or virtualised whose cells read_text cannot see. Prefer this over many read_text calls for any tabular data.', {sessionId, query:S('Pick the table whose column names or label contain this text (default: the largest table).'), index:N('Pick a table by index (see otherTables).',0,100), columns:{type:'array',items:{type:'string'},description:'Only these columns (names or parts of names).'}, where:{type:'array',items:{type:'object',properties:{column:{type:'string'},op:{type:'string',enum:['>','>=','<','<=','=','!=','contains']},value:{type:['string','number']}},required:['column','op','value']},description:'Keep rows matching all conditions. Numbers like $1.2M, 45.3B, 12%, (3.5) compare as numbers: {"column":"Value","op":">=","value":700000}.'}, links:B('Add a link column with the first link of each row.'), offset:N('First matching row to return (paging; see nextOffset).',0,100000), limit:N('Rows per read (default 50).',1,500), frame}, ['sessionId'], true),
  tool('page_data', 'Read data the page itself loaded: JSON from its own fetch/XHR calls since the session opened, and JSON embedded in the HTML. Without source: lists what is available with its shape. With source: returns that data (path selects inside it, query keeps matching items), paged. Use when content is drawn (charts, canvas) or when the exact numbers matter.', {sessionId, source:S('A source from the list, e.g. net:3 or html:0.'), path:S('Dot path inside the JSON, e.g. data.rows.'), query:S('Keep items (or list sources) containing this text.'), offset:N('Paging offset (see nextOffset).',0,10000000), limit:N('Items per read.',1,500)}, ['sessionId'], true),
  tool('run_script', 'Run a READ-ONLY JavaScript snippet in the page and return its JSON result: collect many values in one call (rows, attributes, computed text) instead of many reads. A function body with return, or one expression; await works, and fetch(url) GET of same-site pages may be used to read them. Anything that could change the page or the site (clicks, typing, events, DOM edits, POST, storage, navigation, eval) is refused before running.', {sessionId, source:S('JavaScript, e.g. return [...document.querySelectorAll("h2")].map(h => h.innerText)'), offset:N('Paging offset into a long result (see nextOffset).',0,10000000), frame}, ['sessionId','source'], true),
  tool('read_text', 'Read the text, value or an attribute of current elements. Use this to read page content; snapshot lists controls, not prose. '+targetMessage, {sessionId,...target, read:S('What to read: text (default), value, attribute, row (the whole table row / list entry / dt-dd pair around a label such as "ISBN"), or section (the text under a heading, up to the next heading of the same level; target the heading).',{enum:['text','value','attribute','row','section']}), attribute:S('Attribute name when read is attribute, e.g. href.'), all:B('Return every visible match in order instead of requiring a unique one.'), limit:N('Maximum values when all is true.',1,300), offset:N('Character offset into a long value (see nextOffset).',0,10000000)}, ['sessionId'], true),
  tool('screenshot', 'Save a PNG of the session tab and return its local file path.', {sessionId, fullPage:B('Capture the whole scrollable page instead of the viewport.')}, ['sessionId'], true),
  tool('wait_for', 'Wait until a text or CSS match appears. Provide text or css.', {sessionId, text:S('Visible text to wait for.'), css:S('CSS selector to wait for.'), timeoutMs:N('Give up after this many milliseconds.',100,30000), frame}, ['sessionId'], true),
  tool('forms', 'Inspect visible form structure (labels, fields and submit buttons).', {sessionId, frame}, ['sessionId'], true),
  tool('smart_scroll', 'Accumulate distinct visible list items across successive scrolls; no background action or auto-submission.', {sessionId, query:S('Optional text filter.'), rounds:N('Number of scroll rounds, max 8.',1,8), limit:N('Maximum aggregated items, max 100.',1,100)}, ['sessionId']),
  tool('scroll', 'Scroll the page to trigger lazy loading or reach lower content.', {sessionId, direction:S('down (default) or up.',{enum:['down','up']}), distance:N('Pixels per step.',50,5000), times:N('Number of steps.',1,10), frame}, ['sessionId']),
  tool('hover', 'Hover a uniquely identified element to open hover menus or collapsed sub-lists. '+targetMessage, {sessionId,...target}, ['sessionId']),
  tool('dismiss_annoyances', 'Dismiss supported cookie banners and blocking popups using evidence-based UI rules (no forced hiding).', {sessionId}, ['sessionId']),
  tool('verify', 'Read-only assertions for the current page, returning APPLIED/NOT_APPLIED/UNKNOWN.', {sessionId, frame, input:O('{"checks":[...]} with at most 20 checks. URL query: {"type":"url_param","name":"checkin","expected":"2026-12-10"}. Element: {"type":"element","target":{"locator":{...}} or {"ref":"e27"},"read":"text|value|attribute|checked|selected","op":"equals|contains|exists","expected":"..."} (attribute reads also need "attribute"; exists takes no expected; locator targets may add nth/within).')}, ['sessionId','input'], true),
  tool('click', 'Click a uniquely identified current element. '+targetMessage, {sessionId,...target, confirmed:confirmation}, ['sessionId']),
  tool('fill', 'Fill one input, verify readback; submit is false by default. '+targetMessage, {sessionId,...target, value:S('Text to enter.'), submit:B('Submit with Enter after readback.'),confirmed:confirmation}, ['sessionId','value']),
  tool('select', 'Select one native/custom option. '+targetMessage, {sessionId,...target, option:S('Visible option label.')}, ['sessionId','option']),
  tool('press', 'Press a key on current focus or a given target; Enter can submit. '+targetMessage, {sessionId,...target,key:S('Playwright key, e.g. Enter or Escape.'),confirmed:confirmation}, ['sessionId','key']),
  tool('site_identify', 'Identify the site of the current page and its known capabilities.', {sessionId}, ['sessionId'], true),
  tool('learning_notes', 'Read saved know-how for the current site; pass capability to read one note body, or "guide:<section>" to read a section of a known site\'s guide.', {sessionId, capability:S('Optional capability name from the notes index.')}, ['sessionId'], true),
  tool('site_memory_save', 'Keep, write or delete saved knowledge for the site of this session. accept keeps facts the engine drafted (ids from siteMemory.draft or site_memory_draft); notes writes your own short facts (what worked, where things are, what to avoid); remove deletes wrong ones by capability.', {sessionId, accept:{type:'array',items:{type:'string'},description:'Draft fact ids to keep.'}, notes:{type:'array',items:{type:'object',properties:{capability:{type:'string'},text:{type:'string'}},required:['capability','text']},description:'Up to 5 {capability, text} facts, text up to 400 characters. No personal data.'}, remove:{type:'array',items:{type:'string'},description:'Capabilities of saved facts that turned out wrong.'}}, ['sessionId']),
  tool('site_repair', 'Repair a saved site action after it failed: save the control you actually used for one of its elements (locator or a fresh ref; it must point at exactly one visible element on this page), or replace a URL template. Use what run_saved_action returned under repair.', {sessionId, siteId:S('Site id, if the page is not recognised.'), element:S('Element id from repair.element.'), locator, ref, urlTemplate:S('URL template name to replace.'), template:S('New URL template with {name} placeholders.')}, ['sessionId']),
  tool('site_knowledge_save', 'Save what you learned about the site of this session so every later session starts from it (creates the site if it is new). '
    + 'guide: markdown in "## Section" blocks, merged into the site guide; the first section is shown when the site opens, so put what to know first there. '
    + 'actions: {id: {description:"What it does with {inputs}", risk:"read"|"local_write"|"external_write", steps:[...], test:{inputs for a trial run}}}. '
    + 'Steps: {op:"goto",url:"https://site/search?q={query}"}; {op:"click"|"fill"|"select"|"press",locator:{...},value:"{query}",key:"Enter"}; '
    + '{op:"script",source:"return [...document.querySelectorAll(\'.item\')].map(e=>({title:e.innerText}))"} (body of async (input)=>{...}, runs in the page, its return value is the result). '
    + 'Read actions are tried once on this page and kept only if they work; write actions are kept untried and always need approval to run. '
    + 'Use it after doing a task by hand on a site, and when session_close or siteMemory suggests it.',
    {sessionId, guide:S('Markdown with "## Section" headings: what to know first, where things are, what to avoid. No personal data.'),
     actions:O('Actions to add or replace, by id (lowercase, _): {description, risk, steps, verify?, test?}.'),
     urlTemplates:O('Optional named URL templates with {name} placeholders.'), elements:O('Optional named elements: {name: locator} or {name: {strategies:[...]}}.'),
     remove:{type:'array',items:{type:'string'},description:'Action ids to delete (wrong or obsolete).'},
     name:S('Site name, for a new site.'), siteId:S('Registered site id, if the page is not recognised as it.')}, ['sessionId']),
  tool('site_memory_draft', 'Show the facts the engine drafted from this session so far (URL parameters that controls set, how search is addressed, frames, blocks).', {sessionId}, ['sessionId'], true),
  tool('action_list', 'List saved actions for this page with lifecycle, risk and evidence.', {sessionId}, ['sessionId'], true),
  tool('run_saved_action', 'Run previously saved site action via shared risk/verification engine. External writes need explicit approval.', {sessionId, actionId:S('Existing saved action ID.'), siteId:S('Optional registered site ID.'), input:O('Action arguments.'), confirmed:confirmation}, ['sessionId','actionId']),
  tool('request_status', 'Inspect the result of a previous uncertain RPC request; never retransmit that request.', {requestId:S('Original RPC request ID.')}, ['requestId'], true),
];

const BY_NAME = new Map(TOOLS.map(t => [t.name,t]));
function typeOk(value, type) {
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  return typeof value === type;
}
/** Independent of transport; preserves the daemon's input/risk checks. */
export function validateToolInput(name, value) {
  const t=BY_NAME.get(name);
  if (!t) throw new Error('Unknown MCP tool: '+name);
  if (!typeOk(value,'object')) throw new Error('Tool arguments must be an object');
  const {properties,required}=t.inputSchema;
  for (const key of required) if (value[key] === undefined) throw new Error('Missing argument: '+key);
  for (const [key,v] of Object.entries(value)) {
    if (!Object.hasOwn(properties,key)) throw new Error('Unknown argument: '+key);
    const s=properties[key];
    if (!typeOk(v,s.type)) throw new Error('Invalid type for '+key+': expected '+s.type);
    if (s.type==='string' && (v.length===0 || v.length>(key==='guide'?20000:8192))) throw new Error('Invalid length for '+key);
    if (s.type==='integer' && (v<s.minimum || v>s.maximum)) throw new Error('Out of range: '+key);
    if (s.enum && !s.enum.includes(v)) throw new Error('Invalid value for '+key+': expected one of '+s.enum.join(', '));
  }
  if (Object.hasOwn(properties,'locator') && !(name==='site_repair' && value.urlTemplate!==undefined)) {
    const a=value.locator!==undefined,b=value.ref!==undefined;
    if (name==='press') { if(a&&b) throw new Error('Use locator or ref, not both'); }
    else if (a===b) throw new Error('Provide exactly one locator or ref');
    if (a) {
      const keys=['role','testId','text','label','placeholder','css'];
      if(keys.filter(k=>typeof value.locator[k]==='string'&&value.locator[k]).length!==1)throw new Error('Locator requires exactly one primary strategy');
    }
    if (b && !/^@?e\d+$/.test(value.ref))throw new Error('Invalid element ref');
    if (!a && (value.nth!==undefined || value.within!==undefined)) throw new Error('nth and within require a locator');
  }
  if ((name==='session_open'||name==='navigate') && !/^https?:\/\//i.test(value.url)) throw new Error('Only HTTP(S) navigation is accepted');
  if (name==='wait_for' && (value.text===undefined)===(value.css===undefined)) throw new Error('Provide exactly one of text or css');
  if (name==='read_text' && value.read==='attribute' && !value.attribute) throw new Error('read attribute requires attribute');
  if (name==='verify' && (!Array.isArray(value.input.checks) || value.input.checks.length>20)) throw new Error('verify.input.checks must be an array with at most 20 checks');
  return t;
}
const copy = (v,keys) => Object.fromEntries(keys.filter(k=>v[k]!==undefined).map(k=>[k,v[k]]));
const actionArgs = v => ({...copy(v,['sessionId','locator','ref','nth','within','value','option','key','submit','confirmed'])});

// The daemon phrases its guidance for the CLI. MCP clients have no flags, so translate that
// guidance into tool arguments and keep listings small enough to read.
const MAX_URL = 200;
const FLAG_KEYS = {role:'role',name:'name',text:'text',label:'label',placeholder:'placeholder',css:'css',testid:'testId',within:'within'};
/** '--role button --name "Save" --exact' -> {role:'button',name:'Save',exact:true}; null when not understood. */
export function locatorFromCliFlags(use) {
  const out = {}; let rest = String(use).trim();
  const flag = /^--([a-z-]+)(?:\s+("(?:[^"\\]|\\.)*"|(?!--)\S+))?\s*/;
  while (rest) {
    const m = flag.exec(rest); if (!m) return null;
    rest = rest.slice(m[0].length);
    const key = m[1]; let v = m[2];
    if (v !== undefined && v.startsWith('"')) { try { v = JSON.parse(v); } catch { return null; } }
    if (key === 'exact' && v === undefined) out.exact = true;
    else if (key === 'nth' && /^\d+$/.test(v || '')) out.nth = Number(v);
    else if (FLAG_KEYS[key] && v !== undefined) out[FLAG_KEYS[key]] = v;
    else return null;
  }
  return Object.keys(out).length ? out : null;
}
const MCP_AMBIGUOUS_HINT = 'Several visible elements match. Retry with nth (0-based index from candidates), within (heading or section text), or a more specific locator.';
export function toMcpDialect(value, trimUrls = false, depth = 0) {
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => toMcpDialect(v, trimUrls, depth + 1));
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'use' && typeof v === 'string' && v.startsWith('--')) {
      const parsed = locatorFromCliFlags(v);
      if (parsed) { const {nth: n, within: w, ...loc} = parsed; out.locator = loc; if (n !== undefined) out.nth = n; if (w !== undefined) out.within = w; }
      else out.use = v;
    } else if (key === 'hint' && typeof v === 'string' && v.includes('--nth')) out.hint = MCP_AMBIGUOUS_HINT;
    else if (trimUrls && key === 'url' && typeof v === 'string' && v.length > MAX_URL) { out.url = v.slice(0, MAX_URL) + '…'; out.urlTruncated = true; }
    else out[key] = toMcpDialect(v, trimUrls, depth + 1);
  }
  return out;
}
const rpc = (call,method,params) => call(method,params);

/** runTool returns the daemon result, not a synthesized claim of task success. */
export async function runTool(name,args,call) {
  return shapeForMcp(name, args, toMcpDialect(await runDaemonTool(name,args,call), name==='browser_status'||name==='session_list'));
}

// Keep results small enough for a model to read: no bookkeeping it cannot act on, no page-sized strings.
const MAX_TITLE = 160, MAX_VALUE = 6000, MAX_LIST_CHARS = 20000;
function clip(text, max) { return typeof text === 'string' && text.length > max ? text.slice(0, max) + '…' : text; }
function shapeForMcp(name, args, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (['session_open','session_wait'].includes(name) && result.id && !result.sessionId) result = { sessionId: result.id, ...result };
  if (name === 'session_close' && result.closed) {
    return { ok: result.ok !== false, closed: result.closed, ...(result.browserClosed !== undefined ? {browserClosed: result.browserClosed} : {}), ...(result.closedPopups ? {closedPopups: result.closedPopups} : {}), ...(result.siteMemory ? { siteMemory: result.siteMemory } : {}), ...(result.learning?.learningPending ? { learningPending: true } : {}), requestId: result.requestId };
  }
  if (typeof result.title === 'string') result.title = clip(result.title, MAX_TITLE);
  if (result.effect && typeof result.effect.title === 'string') result.effect = { ...result.effect, title: clip(result.effect.title, MAX_TITLE) };
  if (name === 'read_text') {
    // One long value is read in parts: offset/nextOffset. Several values share a total budget.
    if (typeof result.value === 'string') {
      const offset = args.offset || 0, total = result.value.length;
      if (offset || total > MAX_VALUE) {
        result.value = result.value.slice(offset, offset + MAX_VALUE);
        result.totalLength = total; result.offset = offset;
        if (offset + MAX_VALUE < total) { result.nextOffset = offset + MAX_VALUE; result.more = 'Long text: call read_text again with offset = nextOffset to read on.'; }
      }
    }
    if (Array.isArray(result.values)) {
      let used = 0, cut = false;
      result.values = result.values.map(v => {
        if (typeof v !== 'string') return v;
        const room = Math.max(200, MAX_LIST_CHARS - used);
        const out = v.length > Math.min(room, MAX_VALUE) ? (cut = true, clip(v, Math.min(room, MAX_VALUE))) : v;
        used += out.length; return out;
      });
      if (cut) result.truncatedValues = 'Some values were cut to fit. Read fewer or smaller elements, or use read_table for tables.';
    }
  }
  if (name === 'list_items' && args.offset && Array.isArray(result.items)) {
    result.items = result.items.slice(args.offset, args.offset + (args.limit || 10));
    result.offset = args.offset;
  }
  if (name === 'list_items' && Array.isArray(result.items) && typeof result.total === 'number') {
    const end = (args.offset || 0) + result.items.length;
    if (end < result.total) result.nextOffset = end;
  }
  return result;
}
async function runDaemonTool(name,args,rawCall) {
  // frame is passed through on every call of this tool, including the steps of smart_scroll.
  const call=(method,params)=>rawCall(method,args.frame!==undefined&&params&&typeof params==='object'?{...params,frame:args.frame}:params);
  validateToolInput(name,args);
  switch(name){
    case 'browser_profiles': return rpc(call,'browser.profiles',{});
    case 'session_wait': return rpc(call,'session.wait',{ticket:args.ticket});
    case 'session_finish': return rpc(call,'session.closeAll',{});
    case 'browser_status': return rpc(call,'browser.status',{});
    case 'session_open': return rpc(call,'session.open',copy(args,['url','viewport','locale','isolated','profile','additional']));
    case 'session_list': return rpc(call,'session.list',{});
    case 'navigate': return rpc(call,'page.goto',copy(args,['sessionId','url']));
    case 'back': return rpc(call,'page.back',copy(args,['sessionId']));
    case 'read_text': return rpc(call,'page.extract',{...copy(args,['sessionId','locator','ref','nth','within','attribute','all','limit']),read:args.read||'text',learn:false});
    case 'screenshot': return rpc(call,'page.screenshot',{sessionId:args.sessionId,fullPage:Boolean(args.fullPage)});
    case 'wait_for': return rpc(call,'page.waitFor',copy(args,['sessionId','text','css','timeoutMs']));
    case 'scroll': return rpc(call,'page.scroll',{sessionId:args.sessionId,direction:args.direction||'down',distance:args.distance,times:args.times});
    case 'hover': return rpc(call,'page.hover',copy(args,['sessionId','locator','ref','nth','within']));
    case 'browser_doctor': {
      const r=await rpc(call,'browser.doctor',{...copy(args,['sessionId']),fix:Boolean(args.fix)});
      // The daemon itself cannot start: there is nothing more to repair from here. Stop, do not loop.
      if(r&&r.ok===false&&['browser_startup_failed','daemon_unreachable','daemon_credentials_unavailable'].includes(r.reason))
        return {...r,recovery:'The browser daemon cannot start (see error and log). Tell the user what it says; do not retry in a loop, kill processes, change ports or touch profile folders.'};
      return r;
    }
    case 'site_identify': return rpc(call,'site.identify',copy(args,['sessionId']));
    case 'learning_notes': return rpc(call,'learning.notes',copy(args,['sessionId','capability']));
    case 'site_memory_save': return rpc(call,'memory.save',copy(args,['sessionId','accept','notes','remove']));
    case 'site_memory_draft': return rpc(call,'memory.draft',copy(args,['sessionId']));
    case 'site_knowledge_save': return rpc(call,'site.knowledge',copy(args,['sessionId','guide','actions','urlTemplates','elements','remove','name','siteId']));
    case 'site_repair': return rpc(call,'site.repair',copy(args,['sessionId','siteId','element','locator','ref','urlTemplate','template']));
    case 'session_close': return rpc(call,'session.close',copy(args,['sessionId']));
    case 'snapshot': return rpc(call,'page.snapshot',copy(args,['sessionId','query','limit']));
    case 'list_items': return rpc(call,'page.list',{...copy(args,['sessionId','query']),limit:Math.min(200,(args.offset||0)+(args.limit||10))});
    case 'read_table': return rpc(call,'page.table',copy(args,['sessionId','query','index','columns','where','links','offset','limit']));
    case 'page_data': return rpc(call,'page.data',copy(args,['sessionId','source','path','query','offset','limit']));
    case 'run_script': return rpc(call,'page.script',copy(args,['sessionId','source','offset']));
    case 'forms': return rpc(call,'page.forms',copy(args,['sessionId']));
    case 'dismiss_annoyances': return rpc(call,'page.dismissAnnoyances',{sessionId:args.sessionId,forceHide:false});
    case 'verify': return rpc(call,'page.verify',copy(args,['sessionId','input']));
    case 'click':return rpc(call,'page.click',actionArgs(args));
    case 'fill':return rpc(call,'page.fill',actionArgs(args));
    case 'select':return rpc(call,'page.select',actionArgs(args));
    case 'press':return rpc(call,'page.press',actionArgs(args));
    case 'action_list':return rpc(call,'action.list',{sessionId:args.sessionId});
    case 'run_saved_action':return rpc(call,'action.run',{sessionId:args.sessionId,actionId:args.actionId,siteId:args.siteId,input:args.input||{},confirmed:Boolean(args.confirmed)});
    case 'request_status':return rpc(call,'request.status',{requestId:args.requestId,verbose:true});
    case 'smart_scroll': {
      const collected=new Map(); const rounds=args.rounds||3, limit=args.limit||50, sessionId=args.sessionId;
      let last, partial=false;
      for(let i=0;i<=rounds;i++){
        const observed=await rpc(call,'page.list',{sessionId,query:args.query,limit:50});
        if (observed?.ok===false) return {ok:false,reason:'observation_failed',execution:observed.execution,detail:observed,items:[...collected.values()]};
        last=observed;
        for (const item of (observed?.items||[])) {
          const key=JSON.stringify([item.href||'',item.title||'',item.text||'']);
          if (!collected.has(key)) collected.set(key,item);
          if (collected.size>=limit) break;
        }
        if(collected.size>=limit || i===rounds)break;
        const scrolled=await rpc(call,'page.scroll',{sessionId,direction:'down',distance:850,times:1});
        if (scrolled?.ok===false) {partial=true;break;}
      }
      return {ok:!partial,found:collected.size>0,items:[...collected.values()].slice(0,limit),totalObserved:collected.size,lastContainer:last?.container,observationComplete:!partial};
    }
  }
  throw new Error('Unknown MCP tool: '+name);
}
