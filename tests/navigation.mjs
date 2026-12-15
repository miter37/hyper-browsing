import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { browserOptions } from './browser-options.mjs';
import { SessionStore } from '../src/browserd/session-store.ts';
import { navigate } from '../src/engine/navigate.ts';
import { navigationPreview } from '../src/runtime/navigation-preview.ts';
import { runTool } from '../scripts/mcp-tools.mjs';
import { BrowserDaemon } from '../src/browserd/server.ts';
import { watchLoadPopups } from '../src/browserd/popup-watch.ts';
import { detectBlock } from '../src/engine/page-state.ts';

const article = '<p>' + 'A fully rendered paragraph on a local page. '.repeat(8) + '</p>';
const table = '<table>' + '<tr><td>Visible result for the current query</td></tr>'.repeat(12) + '</table>';

test('stopping a popup watch cancels a pending timer but joins an active dismissal',async t=>{
  const idle=watchLoadPopups(async()=>assert.fail('poll after stop'),60000,30000);
  const guard=new Promise((_,reject)=>{
    const timer=setTimeout(()=>reject(Error('waiting for the polling interval')),1000);
    t.after(()=>clearTimeout(timer));
  });
  await Promise.race([idle.stop(),guard]);
  let release,start;
  const started=new Promise(resolve=>{start=resolve});
  const action=new Promise(resolve=>{release=resolve});
  const busy=watchLoadPopups(async()=>{start();return action},5000,1);
  await started;
  let stopped=false;
  const stopping=busy.stop().then(()=>{stopped=true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(stopped,false);
  release(['dismissed']);
  await stopping;
  await busy.stop();
  assert.deepEqual(busy.log,['dismissed']);
});

test('adaptive reading in Chrome', async t => {
  const browser = await chromium.launch(browserOptions());
  t.after(() => browser.close());

  async function open(t, body, status = 200) {
    const context = await browser.newContext();
    t.after(() => context.close());
    await context.route('**/*', route => {
      if (route.request().url().endsWith('/pending')) return; // unrelated long poll
      return route.fulfill({ status, contentType: 'text/html; charset=utf-8', body: '<!doctype html><body>' + body });
    });
    const store = new SessionStore(context);
    const result = await store.open('https://example.test/');
    assert.equal(result.navigationError, undefined);
    assert.equal(result.status, status);
    return { result, page: store.get(result.id) };
  }

  await t.test('a readable table is available while a background request is pending', async t => {
    const { result, page } = await open(t, table + '<script>fetch("/pending")</script>');
    assert.equal(result.network, 'unchecked');
    assert.equal(await page.locator('td').count(), 12);
  });

  await t.test('a visible manual verification halts the read without waiting for automatic progress', async t=>{
    const start=Date.now();
    const {page,result}=await open(t,'<title>Just a moment...</title><label><input type=checkbox>Verify you are human</label>',403);
    assert.equal(result.interstitial,'still');
    assert.equal(await page.isChecked('input'),false);
    assert.ok(Date.now()-start<12000);
    assert.equal(await navigationPreview(page,result),undefined);
  });

  await t.test('an exact section link can follow a large site navigation menu',async t=>{
    const {page,result}=await open(t,'<nav>'+'<a href="/other">Other</a>'.repeat(180)+'</nav><main>'+
      '<a href="#winter" hidden>Dates</a><a href="#spring">Dates</a>'+
      '<a href="#spring">Dates</a><h2 id="spring">Spring</h2>'+article+'</main>');
    const preview=await navigationPreview(page,result,['Dates']);
    assert.equal(preview.links[0].href,result.url+'#spring');
    assert.equal(preview.links.filter(link=>link.title==='Dates').length,1);
  });

  await t.test('hidden loading indicators do not delay an article', async t => {
    const { result } = await open(t, '<main><div hidden aria-busy="true">Loading</div>' + article + '</main>');
    assert.equal(result.network, 'unchecked');
  });

  await t.test('a busy result with plenty of old text must finish rendering', async t => {
    const { result, page } = await open(t, '<main aria-busy="true">' + table + '</main>' +
      '<script>setTimeout(() => document.querySelector("main").outerHTML = "<main>Final result</main>", 120)</script>');
    assert.equal(result.network, 'settled');
    assert.equal(await page.locator('main').innerText(), 'Final result');
  });

  await t.test('surrounding navigation is not the content of an empty app', async t => {
    const { result, page } = await open(t, '<nav>' + article + '</nav><main></main>' +
      '<script>setTimeout(() => document.querySelector("main").textContent = "Rendered", 120)</script>');
    assert.equal(result.network, 'settled');
    assert.equal(await page.locator('main').innerText(), 'Rendered');
  });

  await t.test('a short nested teaser is not counted twice while the body loads', async t => {
    const teaser = '<ul><li><p>' + 'An introductory sentence. '.repeat(5) + '</p></li></ul>';
    const { result } = await open(t, teaser);
    assert.equal(result.network, 'settled');
  });

  await t.test('HTTP errors never take the early return', async t => {
    const { result } = await open(t, article, 403);
    assert.equal(result.network, 'settled');
  });

  await t.test('a verification route and a checkbox prompt together require a pause', async t => {
    const {page} = await open(t, '<main>계속하려면 상자를 선택하세요.</main>');
    assert.equal(await detectBlock(page), undefined);
    await page.evaluate(() => history.replaceState(null,'','/checkpoint/continue'));
    assert.equal((await detectBlock(page))?.kind,'bot-challenge');
    await page.setContent('<p>Select the box to continue</p>');
    assert.equal((await detectBlock(page))?.kind,'bot-challenge');
    await page.setContent('<p>Ordinary help article</p>');
    assert.equal(await detectBlock(page),undefined);
  });

  await t.test('MCP requests a first read in the navigation RPC and permits an opt-out', async () => {
    const calls = [];
    const rpc = async (method,params) => {calls.push([method,params]); return {ok:true};};
    const url = 'https://example.test/';
    await runTool('session_open',{url},rpc);
    await runTool('navigate',{sessionId:'s',url},rpc);
    await runTool('navigate',{sessionId:'s',url,preview:false},rpc);
    assert.deepEqual(calls,[
      ['session.open',{url,preview:true}],
      ['page.goto',{sessionId:'s',url,preview:true}],
      ['page.goto',{sessionId:'s',url,preview:false}],
    ]);
  });

  await t.test('preview marks only uncut visible text in the selected region', async t => {
    const {result,page} = await open(t,'<header>Other</header><main><h1>News</h1>'+article+'</main>');
    const preview = await navigationPreview(page,result);
    assert.equal(preview.fullVisibleText,'main');
    assert.equal(preview.partial,true);
    assert.doesNotMatch(preview.text,/Other/);
    await page.setContent(article);
    assert.equal((await navigationPreview(page,result)).fullVisibleText,'body');
    for (const html of [
      '<p>Earlier content</p><h1>News</h1>'+article,
      article.repeat(10),
      '<details><summary>Hours</summary>Open late</details>'+article,
    ]) {
      await page.setContent('<main>'+html+'</main>');
      const cut = await navigationPreview(page,result);
      assert.ok(cut.text);
      assert.equal(cut.fullVisibleText,undefined);
    }
  });

  await t.test('first read covers a search field and linked headings without reading field values', async t => {
    const {result,page} = await open(t, '<header><input type=search placeholder="Find a course" value="secret"></header>' +
      '<main><h1>Weekend courses</h1><h2><a href="/wood">Woodwork</a></h2>' +
      '<a href="/paper"><h2>Bookbinding</h2></a><h2 hidden><a href="/hidden">Private</a></h2>' +
      '<h2><a href="javascript:void(0)">More</a></h2>' + article + '</main>');
    const preview = await navigationPreview(page,result);
    assert.equal(preview?.partial,true);
    assert.deepEqual(preview.fields,[{role:'searchbox',label:'Find a course',locator:{placeholder:'Find a course',exact:true}}]);
    assert.deepEqual(preview.links,[
      {title:'Woodwork',href:'https://example.test/wood'},
      {title:'Bookbinding',href:'https://example.test/paper'},
    ]);
    assert.doesNotMatch(JSON.stringify(preview),/secret|Private/);
    assert.match(preview.text,/Weekend courses/);
  });

  await t.test('overlay links need a unique visible label in the same card', async t => {
    const {result,page} = await open(t,'<main><style>a{display:block;height:10px}</style>'+
      '<article><h2>First trip</h2><a aria-label="First trip" href="/one"></a></article>'+
      '<article><h2 id="trip">Next trip</h2><a aria-labelledby="trip" href="/two"></a></article>'+
      '<article><h2>Holiday</h2><a aria-label="Holiday" href="/a"></a><a aria-label="Holiday" href="/b"></a></article>'+
      '<article><h2>Private</h2><a aria-label="Private" style="display:none" href="/c"></a></article>'+
      '<article><h2>Other</h2><article><a aria-label="Other" href="/d"></a></article></article>'+
      article+'</main>');
    const preview=await navigationPreview(page,result);
    assert.deepEqual(preview.links.map(l=>l.href),['https://example.test/one','https://example.test/two']);
  });

  await t.test('a verification prompt needs page evidence even without a checkbox', async t => {
    const {page} = await open(t, '<main>계속하려면 인간임을 확인해 주세요.</main>');
    assert.equal(await detectBlock(page), undefined);
    for (const url of ['/human-verification','/verify_human']) {
      await page.evaluate(u=>history.replaceState(null,'',u),url);
      assert.equal((await detectBlock(page))?.kind,'bot-challenge');
    }
    await page.setContent('<p>About this service</p>');
    assert.equal(await detectBlock(page),undefined);
  });

  await t.test('non-heading records retain their destinations without hidden or private links', async t => {
    const {page,result} = await open(t,'<nav><a href="/menu">Menu</a></nav><main><table>' +
      '<tr><td><a href="/a">Spring concert</a></td></tr>' +
      '<tr><td><a href="/a/details">Today</a><a href="/a/details">26 seats</a></td></tr>' +
      '<tr><td><a href="/b">Winter concert</a></td></tr>' +
      '<tr><td><a href="/b/details">Tomorrow</a><a href="/b/details">15 seats</a></td></tr></table>' +
      '<a href="https://x:y@example.test/">Bad</a><a hidden href="/secret">Secret</a>' +
      '<a href="/?token=secret">Private</a><a href="/d1">Download</a><a href="/d2">Download</a>'+
      '<a href="javascript:void(0)">No</a><a href="/'+'z'.repeat(300)+'">Too long</a>'+article+'</main>');
    const {links} = await navigationPreview(page,result);
    assert.deepEqual(links.map(link=>link.href),['a','a/details','b','b/details'].map(p=>result.url+p));
    assert.match(links[1].title,/26 seats/);
    assert.match(links[3].title,/15 seats/);
    const focused=await navigationPreview(page,result,['Menu','Private']);
    assert.deepEqual(focused.links.slice(4),[{title:'Menu',href:result.url+'menu'}]);
  });

  await t.test('focused arrival reads visible passages beyond the first excerpt in one call', async t => {
    const {page,result} = await open(t,'<main><h1>Summer classes</h1>'+ article.repeat(16) +
      '<p>Public transport: line 27</p><p hidden>Hidden station</p>' + article.repeat(3) +
      '<p>준비물: 물통</p></main>');
    const focus=['TRANSPORT','line 27','준비물','station'];
    assert.equal((await navigationPreview(page,result)).matches,undefined);
    let calls=0;
    const daemon=new BrowserDaemon({});
    daemon.sessions={has:id=>id===result.id,get:()=>page,availableSlots:()=>1};
    daemon.afterLoadPopups=async()=>{};
    daemon.dispatch=async()=>{calls++;return {...result};};
    const reply=await runTool('session_open',{url:result.url,focus},(m,p)=>daemon.runCommand(m,p));
    assert.equal(calls,1);
    assert.doesNotMatch(reply.preview.text,/transport/);
    assert.equal(reply.preview.matches.length,2);
    assert.match(reply.preview.matches[0],/line 27/);
    assert.match(reply.preview.matches[1],/물통/);
    assert.doesNotMatch(JSON.stringify(reply.preview),/Hidden station/);
    await page.setContent('<input type=password><main>Public transport</main>');
    assert.equal(await navigationPreview(page,result,focus),undefined);
  });

  await t.test('link-rich previews use less lead text while keeping requested evidence', async t => {
    const records=Array.from({length:12},(_,i)=>'<li><a href="/show/'+i+'/'+ 'a'.repeat(78)+'">Show '+i+'</a></li>').join('');
    const details='<p>Ticket information and group reservations</p>';
    const {page,result}=await open(t,'<main><ul>'+records+'</ul>'+details.repeat(49)+'<p>Last season: 44</p>'+details.repeat(40)+'</main>');
    const plain=await navigationPreview(page,result);
    assert.equal(plain.links.length,12);
    assert.ok(plain.text.length<2200);
    const focused=await navigationPreview(page,result,['Last season']);
    assert.match(JSON.stringify(focused),/Last season: 44/);
  });

  await t.test('a later differently formatted label can carry a qualifying value', async t => {
    const {page,result}=await open(t,'<main><p>Minimum stay 2 days</p>'+article.repeat(17)+
      '<p>Minimum stay 4 days on holidays</p>'+article.repeat(8)+'</main>');
    const preview=await navigationPreview(page,result,['Minimum-stay']);
    assert.match(preview.text,/2 days/);
    assert.match(preview.matches.join(' '),/4 days on holidays/);
  });

  await t.test('navigation after input returns independent result rows with no second action', async t => {
    const {result,page} = await open(t, '<main><ul><li><h2><a href="/route-a">East</a></h2>12 minutes</li>' +
      '<li><h2><a href="/route-b">West</a></h2>28 minutes</li></ul>' + article + '</main>');
    const daemon = new BrowserDaemon({});
    daemon.sessions = {has:id => id === result.id, get:()=>page};
    daemon.afterLoadPopups = async () => {};
    let calls = 0;
    const rpc = (method, params) => daemon.runCommand(method, params);
    for (const [name,input] of [['fill',{value:'routes',submit:true}],['click',{}],['press',{key:'Enter'}]]) {
      const target = {sessionId:result.id,ref:'e1',...input};
      const before = calls;
      daemon.dispatch = async () => {
        calls++;
        return {ok:true, execution:'completed',effect:{urlChanged:true,url:result.url,pageState:{state:'ready'}}};
      };
      const r = await runTool(name,target,rpc);
      assert.equal(calls,before+1);
      assert.deepEqual(r.preview.links.map(x=>x.context),['12 minutes','28 minutes']);
      assert.equal((await runTool(name,{...target,preview:false},rpc)).preview,undefined);
      daemon.dispatch = async () => ({ok:true,execution:'completed',effect:{urlChanged:false,url:result.url}});
      assert.equal((await runTool(name,target,rpc)).preview,undefined);
    }
  });

  await t.test('detail read starts at the heading and preserves related lines within the budget', async t => {
    const {result,page}=await open(t, '<nav>'+article.repeat(15)+'</nav><h1>공연 안내</h1>' +
      '<p>일반석<br>21,000원</p><p>할인석<br>12,000원</p>'+article.repeat(16));
    const preview=await navigationPreview(page,result);
    assert.match(preview.text,/^공연 안내[\s\S]*일반석\s+21,000원/);
    assert.ok(preview.text.length <= 2800);
    assert.equal(await navigationPreview(page,{...result,url:'https://example.test/different'}),undefined);
    for(const extra of [{status:403},{blocked:true},{pageState:{state:'loading'}},{navigationError:'timeout'}]){
      assert.equal(await navigationPreview(page,{...result,...extra}),undefined);
    }
    await page.setContent('<main><input type=password><h1>Private profile</h1></main>');
    assert.equal(await navigationPreview(page,result),undefined);
  });

  await t.test('following a fragment reads that section instead of repeating the contents page', async t => {
    const {page,result}=await open(t,'<nav><a href="/topics">Topics</a></nav><main><h1>Festival</h1>'+
      '<a href="#transport">Directions</a>'+article.repeat(20)+
      '<section><header><h2 id="transport">Directions</h2></header><p hidden>private</p><p>Bus 42</p></section></main>');
    await page.evaluate(()=>{location.hash='transport';});
    const preview=await navigationPreview(page,{...result,url:page.url()},['Festival topics']);
    assert.match(preview.text,/^Directions\s+Bus 42/);
    assert.doesNotMatch(preview.text,/Festival|private/);
    assert.ok(preview.links.some(link=>link.href===result.url+'topics'));
  });

  await t.test('saved steps still wait and an explicit wait stays bounded', async t => {
    const { page } = await open(t, article + '<script>fetch("/pending")</script>');
    const saved = await navigate(page, 'https://example.test/next');
    assert.equal(saved.network, 'busy');
    const explicit = await navigate(page, 'https://example.test/final', { allowEarlyRead: true, settleMs: 100 });
    assert.equal(explicit.network, 'busy');
  });
});
