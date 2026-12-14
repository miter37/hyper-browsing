import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { getConfig } from '../src/config.ts';
import { knowledgeHome } from '../src/runtime/knowledge-home.ts';
import { loadSite } from '../src/engine/site-loader.ts';
import { saveElementStrategy } from '../src/engine/self-repair.ts';
import { saveSiteKnowledge } from '../src/runtime/site-knowledge.ts';
import { loadRegistry } from '../src/registry/load.ts';
import { Practice, patternsFor, learningReport, transferHints } from '../src/runtime/practice.ts';
import { RepeatGuard } from '../src/engine/repeat-guard.ts';
import { saveFacts, memoryFor } from '../src/runtime/site-memory.ts';
import { privacyFindings } from '../scripts/privacy-check.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'hb-practice-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const config = {...getConfig(), root, runtimeDir:path.join(root,'.runtime'), sitesDir:path.join(root,'sites'),
    generatedDir:path.join(root,'.generated'), profileDir:path.join(root,'profiles')};
  await fs.mkdir(config.sitesDir);
  const profile = profileDirectory => knowledgeHome(config,config,{profileDirectory});
  return {config, a:profile('one'), b:profile('two')};
}

test('learning and repairs cross profiles without changing the installed catalog', async t => {
  const {config,a,b} = await fixture(t);
  const host = 'market.test';
  const pub = await saveSiteKnowledge(config,{host, guide:'## Start\nOriginal',elements:{search:{css:'#q'}}});
  const original = await fs.readFile(path.join(pub.dir,'site.yaml'),'utf8');
  const registry = await fs.readFile(path.join(config.generatedDir,'target_sites.json'),'utf8');
  const shared = await loadSite(a,pub.site);
  assert.equal(shared.dir,pub.dir);
  await saveElementStrategy(a,shared,'search',{css:'#new'},'agent','s');
  await saveSiteKnowledge(a,{host,siteId:pub.site,guide:'## Start\nPrivate'});
  await saveSiteKnowledge(a,{host:'new.test',guide:'## Notes\nLocal'});
  const privateSite = await loadSite(a,pub.site);
  assert.equal(privateSite.definition.elements.search.strategies[0].css,'#new');
  assert.equal((await loadSite(b,pub.site)).definition.elements.search.strategies[0].css,'#new');
  assert.match(await fs.readFile(path.join(privateSite.dir,'SKILL.md'),'utf8'),/Private/);
  assert.doesNotMatch(await fs.readFile(path.join(pub.dir,'SKILL.md'),'utf8'),/Private/);
  assert.equal(await fs.readFile(path.join(pub.dir,'site.yaml'),'utf8'),original);
  assert.equal(await fs.readFile(path.join(config.generatedDir,'target_sites.json'),'utf8'),registry);
  assert.deepEqual((await loadRegistry(a)).entries.map(e=>e.id),['market_test','new_test']);
  assert.deepEqual((await loadRegistry(b)).entries.map(e=>e.id),['market_test','new_test']);
  await saveFacts(a,[{scope:'profile',id:'x',capability:'x',key:'host:market.test',text:'private',evidence:'test'}],'agent');
  assert.equal(await memoryFor(b,'host:market.test',host),undefined);
});

test('repeat pattern requires three distinct sessions, across profiles without retaining inputs', async t => {
  const {a,b} = await fixture(t);
  const host='shop.test';
  async function run(id) {
    const stats=new Practice(id);
    stats.record(host,'page.fill',{locator:{role:'searchbox'},value:'personal-query'}, {ok:true},10);
    stats.record(host,'page.select',{locator:{label:'Sort by'},option:'personal-option'}, {ok:true},15);
    stats.record(host,'page.list',{}, {items:[{text:'private product'}]},20);
    return stats.finish(id === "s2" ? b : a);
  }
  await run('s1'); await run('s1'); await run('s2');
  assert.deepEqual(await patternsFor(a,host),[]);
  const close=await run('s3');
  assert.equal(close.suggestions[0].sessions,3);
  assert.equal(close.suggestions[0].executable,false);
  assert.equal(close.suggestions[0].steps[0].value,'{query}');
  assert.equal((await patternsFor(a,host)).length,1);
  assert.deepEqual(await patternsFor(b,host),await patternsFor(a,host));
  const disk=await fs.readFile(path.join(a.sharedKnowledgeDir,'learning','practice.json'),'utf8');
  assert.doesNotMatch(disk,/personal-|private product|shop\.test/);
});

test('verified tools transfer only when another site displays a matching UI', async t => {
  const {a,b}=await fixture(t);
  const stats = new Practice('source');
  stats.record('shop.test','page.selectDates',{}, {ok:true,outcome:'APPLIED'},40);
  stats.record('shop.test','page.fillTravel',{}, {ok:false},20);
  await stats.finish(a);
  const snap = {elements:[{name:'Check-in'},{name:'Guests'}]};
  const hints=await transferHints(a,'hotel.test',snap);
  assert.deepEqual(hints.map(h=>h.tool),['select_dates']);
  assert.equal(hints[0].domains,1);
  assert.doesNotMatch(JSON.stringify(hints),/shop.test/);
  assert.deepEqual(await transferHints(a,'www.shop.test',snap),[]);
  assert.deepEqual(await transferHints(b,'hotel.test',snap),hints);
  assert.deepEqual(await transferHints(a,'hotel.test',{elements:[{name:'Help'}]}),[]);
  assert.deepEqual(await transferHints(a,'hotel.test',{...snap,pageState:{blocked:true}}),[]);
});

test('report separates measured runs from denied, suspended and uncertain operations',async t=>{
  const {a}=await fixture(t);
  const stats=new Practice('report');
  for (const result of [
    {ok:true,execution:'completed',repaired:[{repaired:'element'}]},
    {ok:false,execution:'outcome_unknown',fallbackRequired:true},
    {ok:false,reason:'suspended_revision',execution:'not_started',stage:'preflight',fallbackRequired:true},
    {ok:false,confirmationRequired:true},
    {ok:false,reason:'repeat_without_progress'},
  ]) stats.record('shop.test','action.run',{},result,20);
  await stats.finish(a);
  const report=await learningReport(a,'shop.test');
  assert.equal(report.successPercent,50);
  assert.equal(report.meanSavedRunMs,20);
  assert.equal(report.savedRuns,2);
  assert.equal(report.suspendedSkips,1);
  assert.equal(report.repairs,1);
  assert.equal(report.prevented,1);
  assert.equal((await learningReport(a,'other.test')).successPercent,null);
});

test('no-op loops stop before a third input, changed targets and observed changes remain usable',()=>{
  const guard = new RepeatGuard(), p = {ref:'r1'}, url='https://shop.test/';
  for (let i=0;i<2;i++) guard.after('page.click',p,url,{ok:true,effect:{observed:false}});
  assert.equal(guard.before('page.click',p,url).reason,'repeat_without_progress');
  assert.equal(guard.before('page.click',{ref:'r2'},url),undefined);
  guard.after('page.snapshot',{},url,{snapshot:{elements:[]}});
  assert.equal(guard.before('page.click',p,url),undefined);
  for (let i=0;i<4;i++) guard.after('page.click',p,url,{ok:true,effect:{observed:true}});
  assert.equal(guard.before('page.click',p,url),undefined);
  guard.after('action.run',p,url,{execution:'outcome_unknown'});
  assert.equal(guard.before('action.run',p,url).previousOutcomeUncertain,true);
});

test('repeated broad snapshots are trimmed only when unchanged, ignoring ephemeral refs',()=>{
  const guard=new RepeatGuard();
  const snapshot=(prefix,label='Result',params={})=>{
    const r={snapshot:{elements:Array.from({length:40},(_,i)=>({ref:prefix+i,name:label+i}))}};
    guard.after('page.snapshot',params,'https://test/',r);
    return r;
  };
  assert.equal(snapshot('a').snapshot.elements.length,40);
  assert.equal(snapshot('b').repetition.count,2);
  assert.equal(snapshot('c').snapshot.elements.length,24);
  assert.equal(snapshot('d','Changed').snapshot.elements.length,40);
  assert.equal(snapshot('e','Changed',{limit:40}).snapshot.elements.length,40);
});

test('pre-commit check inspects the staged version, not unrelated worktree edits', async t=>{
  const {config}=await fixture(t);
  const cwd=config.root, checker=path.resolve('scripts/privacy-check.mjs');
  const git=(...args)=>execFileSync('git',args,{cwd,stdio:'pipe'});
  const check=()=>execFileSync(process.execPath,[checker],{cwd,stdio:'pipe'});
  git('init','-q');
  const file=path.join(config.sitesDir,'guide.md');
  await fs.writeFile(file,'https://shop.test/search?q=private-query');
  git('add','sites');
  await fs.writeFile(file,'https://shop.test/search?q={query}');
  assert.throws(check,e=>e.status===1 && !String(e.stderr).includes('private-query'));
  git('add','sites');
  check();
  assert.ok(privacyFindings('.runtime/learning/policy.json',[]).length);
  assert.ok(privacyFindings('sites/example/site.yaml',['profileDirectory: Personal']).length);
  assert.ok(privacyFindings('src/a.ts',['const location = "/'+'Users/private/work"']).length);
});

test('public ID differing from the directory keeps a single private override',async t=>{
  const {config,a,b}=await fixture(t);
  const host='catalog.test';
  const pub=await saveSiteKnowledge(config,{host,guide:'## Start\nOriginal'});
  await fs.rename(pub.dir,path.join(config.sitesDir,host));
  const publicCopy=await loadSite(a,pub.site);
  assert.equal(path.basename(publicCopy.dir),host);
  const saved=await saveSiteKnowledge(a,{host,siteId:pub.site,guide:'## Start\nRevised'});
  assert.equal(path.basename(saved.dir),host);
  assert.equal((await loadSite(a,pub.site)).dir,(await loadSite(a,host)).dir);
  assert.equal((await loadSite(b,pub.site)).dir,saved.dir);
  assert.notEqual(saved.dir,publicCopy.dir);
  assert.equal((await loadRegistry(a)).entries.length,1);
});

test('account UI exceptions override shared advice for one profile only, blocked and raw observations never cross',async t=>{
  const {a,b}=await fixture(t);
  const {readNotes,saveNotes}=await import('../src/runtime/learning-policy.ts');
  const {recordMemoryStep, draftMemory, removeNotes}=await import('../src/runtime/site-memory.ts');
  const key='host:shop.test', host='shop.test';
  assert.equal(a.sitesDir,b.sitesDir);
  assert.notEqual(a.runtimeDir,b.runtimeDir);
  await saveNotes(a,'first',key,[{capability:'settings',conditions:'',text:'Open Settings'}]);
  await saveFacts(a,[{id:'settings',capability:'settings',key,scope:'profile',text:'Read-only view',evidence:'verified'},
    {id:'blocked',capability:'blocked',key,text:'Challenge seen',evidence:'blocked'}],'agent');
  assert.match((await memoryFor(a,key,host)).notes.join(' '),/Read-only view/);
  assert.equal((await readNotes(a,key,'settings'))[0].scope,'profile');
  assert.deepEqual((await readNotes(b,key)).map(note=>note.text),['Open Settings']);
  await removeNotes(a,key,['settings'],'profile');
  assert.equal((await readNotes(a,key,'settings'))[0].text,'Open Settings');
  await recordMemoryStep(a,'local',{kind:'open',host,key,path:'https://shop.test/search',queryParam:'q'});
  assert.equal((await draftMemory(a,'local')).length,1);
  assert.deepEqual(await draftMemory(b,'local'),[]);
});

test('shared evidence and repair state survive concurrent cross-profile updates without error strings',async t=>{
  const {a,b}=await fixture(t);
  const {appendMetric,evidenceFor,readMetrics}=await import('../src/runtime/metrics.ts');
  const {assetStatus,recordAssetFailure}=await import('../src/engine/asset-state.ts');
  const {recordVisit,sitePolicy}=await import('../src/runtime/learning-policy.ts');
  await Promise.all([a,b].map(async (profile,i)=>{
    const sessionId='run'+i;
    await recordVisit(profile,sessionId,'shop.test','site:shop');
    await appendMetric(profile,{site:'shop',variant:'main',action:'search',sessionId,revision:'v1',ok:true,
      timestamp:new Date().toISOString(),verified:'APPLIED',semanticVerified:true,error:'private raw detail'});
    await saveSiteKnowledge(profile,{host:'shop.test',guide:'## Section '+i+'\nObserved'});
  }));
  assert.equal((await sitePolicy(a,'site:shop')).visits,2);
  assert.equal((await evidenceFor(b,'shop','search','main','v1')).successfulSessions,2);
  assert.doesNotMatch(JSON.stringify(await readMetrics(b)),/private raw detail/);
  await recordAssetFailure(a,'shop','search','v1','structure','run1');
  assert.equal((await assetStatus(b,'shop','search','v1')).suspended,true);
  assert.equal((await assetStatus(b,'shop','search','v2')).suspended,false);
  const guide=await fs.readFile(path.join(a.sitesDir,'shop_test','SKILL.md'),'utf8');
  assert.match(guide,/Section 0/);
  assert.match(guide,/Section 1/);
});

test('sensitive literals are rejected before shared publication and trial-only values are excluded', async t=>{
  const {a,b}=await fixture(t);
  const host='shop.test', personal='private'+'@example.test';
  await assert.rejects(saveSiteKnowledge(a,{host,guide:personal}),/personal data/);
  await assert.rejects(saveSiteKnowledge(b,{host,actions:{search:{description:'Search',steps:[{op:'fill',locator:{css:'#q'},value:'private'}]}}}),/placeholders/);
  await assert.rejects(saveFacts(a,[{key:'host:shop.test',capability:'x',text:personal}],'agent'),/personal data/);
  await saveSiteKnowledge(a,{host,actions:{search:{description:'Search',steps:[{op:'goto',url:'https://shop.test/?q={query}'}],test:{query:personal}}}},async()=>[]);
  const loaded=await loadSite(b,'shop_test');
  assert.doesNotMatch(JSON.stringify(loaded.definition),/private@/);
});
