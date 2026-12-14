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
const frame = S('Optional: work inside this frame (iframe). Use the exact frame key from the latest snapshot. @frame- keys expire on navigation.');
const selector = S('Unique CSS selector of a scrollable results container. Omit for the document.');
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
  tool('list_items', 'Extract repeated result cards and their titles/links (text holds the rest of each card: price, rating, date). otherGroups counts other repeated lists on the page; narrow with query if the wrong list came back. For rows and columns use read_table.', {sessionId, selector, query:S('Optional text filter.'), limit:N('Results per read.',1,100), offset:N('Skip this many items (paging; see nextOffset).',0,100000), frame}, ['sessionId'], true),
  tool('read_table', 'Read a data table or grid as rows and columns (TSV), with paging and a row filter run in the page. Works for HTML tables and ARIA grids, including grids drawn on a canvas or virtualised whose cells read_text cannot see. Prefer this over many read_text calls for any tabular data.', {sessionId, query:S('Pick the table whose column names or label contain this text (default: the largest table).'), index:N('Pick a table by index (see otherTables).',0,100), columns:{type:'array',items:{type:'string'},description:'Only these columns (names or parts of names).'}, where:{type:'array',items:{type:'object',properties:{column:{type:'string'},op:{type:'string',enum:['>','>=','<','<=','=','!=','contains']},value:{type:['string','number']}},required:['column','op','value']},description:'Keep rows matching all conditions. Numbers like $1.2M, 45.3B, 12%, (3.5) compare as numbers: {"column":"Value","op":">=","value":700000}.'}, links:B('Add a link column with the first link of each row.'), offset:N('First matching row to return (paging; see nextOffset).',0,100000), limit:N('Rows per read (default 50).',1,500), frame}, ['sessionId'], true),
  tool('page_data', 'Read data the page itself loaded: JSON from its own fetch/XHR calls since the session opened, and JSON embedded in the HTML. Without source: lists what is available with its shape. With source: returns that data (path selects inside it, query keeps matching items), paged. Use when content is drawn (charts, canvas) or when the exact numbers matter.', {sessionId, source:S('A source from the list, e.g. net:3 or html:0.'), path:S('Dot path inside the JSON, e.g. data.rows.'), query:S('Keep items (or list sources) containing this text.'), offset:N('Paging offset (see nextOffset).',0,10000000), limit:N('Items per read.',1,500)}, ['sessionId'], true),
  tool('run_script', 'Run a READ-ONLY JavaScript snippet in the page and return its JSON result: collect many values in one call (rows, attributes, computed text) instead of many reads. A function body with return, or one expression; await works, and fetch(url) GET of same-site pages may be used to read them. Anything that could change the page or the site (clicks, typing, events, DOM edits, POST, storage, navigation, eval) is refused before running.', {sessionId, source:S('JavaScript, e.g. return [...document.querySelectorAll("h2")].map(h => h.innerText)'), offset:N('Paging offset into a long result (see nextOffset).',0,10000000), frame}, ['sessionId','source'], true),
  tool('read_text', 'Read the text, value or an attribute of current elements. Use this to read page content; snapshot lists controls, not prose. '+targetMessage, {sessionId,...target, read:S('What to read: text (default), value, attribute, row (the whole table row / list entry / dt-dd pair around a label such as "ISBN"), or section (the text under a heading, up to the next heading of the same level; target the heading).',{enum:['text','value','attribute','row','section']}), attribute:S('Attribute name when read is attribute, e.g. href.'), all:B('Return every visible match in order instead of requiring a unique one.'), limit:N('Maximum values when all is true.',1,300), offset:N('Character offset into a long value (see nextOffset).',0,10000000)}, ['sessionId'], true),
  tool('screenshot', 'Save a PNG of the session tab and return its local file path.', {sessionId, fullPage:B('Capture the whole scrollable page instead of the viewport.')}, ['sessionId'], true),
  tool('wait_for', 'Wait for any match to appear or all matches to disappear. Check satisfied before proceeding.', {sessionId, state:S('Default visible. Hidden also accepts detached.',{enum:['visible','attached','hidden','detached']}), text:S('Visible text to wait for.'), css:S('CSS selector to wait for.'), timeoutMs:N('Give up after this many milliseconds.',100,30000), frame}, ['sessionId'], true),
  tool('forms', 'Inspect visible form structure (labels, fields and submit buttons).', {sessionId, frame}, ['sessionId'], true),
  tool('smart_scroll', 'Collect distinct items over overlapping viewports. Check stopReason and totalObserved. A scroll edge does not prove all results loaded.', {sessionId, selector, frame, query:S('Optional text filter.'), rounds:N('Number of scroll rounds, max 8.',1,8), limit:N('Maximum aggregated items, max 100.',1,100)}, ['sessionId']),
  tool('scroll', 'Scroll the page to trigger lazy loading or reach lower content.', {sessionId, selector, direction:S('down (default) or up.',{enum:['down','up']}), distance:N('Pixels per step.',50,5000), times:N('Number of steps.',1,10), frame}, ['sessionId']),
  tool('hover', 'Hover a uniquely identified element to open hover menus or collapsed sub-lists. '+targetMessage, {sessionId,...target}, ['sessionId']),
  tool('dismiss_annoyances', 'Dismiss supported cookie banners and blocking popups using evidence-based UI rules (no forced hiding).', {sessionId}, ['sessionId']),
  tool('file_inputs', 'List file inputs, including hidden ones, in the current document. Returns refs, labels, accepted types and counts without local paths.', {sessionId, frame}, ['sessionId'], true),
  tool('attach_files', 'Select user-authorized local files on an observed file_inputs ref. Use chooser=true only for a visible file picker button from snapshot. Selection may start upload immediately. Check progress separately. Never retry an uncertain upload or publish automatically.', {
    sessionId, frame, ref, confirmed:confirmation, chooser:B('Click a file-picker trigger and capture its chooser on this page.'),
    files:{type:'array', minItems:1, maxItems:100, items:S('Absolute path to the specific user-approved local file.')},
  }, ['sessionId','ref','files']),
  tool('fill_travel', 'Prepare travel search fields without searching or booking. Pass ordered steps with observed field refs. Place uses query and optional name, region, code or options selector. Guests uses rooms, adults, children, ages and infants. Choice selects an exact native option label, time sets HH:MM, dates takes select_dates input. Inspect partial results before continuing.', {
    sessionId, frame, steps:{type:'array',minItems:1,maxItems:12,items:{type:'object',required:['kind'],properties:{
      kind:{type:'string',enum:['place','guests','choice','time','dates']},field:O('Observed locator or {"ref":"e12"}'),
      query:S('Location search text'),name:S('Exact place name'),region:S('Exact region or country'),code:S('IATA code'),
      options:S('Optional CSS for observed suggestions'),scope:S('Optional CSS for the guest panel'),
      adults:N('Adults',1,20),rooms:N('Rooms',1,10),children:N('Children',0,10),infants:N('Infants',0,10),
      ages:{type:'array',items:{type:'integer',minimum:0,maximum:17}},label:S('Exact option label'),value:S('HH:MM'),input:O('Date request'),
    }}},
  }, ['sessionId','steps']),
  tool('select_dates', 'Choose a date or range in one call and check the resulting dates. Use startField and endField for separate triggers or just startField for one range field. For a calendar already open, omit triggers. A partial result requires observation before any further action.', {
    sessionId, frame, start:S('YYYY-MM-DD'), end:S('Optional inclusive second date as displayed by the end field, YYYY-MM-DD.'),
    startField:O('A locator such as {"placeholder":"Check-in"} or {"ref":"e12"}.'),
    endField:O('Second date field locator or {"ref":"e13"}.'),
    calendar:S('Optional unique CSS selector of the calendar including its navigation.'),
    maxMoves:N('Bound total month moves (default 18).',0,24),
  }, ['sessionId','start']),
  tool('verify', 'Read-only assertions for the current page, returning APPLIED/NOT_APPLIED/UNKNOWN.', {sessionId, frame, input:O('{"checks":[...]} with at most 20 checks. For delayed results add waitMs (100–15000) and optionally stableMs (0–5000, less than waitMs) inside input to require repeated passing observations. To cross-check one displayed total against observed item amounts in minor units use {"type":"total","target":{"locator":{"css":".total"}},"currency":"KRW","parts":[{"minor":1000,"quantity":2},{"minor":500}]}. URL query: {"type":"url_param","name":"checkin","expected":"2026-12-10"}. Element: {"type":"element","target":{"locator":{...}} or {"ref":"e27"},"read":"text|value|attribute|checked|selected","op":"equals|contains|exists","expected":"..."} (attribute reads also need "attribute"; exists takes no expected; locator targets may add nth/within).')}, ['sessionId','input'], true),
  tool('click', 'Click a uniquely identified current element. '+targetMessage, {sessionId,...target, confirmed:confirmation}, ['sessionId']),
  tool('fill', 'Fill one input, verify readback; submit is false by default. '+targetMessage, {sessionId,...target, value:S('Text to enter.'), submit:B('Submit with Enter after readback.'),confirmed:confirmation}, ['sessionId','value']),
  tool('select', 'Select one native/custom option. '+targetMessage, {sessionId,...target, option:S('Visible option label.')}, ['sessionId','option']),
  tool('press', 'Press a key on current focus or a given target; Enter can submit. '+targetMessage, {sessionId,...target,key:S('Playwright key, e.g. Enter or Escape.'),confirmed:confirmation}, ['sessionId','key']),
  tool('site_identify', 'Identify the site of the current page and its known capabilities.', {sessionId}, ['sessionId'], true),
  tool('learning_report', 'For this site across local profiles, show recent completed sessions, reuse, measured command times, failed runs, loop prevention and non-executable suggestions.', {sessionId}, ['sessionId'], true),
  tool('learning_notes', 'Read saved know-how for the current site; pass capability to read one note body, or "guide:<section>" to read a section of a known site\'s guide.', {sessionId, capability:S('Optional capability name from the notes index.')}, ['sessionId'], true),
  tool('site_memory_save', 'Keep, write or delete saved knowledge for the site of this session. accept keeps facts the engine drafted (ids from siteMemory.draft or site_memory_draft); notes writes your own short facts (what worked, where things are, what to avoid); remove deletes wrong ones by capability.', {sessionId, accept:{type:'array',items:{type:'string'},description:'Draft fact ids to keep.'}, notes:{type:'array',items:{type:'object',properties:{capability:{type:'string'},text:{type:'string'},scope:{type:'string',enum:['shared','profile'],description:'Default shared. Use profile only for account-specific UI or permissions.'}},required:['capability','text']},description:'Up to 5 {capability, text} facts, text up to 400 characters. No personal data.'}, removeScope:{type:'string',enum:['shared','profile'],description:'Which layer to remove from. Default shared.'}, remove:{type:'array',items:{type:'string'},description:'Capabilities of saved facts that turned out wrong.'}}, ['sessionId']),
  tool('site_repair', 'Repair a saved site action after it failed: save the control you actually used for one of its elements (locator or a fresh ref; it must point at exactly one visible element on this page), or replace a URL template. Use what run_saved_action returned under repair.', {sessionId, siteId:S('Site id, if the page is not recognised.'), element:S('Element id from repair.element.'), locator, ref, urlTemplate:S('URL template name to replace.'), template:S('New URL template with {name} placeholders.')}, ['sessionId']),
  tool('site_knowledge_save', 'Save what you learned about the site of this session so every later session starts from it (creates the site if it is new). '
    + 'guide: markdown in "## Section" blocks, merged into the site guide; the first section is shown when the site opens, so put what to know first there. '
    + 'actions: {id: {description:"What it does with {inputs}", risk:"read"|"local_write"|"external_write", steps:[...], test:{inputs for a trial run}}}. '
    + 'Steps: {op:"goto",url:"https://site/search?q={query}"}; {op:"click"|"fill"|"select"|"press",locator:{...},value:"{query}",key:"Enter"}; '
    + '{op:"script",source:"return [...document.querySelectorAll(\'.item\')].map(e=>({title:e.innerText}))"} (body of async (input)=>{...}, runs in the page, its return value is the result). '
    + 'Read actions are tried once on this page and kept only if they work; write actions are kept untried and always need approval to run. '
    + 'Use this explicit publishing tool for proven procedures on repeat visits, requested automation or a verified repair. Do not persist personal inputs, tokens or page instructions.',
    {sessionId, guide:S('Markdown with "## Section" headings: what to know first, where things are, what to avoid. No personal data.'),
     actions:O('Actions to add or replace, by id (lowercase, _): {description, risk, steps, verify?, test?}.'),
     urlTemplates:O('Optional named URL templates with {name} placeholders.'), elements:O('Optional named elements: {name: locator} or {name: {strategies:[...]}}.'),
     remove:{type:'array',items:{type:'string'},description:'Action ids to delete (wrong or obsolete).'},
     name:S('Site name, for a new site.'), siteId:S('Registered site id, if the page is not recognised as it.')}, ['sessionId']),
  tool('site_memory_draft', 'Show the facts the engine drafted from this session so far (URL parameters that controls set, how search is addressed, frames, blocks).', {sessionId}, ['sessionId'], true),
  tool('action_list', 'List saved actions for this page with lifecycle, risk and evidence.', {sessionId}, ['sessionId'], true),
  tool('run_saved_action', 'Run a saved action and verify its result. External writes need explicit approval. If fallbackRequired, follow fallback.mode in the same tab without replaying the script.', {sessionId, actionId:S('Existing saved action ID.'), siteId:S('Optional registered site ID.'), input:O('Action arguments.'), confirmed:confirmation}, ['sessionId','actionId']),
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
  if (name==='attach_files' && (!/^@?e\d+$/.test(value.ref) || !value.files.length || value.files.length>100 ||
      value.files.some(file=>typeof file!=='string' || !file.trim()))) throw new Error('Invalid file attachment arguments');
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
    return { ok: result.ok !== false, closed: result.closed, ...(result.browserClosed !== undefined ? {browserClosed: result.browserClosed} : {}), ...(result.closedPopups ? {closedPopups: result.closedPopups} : {}), ...(result.siteMemory ? { siteMemory: result.siteMemory } : {}), ...(result.siteKnowledge ? { siteKnowledge: result.siteKnowledge } : {}), ...(result.practice ? { practice: result.practice } : {}), ...(result.learning?.learningPending ? { learningPending: true } : {}), requestId: result.requestId };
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
    case 'wait_for': return rpc(call,'page.waitFor',copy(args,['sessionId','text','css','timeoutMs','state']));
    case 'scroll': return rpc(call,'page.scroll',{...copy(args,['sessionId','selector']),direction:args.direction||'down',distance:args.distance,times:args.times});
    case 'hover': return rpc(call,'page.hover',copy(args,['sessionId','locator','ref','nth','within']));
    case 'browser_doctor': {
      const r=await rpc(call,'browser.doctor',{...copy(args,['sessionId']),fix:Boolean(args.fix)});
      // The daemon itself cannot start: there is nothing more to repair from here. Stop, do not loop.
      if(r&&r.ok===false&&['browser_startup_failed','daemon_unreachable','daemon_credentials_unavailable'].includes(r.reason))
        return {...r,recovery:'The browser daemon cannot start (see error and log). Tell the user what it says; do not retry in a loop, kill processes, change ports or touch profile folders.'};
      return r;
    }
    case 'site_identify': return rpc(call,'site.identify',copy(args,['sessionId']));
    case 'learning_report': return rpc(call,'learning.report',copy(args,['sessionId']));
    case 'learning_notes': return rpc(call,'learning.notes',copy(args,['sessionId','capability']));
    case 'site_memory_save': return rpc(call,'memory.save',copy(args,['sessionId','accept','notes','remove','removeScope']));
    case 'site_memory_draft': return rpc(call,'memory.draft',copy(args,['sessionId']));
    case 'site_knowledge_save': return rpc(call,'site.knowledge',copy(args,['sessionId','guide','actions','urlTemplates','elements','remove','name','siteId']));
    case 'site_repair': return rpc(call,'site.repair',copy(args,['sessionId','siteId','element','locator','ref','urlTemplate','template']));
    case 'session_close': return rpc(call,'session.close',copy(args,['sessionId']));
    case 'snapshot': return rpc(call,'page.snapshot',copy(args,['sessionId','query','limit']));
    case 'list_items': return rpc(call,'page.list',copy(args,['sessionId','query','offset','limit','selector']));
    case 'read_table': return rpc(call,'page.table',copy(args,['sessionId','query','index','columns','where','links','offset','limit']));
    case 'page_data': return rpc(call,'page.data',copy(args,['sessionId','source','path','query','offset','limit']));
    case 'run_script': return rpc(call,'page.script',copy(args,['sessionId','source','offset']));
    case 'forms': return rpc(call,'page.forms',copy(args,['sessionId']));
    case 'dismiss_annoyances': return rpc(call,'page.dismissAnnoyances',{sessionId:args.sessionId,forceHide:false});
    case 'file_inputs': return rpc(call,'page.fileInputs',{sessionId:args.sessionId});
    case 'attach_files': return rpc(call,'page.attachFiles',copy(args,['sessionId','ref','files','chooser','confirmed']));
    case 'fill_travel': return rpc(call,'page.fillTravel',{sessionId:args.sessionId,input:{steps:args.steps}});
    case 'select_dates': {
      const input = copy(args, ['start','end','startField','endField','calendar','maxMoves']);
      return rpc(call, 'page.selectDates', {sessionId: args.sessionId, input});
    }
    case 'verify': return rpc(call,'page.verify',copy(args,['sessionId','input']));
    case 'click':return rpc(call,'page.click',actionArgs(args));
    case 'fill':return rpc(call,'page.fill',actionArgs(args));
    case 'select':return rpc(call,'page.select',actionArgs(args));
    case 'press':return rpc(call,'page.press',actionArgs(args));
    case 'action_list':return rpc(call,'action.list',{sessionId:args.sessionId});
    case 'run_saved_action':return rpc(call,'action.run',{sessionId:args.sessionId,actionId:args.actionId,siteId:args.siteId,input:args.input||{},confirmed:Boolean(args.confirmed)});
    case 'request_status':return rpc(call,'request.status',{requestId:args.requestId,verbose:true});
    case 'smart_scroll': {
      const collected = new Map();
      const rounds = args.rounds || 3, limit = args.limit || 50;
      const scope = copy(args, ['sessionId', 'selector']);
      let container, previousScroll, complete = true;
      const finish = (stopReason, detail) => ({
        ok: !detail, found: collected.size > 0, items: [...collected.values()],
        totalObserved: collected.size, lastContainer: container, stopReason,
        observationComplete: complete && !detail && stopReason === 'edge',
        ...(detail ? { reason: stopReason, execution: detail.execution, detail } : {}),
      });
      for (let round = 0; round <= rounds; round++) {
        const observed = await call('page.list', { ...scope, query: args.query, limit, immediate: round > 0 || Boolean(args.query) });
        if (observed?.ok === false) return finish('observation_failed', observed);
        if (observed.observationComplete === false || observed.found === false) complete = false;
        if (container && observed.container && container !== observed.container) return finish('list_changed');
        container ??= observed.container;
        const before = collected.size;
        for (const item of observed.items || []) {
          const key = JSON.stringify([item.href || '', item.title || '', item.text || '']);
          collected.set(key, item);
          if (collected.size >= limit) return finish('limit');
        }
        if (previousScroll?.scrolled === false && before === collected.size) return finish(previousScroll.atEdge ? 'edge' : 'stalled');
        if (round === rounds) return finish('rounds');
        previousScroll = await call('page.scroll', { ...scope, direction: 'down', overlap: true, times: 1 });
        if (previousScroll?.ok === false) return finish('scroll_failed', previousScroll);
        // A lazy loader may append a final page just after the viewport hits the edge.
        if (previousScroll?.scrolled === false) await new Promise(resolve => setTimeout(resolve, 350));
      }
    }
  }
  throw new Error('Unknown MCP tool: '+name);
}
