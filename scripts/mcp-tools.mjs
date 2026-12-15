/**
 * Hyper-Browsing MCP tool contract. Thin adapter: all mutations and confirmation
 * checks are performed by the existing authenticated BrowserDaemon RPC.
 */
import {supportsContext} from './mcp-context.mjs';
import {organizePanels} from './mcp-panels.mjs';
import {browseSteps,validateBrowse,runBrowse} from './mcp-browse.mjs';
const S = (description, extra = {}) => ({ type: 'string', description, ...extra });
const B = (description) => ({ type: 'boolean', description });
const N = (description, minimum = 1, maximum = 50) => ({ type: 'integer', minimum, maximum, description });
const O = (description) => ({ type: 'object', description });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const full = B('Return this read uncompressed.');
const tool = (name, description, properties, required, readOnly = false) => ({
  name, description, inputSchema: schema(supportsContext(name)?{...properties,full}:properties, required),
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
const preview = B('Include a short first read when available (default true). Set false for navigation only.');
const want={type:['array','string'],items:{type:'string',minLength:1,maxLength:80},minItems:1,maxItems:16,
  description:'For fact lookups, supply 1–16 short labels or row names from this request as an array. Only found is directly paired. May open one matching native details panel.'};
const expand=B('Set false to keep all disclosure panels closed during want.');
const fieldsOf=v=>[...new Set((typeof v==='string'?v.split(/[,，;\n]/):v).map(s=>typeof s==='string'?s.trim():s))];
const factArgs=v=>v.want===undefined?{}:{want:fieldsOf(v.want),...(v.expand===undefined?{}:{expand:v.expand})};
const rowTerms = { type:'array', items:{type:'string',minLength:1,maxLength:100}, minItems:1, maxItems:24,
  description:'Compare several items at once. Keep rows with any of these literal substrings in a cell (case insensitive), in addition to where. Example ["Madrid","Oslo"].' };
const focus = { type:'array', items:{type:'string',minLength:1,maxLength:80}, minItems:1, maxItems:6,
  description:'Optional array of literal phrases for passages or links. Omit for standard field lookups. Use want for fields.' };
const confirmation = B('Set true ONLY after the user explicitly approved this external write. Never infer approval.');
const targetMessage = 'Provide exactly one of locator or ref, never both. Ambiguous targets are rejected with candidates; narrow with nth or within, or take a new snapshot.';

export const TOOLS = [
  tool('lookup','Read a page, including detail panels and comparison tabs. For variants prefix each field with its tab name. Use rowTerms only for literal table rows. Reuse sessionId if closed:false.',{
    url:S('HTTP(S) task URL.'),want:{...want,description:'1–16 field labels from the question, in the language of the page.'},
    rowTerms:{...rowTerms,description:'Table only. Array of literal row names.'},
    auto:B('Set false to wait for DOMContentLoaded and skip opening informational panels.'),
  },['url']),
  tool('session_open', 'Interactive tab. Pass url and, for a fact lookup, want with the fields and row names from the request. Omit diagnostics. Read facts and preview before another call. If queued use session_wait. Finish with session_finish.', {url:S('HTTP(S) task URL.'),want,focus,preview,expand, profile:S('Exact managed profile name or directory.'), additional:B('Only for a second site that must remain open concurrently.'), locale: S('Optional locale, e.g. ko-KR.'), viewport: S('Optional viewport, e.g. 1440x900.'), isolated: B('Run in a separate Chrome (at most one extra) that starts with a copy of the main login. For work that must not share the main browser (heavy pages, risky flows). Sign-ins made there are not kept, and some sites end the other login when one account is used in two browsers.') }, ['url']),
  tool('browse','Do known steps in one call. Pass url to open or sessionId to reuse a tab. Use steps with op and inline arguments. Stop for decisions. Each step uses normal checks. No approvals or automatic retries.', {url:S('HTTP(S) start URL. Omit for an open tab.'),sessionId,steps:browseSteps},['steps']),
  tool('navigate', 'Reuse this tab. Include want for requested fields or focus for passages and links.', {sessionId,url:S('HTTP(S) URL to load.'),want,focus,preview,expand}, ['sessionId','url']),
  tool('lookup_many','Compare the same fields across 2–4 observed URLs. Stops on a blocked or unfinished page. Results follow input order.',{
    urls:{type:'array',minItems:2,maxItems:4,items:{type:'string'}},want,auto:B('Open matching informational panels.')},['urls','want']),
  tool('read_facts','Use only on an already open page for fields still missing from the preview. Supply sessionId and want. No new navigation.',{sessionId,want,expand},['sessionId','want']),
  tool('session_wait', 'Wait up to 15 seconds for the queued profile. When your turn arrives, open the original URL once and return sessionId. If still queued use the same ticket again.', {ticket:S('Ticket from session_open.')}, ['ticket']),
  tool('session_finish', 'Close this task’s interactive tabs and popups with {}. Skip after lookup.', {}, []),
  tool('session_list', 'List existing tabs when looking for an open session. Skip for a new URL.', {}, [], true),
  tool('browser_profiles', 'Only for choosing a non-default profile. Otherwise open the task URL directly.', {}, [], true),
  tool('browser_status', 'Diagnostics or explicit status requests only. For a URL start with session_open.', {}, [], true),
  tool('browser_doctor', 'When the browser does not work (startup failed, daemon unreachable, Chrome not answering, unauthorized, repeated errors): diagnose and, with fix: true, repair it safely - reattach to the running Chrome, relaunch only if it is dead, clear stale locks, close idle tabs, restore the login from backup. Call this ONCE instead of killing processes, changing ports or touching profile folders yourself.', {fix:B('Repair what is wrong (safe steps only).'), sessionId}, []),
  tool('back', 'Go back one step in the session tab history.', {sessionId}, ['sessionId']),
  tool('session_close', 'Close this tab and its popups. The last task closes its managed Chrome.', {sessionId}, ['sessionId']),
  tool('snapshot', 'Compact observation of current page with short-lived element references. If the result lists frames, that content is inside iframes: pass frame to look inside.', {sessionId, query:S('Optional query for relevant controls.'), limit:N('Maximum elements to show.',1,100), frame}, ['sessionId'], true),
  tool('list_items', 'Extract repeated result cards and their titles/links (text holds the rest of each card: price, rating, date). otherGroups counts other repeated lists on the page; narrow with query if the wrong list came back. For rows and columns use read_table.', {sessionId, selector, query:S('Optional text filter.'), limit:N('Results per read.',1,100), offset:N('Skip this many items (paging; see nextOffset).',0,100000), frame}, ['sessionId'], true),
  tool('read_table', 'Read a data table or grid as rows and columns (TSV), with paging and a row filter run in the page. Works for HTML tables and ARIA grids, including grids drawn on a canvas or virtualised whose cells read_text cannot see. Use rowTerms to compare names in one call. Prefer this over many read_text calls for any tabular data.', {sessionId, rowTerms, query:S('Pick the table whose column names or label contain this text (default: the largest table).'), index:N('Pick a table by index (see otherTables).',0,100), columns:{type:'array',items:{type:'string'},description:'Only these columns (names or parts of names).'}, where:{type:'array',items:{type:'object',properties:{column:{type:'string'},op:{type:'string',enum:['>','>=','<','<=','=','!=','contains']},value:{type:['string','number']}},required:['column','op','value']},description:'Keep rows matching all conditions. Numbers like $1.2M, 45.3B, 12%, (3.5) compare as numbers: {"column":"Value","op":">=","value":700000}.'}, links:B('Add a link column with the first link of each row.'), offset:N('First matching row to return (paging; see nextOffset).',0,100000), limit:N('Rows per read (default 50).',1,500), frame}, ['sessionId'], true),
  tool('page_data', 'Read data the page itself loaded: JSON from its own fetch/XHR calls since the session opened, and JSON embedded in the HTML. Without source: lists what is available with its shape. With source: returns that data (path selects inside it, query keeps matching items), paged. Use when content is drawn (charts, canvas) or when the exact numbers matter.', {sessionId, source:S('A source from the list, e.g. net:3 or html:0.'), path:S('Dot path inside the JSON, e.g. data.rows.'), query:S('Keep items (or list sources) containing this text.'), offset:N('Paging offset (see nextOffset).',0,10000000), limit:N('Items per read.',1,500)}, ['sessionId'], true),
  tool('run_script', 'Run a READ-ONLY JavaScript snippet in the page and return its JSON result: collect many values in one call (rows, attributes, computed text) instead of many reads. A function body with return, or one expression; await works, and fetch(url) GET of same-site pages may be used to read them. Anything that could change the page or the site (clicks, typing, events, DOM edits, POST, storage, navigation, eval) is refused before running.', {sessionId, source:S('JavaScript, e.g. return [...document.querySelectorAll("h2")].map(h => h.innerText)'), offset:N('Paging offset into a long result (see nextOffset).',0,10000000), frame}, ['sessionId','source'], true),
  tool('read_text', 'Find several passages in one read with sessionId and queries. Use query for a single phrase or read elements by target. '+targetMessage, {sessionId,queries:{...focus,description:'1 to 6 literal phrases, each up to 80 characters. Search together in one page read. Optional frame and passage limit.'},query:S('Literal text to locate in the rendered body. Up to six passages. Omit all other options except sessionId and optional frame.'),...target, read:S('What to read: text (default), value, attribute, row (the whole table row / list entry / dt-dd pair around a label such as "ISBN"), or section (the text under a heading, up to the next heading of the same level; target the heading).',{enum:['text','value','attribute','row','section']}), attribute:S('Attribute name, e.g. href. Implies read=attribute.'), all:B('Return every visible match in order instead of requiring a unique one.'), limit:N('Maximum values with all (up to 300). For a single query, returns at most six passages even with all:true.',1,Number.MAX_SAFE_INTEGER), offset:N('Character offset into a long value (see nextOffset).',0,10000000)}, ['sessionId'], true),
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
  tool('click', 'Click a uniquely identified current element. '+targetMessage, {sessionId,...target,preview,focus,want,expand, confirmed:confirmation}, ['sessionId']),
  tool('fill', 'Fill one input and verify. For suggestions use a matching preview.options[] as click locator. '+targetMessage, {sessionId,...target,preview,focus, value:S('Text to enter.'), submit:B('Submit with Enter after readback. Default false.'),confirmed:confirmation}, ['sessionId','value']),
  tool('select', 'Select one native/custom option. '+targetMessage, {sessionId,...target, option:S('Visible option label.')}, ['sessionId','option']),
  tool('press', 'Press a key on current focus or a given target; Enter can submit. '+targetMessage, {sessionId,...target,preview,focus,key:S('Playwright key, e.g. Enter or Escape.'),confirmed:confirmation}, ['sessionId','key']),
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
  if (Array.isArray(type)) return type.some(t=>typeOk(value,t));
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
    if (!Object.hasOwn(properties,key)) {
      const allowed=Object.keys(properties);
      throw new Error('Unknown argument: '+key+'. '+name+(allowed.length?' accepts '+allowed.join(', '):' takes no arguments. Use {}'));
    }
    const s=properties[key];
    if (key==='where' && name==='read_table' && !Array.isArray(v))
      throw new Error('where takes an array of {column, op, value}. For multiple names use rowTerms: ["Madrid","Oslo"].');
    if (key==='focus' && !Array.isArray(v))
      throw new Error('Invalid focus. Use an array of literal phrases for prose or links. For fields omit focus and send want with the requested labels. No request was sent.');
    if (!typeOk(v,s.type)) throw new Error('Invalid type for '+key+': expected '+s.type);
    if (s.type==='string' && (v.length===0 || v.length>(key==='guide'?20000:8192))) throw new Error('Invalid length for '+key);
    if (s.type==='integer' && (v<s.minimum || v>s.maximum)) throw new Error('Out of range: '+key+' must be '+s.minimum+' to '+s.maximum);
    if (s.enum && !s.enum.includes(v)) throw new Error('Invalid value for '+key+': expected one of '+s.enum.join(', '));
  }
  if (name==='browse') validateBrowse(value,validateToolInput);
  if (name==='attach_files' && (!/^@?e\d+$/.test(value.ref) || !value.files.length || value.files.length>100 ||
      value.files.some(file=>typeof file!=='string' || !file.trim()))) throw new Error('Invalid file attachment arguments');
  if (name==='read_text' && value.queries!==undefined) {
    if (Object.keys(value).some(k=>!['sessionId','frame','queries','full','limit'].includes(k) && !(k==='read' && value.read==='text')))
      throw new Error('Use read_text with sessionId, queries and optional frame or limit. Omit query, locator and read.');
  } else if (name==='read_text' && value.query!==undefined) {
    if (!value.query.trim() || value.query.length>120 || Object.keys(value).some(k=>!['sessionId','frame','query','limit','all','full'].includes(k) && !(k==='read' && value.read==='text')))
      throw new Error('Use read_text with sessionId, query (1 to 120 characters) and optional frame. Omit locator and read.');
  } else if (Object.hasOwn(properties,'locator') && !(name==='site_repair' && value.urlTemplate!==undefined)) {
    if (name==='read_text' && value.limit>300) throw new Error('Element limit must be 1 to 300');
    const a=value.locator!==undefined,b=value.ref!==undefined;
    if (name==='press') { if(a&&b) throw new Error('Use locator or ref, not both'); }
    else if (a===b) throw new Error('Provide exactly one locator or ref');
    if (a) {
      const keys=['role','testId','text','label','placeholder','css'];
      if(keys.filter(k=>typeof value.locator[k]==='string'&&value.locator[k]).length!==1)throw new Error('Locator requires exactly one of '+keys.join(', '));
    }
    if (b && !/^@?e\d+$/.test(value.ref))throw new Error('Invalid element ref');
    if (!a && (value.nth!==undefined || value.within!==undefined)) throw new Error('nth and within require a locator');
  }
  if (name==='lookup_many') {
    const urls=value.urls;
    if (urls.length<2 || urls.length>4 || urls.some(url=>typeof url!=='string'||!/^https?:\/\//i.test(url)||!URL.canParse(url)))
      throw new Error('Supply 2–4 distinct HTTP(S) URLs.');
    if (new Set(urls.map(url=>new URL(url).href)).size!==urls.length) throw new Error('Duplicate URL');
  }
  if (['lookup','session_open','navigate'].includes(name) && !/^https?:\/\//i.test(value.url)) throw new Error('Only HTTP(S) navigation is accepted');
  if (name==='wait_for' && (value.text===undefined)===(value.css===undefined)) throw new Error('Provide exactly one of text or css');
  if (name==='read_text' && (value.read==='attribute' || value.attribute!==undefined)) {
    if (!value.attribute?.trim()) throw new Error('read attribute requires attribute');
    if (value.read && value.read!=='attribute') throw new Error('For attribute, omit read or set read="attribute".');
  }
  if (value.focus && value.preview===false) throw new Error('focus requires preview. Omit preview or set it to true.');
  if (value.expand!==undefined && value.want===undefined) throw new Error('Use expand with want.');
  if (value.want!==undefined) {
    if (value.preview===false || value.frame!==undefined) throw new Error('Use want with the main document and preview enabled.');
    const fields=fieldsOf(value.want);
    if (!fields.length || fields.length>want.maxItems || fields.some(s=>typeof s!=='string'||!s||s.length>80))
      throw new Error('Use want with 1 to '+want.maxItems+' non-empty labels, at most 80 characters each. For comparisons group repeated fields by row. No request was sent.');
  }
  for (const key of ['focus','rowTerms','queries']) {
    const values=value[key];
    if (!values) continue;
    const {maxItems,items}=properties[key];
    if (!values.length || values.length>maxItems || values.some(t=>typeof t!=='string' || !t.trim() || t.length>items.maxLength))
      throw new Error(key+' takes 1 to '+maxItems+' non-empty phrases of at most '+items.maxLength+' characters each');
  }
  if (name==='verify' && (!Array.isArray(value.input.checks) || value.input.checks.length>20)) throw new Error('verify.input.checks must be an array with at most 20 checks');
  return t;
}
const copy = (v,keys) => Object.fromEntries(keys.filter(k=>v[k]!==undefined).map(k=>[k,v[k]]));
const previewArgs = v => ({preview:v.preview!==false, ...copy(v,['focus']),...factArgs(v)});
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

// A lookup owns a temporary tab, never the current task's primary tab. Keep
// failures, access limits and provenance visible even when the tab is gone.
async function lookup({url,want,rowTerms,auto=true},call) {
  const {panelScope,...opened}=await runTool('session_open',{url,additional:true,
    ...(rowTerms ? {preview:false} : want ? {want,expand:false} : {})},
    (method,params)=>call(method,auto && want ? {...params,panelRead:true} : params));
  if (opened?.ticket) return {...opened,next:'Use session_wait with the ticket. This queued tab needs session_finish after use.'};
  if (!opened?.sessionId || opened.reused) return opened;
  const {sessionId,id,durationMs,requestId,profile,setupStatus,network,pageState,preview,facts,...rest}=opened;
  let result,close,continuation,keep=false;
  try {
    if (opened.ok===false || opened.navigationError || opened.blocked || opened.observationRequired ||
        opened.interstitial==='still' || (opened.status>=400 && opened.interstitial!=='passed') ||
        (pageState?.state && pageState.state!=='ready') || setupStatus==='partial' ||
        facts?.loading || facts?.unavailable) {
      result={...rest,ok:false,setupStatus,pageState,facts,requestId};
      if (opened.blocked || pageState?.blocked || opened.interstitial==='still') {
        result.hint='Stop. Access is restricted. Report the block without another lookup.';
        result.observationRequired=true;
      }
    } else if (rowTerms) {
      const {preview:excerpt,...table}=await runTool('read_table',{sessionId,rowTerms,limit:Math.max(12,rowTerms.length)},
        (method,params)=>call(method,{...params,lookupUrl:opened.url||url}));
      result={...rest,...(excerpt?{preview:excerpt}:{}),table};
      if (table.ok===false || (!table.found && !excerpt)) Object.assign(result,{ok:false,reason:table.reason||'table_unavailable'});
      // Agents may supply both field names and guessed row names. On a
      // clean miss, inspect the visible fields in this document only.
      if (want && !table.returned && !table.next && table.ok!==false && !table.blocked && !table.error &&
          (table.found || table.reason==='no_table')) {
        const read=await runTool('read_facts',{sessionId,want,expand:false},call);
        const fields=read?.facts;
        if (fields?.source===(opened.url||url) && !fields.loading && !fields.unavailable &&
            (fields.found?.length || fields.check?.length)) {
          result={...rest,...(excerpt?{preview:excerpt}:{}),facts:fields};
          continuation=fields.next;
        }
      }
    } else {
      result={...rest};
      if (facts) {
        const {source,heading,next,otherPanel,hint,...evidence}=facts;
        continuation=next;
        if (source && source!==rest.url) evidence.source=source;
        if (heading && heading!==rest.title) evidence.heading=heading;
        if (evidence.found?.length || evidence.check?.length || evidence.incomplete || !preview?.text)
          result.facts=evidence;
      }
      if (!facts && !preview) {
        const placeholder=/^loading\s+(?:https?:\/\/|[.…])/i.test(opened.title||'');
        Object.assign(result,{ok:false,reason:placeholder?'loading_placeholder':'no_readable_preview',
          ...(placeholder?{hint:'No readable document arrived. Do not follow a URL from the loading title or repeat this lookup.'}:{})});
      }
      if (preview) {
        const {text,matches,links,fullVisibleText,partial}=preview;
        result.preview={matches,text,links,fullVisibleText,partial};
        if (!continuation && matches?.length && facts?.missing?.length)
          result.hint='Missing means no direct pair. Check the excerpts for the answer and its conditions before another call.';
      }
    }
    const step=continuation || result.table?.next;
    if (step?.tool==='click' && step.locator && !result.facts?.incomplete && result.ok!==false &&
        !result.table?.blocked && !result.table?.error && (result.facts || result.table)) {
      if (auto && want && continuation && panelScope && opened.url && new URL(opened.url).origin===new URL(url).origin) {
        let read;
        try {
          read=await call('page.resolveFields',{sessionId,panelScope,url:opened.url,want:fieldsOf(want),
            expected:step.locator,heading:facts?.heading||result.facts.heading,activeTab:result.facts.activeTab});
        } catch {
          read={reason:'panel_interrupted',execution:'outcome_unknown'};
        }
        const {next,otherPanel,hint,...initial}=result.facts;
        result.facts=initial;
        if (read?.panels?.length) organizePanels(result,read.panels);
        if (read?.ok===true && result.panels?.length && !read.observationRequired) {
          result.hint='Use the excerpts for each view. Check numbers, units and notes. Re-read only for unresolved fields.';
        } else {
          keep=true;
          const {panels,...stop}=read||{reason:'panel_interrupted',execution:'outcome_unknown'};
          const manual=stop.reason==='manual_panel' && stop.execution==='not_started' && !panels?.length;
          if (manual) initial.next=continuation;
          return {...result,sessionId,closed:false,stop,hint:manual?
            'Check facts.next before a manual click. Close this tab with session_close.':
            'Check the current state before continuing. Never replay an uncertain click. Close this tab with session_close.'};
        }
      } else {
        if (continuation) result.facts.next=continuation;
        result.sessionId=sessionId;
        result.closed=false;
        keep=true;
        result.hint='Check '+(continuation?'facts.next':'table.next')+'. If relevant, click with this sessionId, locator and want. Finish with session_close on this tab.';
        return result;
      }
    }
  } finally {
    if (!keep) {
      try { close=await runTool('session_close',{sessionId},call); }
      catch (e) { close={ok:false,execution:'outcome_unknown',error:String(e.message||e)}; }
    }
  }
  if (!close?.closed || close.ok===false)
    return {...result,closed:false,sessionId,cleanup:close,hint:'Check session_list before further cleanup.'};
  return {...result,closed:true,...(close.siteMemory?{siteMemory:close.siteMemory}:{})};
}

/** runTool returns the daemon result, not a synthesized claim of task success. */
export async function runTool(name,args,call) {
  if (name==='lookup_many') {
    validateToolInput(name,args);
    const results=[];
    for (const url of args.urls) {
      if (JSON.stringify(results).length>10000)
        return {ok:false,execution:'partial',reason:'output_budget',stoppedAt:results.length+1,results};
      let page;
      try { page=await lookup({url,want:args.want,auto:args.auto},call); }
      catch (err) { page={url,ok:false,execution:'outcome_unknown',error:String(err.message||err)}; }
      results.push(page);
      if (!page?.closed || page.ok===false || page.blocked || page.stop || page.error || page.observationRequired ||
          page.ticket || page.navigationError || page.warning || page.suspended || page.confirmationRequired ||
          (page.execution && page.execution!=='completed'))
        return {ok:false,execution:page?.execution==='outcome_unknown'?'outcome_unknown':'partial',
          reason:'review_page',stoppedAt:results.length,results,hint:'Inspect the last result. Do not replay the batch.'};
    }
    return {ok:true,execution:'completed',results};
  }
  if (name==='lookup') {
    validateToolInput(name,args);
    return lookup(args,call);
  }
  if (name==='browse') {
    validateToolInput(name,args);
    return runBrowse(args,(op,input)=>runTool(op,input,call));
  }
  return shapeForMcp(name, args, toMcpDialect(await runDaemonTool(name,args,call), name==='browser_status'||name==='session_list'));
}

// Keep results small enough for a model to read: no bookkeeping it cannot act on, no page-sized strings.
const MAX_TITLE = 160, MAX_VALUE = 6000, MAX_LIST_CHARS = 20000;
// Finish a nearby line, especially when the boundary falls inside a label/value pair.
function endOfPassage(text,end) {
  if (end>=text.length) return text.length;
  const tail=text.slice(end,end+80);
  const newline=tail.indexOf('\n');
  if (newline>=0) return end+newline;
  const space=tail.search(/\s/);
  return space>=0 && space<=25 ? end+space : end;
}
// All terms see the same body. Reserve space for each one before coalescing
// adjacent excerpts, so a frequent first term cannot evict a rare later fact.
function findPassages(text, hay, queries, normalize, limit=12) {
  const ranges=[], missing=[];
  for (const term of new Set(queries)) {
    const q=normalize(term.trim().replace(/\s+/g,' '));
    const first=hay.indexOf(q);
    if (first<0) { missing.push(term); continue; }
    const last=hay.lastIndexOf(q);
    for (const pos of new Set([first,last]))
      ranges.push([Math.max(0,pos-80),endOfPassage(text,pos+q.length+150)]);
  }
  const spans=[];
  for (const range of ranges.sort((a,b)=>a[0]-b[0])) {
    const prev=spans.at(-1);
    if (prev && range[0]<=prev[1]) prev[1]=Math.max(prev[1],range[1]);
    else spans.push(range);
  }
  return {matches:spans.slice(0,limit).map(([start,end])=>text.slice(start,end)),partial:true,
    ...(spans.length>limit?{truncated:true}:{}),
    ...(missing.length?{missing,hint:'Phrases missing from visible text. Check wording, collapsed details or tables.'}:{})};
}
function clip(text, max) { return typeof text === 'string' && text.length > max ? text.slice(0, max) + '…' : text; }
function shapeForMcp(name, args, result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (name==='browser_status' && result.ok!==false && !result.hint && !result.error && !result.blocked &&
      result.status==='ok' && result.sessions?.length===0 && !result.waiting?.length)
    return {...result,hint:'For a new URL use session_open directly. Include want with the requested fields for a fact lookup.'};
  if (['session_open','session_wait','navigate'].includes(name) && result.preview?.text &&
      result.facts?.missing?.length && !result.facts.found?.length && !result.facts.check?.length &&
      !result.facts.incomplete && !result.facts.loading && !result.facts.unavailable && !result.facts.next &&
      !(result.status>=400) && !result.blocked && !result.pageState?.blocked && !result.confirmationRequired &&
      !result.error && !result.hint && result.ok!==false)
    result.facts={...result.facts,hint:'If preview answers the question, cite url and finish. Otherwise use read_facts in this tab with the actual field names visible in preview.'};
  if (result.confirmationRequired && !result.hint)
    result.hint='Stop here. Only the user can approve this action. Never set confirmed yourself. Use an observed read-only link if available.';
  if (['session_open','session_wait'].includes(name) && result.id && !result.sessionId) result = { sessionId: result.id, ...result };
  if (['session_open','session_wait','navigate'].includes(name) && result.interstitial!=='passed' &&
      [401,402,403,407,429].includes(result.status) && !result.hint && !result.blocked) {
    result.hint='HTTP '+result.status+' on the main document. A ready error page does not confirm access to the requested content. Stop and report the access limit.';
  }
  if (['session_open','session_wait','navigate'].includes(name) && result.status===404 && !result.blocked && !result.hint) {
    result.hint='HTTP 404. Use an observed link or the site search from a known page. Do not guess variations of this path.';
  }
  if (name==='run_script' && result.reason==='script_error' && !result.hint) {
    result.hint='For prose use read_text with read="section" on a heading, or read="row" on a label. For records use read_table with rowTerms. Recheck quoting if a script is necessary.';
  }
  if (name === 'session_close' && result.closed) {
    return { ok: result.ok !== false, closed: result.closed, ...(result.browserClosed !== undefined ? {browserClosed: result.browserClosed} : {}), ...(result.closedPopups ? {closedPopups: result.closedPopups} : {}), ...(result.siteMemory ? { siteMemory: result.siteMemory } : {}), ...(result.siteKnowledge ? { siteKnowledge: result.siteKnowledge } : {}), ...(result.practice ? { practice: result.practice } : {}), ...(result.learning?.learningPending ? { learningPending: true } : {}), requestId: result.requestId };
  }
  if (typeof result.title === 'string') result.title = clip(result.title, MAX_TITLE);
  if (result.effect && typeof result.effect.title === 'string') result.effect = { ...result.effect, title: clip(result.effect.title, MAX_TITLE) };
  if (name === 'read_text') {
    if ((args.query || args.queries) && typeof result.value==='string') {
      const {value,...meta}=result;
      // Preserve row and cell boundaries for the reader but match across them.
      // Replacing each whitespace run with one character keeps offsets aligned.
      const text=value.replace(/\s+/g,ws=>ws.includes('\n')?'\n':ws.includes('\t')?'\t':' ');
      const normalize=s=>s.replace(/[-_:–—]/g,' ').toLowerCase();
      const hay=normalize(text.replace(/[\n\t]/g,' '));
      if (args.queries) return {...meta,...findPassages(text,hay,args.queries,normalize,args.limit)};
      const needle=normalize(args.query.trim().replace(/\s+/g,' '));
      const matches=[];
      let pos=0;
      const maxPassages=Math.min(6,args.limit??6);
      while (matches.length < maxPassages && (pos=hay.indexOf(needle,pos))!==-1) {
        matches.push(text.slice(Math.max(0,pos-100),endOfPassage(text,pos+needle.length+160)));
        pos+=needle.length+120;
      }
      if (matches.length) return {...meta,matches,partial:true};
      // A set of keywords is not a literal phrase. Clearly distinguish the
      // passages that merely contain several terms from exact search results.
      const words=[...new Set(needle.split(/\s+/).filter(t=>t.length>=2))].slice(0,12);
      const related=[];
      if (words.length>1) {
        const candidates=[];
        for (let at=0;at<hay.length;at+=180) {
          const part=hay.slice(at,at+320);
          const count=words.reduce((n,t)=>n+Number(part.includes(t)),0);
          if (count>=2) candidates.push({at,count});
        }
        const chosen=[];
        for (const {at} of candidates.sort((a,b)=>b.count-a.count)) {
          if (chosen.some(start=>Math.abs(start-at)<320)) continue;
          chosen.push(at);
          related.push(text.slice(at,at+320));
          if (related.length===Math.min(3,maxPassages)) break;
        }
      }
      return {...meta,matches,partial:true,...(related.length?{related,hint:'No literal match. Related passages contain some terms. Verify each fact.'}:
        {hint:'No visible match. Check for a relevant disclosure or table before assuming the information is absent.'})};
    }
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
    case 'session_open': return rpc(call,'session.open',{...copy(args,['url','viewport','locale','isolated','profile','additional']),...previewArgs(args)});
    case 'session_list': return rpc(call,'session.list',{});
    case 'navigate': return rpc(call,'page.goto',{sessionId:args.sessionId,url:args.url,...previewArgs(args)});
    case 'back': return rpc(call,'page.back',copy(args,['sessionId']));
    case 'read_facts':return rpc(call,'page.facts',{sessionId:args.sessionId,...factArgs(args)});
    case 'read_text': return rpc(call,'page.extract',{
      ...copy(args,['sessionId','query','queries']),
      ...(args.query||args.queries?{locator:{css:'body'}}:copy(args,['locator','ref','nth','within','attribute','all','limit'])),
      read:args.read||(args.attribute?'attribute':'text'),learn:false});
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
    case 'read_table': return rpc(call,'page.table',copy(args,['sessionId','query','index','columns','where','rowTerms','links','offset','limit']));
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
    case 'click':return rpc(call,'page.click',{...actionArgs(args),...previewArgs(args)});
    case 'fill':return rpc(call,'page.fill',{...actionArgs(args),...previewArgs(args)});
    case 'select':return rpc(call,'page.select',actionArgs(args));
    case 'press':return rpc(call,'page.press',{...actionArgs(args),...previewArgs(args)});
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
