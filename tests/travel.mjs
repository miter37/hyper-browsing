import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { browserOptions } from './browser-options.mjs';
import { fillTravel } from '../src/engine/travel.ts';
import { selectDates } from '../src/engine/calendar.ts';
import { inputDelay, pacedInput, retryDelay } from '../src/engine/input-pacing.ts';
import { executePrimitive } from '../src/engine/execute.ts';
import { mapCommandToRpc } from '../scripts/webctl-rpc.mjs';
import { runTool } from '../scripts/mcp-tools.mjs';

let browser;
test.before(async () => { browser = await chromium.launch(browserOptions()); });
test.after(async () => { await browser?.close(); });

async function fixture(t, html, host) {
  const page = await browser.newPage();
  t.after(() => page.context().close());
  if (!host) await page.setContent(html);
  else {
    await page.route('**/*', route => route.fulfill({contentType:'text/html', body:html}));
    await page.goto('https://' + host + '.test/');
  }
  return page;
}

const counters = `<button id=open aria-expanded="false" onclick="panel.hidden=false">인원 수</button>
  <div id=panel hidden>
    <div><div>객실</div><div><button aria-label="빼기 객실"></button><span>1</span><button aria-label="추가하기 객실"></button></div></div>
    <div><div>성인</div><button aria-label="minus"></button><input value="2" readonly><button aria-label="plus" onclick="this.previousElementSibling.value++"></button></div>
    <div><div>어린이<span>만 17세 이하</span></div><div><i class=ic-minus aria-hidden=true>−</i><span>0</span><i class=ic-plus aria-hidden=true onclick="this.previousElementSibling.textContent=1;age.hidden=false">+</i></div></div>
    <select id=age hidden><option>나이 선택</option><option value="9">9세</option><option value="ten">10세</option></select>
  </div>
  <script>window.times=[];document.addEventListener('click',()=>times.push(Date.now()))</script>`;
const family = {kind:'guests', field:{css:'#open'}, rooms:1, adults:3, ages:[10]};

test('guest rows support translated buttons, read-only counts and paired icons, and verify age labels', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 250);
  const page = await fixture(t, counters);
  const result = await fillTravel(page, {steps:[family]});
  assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
  assert.equal(result.actions, 4);
  assert.equal(await page.inputValue('#age'), 'ten');
  const times = await page.evaluate(()=>window.times);
  assert.equal(times.length,3);
  assert.ok(times.slice(1).every((x,i)=>x-times[i]>=240));
  const {field,...current} = family;
  assert.equal((await fillTravel(page, {steps:[current]})).actions, 0);
});

test('a moving guest panel settles before the first increment even without input spacing', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 0);
  const page = await fixture(t, `
    <button id="open" onclick="panel.hidden=false;panel.animate([{opacity:0},{opacity:1}],{duration:400})">Guests</button>
    <div id="panel" hidden>
      <div>Adults</div>
      <button aria-label="minus">-</button><span id="count">1</span>
      <button aria-label="plus" onclick="window.attempts++;if(!panel.getAnimations().length) count.textContent=2">+</button>
    </div><script>window.attempts=0</script>`);
  const result = await fillTravel(page, {steps:[{kind:'guests',field:{css:'#open'},adults:2}]});
  assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
  assert.equal(await page.evaluate(() => window.attempts), 1);
});

test('a count changed while a JS-driven picker slides is rechecked before clicking', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 0);
  const page = await fixture(t, `
    <button id="open" onclick="slide()">Guests</button>
    <div id="panel" hidden>
      <div>Adults</div>
      <button aria-label="minus">-</button><span id="count">1</span>
      <button aria-label="plus" onclick="window.clicked=true; count.textContent=3">+</button>
    </div>
    <script>
      function slide() {
        panel.hidden = false;
        let frame = 0;
        const move = () => {
          panel.style.transform = 'translateX(' + frame + 'px)';
          if (++frame < 25) requestAnimationFrame(move);
          else count.textContent = 2;
        };
        move();
      }
    </script>`);
  const result = await fillTravel(page, {steps:[{kind:'guests',field:{css:'#open'},adults:2}]});
  // On slow runners the count may already be correct at the first observation.
  assert.ok(result.reason === 'counter_changed' || result.outcome === 'APPLIED', JSON.stringify(result));
  assert.equal(await page.evaluate(() => window.clicked), undefined);
  assert.equal(await page.innerText('#count'), '2');
});

test('ambiguous rooms and invalid plans do not mutate the form', async t => {
  const page = await fixture(t, counters);
  const result = await fillTravel(page,{steps:[family,{kind:'guests',children:2,ages:[10]}]});
  assert.equal(result.execution,'not_started');
  await page.evaluate(()=>{panel.hidden=false;panel.append(panel.firstElementChild.cloneNode(true))});
  assert.equal((await fillTravel(page,{steps:[{kind:'guests',rooms:2}]})).reason,'ambiguous_counter');
  assert.deepEqual(await page.evaluate(()=>window.times),[]);
});

const place = {kind:'place', field:{css:'#city'}, query:'Springfield'};
const cities = `<input id=city aria-controls=options aria-expanded=false
  oninput="options.hidden=false;this.setAttribute('aria-expanded','true')">
  <div role=listbox id=options hidden onclick="city.value=event.target.innerText;this.hidden=true;city.setAttribute('aria-expanded','false')">
    <div role=option>Springfield, Illinois</div>
    <div role=option>Springfield, Missouri</div>
  </div>`;

test('no first-match city selection, exact region disambiguates', async t => {
  const page = await fixture(t, cities);
  const result = await fillTravel(page, {steps:[place]});
  assert.equal(result.reason, 'ambiguous_place', JSON.stringify(result));
  assert.equal(result.details.length, 2);
  assert.equal(await page.inputValue('#city'),'Springfield');
  const picked = await fillTravel(page, {steps:[{...place,region:'Illinois'}]});
  assert.equal(picked.outcome,'APPLIED', JSON.stringify(picked));
  assert.equal(picked.actions, 1, 'disambiguation should only click, not type the same query again');
  assert.equal(await page.inputValue('#city'),'Springfield, Illinois');
});

test('a multi-part query matches split address lines without choosing the first similar city', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 0);
  const page = await fixture(t, '<input id=city aria-controls=options aria-expanded=false ' +
    'oninput="options.hidden=false; this.setAttribute(\'aria-expanded\',\'true\')">' +
    '<ul id=options role=listbox hidden onclick="city.value=event.target.dataset.label; this.hidden=true; city.setAttribute(\'aria-expanded\',\'false\')">' +
    '<li role=option data-label="wrong">Portland<br>Maine, United States</li>' +
    '<li role=option data-label="wrong">South Portland<br>Oregon, United States</li>' +
    '<li role=option data-label="Portland, Oregon, United States">Portland<br>Oregon, United States</li></ul>');
  const query = 'Portland, Oregon, United States';
  const result = await fillTravel(page,{steps:[{...place,query}]});
  assert.equal(result.outcome,'APPLIED',JSON.stringify(result));
  assert.equal(await page.inputValue('#city'),query);
  assert.equal(result.actions,3);
});

test('travel steps use exact airport code, cabin, dates, and rental times without submitting', async t => {
  const page = await fixture(t, `<form onsubmit="window.submitted=true;return false">
    <input id=city aria-controls=list oninput="document.getElementById(\'list\').hidden=false">
    <ul id=list hidden onclick="city.value=event.target.innerText;this.hidden=true">
      <li role=option>Osaka (KIX)</li><li role=option>Osaka (ITM)</li>
    </ul><select id=cabin><option>Business</option><option>Economy</option></select>
    <input id=start type=date><input id=pickup type=time step=1800><button>Search</button></form>`);
  const steps = [{...place,query:'KIX',name:'Osaka',code:'KIX'},
    {kind:'choice',field:{css:'#cabin'},label:'Economy'},
    {kind:'dates',input:{start:'2030-01-06',startField:{css:'#start'}}},
    {kind:'time',field:{css:'#pickup'},value:'11:30'}];
  const result=await fillTravel(page,{steps});
  assert.equal(result.outcome,'APPLIED',JSON.stringify(result));
  assert.equal(result.results.length,4);
  assert.equal(await page.inputValue('#city'),'Osaka (KIX)');
  assert.equal(await page.evaluate(()=>window.submitted),undefined);
  const invalid=await fillTravel(page,{steps:[{...steps[3],value:'11:12'}]});
  assert.equal(invalid.reason,'time_unavailable');
});

test('a challenge stops the next date even with no artificial delay', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 0);
  const page = await fixture(t, '<input id=a type=date onchange="document.querySelector(\'p\').textContent=\'로봇이 아닌지 인증이 필요합니다.\'"><input id=b type=date><p></p>');
  const result=await selectDates(page,{start:'2030-03-01',end:'2030-03-02',startField:{css:'#a'},endField:{css:'#b'}});
  assert.equal(result.reason,'verification_required',JSON.stringify(result));
  assert.equal(result.execution,'partial');
  assert.equal(await page.inputValue('#b'),'');
});

test('two independent contexts on one host share FIFO pacing with no read lock', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 250);
  const a = await fixture(t,'<button>A</button>','queue');
  const b = await fixture(t,'<button>B</button>','queue');
  const log=[];
  const tasks = [a,b,a].map((page,i)=>pacedInput(page,async()=>log.push([i,Date.now()])));
  assert.equal(await b.innerText('button'),'B');
  await Promise.all(tasks);
  assert.deepEqual(log.map(([i])=>i),[0,1,2]);
  assert.ok(log[1][1]-log[0][1]>=240 && log[2][1]-log[1][1]>=240);
});

test('429 respects Retry-After across contexts, other hosts remain independent', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 0);
  const a=await fixture(t,'<button>A</button>','limited');
  const b=await fixture(t,'<button onclick="window.clicked=true">B</button>','limited');
  const c=await fixture(t,'<button>C</button>','independent');
  await a.route('**/rate', route=>route.fulfill({status:429,headers:{'Retry-After':'120'},body:''}));
  await pacedInput(a,()=>a.evaluate(()=>fetch('/rate').then(r=>r.status)));
  const r=await executePrimitive(b,'click',{locator:{css:'button'}});
  assert.equal(r.reason,'rate_limited',JSON.stringify(r));
  assert.ok(r.retryAfterMs>100000);
  assert.equal(await b.evaluate(()=>window.clicked),undefined);
  assert.equal(await pacedInput(c,async()=>42),42);
  assert.equal(retryDelay('Thu, 01 Jan 1970 00:02:00 GMT',0),120000);
  assert.equal(retryDelay('garbage'),60000);
});

test('CLI and MCP route an identical travel plan into a named frame', async () => {
  const input={steps:[family]};
  const cli=mapCommandToRpc(['fill-travel'],{session:'s',input:JSON.stringify(input),frame:'widget'},new Set());
  assert.deepEqual(cli,{method:'page.fillTravel',params:{sessionId:'s',frame:'widget',input}});
  let seen;
  await runTool('fill_travel',{sessionId:'s',frame:'widget',...input},async (method,params)=>{seen={method,params};return {ok:true}});
  assert.deepEqual(seen,cli);
});
