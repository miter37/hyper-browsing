import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { getConfig } from '../src/config.ts';
import { BrowserDaemon } from '../src/browserd/server.ts';
import { postRpc } from '../scripts/rpc-transport.mjs';
import { runTool } from '../scripts/mcp-tools.mjs';
import { createMcpHandler } from '../scripts/mcp-server.mjs';
import { readOnlyProblem } from '../src/runtime/page-script.ts';
import { browserOptions } from './browser-options.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// A grid drawn elsewhere (canvas-style): rows are display:contents, cells have no size, and a responsive
// short label is display:none. An aria-hidden row is decoration. An empty, unnamed selection column leads.
const GRID = `<style>.cell{width:0;height:0;overflow:hidden;position:absolute}.row{display:contents}.short{display:none}</style>
<div role="grid" aria-label="Screener results" style="width:600px;height:80px">
  <div role="rowgroup"><div role="row" class="row">
    <div role="columnheader" class="cell"></div><div role="columnheader" class="cell">Ticker</div>
    <div role="columnheader" class="cell">Market Cap<span class="short">Mkt Cap</span></div><div role="columnheader" class="cell">Change</div></div>
  <div class="body">
    ${[['AAA', '114.88B', '0.30%'], ['BBB', '71.31B', '1.33%'], ['CCC', '9.88B', '-4.15%'], ['DDD', '450M', '2%'], ['EEE', '1.2T', '(3.5)']]
      .map(([t, c, ch]) => `<div role="row" class="row"><div role="gridcell" class="cell"><button aria-label="Flag"></button></div><div role="gridcell" class="cell"><a href="/q?t=${t}">${t}</a></div><div role="gridcell" class="cell">${c}</div><div role="gridcell" class="cell">${ch}</div></div>`).join('')}
    <div role="row" class="row" aria-hidden="true"><div role="gridcell" class="cell"></div><div role="gridcell" class="cell">ZZZ</div><div role="gridcell" class="cell">1T</div><div role="gridcell" class="cell">0</div></div>
  </div></div>
</div><canvas width="600" height="80"></canvas>`;

const TABLES = `<table><tr><td>layout</td></tr></table>
<table id="news"><thead><tr><th>Headline</th><th>Time</th></tr></thead><tbody><tr><td>One</td><td>9:00</td></tr><tr><td>Two</td><td>9:30</td></tr></tbody></table>
<table id="trades"><thead><tr><th>Owner</th><th>Transaction</th><th>Value ($)</th></tr></thead><tbody>
${Array.from({ length: 120 }, (_, i) => `<tr><td><a href="/o/${i}">Owner ${i}</a></td><td>${i % 3 ? 'Sale' : 'Buy'}</td><td>${(i * 25000).toLocaleString('en-US')}</td></tr>`).join('')}
</tbody></table>`;

async function world(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-bulk-'));
  const c = { ...getConfig(), root: ROOT, runtimeDir: path.join(root, '.runtime'), sitesDir: path.join(root, 'sites'), generatedDir: path.join(root, '.generated'), profileDir: path.join(root, 'profile') };
  await fs.mkdir(path.join(c.runtimeDir, 'metrics'), { recursive: true });
  process.env.WEBAGENT_RUNTIME_DIR = c.runtimeDir;
  const browser = await chromium.launch(browserOptions());
  const context = await browser.newContext();
  await context.route('https://site.test/**', async (r) => {
    const u = new URL(r.request().url());
    if (u.pathname === '/api/rows') return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ data: { rows: [{ id: 1, name: 'alpha', value: 10 }, { id: 2, name: 'beta', value: 20 }, { id: 3, name: 'alphabet', value: 30 }] } }) });
    if (u.pathname === '/frame') return r.fulfill({ contentType: 'text/html', body: '<p>widget</p>' });
    const pages = {
      '/grid': GRID,
      '/tables': TABLES,
      '/data': `<script type="application/json" id="boot">{"user":{"plan":"free"},"items":[1,2,3]}</script>
        <h1>data</h1><script>fetch('/api/rows').then(r=>r.json()).then(j=>document.querySelector('h1').textContent='loaded '+j.data.rows.length); fetch('https://tracker.test/collect').catch(()=>{});</script>`,
      '/long': `<article id="a">${'word '.repeat(4000)}END</article>`,
      '/frames': `<iframe name="content" src="https://site.test/frame" width="500" height="300"></iframe>
        <iframe src="https://securepubads.g.doubleclick.net/gampad/ads?x=1" width="300" height="250"></iframe>
        <iframe src="https://cdn.other.test/creative.html" width="728" height="90"></iframe>`,
    };
    return r.fulfill({ contentType: 'text/html', body: `<html><body>${pages[u.pathname] || '<h1>site</h1>'}</body></html>` });
  });
  await context.route('https://tracker.test/**', (r) => r.fulfill({ contentType: 'application/json', body: '{"tracked":true}' }));
  await context.route('https://securepubads.g.doubleclick.net/**', (r) => r.fulfill({ contentType: 'text/html', body: '<p>ad</p>' }));
  await context.route('https://cdn.other.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<p>banner</p>' }));
  await context.newPage();
  const d = new BrowserDaemon({ ...c, port: 0 });
  d.chrome = { start: async () => ({ context }), ensureConnected: async () => context, getState: () => ({}), stop: async () => {}, connected: () => true,
    repair: async () => ({ context, state: {}, takeover: {} }) };
  t.after(async () => { await d.stop().catch(() => {}); await browser.close(); await fs.rm(root, { recursive: true, force: true }); delete process.env.WEBAGENT_RUNTIME_DIR; });
  await d.start();
  const endpoint = `http://127.0.0.1:${d.server.address().port}`;
  const token = (await fs.readFile(path.join(c.runtimeDir, 'browserd.token'), 'utf8')).trim();
  const call = async (method, params = {}) => {
    const r = await postRpc({ endpoint, token, method, params });
    if (r.rpcOk === false && r.result?.error) throw new Error(r.result.error);
    return r.result;
  };
  return { call, current: () => context.pages().find(p => p.url().startsWith('https://site.test/')), tool: (name, args) => runTool(name, args, call) };
}
const rows = (r) => r.tsv.split('\n');

test('want combines scoped evidence with navigation and reports what was expanded',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current(), url='https://site.test/offers';
  const body=`<main><h1>Small desk</h1><aside>Price: $11</aside>
    <dl><dt>Price</dt><dd hidden>$1</dd><dd>$74</dd></dl>
    <div><span>Article number</span><span>01.23</span></div>
    <details><summary>Measurements</summary><ul><li>Width: 70 cm</li><li>Depth: 40 cm</li></ul></details></main>`;
  await page.route(url,r=>r.fulfill({contentType:'text/html',body}));
  const result=await tool('navigate',{sessionId,url,want:['가격','제품 번호','Width','깊이']});
  assert.deepEqual(result.facts?.found?.map(e=>e.value),['$74','01.23','70 cm','40 cm'],JSON.stringify(result));
  assert.deepEqual(result.facts.expanded,['Measurements']);
  assert.equal(result.preview,undefined);
  assert.equal(result.facts.source,url);
  const again=await tool('read_facts',{sessionId,want:'가로, 배송비'});
  assert.equal(again.facts.found[0].label,'Width');
  assert.deepEqual(again.facts.missing,['배송비']);
  assert.equal(again.facts.expanded,undefined);
  await page.route('https://site.test/fragment',r=>r.fulfill({contentType:'text/html',
    body:'<main><h1>Workshop</h1><div><span>Total </span><span>time</span></div><p>1 hr</p></main>'}));
  const fragment=await tool('navigate',{sessionId,url:'https://site.test/fragment',want:['총 소요 시간']});
  assert.deepEqual(fragment.facts.found,[]);
  assert.deepEqual(fragment.facts.check[0].evidence,[{label:'Total time',text:'1 hr'}]);
  assert.equal(fragment.facts.check[0].reason,'adjacent_preview_lines');
});

test('want preserves competing rows, does not infer a different measure or join product cards',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  const read=async want=>(await tool('read_facts',{sessionId,want})).facts;
  await page.setContent(`<main><h1>Compare</h1><table><tr><th>Name</th><th>Price</th></tr>
    <tr><td>A</td><td>$40</td></tr><tr><td>B</td><td>$50</td></tr></table>
    <p>Equatorial diameter: 44 km</p><p>Medium: acrylic</p><p>Free perks</p></main>`);
  const a=await read(['가격','Radius','재료','배송비']);
  assert.deepEqual(a.found,[]);
  assert.deepEqual(a.check.map(e=>e.reason),['multiple_values','related_only']);
  assert.deepEqual(a.check[0].evidence.map(e=>e.context),['A','B']);
  assert.deepEqual(a.missing,['Radius','배송비']);
  await page.setContent('<main><table><tr><th>Size</th><th>Weight</th><th>Width</th></tr>'+
    Array.from({length:15},(_,i)=>'<tr><td>'+(20-i)+'</td><td>'+i+' g</td><td>'+i+' mm</td></tr>').join('')+
    '</table><p>Rating: 438 reviews</p></main>');
  const table=await read(['Size 7 weight','Size 11 weight','Weight','Rating']);
  assert.deepEqual(table.found,[]);
  assert.deepEqual(table.check.map(e=>e.reason),['matching_row','matching_row','see_matching_rows','unclear_value']);
  assert.equal(table.check[0].evidence[0].text,'Size = 7 | Weight = 13 g | Width = 13 mm');
  assert.equal(table.check[1].evidence[0].text,'Size = 11 | Weight = 9 g | Width = 9 mm');
  await page.setContent('<main><article><h2>Phone A</h2><p>Price: $22</p></article><article><h2>Phone B</h2><p>Width: 5 in</p></article></main>');
  assert.deepEqual((await read(['price','width'])).check.map(e=>e.reason),['multiple_items','multiple_items']);
  await page.setContent('<dl><dt>Price</dt><dd><s>$30</s> $20</dd></dl>');
  assert.deepEqual((await read(['price'])).found,[]);
});

test('want distinguishes current and regular prices, grouped list evidence, and unselected tabs', async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent(`<main><h1>Example</h1><p>Price $ 65.00</p><p>Regular price: $79</p>
    <button role="tab" aria-selected="false" onclick="window.bad=1">Dimensions</button>
    <div>Total time<br>5 hours</div>
    <h3>Filling</h3><ul><li>190 g white sugar</li></ul><h3>Glaze</h3><ul><li>20 g fine sugar</li></ul></main>`);
  const {facts}=await tool('read_facts',{sessionId,want:['Price','Width','높이','Sugar','Total time']});
  assert.deepEqual(facts.found.map(f=>f.value),['5 hours']);
  assert.deepEqual(facts.check[0].evidence.map(e=>e.text),['$ 65.00','$79']);
  assert.deepEqual(facts.check.at(-1).evidence.map(e=>e.context),['Filling','Glaze']);
  assert.deepEqual(facts.next,{tool:'click',locator:{role:'tab',name:'Dimensions',exact:true},want:['Width','높이']});
  assert.equal(await page.evaluate(()=>window.bad),undefined);
  await page.evaluate(()=>history.replaceState(null,'','/objects/example-12345678/'));
  await page.setContent(`<main><p>12.345.678</p><div><div><b>Yield</b></div><div><i>two pies</i></div></div>
    <button role="tab" aria-selected="false">Product details</button>
    <button role="tab" aria-selected="false">Dimensions</button></main>`);
  const updated=(await tool('read_facts',{sessionId,want:['Width','Depth','Item number','Yield']})).facts;
  assert.equal(updated.next.locator.name,'Dimensions');
  assert.deepEqual(updated.next.want,['Width','Depth']);
  assert.equal(updated.check.find(c=>c.field==='Item number').reason,'visible_number_also_in_url');
  assert.equal(updated.check.find(c=>c.field==='Yield').evidence[0].text,'two pies');
  await page.setContent('<main><script type="application/json">'+'x'.repeat(200000)+'</script>'+
    '<style>/* Width: 888 cm */</style><p>Display    size:    9 inches</p><p>Width:    28 cm</p></main>');
  const simple=await tool('read_facts',{sessionId,want:['화면 크기','가로']});
  assert.deepEqual(simple.facts.found.map(f=>f.value),['9 inches','28 cm']);
});

test('want treats qualifiers as clues, deduplicates the same source and suggests independent panels',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent(`<main><h1>Camera</h1><table>
    <tr><td>Screen</td><td>6 inch 1080p</td></tr><tr><td>Part-No.</td><td>12AB</td></tr>
    <tr><td>Weight</td><td>440g without case</td></tr></table>
    <dl><dt>Medium and support</dt><dd>Oil on wood</dd></dl>
    <button aria-expanded="false">Group pricing</button><button aria-expanded="false">Visitor information</button></main>`);
  const {facts}=await tool('read_facts',{sessionId,want:['Screen size','Resolution','Part number','Weight with case','Medium','Admission price','Arrival']});
  assert.deepEqual(facts.found.map(f=>f.value),['12AB']);
  assert.equal(facts.check[1].sameEvidenceAs,'Screen size');
  assert.equal(facts.check[2].evidence[0].text,'440g without case');
  assert.equal(facts.check[3].reason,'related_only');
  assert.equal(facts.next.locator.name,'Group pricing');
  assert.equal(facts.otherPanel.locator.name,'Visitor information');
});

test('want prefers an exact name beyond a rank column, keeps variants separate and respects explicit focus',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent('<table><tr><th>Rank</th><th>Member</th><th>Pts.</th></tr>'+
    Array.from({length:12},(_,i)=>'<tr><td>'+(i+1)+'</td><td>Player '+i+'</td><td>'+(90-i)+'</td></tr>').join('')+'</table>');
  const {facts}=await tool('read_facts',{sessionId,want:['Player 8','Player 11','Points']});
  assert.deepEqual(facts.check.map(c=>c.reason),['matching_row','matching_row','see_matching_rows']);
  assert.match(facts.check[0].evidence[0].text,/Rank = 9 .*Member = Player 8 .*Pts\. = 82/);
  assert.doesNotMatch(JSON.stringify(facts),/Player 1 /);
  const body='<main><h1>Variants</h1><h2><a href="/guide">Manual</a></h2>'+
    ['Standard','Large'].map((name,i)=>'<section><h3>'+name+'</h3><dl><dt>Screen</dt><dd>'+(5+i)+' inches</dd><dt>Weight</dt><dd>'+(6+i)+' oz</dd></dl></section>').join('')+'</main>';
  const url='https://site.test/variants';
  await page.route(url,r=>r.fulfill({contentType:'text/html',body}));
  const variants=await tool('navigate',{sessionId,url,want:['Display','Weight'],focus:['Manual']});
  assert.deepEqual(variants.facts.found,[]);
  assert.deepEqual(variants.facts.comparison.rows,[['Standard','5 inches','6 oz'],['Large','6 inches','7 oz']]);
  assert.ok(variants.preview.links.some(l=>l.title==='Manual'));
  const list='https://site.test/cards';
  await page.route(list,r=>r.fulfill({contentType:'text/html',body:'<main><h1>Guides</h1>'+
    ['One','Two','Three'].map(s=>'<h2><a href="/'+s+'">'+s+'</a></h2>').join('')+
    '<p>'+'words '.repeat(360)+'</p><p>Transport: 12 trains per hour</p></main>'}));
  const compact=await tool('navigate',{sessionId,url:list,want:['Transport frequency']});
  assert.ok(compact.preview.text.length<=1400);
  assert.equal(compact.preview.links,undefined);
  assert.match(compact.preview.matches.join(' '),/12 trains per hour/);
  const withFocus=await tool('navigate',{sessionId,url:list,want:['Transport frequency'],focus:['Transport']});
  assert.ok(withFocus.preview.links.length>=3);
  assert.match(withFocus.preview.matches.join(' '),/12 trains per hour/);
});

test('want honours closed panels, avoids actions and private surfaces and retries explicit loading',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  const read=async args=>(await tool('read_facts',{sessionId,want:['width'],...args})).facts;
  await page.setContent('<main><h1>Desk</h1><details><summary>Width</summary><p>Width: 99 in</p></details></main>');
  const a=await read({expand:false});
  assert.deepEqual(a.check[0].panels,['Width']);
  assert.doesNotMatch(JSON.stringify(a),/99/);
  await page.setContent(`<main><details ontoggle="window.bad=1"><summary>Dimensions</summary><p>Width: 20 in</p></details>
    <button aria-controls="p" aria-expanded="false" onclick="window.bad=1">Width</button></main>`);
  assert.deepEqual((await read()).found,[]);
  assert.equal(await page.evaluate(()=>!!window.bad||!!document.querySelector('details[open]')),false);
  await page.setContent('<main><input type=password><p>Width: 8 cm</p></main>');
  assert.equal((await read()).unavailable,'sensitive_surface');
  await page.setContent('<main><dl><dt>Width</dt><dd>Loading...</dd></dl></main>');
  await page.evaluate(()=>{setTimeout(()=>{document.querySelector('dd').textContent='38 cm'},105)});
  assert.equal((await read()).found[0].value,'38 cm');
  await page.setContent('<dl><dt>Width</dt><dd aria-busy="true">44 cm</dd></dl>');
  const busy=await read();
  assert.equal(busy.loading,true);
  assert.deepEqual(busy.found,[]);
  assert.doesNotMatch(JSON.stringify(busy),/44 cm/);
});

test('MCP observes the live document before each delta and a full read never inherits the repeat cap',async t=>{
  const {call,current}=await world(t);
  const handle=createMcpHandler(call);
  let n=0;
  const tool=async(name,args)=>{
    const msg=await handle({jsonrpc:'2.0',id:++n,method:'tools/call',params:{name,arguments:args}});
    assert.equal(msg.result?.isError,false,JSON.stringify(msg.error || msg.result?.content));
    return JSON.parse(msg.result.content[0].text);
  };
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const content='<main>'+Array.from({length:40},(_,i)=>'<button>Open travel schedule for room '+i+'</button>').join('')+
    '<table><tr><th>Room</th><th>Time</th></tr>'+Array.from({length:60},(_,i)=>'<tr><td>Conference room '+i+'</td><td>12:30</td></tr>').join('')+'</table></main>';
  const page=current();
  await page.setContent(content);
  const snap=extra=>tool('snapshot',{sessionId,...extra});
  const base=await snap({full:true});
  assert.equal(base.snapshot.elements.length,40);
  assert.equal(base.mcpView,undefined);
  const ref=base.snapshot.elements[10].ref;
  await page.evaluate(()=>{
    const buttons=document.querySelectorAll('button');
    buttons[10].disabled=true;
    buttons[12].remove();
    buttons[15].insertAdjacentHTML('beforebegin','<button>Added itinerary</button>');
  });
  const diff=await snap();
  assert.equal(diff.delta.from,base.requestId);
  assert.equal(diff.delta.unchanged,38);
  assert.deepEqual(diff.delta.missingRefs,[base.snapshot.elements[12].ref]);
  assert.deepEqual(diff.snapshot.elements.map(e=>e.name),['Open travel schedule for room 10','Added itinerary']);
  assert.equal(diff.snapshot.elements[0].ref,ref);
  assert.equal(diff.snapshot.elements[0].disabled,true);
  assert.ok(JSON.stringify(diff).length<JSON.stringify(base).length/2);
  assert.equal((await snap()).delta.unchanged,40);
  assert.equal((await snap()).delta.unchanged,40);
  const refreshed=await snap({full:true});
  assert.equal(refreshed.delta,undefined);
  assert.equal(refreshed.snapshot.elements.length,40);
  assert.equal((await snap()).delta.unchanged,40);
  const table=()=>tool('read_table',{sessionId});
  const grid=await table();
  assert.equal(grid.returned,50);
  await page.evaluate(()=>document.querySelectorAll('tr')[2].cells[1].innerText='13:00');
  const update=await table();
  assert.deepEqual(rows(update),['Room\tTime','Conference room 1\t13:00']);
  assert.deepEqual(update.delta.at,[2]);
  assert.equal(update.delta.unchanged,49);
  assert.equal(update.nextOffset,50);
  assert.equal(update.repetition,undefined);
  await page.reload();
  await page.setContent(content);
  assert.equal((await table()).delta,undefined);
  const again=await snap();
  assert.equal(again.delta,undefined);
  assert.equal(again.snapshot.elementTable?.rows.length,40);
});

test('an opened disclosure returns its own visible evidence, respecting opt-out and private inputs', async t => {
  const {tool,current} = await world(t);
  const {sessionId} = await tool('session_open',{url:'https://site.test/grid'});
  const page = current();
  await page.setContent('<main><h1>Schedule</h1>'+
    '<details><summary>Admission</summary><p>Adults pay 14</p><p hidden>Private note</p></details>'+
    '<details open><summary>Other</summary>Unrelated</details>'+
    '<details><summary>Account</summary>Private account<input value="secret"></details>'+
    '<button aria-expanded="false" aria-controls="season" onclick="this.setAttribute(\'aria-expanded\',\'true\');document.getElementById(\'season\').hidden=false">Dates</button>'+
    '<section hidden id="season">September</section></main>');
  const {navigationPreview}=await import('../src/runtime/navigation-preview.ts');
  const initial=await navigationPreview(page,{url:page.url()});
  const first=initial.disclosures.find(d=>d.label==='Admission');
  assert.doesNotMatch(JSON.stringify(initial),/Adults pay/);
  const open=await tool('click',{sessionId,locator:first.locator});
  assert.match(open.preview?.text || '',/Adults pay 14/,JSON.stringify(open));
  assert.doesNotMatch(open.preview.text,/Unrelated|Private/);
  assert.equal((await tool('click',{sessionId,locator:first.locator})).preview,undefined);
  assert.equal((await tool('click',{sessionId,locator:first.locator,preview:false})).preview,undefined);
  assert.equal((await tool('click',{sessionId,locator:{text:'Account'}})).preview,undefined);
  const dates=await tool('click',{sessionId,locator:{role:'button',name:'Dates'}});
  assert.equal(dates.preview?.text,'September');
});

test('a search opener leads to the newly visible field without exposing values',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent('<button aria-label="Open the search box" onclick="document.querySelector(\'form\').hidden=false">Go</button>'+
    '<form hidden method="get" action="/search"><input type="search" value="not-public" placeholder="Find an object">'+
    '<button>Search Submit</button><button type="button">Close</button></form>');
  const {navigationPreview}=await import('../src/runtime/navigation-preview.ts');
  const initial=await navigationPreview(page,{url:page.url()});
  assert.equal(initial.searchOpener.name,'Open the search box');
  const opened=await tool('click',{sessionId,locator:initial.searchOpener});
  assert.deepEqual(opened.preview?.fields[0].locator,{placeholder:'Find an object',exact:true});
  assert.doesNotMatch(JSON.stringify(opened.preview),/not-public/);
});

test('stale controls offer a new observation but never replay the click or follow a changed link',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent('<button onclick="window.hit=true">Details</button><a href="/a">Dates</a>');
  const {snapshot}=await tool('snapshot',{sessionId});
  const old=snapshot.elements.find(e=>e.name==='Details').ref;
  const link=snapshot.elements.find(e=>e.name==='Dates').ref;
  await page.evaluate(()=>{
    const btn=document.querySelector('button');
    btn.replaceWith(btn.cloneNode(true));
    document.querySelector('a').href='/b';
  });
  const failure=await tool('click',{sessionId,ref:old});
  assert.equal(failure.reason,'stale_ref');
  assert.equal(failure.execution,'not_started');
  assert.ok(failure.recovery?.candidates[0].ref,JSON.stringify(failure));
  assert.notEqual(failure.recovery.candidates[0].ref,old);
  assert.equal(await page.evaluate(()=>!!window.hit),false);
  assert.equal((await tool('click',{sessionId,ref:link})).recovery,undefined);
  assert.equal(page.url(),'https://site.test/grid');
});

test('inline search returns unique candidate refs, never a blind submit retry',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent('<main><input type="search" id="search" aria-label="Search"><div id="results"></div></main>');
  await page.evaluate(()=>{
    window.presses=0;
    document.getElementById('search').onkeydown=e=>{
      if (e.key!=='Enter') return;
      window.presses++;
      document.getElementById('results').innerHTML='<a href="/shows/aurora_2030"><span style="display:block;width:50px;height:30px"></span></a>'+
        '<a href="/shows/aurora_2030">Aurora 2030</a><a href="/shows/other">Other</a>';
    };
  });
  const params={sessionId,locator:{label:'Search'},value:'Aurora',submit:true};
  const out=await tool('fill',params);
  assert.equal(out.preview?.links.length,1,JSON.stringify(out));
  assert.equal(out.submitted,'unconfirmed');
  assert.ok(out.preview.links[0].ref);
  assert.equal(await page.evaluate(()=>window.presses),1);
  const snapshot=(await tool('snapshot',{sessionId,query:'search aurora'})).snapshot;
  assert.equal(snapshot.elements.filter(el=>el.href?.includes('aurora')).length,2);
  const optOut=await tool('fill',{...params,preview:false});
  assert.equal(optOut.preview,undefined);
  assert.equal(await page.evaluate(()=>window.presses),2);
});

test('an attribute request on a named overlay reads the href even without explicit read mode',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  await current().setContent('<main><a href="/articles/autumn" aria-label="Seasonal trips">'+
    '<span style="display:block;height:40px"></span></a></main>');
  const {snapshot}=await tool('snapshot',{sessionId,query:'Seasonal'});
  const ref=snapshot.elements.find(e=>e.name==='Seasonal trips').ref;
  const target={sessionId,ref,attribute:'href'};
  assert.equal((await tool('read_text',target)).value,'/articles/autumn');
  await assert.rejects(tool('read_text',{...target,read:'text'}),/omit read/);
});

test('consecutive body searches keep their own repeat identity',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  await current().setContent('<main>Annual timetable. Seasonal opening in September.</main>');
  const a=await tool('read_text',{sessionId,query:'seasonal'});
  const b=await tool('read_text',{sessionId,query:'September'});
  assert.match(a.matches[0],/Seasonal/);
  assert.match(b.matches[0],/September/);
  assert.equal(b.repetition,undefined);
  const batch=await tool('read_text',{sessionId,queries:['Annual','September','November']});
  assert.deepEqual(batch.missing,['November']);
  assert.match(batch.matches[0],/Annual.*September/);
  assert.equal(batch.repetition,undefined);
});

test('an unscoped row search ranks tables by distinct visible terms without overriding explicit selection',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const table=(label,names)=>'<table aria-label="'+label+'"><tr><th>Name</th><th>Value</th></tr>'+
    names.map(n=>'<tr><td>'+n+'</td><td>3</td></tr>').join('')+'</table>';
  await current().setContent(table('Current',['Blue','Grey'])+table('Archive',['Blue','Blue','<span hidden>Grey</span>Gold']));
  const arg={sessionId,rowTerms:['blue','grey']};
  const result=await tool('read_table',arg);
  assert.equal(result.table.label,'Current');
  assert.equal(result.returned,2);
  assert.equal((await tool('read_table',{...arg,index:1})).table.label,'Archive');
  assert.equal((await tool('read_table',{...arg,query:'Archive'})).table.label,'Archive');
  assert.equal((await tool('read_table',{sessionId})).table.label,'Archive');
});

test('numeric keys come before incidental year matches and the rest remain pageable',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  await current().setContent('<table><tr><th>Key</th><th>Date</th></tr>'+
    '<tr><td>3</td><td>2011</td></tr><tr><td>11</td><td>2020</td></tr>'+
    '<tr><td>12</td><td>2021</td></tr></table>');
  const args={sessionId,rowTerms:['11','12'],limit:2};
  const first=await tool('read_table',args);
  assert.equal(first.exactKeyRows,2);
  assert.deepEqual(rows(first).slice(1),['11\t2020','12\t2021']);
  assert.deepEqual(rows(await tool('read_table',{...args,offset:first.nextOffset})).slice(1),['3\t2011']);
});

test('compare named rows under grouped columns without detaching values from their headers', async (t) => {
  const {tool,current} = await world(t);
  const {sessionId} = await tool('session_open',{url:'https://site.test/grid'});
  await current().setContent('<table><thead><tr><th rowspan="2">Station</th><th colspan="2">Morning</th><th>Evening</th></tr>'+
    '<tr><th>High</th><th>Low</th><th aria-label="High"></th></tr></thead>'+
    '<tbody><tr><td>Park</td><td>11</td><td>6</td><td>14</td></tr><tr><td>Port</td><td>8</td><td>5</td><td>10</td></tr></tbody></table>');
  const r=await tool('read_table',{sessionId,rowTerms:['park','port'],columns:['Station','Evening / High','Morning / Low']});
  assert.deepEqual(rows(r),['Station\tEvening / High\tMorning / Low','Park\t14\t6','Port\t10\t5']);
});

test('read_table reads a grid whose cells have no size, filters numbers in the page and pages', async (t) => {
  const { tool } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/grid' });
  const all = await tool('read_table', { sessionId });
  assert.equal(all.found, true, JSON.stringify(all));
  assert.equal(all.table.label, 'Screener results');
  assert.equal(rows(all)[0], 'Ticker\tMarket Cap\tChange', 'hidden short label and empty unnamed column are left out');
  assert.equal(all.matchedRows, 5, 'the aria-hidden row is not data');
  const big = await tool('read_table', { sessionId, columns: ['Ticker'], where: [{ column: 'market cap', op: '>=', value: '10B' }] });
  assert.deepEqual(rows(big).slice(1), ['AAA', 'BBB', 'EEE']);
  const pair = await tool('read_table', {sessionId,rowTerms:['eee','AAA','aaa'],columns:['Ticker']});
  assert.deepEqual(rows(pair).slice(1), ['AAA','EEE']);
  const filtered = await tool('read_table', {sessionId,rowTerms:['CCC','AAA'],columns:['Ticker'],where:[{column:'Change', op:'<',value:0}]});
  assert.deepEqual(rows(filtered).slice(1), ['CCC']);
  const neg = await tool('read_table', { sessionId, columns: ['Ticker'], where: [{ column: 'Change', op: '<', value: 0 }] });
  assert.deepEqual(rows(neg).slice(1), ['CCC', 'EEE'], '-4.15% and (3.5) are negative numbers');
  const page1 = await tool('read_table', { sessionId, limit: 2, links: true });
  assert.equal(page1.returned, 2); assert.equal(page1.nextOffset, 2);
  assert.match(rows(page1)[1], /\thttps:\/\/site\.test\/q\?t=AAA$/);
  const page2 = await tool('read_table', { sessionId, limit: 2, offset: page1.nextOffset });
  assert.match(rows(page2)[1], /^CCC/);
  const bad = await tool('read_table', { sessionId, where: [{ column: 'Nope', op: '=', value: 1 }] });
  assert.equal(bad.reason, 'unknown_column');
});

test('read_table picks a table by its columns, skips layout tables and returns many rows in one read', async (t) => {
  const { tool } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/tables' });
  const largest = await tool('read_table', { sessionId, limit: 500 });
  assert.equal(largest.table.totalRows, 120);
  assert.equal(largest.returned, 120, 'a whole 120-row table fits in one read');
  const news = await tool('read_table', { sessionId, query: 'headline' });
  assert.deepEqual(rows(news), ['Headline\tTime', 'One\t9:00', 'Two\t9:30']);
  assert.ok(!news.otherTables.some((x) => x.columns.length === 0 && x.rows === 1 && x.label === undefined && x.index === undefined), 'listing is well formed');
  const buys = await tool('read_table', { sessionId, query: 'value', where: [{ column: 'Transaction', op: '=', value: 'Buy' }, { column: 'Value', op: '>=', value: 2000000 }] });
  assert.equal(buys.matchedRows, 13, 'i % 3 === 0 and i >= 80 among 0..119');
  assert.ok(rows(buys).slice(1).every((r) => r.split('\t')[1] === 'Buy'));
});

test('run_script reads in one call and refuses anything that could change the page or the site', async (t) => {
  const { tool } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/tables' });
  const r = await tool('run_script', { sessionId, source: "return [...document.querySelectorAll('#trades tbody tr')].filter(tr => tr.cells[1].innerText === 'Buy').length" });
  assert.deepEqual([r.ok, r.value], [true, 40]);
  const expr = await tool('run_script', { sessionId, source: "document.querySelector('#news th').innerText" });
  assert.equal(expr.value, 'Headline');
  const read = await tool('run_script', { sessionId, source: "const html = await (await fetch('/tables')).text(); return html.includes('trades')" });
  assert.equal(read.value, true, 'a same-site GET fetch is a read');
  for (const source of [
    "document.querySelector('a').click()",
    "fetch('/api', { method: 'POST', body: 'x' })",
    "const o = {}; o.method = 'DELETE'; return fetch('/x', o)",
    "eval('1')",
    "document.body.appendChild(document.createElement('div'))",
    "document.querySelector('h1').style.color = 'red'",
    "location.href = 'https://evil.test'",
    "localStorage.setItem('a', 1)",
    "document.querySelector('a')['cli' + 'ck']()",
    "history.pushState({}, '', '/x')",
  ]) {
    const refused = await tool('run_script', { sessionId, source });
    assert.equal(refused.reason, 'not_read_only', source);
    assert.equal(refused.execution, 'not_started');
  }
  assert.equal(readOnlyProblem("const s = el.style.display === 'none'; return s"), undefined, 'a comparison is not an assignment');
  assert.equal(readOnlyProblem("return [...document.querySelectorAll('td')].map(td => td.innerText.replace(/\\s+/g, ' '))"), undefined);
  const long = await tool('run_script', { sessionId, source: "return 'x'.repeat(50000)" });
  assert.ok(long.nextOffset > 0 && long.value.length <= 15000);
  const rest = await tool('run_script', { sessionId, source: "return 'x'.repeat(50000)", offset: long.nextOffset });
  assert.equal(rest.offset, long.nextOffset);
});

test('page_data lists and reads the JSON the page loaded from its own site and embedded, not trackers', async (t) => {
  const { tool, call } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/data' });
  await call('page.waitFor', { sessionId, text: 'loaded 3' });
  const list = await tool('page_data', { sessionId });
  const net = list.sources.filter((s) => s.origin === 'network');
  assert.equal(net.length, 1, 'only the first-party call is recorded: ' + JSON.stringify(list.sources));
  assert.match(net[0].url, /\/api\/rows$/);
  assert.deepEqual(net[0].shape.keys, ['data']);
  assert.ok(list.sources.some((s) => s.origin === 'embedded' && s.shape.keys.includes('items')));
  const items = await tool('page_data', { sessionId, source: net[0].source, path: 'data.rows', query: 'alpha' });
  assert.deepEqual(items.items.map((x) => x.name), ['alpha', 'alphabet']);
  const paged = await tool('page_data', { sessionId, source: net[0].source, path: 'data.rows', limit: 1, offset: 1 });
  assert.deepEqual([paged.items[0].id, paged.nextOffset, paged.total], [2, 2, 3]);
});

test('read_text reads long text in parts; snapshot lists content frames and only counts ad frames', async (t) => {
  const { tool } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/long' });
  const first = await tool('read_text', { sessionId, locator: { css: '#a' } });
  assert.ok(first.totalLength > 20000 && first.nextOffset === first.value.length);
  let offset = first.nextOffset, last = first;
  while (last.nextOffset) { last = await tool('read_text', { sessionId, locator: { css: '#a' }, offset }); offset = last.nextOffset; }
  assert.ok(last.value.endsWith('END'));
  await tool('navigate', { sessionId, url: 'https://site.test/frames' });
  const snap = await tool('snapshot', { sessionId });
  assert.deepEqual(snap.snapshot.frames.map((f) => f.frame), ['content']);
  assert.equal(snap.snapshot.adFrames, 2, 'an ad-server frame and a third-party banner-sized frame');
});

test('deep list paging slices in the document and cannot repeat an exhausted offset', async t => {
  const { tool, current } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/feed' });
  await current().setContent('<main id="feed">' + Array.from({ length: 1223 }, (_, i) =>
    `<a style="display:block" href="/item/${i}">Product ${i}</a>`).join('') + '</main>');
  const args = { sessionId, selector: '#feed', limit: 20 };
  const first = await tool('list_items', { ...args, offset: 198 });
  assert.equal(first.items[0].title, 'Product 198');
  assert.equal(first.nextOffset, 218);
  const last = await tool('list_items', { ...args, offset: 1220 });
  assert.deepEqual(last.items.map(i => i.title), ['Product 1220', 'Product 1221', 'Product 1222']);
  assert.equal(last.nextOffset, undefined);
  const exhausted = await tool('list_items', { ...args, offset: 1223 });
  assert.deepEqual(exhausted.items, []);
  assert.equal(exhausted.nextOffset, undefined);
  const filtered = await tool('list_items', { ...args, query: 'Product 12', offset: 1 });
  assert.equal(filtered.items[0].title, 'Product 120');
});

test('nested virtual list keeps overlapping rows, reports real edges and never scrolls an unrelated container', async t => {
  const { tool, current } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/feed' });
  await current().setContent(`<div id="feed" style="overflow:auto;height:100px"><div style="height:300px">
    <section style="position:sticky;top:0"></section></div></div><div></div>
    <script>
      const feed = document.getElementById('feed');
      function render() {
        const first = Math.floor(feed.scrollTop / 20);
        document.querySelector('section').innerHTML = Array.from({length:5}, (_, i) =>
          '<a style="display:block;height:20px" href="/row/' + (first+i) + '">Row ' + (first+i) + '</a>').join('');
      }
      feed.onscroll = render;
      render();
    </script>`);
  const wrong = await tool('scroll', { sessionId, selector: 'div' });
  assert.equal(wrong.reason, 'ambiguous');
  assert.equal((await tool('scroll', { sessionId, selector: '#missing' })).reason, 'no_match');
  const read = await tool('smart_scroll', { sessionId, selector: '#feed', rounds: 7 });
  assert.equal(read.stopReason, 'edge', JSON.stringify(read));
  assert.deepEqual(read.items.map(i => i.title), Array.from({ length: 15 }, (_, i) => 'Row ' + i));
  const edge = await tool('scroll', { sessionId, selector: '#feed' });
  assert.equal(edge.totalDistance, 0);
  assert.equal(edge.scrolled, false);
  const up = await tool('scroll', { sessionId, selector: '#feed', direction: 'up', distance: 800 });
  assert.equal(up.totalDistance, 200);
  assert.equal(up.atEdge, true);
});

test('duplicate frames have distinct, expiring document keys and ambiguous actions are refused', async t => {
  const { tool, current } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/twins' });
  await current().setContent(['Left','Right'].map(title =>
    `<iframe title="${title}" name="widget" srcdoc="<p>${title}</p><input>"></iframe>`).join(''));
  const refused = await tool('fill', { sessionId, frame: 'widget', locator: { css: 'input' }, value: 'wrong' });
  assert.equal(refused.reason, 'ambiguous_frame');
  assert.equal(refused.execution, 'not_started');
  const { frames } = (await tool('snapshot', { sessionId })).snapshot;
  assert.equal(new Set(frames.map(f => f.frame)).size, 2);
  const frame = frames.find(f => f.title === 'Right').frame;
  assert.equal((await tool('read_text', { sessionId, frame, locator: { css: 'p' } })).value, 'Right');
  const left = frames.find(f => f.title === 'Left').frame;
  const rightInput = (await tool('snapshot', { sessionId, frame })).snapshot.elements.find(e => e.tag === 'input');
  assert.ok(rightInput?.ref);
  assert.equal((await tool('fill', { sessionId, frame: left, ref: rightInput.ref, value: 'wrong' })).reason, 'stale_ref');
  await current().frames()[2].goto('https://site.test/frame');
  const stale = await tool('snapshot', { sessionId, frame });
  assert.equal(stale.reason, 'no_frame');
  assert.equal(stale.headedFallback, undefined);
});

test('wait_for considers every match and verify requires sustained evidence without replaying an action', async t => {
  const { tool, current } = await world(t);
  const { sessionId } = await tool('session_open', { url: 'https://site.test/async' });
  const page = current();
  await page.setContent('<main><span hidden>Fetching</span><span>Fetching</span><button>Apply</button><h1>Old</h1></main>');
  const wait = state => tool('wait_for', { sessionId, text: 'Fetching', state, timeoutMs: 300 });
  assert.equal((await wait('visible')).satisfied, true);
  assert.equal((await wait('hidden')).reason, 'wait_timeout');
  await page.locator('span').last().evaluate(el => el.remove());
  assert.equal((await wait('hidden')).satisfied, true);
  assert.equal((await wait('detached')).satisfied, false);
  const checks = [{ type: 'element', target: { locator: { css: 'h1' } }, read: 'text', op: 'equals', expected: 'Ready' }];
  const verify = input => tool('verify', { sessionId, input: { checks, ...input } });
  assert.equal((await verify({})).outcome, 'NOT_APPLIED');
  assert.equal((await verify({ stableMs: 500 })).reason, 'invalid_verification');
  await page.evaluate(() => {
    const h = document.querySelector('h1');
    h.textContent = 'Ready';
    setTimeout(() => h.textContent = 'Old', 120);
  });
  const unstable = await verify({ waitMs: 700, stableMs: 400 });
  assert.equal(unstable.outcome, 'UNKNOWN');
  assert.equal(unstable.reason, 'verification_timeout');
  await page.evaluate(() => setTimeout(() => document.querySelector('h1').textContent = 'Ready', 200));
  const result = await verify({ waitMs: 4000, stableMs: 250 });
  assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
  assert.ok(result.attempts >= 2 && result.elapsedMs >= 250);
});

test('MCP selects observed dates through the daemon and reconciles actual totals without currency guesses', async t => {
  const { tool, current } = await world(t);
  const { sessionId } = await tool('session_open',{url:'https://site.test/reservation'});
  await current().setContent('<input type=date aria-label="Arrival"><input type=date aria-label="Departure"><output>합계 ₩12,500</output>');
  const snap = await tool('snapshot',{sessionId});
  const arrival=snap.snapshot.elements.find(e=>e.name==='Arrival');
  assert.ok(arrival?.ref);
  const range = await tool('select_dates',{sessionId,start:'2030-02-01',end:'2030-02-13',startField:{ref:arrival.ref},endField:{label:'Departure'}});
  assert.equal(range.outcome,'APPLIED',JSON.stringify(range));
  const verify = (currency,minor) => tool('verify',{sessionId,input:{checks:[{
    type:'total',target:{locator:{css:'output'}},currency,parts:[{minor,quantity:2},{minor:500}],
  }]}});
  assert.equal((await verify('KRW',6000)).outcome,'APPLIED');
  assert.equal((await verify('KRW',5900)).outcome,'NOT_APPLIED');
  assert.equal((await verify('JPY',6000)).outcome,'UNKNOWN');
  await current().locator('output').evaluate(el=>el.textContent='USD 125.00');
  assert.equal((await verify('USD',6000)).outcome,'APPLIED');
  await current().locator('output').evaluate(el=>el.textContent='USD 125.00 / USD 99.00');
  assert.equal((await verify('USD',6000)).outcome,'UNKNOWN');
});
