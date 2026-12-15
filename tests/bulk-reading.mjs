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

test('lookup delivers evidence in one call without replacing or closing an interactive tab',async t=>{
  const {call}=await world(t);
  const rpc=(method,args)=>call(method,{...args,owner:'lookup-test'});
  const run=(name,args={})=>runTool(name,args,rpc);
  const {sessionId}=await run('session_open',{url:'https://site.test/grid'});
  const table=await run('lookup',{url:'https://site.test/tables',rowTerms:['Owner 51','Owner 90']});
  assert.equal(table.closed,true);
  assert.equal(table.table.returned,2);
  assert.equal(table.preview,undefined);
  assert.match(table.table.tsv,/Owner 90/);
  const simple=await run('lookup',{url:'https://site.test/empty',want:['Title']});
  assert.equal(simple.closed,true);
  assert.match(simple.preview.text,/site/);
  assert.equal((await run('session_list')).length,1);
  assert.match((await run('read_table',{sessionId})).tsv,/114.88B/);
});

test('lookup follows nested disclosures once, retaining separate evidence and the primary tab',async t=>{
  const {tool,call,current}=await world(t);
  const primary=await tool('session_open',{url:'https://site.test/grid'});
  const url='https://site.test/measure';
  const context=current().context();
  const clicks=[];
  await context.exposeFunction('clicked',s=>clicks.push(s));
  await context.route(url,r=>r.fulfill({contentType:'text/html',body:`<main>
    <h1>Instrument</h1>
    <button role="tab" aria-controls="size" aria-selected="false">Measurements</button>
    <section id="size" hidden><dl><dt>Width</dt><dd>20 cm</dd></dl>
      <button aria-controls="parcel" aria-expanded="false">Packaging</button>
      <div id="parcel" hidden>Length: 44 cm, weight: 23 kg</div>
    </section>
    <script>for (const b of document.querySelectorAll('button')) b.addEventListener('click',()=>{
      clicked(b.innerText);
      b.setAttribute(b.hasAttribute('role')?'aria-selected':'aria-expanded','true');
      document.getElementById(b.getAttribute('aria-controls')).hidden=false;
    })</script></main>`}));
  const want=['width','package length'];
  const manual=await tool('lookup',{url,want,auto:false});
  assert.equal(manual.closed,false);
  assert.deepEqual(clicks,[]);
  await tool('session_close',{sessionId:manual.sessionId});
  const methods=[];
  const read=await runTool('lookup',{url,want,rowTerms:['Width']},(m,a)=>{methods.push(m);return call(m,a)});
  assert.deepEqual(clicks,['Measurements','Packaging'],JSON.stringify(read));
  assert.deepEqual(read.panels.map(p=>p.name),clicks);
  assert.equal(read.panels[0].found[0].value,'20 cm');
  assert.match(read.panels[1].text,/44 cm/);
  assert.equal(read.closed,true);
  assert.equal(read.facts.next,undefined);
  assert.equal(methods.filter(m=>m==='page.resolveFields').length,1);
  assert.deepEqual((await tool('session_list',{})).map(s=>s.sessionId||s.id),[primary.sessionId]);
});

test('lookup reads requested variants once, without reversing to the original tab',async t=>{
  const {tool,current}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const url='https://site.test/compare';
  await current().context().route(url,r=>r.fulfill({contentType:'text/html',body:`<main>
    <h1>Equipment</h1><div role="tablist">
    <button role="tab" aria-selected="true">Model A</button>
    <button role="tab" aria-selected="false">Model B</button>
    <button role="tab" aria-selected="false">Model C</button></div>
    <p>Focal distance is 30 mm.</p>
    <script>const buttons=[...document.querySelectorAll('button')];
    buttons.forEach((b,i)=>b.addEventListener('click',()=>{
      buttons.forEach(x=>x.setAttribute('aria-selected',String(x===b)));
      document.querySelector('p').textContent='Focal distance is '+(30+i*20)+' mm.';
    }))</script></main>`}));
  const read=await tool('lookup',{url,want:['Model A focal distance','Model B focal distance','Model C focal distance']});
  assert.deepEqual(read.panels?.map(p=>p.name),['Model B','Model C'],JSON.stringify(read));
  assert.equal(read.facts.activeTab,'Model A');
  assert.match(read.preview.text,/30 mm/);
  assert.match(JSON.stringify(read.panels[0]),/50 mm/);
  assert.match(JSON.stringify(read.panels[1]),/70 mm/);
  assert.equal(read.closed,true);
});

test('lookup rejects form controls, action labels, duplicate targets and unverified effects',async t=>{
  const {tool,current,call}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const url='https://site.test/untrusted';
  const context=current().context();
  const clicks=[];
  await context.exposeFunction('clicked',s=>clicks.push(s));
  let html;
  await context.route(url,r=>r.fulfill({contentType:'text/html',body:`<main><h1>Info</h1>${html}
    <section id="pane" hidden>Private</section>
    <script>document.addEventListener('click',e=>clicked(e.target.innerText))</script></main>`}));
  const b='<button type="button" role="tab" aria-controls="pane" aria-selected="false">Model B</button>';
  for (const markup of ['<form>'+b+'</form>',b.replace('Model B','Delete account'),b+b,b.replace('button type','button onclick="return true" type')]) {
    html=markup;
    const read=await tool('lookup',{url,want:['Model B weight','Delete account weight']});
    assert.deepEqual(clicks,[]);
    if (!read.closed) await tool('session_close',{sessionId:read.sessionId});
  }
  html=b;
  const stale=await runTool('lookup',{url,want:['Model B weight']},async (method,args)=>{
    if (method==='page.resolveFields') await context.pages().find(p=>p.url()===url).reload();
    return call(method,args);
  });
  assert.equal(stale.stop.reason,'document_changed');
  assert.deepEqual(clicks,[]);
  await tool('session_close',{sessionId:stale.sessionId});
  const read=await tool('lookup',{url,want:['Model B weight']});
  assert.deepEqual(clicks,['Model B'],JSON.stringify(read));
  assert.equal(read.closed,false);
  assert.equal(read.stop.reason,'panel_unverified');
  assert.equal(read.facts.next,undefined);
  assert.doesNotMatch(JSON.stringify(read),/Private/);
});

test('lookup keeps a verified disclosure for a follow-up and the click includes the newly visible value',async t=>{
  const {call,current}=await world(t);
  const rpc=(method,args)=>call(method,{...args,owner:'continuation-test'});
  const run=(name,args={})=>runTool(name,args,rpc);
  const primary=await run('session_open',{url:'https://site.test/grid'});
  const url='https://site.test/compare-targets';
  let loads=0;
  await current().context().route(url,r=>{
    loads++;
    return r.fulfill({contentType:'text/html',body:`<main>
      <button role="tab" aria-selected="false" onclick="this.setAttribute('aria-selected','true');document.querySelector('article').hidden=false">Series B</button>
      <p>${'Unrelated. '.repeat(360)}</p>
      <article hidden>Focal distance is 135 mm and depends on lens.</article></main>`});
  });
  for (const extra of [{},{rowTerms:['Series B']}]) {
    const initial=await run('lookup',{url,want:['Series B focal distance'],...extra});
    assert.equal(initial.closed,false);
    assert.notEqual(initial.sessionId,primary.sessionId);
    assert.equal(initial.facts.next.locator.name,'Series B');
    assert.doesNotMatch(JSON.stringify(initial),/135 mm/);
    const {sessionId}=initial;
    const {locator,want}=initial.facts.next;
    const next=await run('click',{sessionId,locator,want});
    assert.equal(next.ok,true);
    assert.match(JSON.stringify(next.preview?.matches),/Focal distance is 135 mm/);
    assert.ok(JSON.stringify(next.preview).length<900);
    await run('session_close',{sessionId});
  }
  assert.equal(loads,2);
  assert.equal((await run('session_list')).length,1);
});

test('lookup preserves adjacent metadata in layout tables and falls back to visible lists',async t=>{
  const {tool,current}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const context=current().context();
  const url='https://site.test/list-layout';
  await context.route(url,r=>r.fulfill({contentType:'text/html',body:'<table>'+
    Array.from({length:15},(_,i)=>'<tr><td>'+(i+1)+'.</td><td>Item '+i+'</td></tr>'+
      '<tr><td colspan="2">'+(12+i)+' votes <span hidden>secret</span></td></tr>').join('')+'</table>'}));
  const response=await tool('lookup',{url,want:['rank','name','votes'],rowTerms:['1.','2.','3.','4.','5.']});
  assert.equal(response.closed,true);
  assert.match(response.preview.text,/Item 0\s+12 votes/);
  assert.match(response.preview.text,/Item 4\s+16 votes/);
  assert.doesNotMatch(response.preview.text,/secret/);
  const flat=await tool('lookup',{url:'https://site.test/empty',rowTerms:['missing']});
  assert.equal(flat.table.found,false);
  assert.match(flat.preview.text,/site/);
  assert.equal(flat.closed,true);
});

test('browse opens and compares rows or switches a panel and reads both states in one client call',async t=>{
  const {call,current}=await world(t);
  let id=0;
  const handle=createMcpHandler(call);
  const browse=async args=>{
    const reply=await handle({jsonrpc:'2.0',id:++id,method:'tools/call',params:{name:'browse',arguments:args}});
    assert.equal(reply.error,undefined,JSON.stringify(reply.error));
    return JSON.parse(reply.result.content[0].text);
  };
  const r=await browse({url:'https://site.test/tables',steps:[
    {op:'read_table',rowTerms:['Owner 28','Owner 87'],columns:['Owner','Value']},
  ]});
  assert.equal(r.ok,true,JSON.stringify(r));
  assert.equal(r.results[0].returned,2);
  assert.match(r.results[0].tsv,/Owner 28.*700,000/);
  assert.match(r.results[0].tsv,/Owner 87.*2,175,000/);
  assert.equal(id,1);
  const page=current(),sessionId=r.sessionId;
  await page.setContent(`<main>
    <button aria-expanded="false" aria-controls="specs" onclick="this.setAttribute('aria-expanded','true');document.getElementById('specs').innerText='Large display, 1.5 kg';">Details</button>
    <p id="specs">Small display, 1.2 kg</p>
    <button onclick="document.title='sent'">Send email</button></main>`);
  const read={op:'read_text',queries:['display','kg']};
  const compared=await browse({sessionId,steps:[
    read,{op:'click',locator:{role:'button',name:'Details',exact:true}},
    {op:'wait_for',text:'Large display'},read,
  ]});
  assert.equal(id,2);
  assert.equal(compared.ok,true,JSON.stringify(compared));
  assert.match(compared.results[0].matches.join(' '),/Small display, 1.2 kg/);
  assert.match(compared.results[3].matches.join(' '),/Large display, 1.5 kg/);
  assert.equal(compared.results[1].preview,undefined);
  const stopped=await browse({sessionId,steps:[
    {op:'run_script',source:'document.querySelector("p").innerText'},
    {op:'click',locator:{text:'Send email',exact:true}},read,
  ]});
  assert.equal(stopped.confirmationRequired,true,JSON.stringify(stopped));
  assert.equal(stopped.results[0].value,'Large display, 1.5 kg');
  assert.equal(stopped.stoppedAt,2);
  assert.notEqual(await page.title(),'sent');
  const script=await browse({sessionId,steps:[{op:'run_script',source:'document.querySelector("button").click()'},read]});
  assert.equal(script.reason,'not_read_only');
  assert.equal(script.results.length,0);
});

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

test('multiword requests prefer an isolated label and its values to a longer word in navigation',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current(),url='https://site.test/long-directory';
  await page.route(url,r=>r.fulfill({contentType:'text/html',body:`<main><h1>Collection</h1>
    <h2><a href="/a">Collection navigation</a></h2><h2><a href="/b">Collection news</a></h2>
    <h2><a href="/c">Collection members</a></h2>
    <p>${'Collection description and notices. '.repeat(110)}</p>
    <h3>Access</h3><p>Readers and curators only</p>
    <p>${'Background. '.repeat(110)}</p><h3>Revisions</h3><p>3.7.8 Latest</p>
    <p hidden>Access for guests</p></main>`}));
  const {preview}=await tool('navigate',{sessionId,url,want:['collection access','latest published revision number']});
  assert.match(preview.matches.join(' '),/Readers and curators only/);
  assert.match(preview.matches.join(' '),/3.7.8 Latest/);
  assert.doesNotMatch(JSON.stringify(preview),/Access for guests/);
  assert.ok(preview.matches.length<=6);
  const exact=await tool('navigate',{sessionId,url,focus:['collection access']});
  assert.equal(exact.preview.matches,undefined);
});

test('lookup reads parsed tables ahead of a deferred script only with sufficient stable evidence',async t=>{
  const {tool,current}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const context=current().context();
  const article='<h1>Air measurements</h1><p>'+'Reference measurements for the current design. '.repeat(9)+'</p>';
  const table='<table><tr><td>Width</td><td>11 cm</td></tr><tr><td>Height</td><td>21 cm</td></tr></table>';
  const want=['Width','Height'];
  let unblock;
  const hold=new Promise(resolve=>{unblock=resolve});
  t.after(()=>unblock());
  await context.route('https://site.test/delay/**',async r=>{
    const path=new URL(r.request().url()).pathname,kind=path.split('/')[2];
    if (path.endsWith('.js')) {
      if (kind==='static') await hold;
      else await new Promise(resolve=>setTimeout(resolve,650));
      return r.fulfill({contentType:'text/javascript',body:
        'document.querySelector("main").removeAttribute("aria-busy");document.querySelector("td+td").textContent="99 cm";'+
        'document.querySelector("table").insertAdjacentHTML("beforeend","<tr><td>Depth</td><td>47 cm</td></tr>")'}).catch(()=>{});
    }
    const body='<title>Reference</title><script defer src="'+path+'/slow.js"></script><main '+
      (kind==='busy'?'aria-busy="true"':'')+'><article>'+article+table+'</article></main>';
    return r.fulfill({contentType:'text/html',body});
  });
  const url='https://site.test/delay/';
  const timer=setTimeout(unblock,5000);
  const first=await tool('lookup',{url:url+'static',want});
  clearTimeout(timer);
  unblock();
  assert.equal(first.earlyRead,true,JSON.stringify(first));
  assert.equal(first.closed,true);
  assert.equal(first.facts.found[0].value,'11 cm');
  const updated=await tool('lookup',{url:url+'busy',want});
  assert.equal(updated.earlyRead,undefined);
  assert.equal(updated.facts.found[0].value,'99 cm');
  const incomplete=await tool('lookup',{url:url+'incomplete',want:['Width','Depth']});
  assert.equal(incomplete.earlyRead,undefined);
  assert.equal(incomplete.facts.found[1].value,'47 cm');
  const interactive=await tool('session_open',{url:url+'interactive',want,additional:true});
  assert.equal(interactive.earlyRead,undefined);
  assert.equal(interactive.facts.found[0].value,'99 cm');
});

test('lookup keeps repeated short metrics with the right parent and child headings',async t=>{
  const {tool,current}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const url='https://site.test/device-matrix';
  const labels=['Indoor minimum','Outdoor minimum','Indoor recommended','Outdoor recommended'];
  const groups=['Receiver','Transmitter'];
  const body=groups.map((group,k)=>`<section><h2>${group}</h2>${labels.map((label,i)=>`
    <section><h3>${label}</h3><table>
      <tr><td>CPU</td><td>Ignored here</td></tr>
      <tr><td>RAM</td><td>Light: ${k*10+i} GB Full: ${k*10+i+1} GB</td></tr>
      <tr><td>Storage</td><td>${k*10+i+100} GB${i===0?' including download cache of 2 GB':''}</td></tr>
    </table></section>`).join('')}</section>`).join('');
  await current().context().route(url,r=>r.fulfill({contentType:'text/html',body:'<main>'+body+'</main>'}));
  const want=groups.flatMap(g=>['minimum','recommended'].flatMap(t=>['Light','Full'].map(v=>g+' '+t+' RAM '+v)));
  const result=await tool('lookup',{url,want:[...want,'Indoor Receiver minimum storage','Recommended storage','Download cache']});
  assert.deepEqual(result.facts.check.at(-1),{field:'Download cache',reason:'mentioned_in_comparison',column:'Storage'});
  assert.deepEqual(result.facts.missing,[]);
  assert.deepEqual(result.facts.found,[]);
  assert.deepEqual(result.facts.comparison?.columns,['Section','RAM','Storage'],JSON.stringify(result.facts));
  const {rows}=result.facts.comparison;
  assert.equal(rows.length,8);
  assert.deepEqual(rows[6],['Transmitter · Indoor recommended','Light: 12 GB Full: 13 GB','112 GB']);
  assert.doesNotMatch(JSON.stringify(result.facts),/Ignored here/);
});

test('lookup accepts a wide comparison and skips unrelated rows under decorated headers',async t=>{
  const {tool,current}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const url='https://site.test/tiers';
  const labels=['Bandwidth','Cached bandwidth','Users','Editors','Projects','Retention','Support'];
  const want=labels.flatMap(label=>['Basic '+label,'Team '+label]);
  await current().context().route(url,r=>r.fulfill({contentType:'text/html',body:`<main>
    <table><caption>Plans</caption>
    <tr><th>Plan</th><th><h3>Basic</h3>$0<button>Start</button></th>
      <th><h3>Team</h3>$30<button>Start</button></th></tr>
    <tr><td>Databases</td><td>UNRELATED</td><td>IGNORE</td></tr>
    ${labels.map((l,i)=>'<tr><td><div>'+l+'</div><button>About '+l+'</button></td><td>'+(i+1)+' units</td><td>'+(100+i)+' units</td></tr>').join('')}
    </table></main>`}));
  const result=await tool('lookup',{url,want});
  assert.equal(result.closed,true);
  assert.equal(result.facts.check.length,14);
  assert.deepEqual(result.facts.missing,[]);
  for (const [i,label] of labels.entries()) {
    const [first,second]=result.facts.check.slice(2*i,2*i+2);
    assert.equal(first.reason,'matching_row',JSON.stringify(first));
    assert.equal(second.sameEvidenceAs,'Basic '+label);
    assert.ok(first.evidence[0].text.includes((100+i)+' units'));
  }
  assert.doesNotMatch(JSON.stringify(result.facts),/UNRELATED|IGNORE/);
  const weak=await tool('lookup',{url,want:['Basic renewal','Team surcharge']});
  assert.notEqual(weak.ok,false);
  assert.equal(weak.facts,undefined);
});

test('lookup budgets excerpts across fields and favors numbers in prose over code identifiers',async t=>{
  const {tool,current}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const url='https://site.test/manual';
  const gap='<p>'+'Unrelated sentences. '.repeat(160)+'</p>';
  const body='<main><h1>Manual</h1>'+gap+
    '<pre>model_output = encoder.encode(input_text, limit=15)</pre>'+gap+
    '<p>Results are mapped to a 768 dimensional vector for retrieval.</p>'+gap+
    '<p>By default, input text longer than 512 units is truncated.</p>'+gap+
    '<p>Report date 2021</p>'+gap+'<p>Report date 2022</p>'+gap+
    '<p>Catalogue of the Final edition 2026.</p></main>';
  await current().context().route(url,r=>r.fulfill({contentType:'text/html',body}));
  const result=await tool('lookup',{url,want:['Output dimension','Input text truncation','Report date',
    'Unknown four','Unknown five','Unknown six','Final edition']});
  assert.match(result.preview.matches[0],/768 dimensional/);
  assert.match(result.preview.matches[1],/512 units/);
  assert.match(result.preview.matches.join(' '),/Final edition 2026/);
  assert.ok(result.preview.matches.length<=6);
  assert.equal(result.closed,true);
});

test('qualified row questions return the right entities on open and keep their identity after a projection miss',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current(), url='https://site.test/survey';
  await page.route(url,r=>r.fulfill({contentType:'text/html',body:`<main><table>
    <tr><th>Rank</th><th>Location</th><th>Count</th><th>Date</th></tr>
    <tr><td>1</td><td>East</td><td>999</td><td>2018</td></tr>
    <tr><td>2</td><td>East Port</td><td>103</td><td>2024</td></tr>
    <tr><td>3</td><td>Plain</td><td>44</td><td>2025</td></tr>
    </table></main>`}));
  const {facts}=await tool('navigate',{sessionId,url,
    want:['East Port count','East Port count date','Plain count','Plain date','count difference']});
  assert.deepEqual(facts.found,[]);
  assert.deepEqual(facts.missing,['count difference']);
  assert.match(facts.check[0].evidence[0].text,/East Port .*Count = 103 .*Date = 2024/);
  assert.equal(facts.check[1].sameEvidenceAs,'East Port count');
  assert.match(facts.check[2].evidence[0].text,/Plain .*Count = 44 .*Date = 2025/);
  assert.equal(facts.check[3].sameEvidenceAs,'Plain count');
  assert.doesNotMatch(JSON.stringify(facts),/999/);
  const projection=await tool('read_table',{sessionId,rowTerms:['East Port','Plain'],columns:['Region','Count','Date']});
  assert.deepEqual(projection.unknownColumns,['Region']);
  assert.deepEqual(rows(projection),['Location\tCount\tDate','East Port\t103\t2024','Plain\t44\t2025']);
  const exact=await tool('read_table',{sessionId,rowTerms:['Plain'],columns:['Count']});
  assert.deepEqual(rows(exact),['Count','44']);
});

test('qualified requests distinguish inactive variants and return the matching disclosure without clicking it',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent(`<main><div role="tablist">
    <button role="tab" aria-selected="true">Model A</button>
    <button role="tab" aria-selected="false" onclick="window.bad=1">Model B</button>
    </div><p>Weight: 5 kg</p><p>Display: HD</p></main>`);
  const {facts}=await tool('read_facts',{sessionId,want:['Model A weight','Model B weight','Model B display']});
  assert.deepEqual(facts.next,{tool:'click',locator:{role:'tab',name:'Model B',exact:true},want:['Model B weight','Model B display']});
  assert.deepEqual(facts.found,[]);
  assert.equal(facts.check[0].evidence[0].text,'5 kg');
  assert.equal(facts.check[1].evidence,undefined);
  assert.equal(await page.evaluate(()=>window.bad),undefined);
  await page.setContent('<button aria-expanded="false">Product details</button><button aria-expanded="false">Measurements</button>');
  const sizes=await tool('read_facts',{sessionId,want:['assembled width','assembled height','package length']});
  assert.equal(sizes.facts.next.locator.name,'Measurements');
  assert.ok(sizes.facts.next.want.includes('assembled width'));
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

test('a linked disclosure still observes a delayed route and a busy panel cannot short-circuit it',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  for (const linked of [true,false]) {
    const dest=linked?'/linked':'/busy';
    await page.setContent(`<${linked?'a href="/linked" role="button"':'button'} aria-controls="body" aria-expanded="false"
       onclick="event.preventDefault();this.setAttribute('aria-expanded','true');document.getElementById('body').hidden=false;
         setTimeout(()=>history.pushState(null,'','${dest}'),620)">Details</${linked?'a':'button'}>
       <section id="body" hidden aria-busy="${!linked}">Loading</section>`);
    const r=await tool('click',{sessionId,locator:{role:'button',name:'Details',exact:true}});
    assert.equal(r.effect.urlChanged,true,JSON.stringify(r));
    assert.equal(r.effect.url,'https://site.test'+dest);
  }
});

test('overlapping excerpts share one source span without dropping either end or merging disjoint hits',async t=>{
  const {tool,current}=await world(t);
  await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  const body='intro '.repeat(600)+'First clause '+'a'.repeat(85)+' Shared note '+'b'.repeat(42)+' Final clause except Sundays '+'c'.repeat(340)+' Third clause';
  await page.setContent('<main>'+body+'</main>');
  const {navigationPreview}=await import('../src/runtime/navigation-preview.ts');
  const preview=await navigationPreview(page,{url:page.url()},['Third clause','Final clause','First clause']);
  assert.equal(preview.matches.length,2);
  assert.match(preview.matches[0],/Third clause/);
  assert.match(preview.matches[1],/First clause.*Shared note.*Final clause except Sundays/);
  assert.equal(preview.matches[1].split('Shared note').length,2);
});

test('distinguish navigation and table filters and retain only the linked visible page count',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent(`<header><input type="search" placeholder="Find"></header>
    <main><input type="search" aria-controls="grid" aria-label="Filter">
    <div role="status">99 other items</div>
    <table id="grid" aria-describedby="helper status hidden"><thead><tr><th>Item</th><th>Qty</th></tr></thead>
    <tbody><tr><td>Tea</td><td>8</td></tr><tr><td>Lime</td><td>9</td></tr></tbody></table>
    <span id="helper">Hint 3</span><div role="status" id="status">1–2 of 7 (filtered from 45)</div>
    <span role="status" id="hidden" hidden>999 hidden</span></main>`);
  const {navigationPreview}=await import('../src/runtime/navigation-preview.ts');
  const preview=await navigationPreview(page,{url:page.url()});
  assert.deepEqual(preview.fields.map(f=>f.scope),['header/navigation','table']);
  const read=()=>tool('read_table',{sessionId});
  const first=await read();
  assert.equal(first.table.totalRows,2);
  assert.deepEqual(first.table.status,['1–2 of 7 (filtered from 45)']);
  assert.match(first.table.rowScope,/rendered rows only/);
  await page.locator('#status').evaluate(el=>el.hidden=true);
  assert.equal((await read()).table.status,undefined);
  await page.locator('#grid').evaluate(el=>el.setAttribute('aria-rowcount','41'));
  const grid=await read();
  assert.equal(grid.table.ariaRowCount,41);
  assert.equal(grid.matchedRows,2);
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
  const ref=opened.preview.fields[0].ref;
  assert.match(ref,/^e\d+$/);
  assert.equal((await tool('fill',{sessionId,ref,value:'lamp'})).valueMatches,true);
  await page.evaluate(()=>{const field=document.querySelector('input[placeholder="Find an object"]');field.replaceWith(field.cloneNode(true))});
  assert.equal((await tool('fill',{sessionId,ref,value:'new'})).reason,'stale_ref');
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

test('fill previews only visible choices for its own field, in the UI language, without selecting one',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent(`<label>Destination<input role="combobox" aria-controls="choices" aria-expanded="false"
    oninput="this.setAttribute('aria-expanded','true');document.getElementById('choices').hidden=false"></label>
    <ul role="listbox" id="choices" hidden><li role="option" onclick="window.pick=1">해안 도시</li>
    <li role="option" hidden>Hidden</li><li role="option" aria-disabled="true">Unavailable</li>
    <li role="option">동부 공항</li></ul><ul role="listbox"><li role="option">Unrelated</li></ul>`);
  const args={sessionId,locator:{label:'Destination'},value:'Coast'};
  const r=await tool('fill',args);
  assert.deepEqual(r.preview.options.map(x=>x.name),['해안 도시','동부 공항']);
  assert.equal(await page.evaluate(()=>window.pick),undefined);
  assert.equal((await tool('fill',{...args,value:'Coast 2',preview:false})).preview,undefined);
  const choice=await tool('click',{sessionId,locator:r.preview.options[0]});
  assert.equal(choice.ok,true);
  assert.equal(await page.evaluate(()=>window.pick),1);
  await page.setContent('<input aria-label="Destination" type="password" aria-controls="choices" aria-expanded="true"><div id="choices" role="listbox"><div role="option">Private</div></div>');
  assert.equal((await tool('fill',args)).preview,undefined);
});

test('expanded search returns refs to new matching buttons outside a listbox and never clicks them',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  await page.setContent(`<input type="search" aria-label="Store" aria-expanded="false"
    oninput="this.setAttribute('aria-expanded','true');document.querySelector('aside').hidden=false">
    <button>Ocean old</button><aside hidden><button onclick="window.picked=1">Ocean – 25</button>
    <button>Ocean bonus</button><button disabled>Ocean archive</button><button>Other</button></aside>`);
  const r=await tool('fill',{sessionId,locator:{label:'Store'},value:'Ocean'});
  assert.deepEqual(r.preview.choices.map(c=>c.label),['Ocean – 25','Ocean bonus']);
  assert.equal(await page.evaluate(()=>window.picked),undefined);
  assert.equal((await tool('click',{sessionId,ref:r.preview.choices[0].ref})).ok,true);
  assert.equal(await page.evaluate(()=>window.picked),1);
});

test('an empty table filter suggests only a nearby reveal control and leaves it to the caller',async t=>{
  const {tool,current}=await world(t);
  const {sessionId}=await tool('session_open',{url:'https://site.test/grid'});
  const page=current();
  const table='<table><tr><th>Region</th><th>Online</th><th>Local</th></tr><tr><td>West</td><td>Yes</td><td>No</td></tr>'+
    '<tr hidden><td>East</td><td>No</td><td>Yes</td></tr></table>';
  await page.setContent(table+'<a onclick="document.querySelector(\'tr[hidden]\').hidden=false">See all 12 regions</a>');
  const r=await tool('read_table',{sessionId,rowTerms:['East']});
  assert.equal(r.returned,0);
  assert.deepEqual(r.next,{tool:'click',locator:{text:'See all 12 regions',exact:true},want:['East']});
  assert.equal(await page.locator('tr[hidden]').count(),1);
  const {locator,want}=r.next;
  const answer=await tool('click',{sessionId,locator,want});
  assert.match(JSON.stringify(answer.facts),/Online = No .*Local = Yes/);
  for (const unsafe of ['<a href="/away">See all regions</a>','<button>Buy more</button>','<button hidden>Show more</button>','<button>Show more</button><button>See all products</button>']) {
    await page.setContent(table+unsafe);
    assert.equal((await tool('read_table',{sessionId,rowTerms:['East']})).next,undefined);
  }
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
