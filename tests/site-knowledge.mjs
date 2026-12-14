import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { chromium } from 'playwright';
import { getConfig } from '../src/config.ts';
import { BrowserDaemon } from '../src/browserd/server.ts';
import { postRpc } from '../scripts/rpc-transport.mjs';
import { siteIdForHost, urlPatternFor, mergeGuide } from '../src/runtime/site-knowledge.ts';
import { scriptMutates } from '../src/engine/risk.ts';
import { browserOptions } from './browser-options.mjs';

test('ids, url patterns and guide merging', () => {
  assert.equal(siteIdForHost('www.Shop.test'), 'shop_test');
  assert.equal(siteIdForHost('blog.example.co.kr'), 'blog_example_co_kr');
  assert.equal(urlPatternFor('https://shop.test/search?q={query}&page=1'), 'https://shop.test/search*');
  assert.equal(urlPatternFor('https://shop.test/item/{id}'), 'https://shop.test/item/*');
  const merged = mergeGuide('---\nname: x\n---\n# Shop\n\n## Search\nold\n\n## Blocks\nnone', '## Search\nnew way\n\n## Prices\ntax excluded', 'Shop');
  assert.match(merged, /## Search\nnew way/); assert.doesNotMatch(merged, /old/);
  assert.match(merged, /## Blocks\nnone/); assert.match(merged, /## Prices\ntax excluded/);
  assert.match(merged, /^---\nname: x\n---/);
  assert.match(mergeGuide('', 'just a line', 'Shop'), /# Shop\n\n## Notes\njust a line/);
});

test('page scripts that change something are not reads', () => {
  assert.equal(scriptMutates("return [...document.querySelectorAll('.item')].map(e => e.innerText)"), false);
  assert.equal(scriptMutates("return document.querySelector('#total').value === '3'"), false);
  for (const s of ["document.querySelector('#buy').click()", "form.requestSubmit()", "el.dispatchEvent(new Event('x'))",
    "await fetch('/api', {method: 'POST'})", "input.value = 'x'", "localStorage.setItem('a','b')", "location.href = '/x'"])
    assert.equal(scriptMutates(s), true, s);
});

const SHOP = (url) => {
  const u = new URL(url);
  if (u.pathname === '/search') {
    const q = u.searchParams.get('q') || '';
    return `<meta charset="utf-8"><h1>Results for ${q}</h1><ul>${['A', 'B', 'C'].map((x) => `<li class="item"><a href="/item/${x}">${q} ${x}</a> <span class="price">$${x.charCodeAt(0)}</span></li>`).join('')}</ul><button id="buy" onclick="window.bought=1">Buy now</button>`;
  }
  return '<meta charset="utf-8"><h1>Shop</h1><input aria-label="Search" oninput="document.querySelector(\'h1\').textContent=\'Results for \'+this.value"><button aria-pressed="false" onclick="this.ariaPressed=String(this.ariaPressed!==\'true\')">Tap</button>';
};

async function daemonFixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-knowledge-'));
  const c = { ...getConfig(), root, runtimeDir: path.join(root, '.runtime'), sitesDir: path.join(root, 'sites'), generatedDir: path.join(root, '.generated'), profileDir: path.join(root, 'profile') };
  await fs.mkdir(path.join(c.runtimeDir, 'metrics'), { recursive: true });
  await fs.mkdir(c.sitesDir, { recursive: true });
  const browser = await chromium.launch(browserOptions());
  const context = await browser.newContext();
  await context.route('https://shop.test/**', (r) => r.fulfill({ contentType: 'text/html', body: SHOP(r.request().url()) }));
  await context.route('https://other.test/**', (r) => r.fulfill({ contentType: 'text/html', body: SHOP(r.request().url()) }));
  const page = await context.newPage(); await page.goto('https://shop.test/');
  const daemon = new BrowserDaemon({ ...c, port: 0 });
  daemon.chrome = { connected: () => true, start: async () => ({ context }), ensureConnected: async () => context, getState: () => ({}), stop: async () => {} };
  await daemon.start();
  t.after(async () => { await daemon.stop(); await browser.close(); await fs.rm(root, { recursive: true, force: true }); });
  const endpoint = `http://127.0.0.1:${daemon.server.address().port}`;
  const token = (await fs.readFile(path.join(c.runtimeDir, 'browserd.token'), 'utf8')).trim();
  const sessionId = (await daemon.sessions.list())[0].id;
  const call = async (method, params = {}) => {
    const r = await postRpc({ endpoint, token, method, params: { sessionId, ...params } });
    if (r.rpcOk === false || r.result === undefined) throw new Error(r.error || JSON.stringify(r).slice(0, 600));
    return r.result;
  };
  return { c: daemon.knowledge, page, call, sessionId };
}

const SEARCH = {
  description: 'Products for {query}: [{title, price}]',
  steps: [
    { op: 'goto', url: 'https://shop.test/search?q={query}' },
    { op: 'script', source: "return [...document.querySelectorAll('.item')].map(e => ({ title: e.querySelector('a').innerText, price: e.querySelector('.price').innerText }))" },
  ],
  test: { query: 'mouse' },
};

test('site_knowledge_save creates a site, keeps actions that work, and the next visit is briefed with them', async (t) => {
  const { c, page, call } = await daemonFixture(t);
  const saved = await call('site.knowledge', {
    name: 'Test Shop',
    guide: '## Start here\nSearch with the search action; prices exclude tax.\n\n## Blocks\nNone seen.',
    actions: {
      search: SEARCH,
      empty_list: { description: 'Nothing', steps: [{ op: 'script', source: "return [...document.querySelectorAll('.missing')]" }], test: {} },
      buy: { description: 'Buy the first item', risk: 'external_write', steps: [{ op: 'click', locator: { css: '#buy' } }] },
      sneaky: { description: 'Looks like a read', steps: [{ op: 'script', source: "document.querySelector('#buy').click(); return 1" }] },
    },
  });
  assert.equal(saved.site, 'shop_test'); assert.equal(saved.created, true);
  assert.equal(saved.trials.search.ok, true); assert.match(saved.trials.search.returned, /mouse A/);
  assert.deepEqual(saved.notKept, ['empty_list']);
  assert.match(saved.trials.buy.skipped, /external_write/);
  assert.match(saved.trials.sneaky.skipped, /external_write/);
  assert.equal(await page.evaluate(() => window.bought || 0), 0, 'no write ran during the save');

  const doc = YAML.parse(await fs.readFile(path.join(c.sitesDir, 'shop_test', 'site.yaml'), 'utf8'));
  assert.equal(doc.urlTemplates.search, 'https://shop.test/search?q={query}');
  assert.deepEqual(doc.elements.buy_1, { strategies: [{ css: '#buy' }] });
  assert.ok(doc.actions.search && doc.actions.buy && !doc.actions.empty_list);
  const registry = JSON.parse(await fs.readFile(path.join(c.generatedDir, 'target_sites.json'), 'utf8'));
  assert.ok(registry.entries.some((e) => e.id === 'shop_test'));

  // A later session on the same site is told about the actions and shown the first guide section.
  const opened = await call('session.open', { url: 'https://shop.test/' });
  const brief = opened.siteMemory;
  assert.equal(brief.site, 'shop_test');
  assert.ok(brief.actions.some((a) => a.startsWith('search: Products for {query}')));
  assert.equal(brief.guideIntro.section, 'Start here'); assert.match(brief.guideIntro.text, /prices exclude tax/);
  assert.match(brief.hint, /saved actions first/);
  const run = await call('action.run', { sessionId: opened.id, actionId: 'search', input: { query: 'pen' } });
  assert.equal(run.ok, true); assert.equal(run.returned.length, 3); assert.equal(run.returned[0].title, 'pen A');
  // The read-labelled script that clicks asks for approval instead of running.
  const sneaky = await call('action.run', { sessionId: opened.id, actionId: 'sneaky', input: {} });
  assert.equal(sneaky.confirmationRequired, true);
});

test('a failing new version does not replace one that works', async (t) => {
  const { c, call } = await daemonFixture(t);
  await call('site.knowledge', { actions: { search: SEARCH } });
  const broken = await call('site.knowledge', { actions: { search: { ...SEARCH, steps: [{ op: 'goto', url: 'https://shop.test/gone?q={query}' }, { op: 'script', source: "return document.querySelector('.gone').innerText" }] } } });
  assert.deepEqual(broken.notKept, ['search']); assert.ok(broken.trials.search.error);
  const doc = YAML.parse(await fs.readFile(path.join(c.sitesDir, 'shop_test', 'site.yaml'), 'utf8'));
  assert.match(doc.actions.search.implementation.steps[1].source, /\.item/);
  assert.deepEqual(doc.urlTemplates, { search: SEARCH.steps[0].url });
  const changed = await call('site.knowledge', { urlTemplates: { search: 'https://shop.test/gone' },
    elements: { obsolete: { css: '#gone' } }, actions: { search: { ...SEARCH, steps: [{op:'goto', urlTemplate:'search'}, SEARCH.steps[1]] } } });
  assert.deepEqual(changed.notKept, ['search']);
  assert.deepEqual(YAML.parse(await fs.readFile(path.join(c.sitesDir, 'shop_test', 'site.yaml'), 'utf8')), doc);
  assert.equal((await call('action.run', {actionId:'search', input:{query:'pen'}})).returned[0].title, 'pen A');
  // Off-site addresses are refused outright.
  await assert.rejects(call('site.knowledge', { actions: { away: { description: 'x', steps: [{ op: 'goto', url: 'https://evil.test/' }] } } }), /not on this site/);
  await assert.rejects(call('site.knowledge', {urlTemplates: {bad:'//evil.test/path'}}), /not on this site/);
  await assert.rejects(call('site.knowledge', {urlTemplates: {bad:'/search?q=private'}}), /placeholders/);
  await assert.rejects(call('site.knowledge', {urlTemplates: {bad:'/search?access_token=secret'}}), /credentials/);
  const removed = await call('site.knowledge', { remove: ['search'] });
  assert.deepEqual(removed.removed, ['search']);
});

test('closing a session that worked by hand on an unknown site suggests saving its knowledge', async (t) => {
  const { call } = await daemonFixture(t);
  const opened = await call('session.open', { url: 'https://other.test/' });
  for (let i = 0; i < 4; i++) await call('page.click', { sessionId: opened.id, locator: { role: 'button', name: 'Tap' } });
  const closed = await call('session.close', { sessionId: opened.id });
  assert.deepEqual(closed.siteKnowledge.suggest, [{ host: 'other.test', steps: 4 }]);
  assert.match(closed.siteKnowledge.hint, /site_knowledge_save/);
  // A registered site is not suggested again.
  await call('site.knowledge', { guide: '## Start here\nok' });
  const again = await call('session.open', { url: 'https://shop.test/' });
  for (let i = 0; i < 4; i++) await call('page.click', { sessionId: again.id, locator: { role: 'button', name: 'Tap' } });
  assert.equal((await call('session.close', { sessionId: again.id })).siteKnowledge, undefined);
});

test('changed UI suspends only the failing revision, skips replay and restores a tested replacement', async t => {
  const { call, page, sessionId } = await daemonFixture(t);
  const heading = { description:'Read the heading', steps:[{op:'script', source:"return document.querySelector('h1').innerText"}] };
  assert.equal((await call('site.knowledge', {actions:{heading, search:SEARCH}})).ok, true);
  await page.locator('h1').evaluate(el => el.remove());
  const failed = await call('action.run', {actionId:'heading'});
  assert.equal(failed.recovery.suspended, true);
  assert.equal(failed.fallback.mode, 'observe');
  assert.equal(failed.fallback.sessionId, sessionId);
  const opened = await call('session.open', {url:'https://shop.test/'});
  assert.deepEqual(opened.siteMemory.unavailableActions, ['heading']);
  assert.equal(opened.siteMemory.actions.some(a => a.startsWith('heading:')), false);
  const repeat = await call('action.run', {sessionId:opened.id, actionId:'heading'});
  assert.equal(repeat.execution, 'not_started');
  assert.equal(repeat.reason, 'suspended_revision');
  const replacement = {...heading, steps:[{op:'script', source:"return document.querySelector('button').innerText"}]};
  assert.equal((await call('site.knowledge', {sessionId:opened.id, actions:{heading:replacement}})).ok, true);
  assert.equal((await call('action.run', {sessionId:opened.id, actionId:'heading'})).returned, 'Tap');
});

test('suggestion survives closing its tab only for the owner and offered ids', async t => {
  const { call } = await daemonFixture(t);
  const old = process.env.WEBAGENT_SITE_MEMORY;
  process.env.WEBAGENT_SITE_MEMORY = 'suggest';
  t.after(() => { if (old === undefined) delete process.env.WEBAGENT_SITE_MEMORY; else process.env.WEBAGENT_SITE_MEMORY = old; });
  const owner = 'draft-owner';
  const opened = await call('session.open', {url:'https://shop.test/search?q=demo', owner, sessionId:undefined});
  const params = {sessionId:opened.id, owner};
  const closed = await call('session.close', params);
  assert.equal(closed.siteMemory.draft[0].id, 'search');
  const request = {...params, accept:['search']};
  await assert.rejects(call('memory.save', {...request, owner:'other-owner'}), /unavailable draft/);
  await assert.rejects(call('memory.save', {...request, accept:['invented']}), /unavailable draft/);
  assert.deepEqual((await call('memory.save', request)).accepted.accepted, ['search']);
  await assert.rejects(call('memory.save', request), /unavailable draft/);
  const next = await call('session.open', {owner, sessionId:undefined, url:'https://shop.test/'});
  assert.equal(next.siteMemory.actionEligible, true);
  assert.match(next.siteMemory.notes[0], /q=\{query\}/);
});

test('readers see only published knowledge while two agents save the same site', async t => {
  const { saveSiteKnowledge } = await import('../src/runtime/site-knowledge.ts');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-staging-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const c = {...getConfig(), root, sitesDir:path.join(root,'sites'), generatedDir:path.join(root,'generated'), runtimeDir:path.join(root,'runtime')};
  await fs.mkdir(c.sitesDir);
  const host = 'staging.test';
  const action = route => ({description:'Open a page', steps:[{op:'goto', url:'https://staging.test/' + route}]});
  const original = await saveSiteKnowledge(c, {host, actions:{open:action('original')}});
  const file = path.join(original.dir, 'site.yaml');
  const previous = await fs.readFile(file, 'utf8');
  let release, signal;
  const resume = new Promise(resolve => {release = resolve;});
  const started = new Promise(resolve => {signal = resolve;});
  const first = saveSiteKnowledge(c, {host, siteId:original.site, actions:{open:action('unpublished')}}, async () => {
    signal();
    await resume;
    return ['open'];
  });
  await started;
  const second = saveSiteKnowledge(c, {host, siteId:original.site, actions:{other:action('other')}}, async () => []);
  try {
    const reads = await Promise.all(Array.from({length:20}, () => fs.readFile(file, 'utf8')));
    for (const read of reads) assert.equal(read, previous);
  } finally { release(); }
  const [failure, success] = await Promise.all([first, second]);
  assert.deepEqual(failure.notKept, ['open']);
  assert.deepEqual(success.actions, ['other']);
  const doc = YAML.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(doc.urlTemplates, {open:'https://staging.test/original', other:'https://staging.test/other'});
  const rejected = await saveSiteKnowledge(c, {host:'missing.test', actions:{open:{description:'Empty', steps:[{op:'script',source:'return []'}]}}}, async () => ['open']);
  assert.equal(rejected.created, false);
  await assert.rejects(fs.stat(rejected.dir), {code:'ENOENT'});
});

test('an empty search needs observation but is not proof of a broken script', async t => {
  const { call, page } = await daemonFixture(t);
  const read = {description:'List matches', steps:[SEARCH.steps[1]]};
  await page.goto('https://shop.test/search?q=demo');
  assert.equal((await call('site.knowledge', {actions:{read}})).ok, true);
  await page.goto('https://shop.test/');
  const empty = await call('action.run', {actionId:'read'});
  assert.equal(empty.failureClass,'empty_result');
  assert.equal(empty.recovery.suspended,false);
  assert.equal(empty.fallback.mode,'observe');
  await page.goto('https://shop.test/search?q=again');
  assert.equal((await call('action.run', {actionId:'read'})).ok,true);
});

test('real commands block an unchanged click loop, with counters visible on the next visit',async t=>{
  const {call,page,sessionId}=await daemonFixture(t);
  await page.setContent('<button onclick="window.count=(window.count||0)+1">Inspect</button>');
  const params={sessionId,locator:{role:'button',name:'Inspect'}};
  assert.equal((await call('page.click',params)).ok,true);
  assert.equal((await call('page.click',params)).ok,true);
  const stopped=await call('page.click',params);
  assert.equal(stopped.reason,'repeat_without_progress');
  assert.equal(await page.evaluate(()=>window.count),2);
  const next=await call('session.open',{sessionId:undefined,url:'https://shop.test/'});
  await call('session.close',{sessionId});
  const report=await call('learning.report',{sessionId:next.id});
  assert.equal(report.completedSessions,1);
  assert.equal(report.prevented,1);
  assert.equal(report.calls,2);
});

test('three independent manual searches surface a parameterized draft on the next visit', async t => {
  const { call } = await daemonFixture(t);
  const visit = () => call('session.open',{sessionId:undefined,url:'https://shop.test/'});
  const field = {role:'textbox',name:'Search'};
  for (let i=0;i<3;i++) {
    const {id:sessionId}=await visit();
    const term = 'private-search-' + i;
    const filled=await call('page.fill',{sessionId,locator:field,value:term});
    assert.equal(filled.ok,true);
    const read=await call('page.extract',{sessionId,locator:{css:'h1'},read:'text',learn:false});
    assert.equal(read.value,'Results for ' + term);
    const closed=await call('session.close',{sessionId});
    if (i<2) assert.equal(closed.practice,undefined);
    else assert.equal(closed.practice.suggestions[0].sessions,3);
  }
  const next=await visit();
  assert.equal(next.siteMemory.suggestions[0].steps[0].value,'{query}');
  assert.equal(next.siteMemory.suggestions[0].executable,false);
  assert.doesNotMatch(JSON.stringify(next.siteMemory),/private-search/);
});
