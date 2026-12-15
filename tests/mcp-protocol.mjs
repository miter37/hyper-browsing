import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createMcpHandler} from '../scripts/mcp-server.mjs';
import {createReadContext} from '../scripts/mcp-context.mjs';
import {TOOLS,runTool,validateToolInput,locatorFromCliFlags} from '../scripts/mcp-tools.mjs';

const msg=(method,id,params)=>({jsonrpc:'2.0',id,method,params});

test('want is explicit, bounded and normalized once on the MCP boundary',async()=>{
  const calls=[];
  const call=async(method,args)=>{calls.push({method,args});return {id:'tab'}};
  const sessionId='tab',url='https://site.test';
  await runTool('session_open',{url,want:' Price, Width，Price ',expand:false},call);
  assert.deepEqual(calls.at(-1).args.want,['Price','Width']);
  assert.equal(calls.at(-1).args.expand,false);
  await runTool('read_facts',{sessionId,want:['  Size  ']},call);
  assert.deepEqual(calls.at(-1),{method:'page.facts',args:{sessionId,want:['Size']}});
  const fields=Array.from({length:16},(_,i)=>'Field '+i);
  validateToolInput('lookup',{url,want:fields});
  assert.equal(TOOLS.find(t=>t.name==='lookup').inputSchema.properties.want.maxItems,fields.length);
  for(const want of [[],['  '],['x'.repeat(81)],'x,,y',[3],[...fields,'extra']])
    assert.throws(()=>validateToolInput('read_facts',{sessionId,want}),/want/);
  assert.throws(()=>validateToolInput('session_open',{url,want:'Size',preview:false}),/want/);
  assert.throws(()=>validateToolInput('navigate',{sessionId,url,expand:true}),/want/);
});

const cards=()=>Array.from({length:18},(_,i)=>({title:'Room '+i,href:'https://example.test/rooms/'+i,text:'Winter timetable '+i+' · Platform 8'}));
function feed(requestId,items=cards(),mcpView='doc-A'){
  return {requestId,mcpView,found:true,observationComplete:true,container:'section#results',offset:0,total:items.length,items};
}
const clientFor=rpc=>{
  const handle=createMcpHandler(rpc);
  let id=0;
  return async(name,args={})=>{
    const reply=await handle(msg('tools/call',++id,{name,arguments:args}));
    assert.equal(reply.error,undefined,JSON.stringify(reply.error));
    return JSON.parse(reply.result.content[0].text);
  };
};

test('wide snapshots compress repeated keys without losing a ref, field, boolean or item order',async()=>{
  const elements=Array.from({length:80},(_,i)=>i===1
    ? {ref:'e1',tag:'input',value:'',disabled:false,role:'searchbox',placeholder:'도시',name:'도시'}
    : i===2 ? {ref:'e2',tag:'summary',expanded:false}
    : {ref:'e'+i,role:'link',name:'Tour '+i,tag:'a',href:'/trips/'+i});
  const base={url:'https://site.test',title:'Tours',pageState:{state:'ready'},observation:{complete:true},elements};
  let seq=0;
  const send=clientFor(async()=>({snapshot:base,requestId:'snap'+(++seq),mcpView:'A'}));
  const snapshot=extra=>send('snapshot',{sessionId:'A',...extra});
  const first=await snapshot();
  const {columns,rows}=first.snapshot.elementTable;
  assert.deepEqual(columns,['ref','role','name','tag','href','details']);
  const decoded=rows.map(row=>{
    const {details,...element}=Object.fromEntries(row.flatMap((v,i)=>v==null?[]:[[columns[i],v]]));
    return {...element,...details};
  });
  assert.deepEqual(decoded,elements);
  assert.equal(first.snapshot.url,base.url);
  const delta=await snapshot();
  assert.equal(delta.delta.unchanged,elements.length);
  assert.equal(delta.delta.from,first.requestId);
  const full=await snapshot({full:true});
  assert.deepEqual(full.snapshot,base);
  assert.ok(JSON.stringify(first).length<JSON.stringify(full).length*0.8);
  base.observation.complete=false;
  assert.deepEqual((await snapshot()).snapshot,base);
});

test('deltas are scoped to a client, session, document, frame, query and page',async()=>{
  let count=0,view='doc-A';
  const rpc=async method=>method==='page.list'?feed('r'+(++count),cards(),view):{ok:true};
  const send=clientFor(rpc),other=clientFor(rpc);
  const list=(extra={},client=send)=>client('list_items',{sessionId:'A',...extra});
  assert.equal((await list()).delta,undefined);
  assert.equal((await list()).delta.unchanged,18);
  assert.equal((await list({},other)).delta,undefined);
  assert.equal((await list({sessionId:'B'})).delta,undefined);
  assert.equal((await list({frame:'inside'})).delta,undefined);
  assert.equal((await list({frame:'inside'})).delta.unchanged,18);
  assert.equal((await list({frame:'outside'})).delta,undefined);
  assert.equal((await list({query:'Room'})).delta,undefined);
  assert.equal((await list({query:'Room',offset:10})).delta,undefined);
  assert.equal((await list({query:'Room',offset:10})).delta.unchanged,18);
  view='doc-B';
  assert.equal((await list({query:'Room',offset:10})).delta,undefined);
  assert.equal((await list()).delta,undefined);
  await send('session_close',{sessionId:'A'});
  assert.equal((await list()).delta,undefined);
  await send('session_finish');
  assert.equal((await list()).delta,undefined);
  assert.equal((await list({sessionId:'B'})).delta,undefined);
});

test('a delta reconstructs the current ordered slice including duplicates, changes, moves and removals',async()=>{
  let a=cards(),seq=0;
  a.splice(4,0,a[3]);
  const send=clientFor(async()=>feed('q'+(++seq),a));
  const list=extra=>send('list_items',{sessionId:'A',...extra});
  let before=await list();
  for(const mutate of [
    x=>{x.splice(3,1);x.unshift({title:'New arrival'});x[9].text='Sold out';},
    x=>{x.push(x.shift());x.splice(3,1);},
    x=>{x[5].href='https://example.test/revised';},
  ]){
    a=structuredClone(a);
    mutate(a);
    const reply=await list(),d=reply.delta;
    assert.equal(d.from,before.requestId);
    assert.equal(reply.partial,true);
    assert.equal(reply.mcpView,undefined);
    assert.equal(reply.items.length+d.unchanged,d.total);
    const reconstructed=before.items.filter((_,i)=>!d.drop.includes(i+1));
    d.at.forEach((idx,i)=>reconstructed.splice(idx-1,0,reply.items[i]));
    assert.deepEqual(reconstructed,a);
    before={...reply,items:reconstructed};
  }
  assert.deepEqual((await list()).items,a);
  assert.equal((await list()).delta.unchanged,a.length);
  a[0].text='Updated while context was missing';
  const expanded=await list({full:true});
  assert.deepEqual(expanded.items,a);
  assert.equal(expanded.delta,undefined);
  assert.equal((await list()).delta.from,expanded.requestId);
});

test('no suppression on small responses, failed/partial reads, unsupported daemons or changed content',async()=>{
  let seq=0,overrides={},items=cards();
  const send=clientFor(async()=>({...feed('p'+(++seq),items),...overrides}));
  const list=()=>send('list_items',{sessionId:'one'});
  await list();
  for(const unsafe of [{blocked:{kind:'captcha'}},{ok:false},{execution:'outcome_unknown'},{confirmationRequired:true},
    {observationComplete:false},{transportRecovery:'resumed'},{mcpView:undefined},{found:false}]){
    overrides=unsafe;
    assert.equal((await list()).delta,undefined);
    overrides={};
    assert.equal((await list()).delta,undefined);
  }
  items=cards().map(i=>({...i,text:'Different locations'}));
  assert.equal((await list()).delta,undefined);
  items=items.slice(0,1);
  assert.equal((await list()).delta,undefined);
  assert.equal((await list()).delta,undefined);
});

test('overlapping requests and late replies after session_finish cannot seed a delta',async()=>{
  let pending,delay=false,seq=0;
  const send=clientFor(async method=>{
    if(method==='session.closeAll')return {ok:true};
    if(delay) await new Promise(resolve=>{pending=resolve;});
    return feed('o'+(++seq));
  });
  const list=()=>send('list_items',{sessionId:'same'});
  await list();
  delay=true;
  const slow=list();
  delay=false;
  assert.equal((await list()).delta,undefined);
  pending();
  assert.equal((await slow).delta,undefined);
  assert.equal((await list()).delta,undefined);
  delay=true;
  const final=list();
  delay=false;
  await send('session_finish');
  pending();
  assert.equal((await final).delta,undefined);
  assert.equal((await list()).delta,undefined);
});

test('a context expires relative to the last full result, and element reads are always fresh',async()=>{
  let now=100,seq=0;
  const context=createReadContext(()=>now);
  const query={sessionId:'s',queries:['Platform']};
  const read=args=>context.run('read_text',args,async()=>({
    requestId:'t'+(++seq),mcpView:'same',value:('Platform 33 '+'x'.repeat(2000)).repeat(8)
  }),runTool);
  const text=await read({...query,queries:['Platform','missing']});
  assert.deepEqual(text.missing,['missing']);
  const many={...query,query:'Platform'};
  delete many.queries;
  await read(many);
  now+=60000;
  assert.ok((await read(many)).delta);
  now+=30001;
  assert.equal((await read(many)).delta,undefined);
  for(let i=0;i<2;i++)assert.ok((await read({sessionId:'s',locator:{css:'main'}})).value);
});

// Keep the test server away from the user's live daemon, even if the runtime pointer exists.
async function isolatedMcp(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-mcp-'));
  const scripts = path.join(root, 'scripts');
  await fs.mkdir(scripts);
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  const modules=(await fs.readdir(path.resolve('scripts'))).filter(f=>/^mcp-.*\.mjs$/.test(f));
  for (const file of [...modules,'rpc-transport.mjs','runtime-home.mjs']) {
    await fs.copyFile(path.resolve('scripts', file), path.join(scripts, file));
  }
  const start = () => spawn(process.execPath, [path.join(scripts, 'mcp-server.mjs')], {
    env: {...process.env, WEBAGENT_RUNTIME_DIR: root}, windowsHide:true, timeout:8000,
  });
  return { root, scripts, start };
}

test('failed daemon startup never reports a transmitted action',{timeout:5000},async t=>{
  const {scripts,start} = await isolatedMcp(t);
  await fs.writeFile(path.join(scripts,'launcher.mjs'),'process.stderr.write("Fixture startup failure");process.exit(1);');
  const child=start();
  let stdout='',stderr='';child.stdout.setEncoding('utf8');child.stdout.on('data',d=>stdout+=d);
  child.stderr.setEncoding('utf8');child.stderr.on('data',d=>stderr+=d);
  child.stdin.end(JSON.stringify(msg('tools/call',1,{name:'click',arguments:{sessionId:'s',ref:'e1'}}))+'\n');
  const code=await new Promise(resolve=>child.on('close',resolve));assert.equal(code,0,stderr);
  const response=JSON.parse(stdout);assert.equal(response.result.isError,true);
  const result=JSON.parse(response.result.content[0].text);
  assert.equal(result.execution,'not_started');assert.equal(result.reason,'browser_startup_failed');
  assert.match(result.error,/Fixture startup failure/);
});
test('simultaneous MCP calls reuse one healthy daemon without launching the CLI', {timeout: 10000}, async t => {
  // No launcher.mjs in this fixture. A healthy daemon must work without a CLI subprocess.
  const { root, start } = await isolatedMcp(t);
  let probes = 0;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health' && req.headers['x-browserd-token'] === 'test-token') {
      probes++;
      return res.end(JSON.stringify({status:'ok'}));
    }
    if (req.url !== '/rpc' || req.headers.authorization !== 'Bearer test-token') {
      res.writeHead(401);
      return res.end();
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const packet = JSON.parse(body);
    requests.push(packet);
    res.end(JSON.stringify({ok:true, result:[]}));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await fs.writeFile(path.join(root, 'browserd-endpoint.json'), JSON.stringify({port:server.address().port}));
  await fs.writeFile(path.join(root, 'browserd.token'), 'test-token');
  const child = start();
  let stdout = '', stderr = '';
  child.stdout.on('data', data => stdout += data);
  child.stderr.on('data', data => stderr += data);
  child.stdin.end([1, 2].map(id => JSON.stringify(msg('tools/call', id, {name:'session_list', arguments:{}})) + '\n').join(''));
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  assert.equal(code, 0, stderr);
  const replies = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.id).sort(), [1, 2]);
  for (const r of replies) assert.equal(r.result.isError, false, JSON.stringify(r));
  assert.equal(probes, 1);
  assert.deepEqual(requests.map(p => p.method), ['session.list', 'session.list', 'session.closeAll']);
  assert.match(requests[0].params.owner, /^mcp-/);
  assert.equal(new Set(requests.map(p => p.params.owner)).size, 1);
});

test('MCP initialize, tools/list, ping and notification contract',async()=>{
  const h=createMcpHandler(async()=>({ok:true}));
  const init=await h(msg('initialize',1,{protocolVersion:'2025-06-18',clientInfo:{name:'test',version:'1'},capabilities:{}}));
  assert.equal(init.result.protocolVersion,'2025-06-18');
  assert.ok(init.result.capabilities.tools);
  const listing=await h(msg('tools/list',2));
  assert.ok(listing.result.tools.some(t=>t.name==='smart_scroll'));
  assert.ok(listing.result.tools.some(t=>t.name==='run_saved_action'));
  assert.ok(!listing.result.tools.some(t=>/eval|arbitrary|exec/.test(t.name)));
  assert.equal((await h(msg('ping',3))).result!==undefined,true);
  assert.equal(await h(msg('notifications/initialized',undefined)),null);
  assert.equal(TOOLS.length>=15,true);
});
test('discovery puts the task URL and requested fields first without example values to copy',async()=>{
  const h=createMcpHandler(async()=>assert.fail('discovery must not start a browser'));
  const intro=(await h(msg('initialize',1,{}))).result.instructions;
  const tools=(await h(msg('tools/list',2))).result.tools;
  assert.equal(tools[0].name,'lookup');
  assert.deepEqual(Object.keys(tools[0].inputSchema.properties),['url','want','rowTerms','auto']);
  const open=tools[1];
  assert.equal(open.name,'session_open');
  assert.deepEqual(open.inputSchema.required,['url']);
  assert.deepEqual(Object.keys(open.inputSchema.properties).slice(0,2),['url','want']);
  assert.deepEqual(Object.keys(tools.find(t=>t.name==='navigate').inputSchema.properties).slice(0,3),['sessionId','url','want']);
  assert.match(intro.slice(0,200),/lookup.*want.*rowTerms.*closes/s);
  assert.match(intro.slice(0,200),/session_open.*lookup.*No preflight/);
  assert.match(intro,/Never set confirmed without explicit user approval/);
  assert.match(intro,/session_open.*want/s);
  assert.match(intro,/want.*calculation inputs/);
  assert.match(intro,/prose.*url alone/);
  assert.match(intro,/cite the returned url/);
  assert.equal(tools[2].name,'browse');
  assert.match(intro,/browse.*steps.*read_table/);
  assert.doesNotMatch(intro+JSON.stringify(open),/\["Price","Width"\]|\["Price","Dimensions"\]/);
  assert.equal(new Set(tools.map(t=>t.name)).size,tools.length);
});

test('batch lookup validates all destinations, keeps evidence in order and stops at access limits',async()=>{
  const urls=['https://one.test/','https://two.test/','https://three.test/'],want=['Length'];
  for (const invalid of [urls.slice(0,1),[urls[0],urls[0]],[urls[1],'file:///test']])
    assert.throws(()=>validateToolInput('lookup_many',{urls:invalid,want}));
  const visited=[];
  const send=clientFor(async(m,p)=>{
    if (m==='session.close') return {closed:p.sessionId};
    visited.push(p.url);
    return {id:'tmp',url:p.url,status:p.url===urls[2]?403:200,preview:{text:'Length 12 cm'}};
  });
  assert.deepEqual((await send('lookup_many',{urls:urls.slice(0,2),want})).results.map(r=>r.url),urls.slice(0,2));
  const out=await send('lookup_many',{urls:[urls[0],urls[2],urls[1]],want});
  assert.equal(out.stoppedAt,2);
  assert.equal(out.results[0].preview.text,'Length 12 cm');
  assert.equal(visited.length,4);
});

test('repeat facts carry standalone changes, restore on uncertainty and never cross document scopes',async()=>{
  let view='a',seq=0,weight='20 kg',warn=false;
  const want=Array.from({length:14},(_,i)=>'Dimension '+i);
  const send=clientFor(async()=>({mcpView:view,requestId:String(++seq),warning:warn?'Recheck':undefined,
    facts:{source:'https://site.test/',found:want.map((field,i)=>({field,label:field,value:i?i+' cm':weight,via:'row'}))}}));
  const read=(extra={})=>send('read_facts',{sessionId:'s',want,...extra});
  await read();weight='22 kg';
  const diff=await read();
  assert.equal(diff.facts.found.length,1);
  assert.equal(diff.facts.found[0].value,weight);
  assert.deepEqual(diff.delta.unchangedFields,want.slice(1));
  assert.equal((await read({full:true})).facts.found.length,14);
  view='b';assert.equal((await read()).delta,undefined);
  warn=true;assert.equal((await read()).delta,undefined);
  warn=false;assert.equal((await read()).delta,undefined);
});

test('comparison clues share one source and keep caveats and conflicting excerpts intact',async()=>{
  const field='First',check=[{field,reason:'see_comparison'},...['Second','Third','Fourth'].map(field=>({field,reason:'related_only',sameEvidenceAs:'First'}))];
  const text='This includes access for one adult only. Conditions apply.';
  const send=clientFor(async()=>({id:'a',facts:{comparison:{rows:[['A','10 kg']]},check,missing:[]},
    preview:{matches:[text,text+' Except weekends.'],text}}));
  const r=await send('session_open',{url:'https://site.test/',want:[field]});
  assert.deepEqual(r.facts.check[0].also,['Second','Third','Fourth']);
  assert.deepEqual(r.preview.matches,[text+' Except weekends.']);
  assert.equal(r.preview.text,text);
});

test('lookup opens a temporary tab and closes only that tab on success or failure',async()=>{
  const url='https://site.test/', want=['Revenue'];
  for (const invalid of [{url:'file:///bad'},{url,want:[]},{url,rowTerms:['']},{url,sessionId:'old'},{url,confirmed:true}])
    assert.throws(()=>validateToolInput('lookup',invalid));
  const calls=[];
  const send=clientFor(async(method,args)=>{
    calls.push([method,args]);
    if (method==='session.open') return {id:'new',url,status:200,preview:{text:'Revenue 20'},facts:{found:[],check:[],missing:want}};
    if (method==='session.close') return {closed:args.sessionId};
    throw Error('reader unavailable');
  });
  const result=await send('lookup',{url,want});
  assert.deepEqual(result,{url,status:200,preview:{text:'Revenue 20'},closed:true});
  assert.deepEqual(calls,[['session.open',{url,additional:true,preview:true,want,expand:false,panelRead:true}],['session.close',{sessionId:'new'}]]);
  calls.length=0;
  await send('lookup',{url,rowTerms:['Blue']});
  assert.deepEqual(calls.map(c=>c[0]),['session.open','page.table','session.close']);
  assert.equal(calls[0][1].preview,false);
  for (const reply of [{id:'primary',reused:true},{ticket:'q'},{ok:false,reason:'denied'}]) {
    const ops=[];
    const out=await clientFor(async method=>{ops.push(method);return reply})('lookup',{url});
    assert.deepEqual(ops,['session.open']);
    if (reply.ticket) assert.match(out.next,/session_wait/);
  }
  const blocked=await clientFor(async method=>method==='session.open'?{id:'x',status:403,url}:{closed:'x'})('lookup',{url,rowTerms:['A']});
  assert.equal(blocked.ok,false);
  assert.equal(blocked.closed,true);
  assert.match(blocked.hint,/403/);
  for (const [extra,expected] of [
    [{status:403,blocked:{kind:'bot-challenge'},interstitial:'still'},/Stop.*without another lookup/],
    [{status:200,title:'Loading https://other.test/'},/No readable document/],
  ]) {
    const ops=[];
    const read=await clientFor(async method=>{
      ops.push(method);
      return method==='session.open'?{id:'x',url,...extra}:{closed:'x'};
    })('lookup',{url,want});
    assert.equal(read.ok,false);
    assert.equal(read.closed,true);
    assert.match(read.hint,expected);
    assert.deepEqual(ops,['session.open','session.close']);
  }
  const uncertain=await clientFor(async method=>method==='session.open'?{id:'x',url,preview:{text:'Found'}}:{ok:false,reason:'busy'})('lookup',{url});
  assert.equal(uncertain.closed,false);
  assert.equal(uncertain.sessionId,'x');
  assert.equal(uncertain.preview.text,'Found');
});

test('lookup links numeric excerpts only to their verified variant, never to found',async()=>{
  const url='https://site.test/';
  const want=['Small Display','Small pixel density','Small weight','Large pixel density','Large weight','Large height'];
  const next={tool:'click',locator:{role:'tab',name:'Large',exact:true},want:want.slice(3)};
  const send=clientFor(async (method,args)=>{
    if (method==='session.open') return {id:'temp',url,panelScope:'view',preview:{text:'Small',matches:['Weight: 3 kg, height: 8 cm']},
      facts:{activeTab:'Small',found:[],check:[{field:want[0],reason:'related_only',evidence:[{text:'Screen, 120 pixel density'}]}],
        missing:want.slice(1,3),next}};
    if (method==='session.close') return {closed:args.sessionId};
    assert.equal(method,'page.resolveFields');
    assert.equal(args.activeTab,'Small');
    assert.equal(args.panelScope,'view');
    return {ok:true,panels:[{name:'Large',found:[],check:[],missing:want.slice(3),
      matches:['Pixel density: 180, Weight: 4 kg','Counterweight: 5 kg']}]};
  });
  const result=await send('lookup',{url,want});
  assert.equal(result.closed,true);
  assert.equal(result.facts.check[1].sameEvidenceAs,want[0]);
  assert.deepEqual(result.facts.missing,[]);
  assert.equal(result.facts.found.length,0);
  assert.equal(result.panels[0].found.length,0);
  assert.equal(result.panels[0].check[1].sameEvidenceAs,want[3]);
  assert.deepEqual(result.panels[0].missing,['Large height']);
  assert.doesNotMatch(JSON.stringify(result.panels),/3 kg|8 cm/);
  assert.deepEqual(result.panels[0].matches,['Counterweight: 5 kg']);
});

test('lookup retains evidence and avoids retries on an unknown panel outcome or cross-origin redirect',async()=>{
  const url='https://site.test/', want=['Height'];
  const next={tool:'click',locator:{role:'button',name:'Measurements',exact:true},want};
  for (const dest of [url,'https://other.test/']) {
    const calls=[];
    const send=clientFor(async method=>{
      calls.push(method);
      if (method==='session.open') return {id:'temp',url:dest,panelScope:'view',preview:{text:'Visible data'},
        facts:{found:[],check:[{field:'Height',reason:'closed_panel',panels:['Measurements']}],missing:[],next}};
      throw Error('connection lost');
    });
    const result=await send('lookup',{url,want});
    assert.equal(result.closed,false);
    assert.equal(result.sessionId,'temp');
    assert.equal(result.preview.text,'Visible data');
    if (dest===url) {
      assert.equal(result.stop.execution,'outcome_unknown');
      assert.equal(result.facts.next,undefined);
      assert.deepEqual(calls,['session.open','page.resolveFields']);
    } else assert.deepEqual(calls,['session.open']);
  }
});

test('lookup keeps a table disclosure available but never clicks it for the agent',async()=>{
  const url='https://site.test/',calls=[];
  const next={tool:'click',locator:{text:'View all',exact:true},want:['East']};
  const send=clientFor(async method=>{
    calls.push(method);
    return method==='session.open'?{id:'temp',url}:{found:true,returned:0,next};
  });
  const r=await send('lookup',{url,rowTerms:['East'],want:['Local']});
  assert.equal(r.closed,false);
  assert.equal(r.sessionId,'temp');
  assert.deepEqual(r.table.next,next);
  assert.deepEqual(calls,['session.open','page.table']);
});

test('browse validates the entire plan before the first RPC',async()=>{
  let calls=0;
  const h=createMcpHandler(async()=>{calls++;});
  const send=args=>h(msg('tools/call',1,{name:'browse',arguments:args}));
  const url='https://example.test/', sessionId='existing';
  const click={op:'click',locator:{text:'More'}};
  const badSteps=[null,{}, {op:'browse'}, {op:'session_finish'}, {op:'session_open',url},
    {op:'press',key:'Enter'}, {...click,confirmed:true},{...click,sessionId},{...click,frame:'x'},
    {...click,locator:{css:'#x',exact:'true'}},{op:'read_facts',want:[]},{op:'read_text',queries:'text'},
    {op:'read_table',where:[{}]},{op:'read_table',columns:[false]},{op:'fill',ref:'e1'}];
  for(const bad of badSteps){
    const response=await send({url,steps:[click,bad]});
    assert.equal(response.error?.code,-32602,JSON.stringify(bad));
    assert.match(response.error.message,/Step 2/);
  }
  for (const invalid of [{},{url,sessionId},{url:'file:///private'},{url,steps:[]},{url,steps:Array(9).fill(click)}])
    assert.equal((await send({steps:[click],...invalid})).error?.code,-32602);
  assert.equal(calls,0);
});

test('browse keeps one tab, trims intermediate output and preserves evidence from both sides of a click',async()=>{
  const url='https://example.test/items';
  const calls=[];
  const responses=[
    {id:'one',url,pageState:{state:'ready'}},
    {value:'Basic: 1 kg',durationMs:20},
    {ok:true,execution:'completed',effect:{observed:true,url},value:'internal'},
    {value:'Pro: 2 kg'},
  ];
  const send=clientFor(async(method,args)=>{calls.push([method,args]);return responses.shift()});
  const read={op:'read_text',queries:['kg']};
  const r=await send('browse',{url,steps:[read,{op:'click',locator:{text:'Pro'}},read]});
  assert.equal(r.ok,true);
  assert.equal(r.sessionId,'one');
  assert.equal(r.url,url);
  assert.deepEqual(calls.map(([m])=>m),['session.open','page.extract','page.click','page.extract']);
  assert.ok(calls.slice(1).every(([,a])=>a.sessionId==='one'));
  assert.equal(calls[0][1].preview,false);
  assert.equal(calls[2][1].preview,false);
  assert.equal(calls[2][1].confirmed,undefined);
  assert.deepEqual(r.results.map(x=>x.matches?.[0]),['Basic: 1 kg',undefined,'Pro: 2 kg']);
  assert.doesNotMatch(JSON.stringify(r),/internal|durationMs/);
});

test('browse cannot continue after uncertainty, refusal, missing evidence or a context change',async()=>{
  const click={op:'click',ref:'e1'};
  for (const failure of [
    {ok:false,confirmationRequired:true,execution:'not_started',risk:'external_write'},
    {ok:false,execution:'outcome_unknown',requestId:'check-me'},{blocked:{kind:'captcha'}},
    {observationRequired:true},{effect:{newSessions:['child']}},{effect:{pageState:{state:'blocked'}}},
    {execution:'completed',effect:{observed:false}},{execution:'partial'},{valueMatches:false},
    {ok:false,reason:'ambiguous',candidates:[{nth:0}]},{ok:false,reason:'no_match'},
  ]) {
    let n=0;
    const send=clientFor(async()=>++n===1?{value:'already read'}:failure);
    const r=await send('browse',{sessionId:'one',steps:[{op:'read_text',query:'read'},click,click]});
    assert.equal(n,2);
    assert.equal(r.ok,false);
    assert.equal(r.stoppedAt,2);
    assert.equal(r.results.length,1);
    assert.equal(r.execution,failure.execution==='outcome_unknown'?'outcome_unknown':'partial');
    assert.equal(r.confirmationRequired,failure.confirmationRequired);
    assert.equal(r.requestId,failure.requestId);
    assert.equal(r.detail.reason,failure.reason);
  }
  for (const [step,reply] of [
    [{op:'read_table'},{found:false,reason:'no_table'}],
    [{op:'wait_for',text:'later'},{satisfied:false}],
    [{op:'read_text',queries:['abc','missing']},{value:'abc'}],
    [{op:'read_facts',want:['Weight']},{facts:{missing:['Weight']}}],
    [{op:'read_facts',want:['Weight','Size']},{facts:{found:['Weight'],check:['Size']}}],
    [{op:'snapshot'},{snapshot:{blocked:{kind:'captcha'}}}],
  ]) {
    let n=0;
    const r=await clientFor(async()=>{n++;return reply})('browse',{sessionId:'one',steps:[step,click]});
    assert.equal(n,1);
    assert.equal(r.stoppedAt,1);
  }
});

test('browse stops on a queued open, HTTP error, changed destination or transport error',async()=>{
  const url='https://example.test/articles', args={url,steps:[{op:'click',ref:'e1'}]};
  for (const reply of [
    {ticket:'q',status:'queued',execution:'not_started'}, {id:'tab',url,status:403},
    {id:'tab',url:'https://other.test/'}, {ok:false,reason:'no_profile'},null,
  ]) {
    let n=0;
    const out=await clientFor(async()=>{n++;return reply})('browse',args);
    assert.equal(n,1);
    if (reply?.ticket) {
      assert.equal(out.ticket,'q');
      assert.equal(out.stepsStarted,false);
      assert.match(out.next,/session_wait.*sessionId/);
    } else assert.equal(out.ok,false);
  }
  let calls=0;
  const send=clientFor(async()=>{if(++calls===1)return {id:'tab',url}; throw Error('connection closed')});
  const r=await send('browse',args);
  assert.equal(calls,2);
  assert.equal(r.execution,'outcome_unknown');
  assert.equal(r.sessionId,'tab');
});

test('browse keeps the new evidence and pauses before input after navigation or a large read',async()=>{
  const url='https://example.test/',next=url+'other',siteMemory={mode:'test'};
  const click={op:'click',locator:{text:'Next'}};
  const snapshot={op:'snapshot'};
  for (const [steps,replies,reason] of [
    [[click,snapshot],[{execution:'completed',effect:{url:next,urlChanged:true,observed:true}},{snapshot:{url:next}}],'navigation_requires_review'],
    [[snapshot],[{snapshot:{url:next}}],'navigation_requires_review'],
    [[{op:'run_script',source:'document.title'}],[{value:'x'.repeat(12100)}],'browse_budget'],
  ]) {
    let calls=0;
    const send=clientFor(async()=>++calls===1?{id:'tab',url,siteMemory}:replies.shift());
    const r=await send('browse',{url,steps:[...steps,click]});
    assert.equal(calls,steps.length+1);
    assert.equal(r.reason,reason);
    assert.equal(r.url,reason==='browse_budget'?url:next);
    assert.deepEqual(r.siteMemory,siteMemory);
    assert.equal(r.stoppedAt,steps.length+1);
    assert.equal(r.detail.execution,'not_started');
    assert.equal(r.execution,'partial');
    assert.equal(r.results.length,steps.length);
  }
});

test('identical overlapping lookups share only a closed successful result and never cache a later read',async()=>{
  for (const manual of [false,true]) {
    let opens=0,release;
    const url='https://site.test/',want=['Width'];
    const send=clientFor(async (method,args)=>{
      if (method==='session.close') return {closed:args.sessionId};
      assert.equal(method,'session.open');
      opens++;
      const next={tool:'click',locator:{role:'tab',name:'Measurements',exact:true},want};
      const reply={id:'s'+opens,url,preview:{text:'Width '+opens},...(manual?{facts:{found:[],check:[{field:'Width'}],missing:[],next}}:{})};
      if (opens===1) await new Promise(resolve=>{release=resolve});
      return reply;
    });
    const first=send('lookup',{url,want});
    const same=send('lookup',{want,url});
    assert.equal((await send('lookup',{url,want,auto:false})).reason,'browse_busy');
    release();
    const original=await first,other=await same;
    assert.equal(opens,1);
    if (manual) {
      assert.equal(original.sessionId,'s1');
      assert.equal(other.sessionId,undefined);
      assert.equal(other.reason,'lookup_pending_review');
    } else assert.deepEqual(other,original);
    const fresh=await send('lookup',{url,want});
    assert.equal(fresh.preview.text,'Width 2');
    assert.equal(opens,2);
  }
});

test('browse reserves only its own tab and does not inherit or leak deltas',async()=>{
  let release,seq=0;
  const send=clientFor(async(method,args)=>{
    if(method==='page.waitFor') return new Promise(res=>{release=()=>res({satisfied:true})});
    return feed('r'+ ++seq,cards());
  });
  const sessionId='one',read=()=>send('list_items',{sessionId});
  await read();
  assert.ok((await read()).delta);
  const running=send('browse',{sessionId,steps:[{op:'wait_for',text:'ready'},{op:'list_items'}]});
  assert.equal((await read()).reason,'browse_busy');
  assert.equal((await send('session_finish')).reason,'browse_busy');
  assert.ok((await send('list_items',{sessionId:'two'})).items.length);
  release();
  const r=await running;
  assert.equal(r.results[1].items.length,18);
  assert.equal((await read()).delta,undefined);
});

test('invalid focus gets a targeted correction before navigation, while ordinary URLs need no fields',async()=>{
  const calls=[];
  const handle=createMcpHandler(async(method,params)=>{calls.push({method,params});return {id:'tab'}});
  const open=args=>handle(msg('tools/call',1,{name:'session_open',arguments:args}));
  const url='https://example.test/collection';
  const bad=await open({url,focus:true,want:['Title']});
  assert.match(bad.error.message,/focus.*array.*want/);
  assert.equal(calls.length,0);
  await open({url});
  await open({url,want:['Title']});
  assert.deepEqual(calls.map(c=>c.params),[{url,preview:true},{url,preview:true,want:['Title']}]);
});

test('recovery hints are specific to idle diagnostics or a readable page with no pairs',async()=>{
  const idle={status:'ok',sessions:[],waiting:[]};
  const status=async data=>runTool('browser_status',{},async()=>data);
  assert.match((await status(idle)).hint,/session_open.*want/);
  for(const extra of [{waiting:['ticket']},{sessions:[{id:'tab'}]},{blocked:true},{error:'offline'}])
    assert.equal((await status({...idle,...extra})).hint,undefined);
  const facts={found:[],check:[],missing:['sample'],hint:'original'};
  const preview={text:'An excerpt'};
  const open=extra=>runTool('session_open',{url:'https://example.test/',want:['sample']},
    async()=>({id:'tab',facts,preview,...extra}));
  assert.match((await open({})).facts.hint,/cite url.*read_facts/);
  for(const extra of [{preview:undefined},{blocked:true},{hint:'stop'},{facts:{...facts,loading:true}},
    {status:403},{status:404},{status:500},{confirmationRequired:true},
    {facts:{...facts,unavailable:'document_changed'}},{facts:{...facts,next:{locator:{text:'Expand'}}}},
    {facts:{...facts,check:[{field:'sample'}]}},{facts:{...facts,found:[{field:'sample'}]}}])
    assert.equal((await open(extra)).facts.hint,'original');
});

test('invalid target/unknown tool/unsafe arguments fail before any RPC',async()=>{
  const called=[];const h=createMcpHandler(async(method,params)=>{called.push([method,params]);return {ok:true};});
  assert.equal((await h(msg('tools/call',1,{name:'imaginary',arguments:{}}))).error.code,-32602);
  assert.equal((await h(msg('tools/call',2,{name:'click',arguments:{sessionId:'a',locator:{css:'#a'},ref:'e1'}}))).error.code,-32602);
  assert.equal((await h(msg('tools/call',3,{name:'session_open',arguments:{url:'file:///etc/passwd'}}))).error.code,-32602);
  assert.equal((await h(msg('tools/call',4,{name:'click',arguments:{sessionId:'a',locator:{css:'#a'},arbitrary:true}}))).error.code,-32602);
  const invalid = async (name,args) => (await h(msg('tools/call',5,{name,arguments:args}))).error.message;
  assert.match(await invalid('snapshot',{sessionId:'s',limit:150}), /limit must be 1 to 100/);
  assert.match(await invalid('session_finish',{sessionId:'s'}), /takes no arguments.*\{\}/);
  assert.match(await invalid('read_text',{sessionId:'s',locator:{selector:'div'}}), /exactly one of .*css/);
  assert.match(await invalid('navigate',{sessionId:'s',url:'https://x.test',bad:true}), /accepts .*url/);
  for (const focus of ['city',[],[4],[' '],['a'.repeat(81)],Array(7).fill('a')]) {
    assert.match(await invalid('session_open',{url:'https://x.test',focus}), /focus/);
  }
  assert.match(await invalid('navigate',{sessionId:'s',url:'https://x.test',focus:['city'],preview:false}), /requires preview/);
  assert.match(await invalid('read_table',{sessionId:'s',where:'X|Y'}), /rowTerms/);
  for (const rowTerms of [[],[''],[42],Array(25).fill('Z')]) {
    assert.match(await invalid('read_table',{sessionId:'s',rowTerms}), /rowTerms/);
  }
  assert.equal(called.length,0);
});
test('navigation distinguishes ready error pages from a passed interstitial',async()=>{
  const open=payload=>runTool('session_open',{url:'https://x.test'},async()=>payload);
  assert.match((await open({status:402,pageState:{state:'ready'}})).hint,/HTTP 402/);
  assert.match((await open({status:404})).hint,/observed link/);
  assert.equal((await open({status:403,interstitial:'passed'})).hint,undefined);
  assert.equal((await open({status:403,hint:'do not retry'})).hint,'do not retry');
});
test('read_text can find literal evidence on the current page without reading it in chunks',async()=>{
  const calls=[];
  const read=args=>runTool('read_text',{sessionId:'s',...args},async (method,params)=>{
    calls.push({method,params});
    return {value:'Terms [A] 18+'+' '.repeat(30)+'intro '.repeat(1300)+'terms [A] 21+ outdoors'};
  });
  const r=await read({query:'terms [a]'});
  assert.deepEqual(calls,[{method:'page.extract',params:{sessionId:'s',query:'terms [a]',locator:{css:'body'},read:'text',learn:false}}]);
  assert.equal(r.matches.length,2);
  assert.match(r.matches[1],/21\+ outdoors/);
  assert.equal(r.value,undefined);
  assert.deepEqual((await read({query:'not here'})).matches,[]);
  for(const invalid of [{ref:'e1'},{locator:{role:'row'}},{read:'value'},{query:'  '},{query:'a'.repeat(121)}])
    await assert.rejects(read({query:'terms',...invalid}),/query/);
  assert.equal(calls.length,2);
  const near=await read({query:'outdoors age terms'});
  assert.deepEqual(near.matches,[]);
  assert.match(near.related[0],/21\+ outdoors/);
});
test('a passage limit never becomes a bulk element request and tabular boundaries survive',async()=>{
  const read=limit=>runTool('read_text',{sessionId:'s',query:'Team Dawn',all:true,limit},async (_,params)=>{
    assert.equal(params.all,undefined);
    assert.equal(params.limit,undefined);
    return {value:('Team\tDawn\nScore\t72\n'+'x'.repeat(380)).repeat(9)};
  });
  const result=await read(1200);
  assert.equal(result.matches.length,6);
  assert.match(result.matches[0],/Team\tDawn\nScore\t72/);
  assert.equal((await read(1)).matches.length,1);
  assert.throws(()=>validateToolInput('read_text',{sessionId:'s',ref:'e1',all:true,limit:500}),/300/);
});

test('batch reads share one observation, merge close hits and reserve a passage for later terms',async()=>{
  const calls=[];
  const invoke=args=>runTool('read_text',{sessionId:'s',...args},async (method,params)=>{
    calls.push({method,params});
    return {value:'Red seat 8. Blue seat 9. '+'Green '.repeat(1100)+'Lower-deck 55.'};
  });
  const queries=['Red','Blue','Green','Lower deck','Upper'];
  const r=await invoke({frame:'view',queries});
  assert.equal(calls.length,1);
  assert.equal(calls[0].params.frame,'view');
  assert.deepEqual(calls[0].params.queries,queries);
  assert.equal(r.value,undefined);
  assert.deepEqual(r.missing,['Upper']);
  assert.equal(r.matches.length,2);
  assert.match(r.matches[0],/Red seat 8.*Blue seat 9/);
  assert.match(r.matches[1],/Lower-deck 55/);
  for(const a of [{query:'bad'},{ref:'e22'},{queries:[]},{queries:[8]},{queries:Array(7).fill('A')},{queries:['X'.repeat(81)]}])
    await assert.rejects(invoke({queries,...a}),/queries/);
  assert.equal(calls.length,1);
});

test('a redundant text mode is harmless in a passage search while other read modes remain invalid',async()=>{
  for (const q of [{query:'cost'},{queries:['cost','fee']}]) {
    const args={sessionId:'s',...q};
    const calls=[];
    const read=a=>runTool('read_text',a,async(method,params)=>{calls.push({method,params});return {value:'cost 10'}});
    assert.deepEqual(await read({...args,read:'text'}),await read(args));
    assert.deepEqual(calls[0],calls[1]);
    await assert.rejects(read({...args,read:'attribute'}),/quer/);
    assert.equal(calls.length,2);
  }
});

test('multi-phrase reads tolerate a generous limit and cap results after merging passages',async()=>{
  const body='cost 10'+' filler'.repeat(120)+' fee 20';
  const get=limit=>runTool('read_text',{sessionId:'s',queries:['cost','fee'],limit},async()=>({value:body}));
  assert.equal((await get(30)).matches.length,2);
  const short=await get(1);
  assert.equal(short.matches.length,1);
  assert.equal(short.truncated,true);
});

test('passages finish nearby rows without appending an unlimited paragraph',async()=>{
  const body='About\nSeats\n'+'x'.repeat(136)+'\nRemaining:\t250 available\n'+'z'.repeat(20000);
  const call=async()=>({value:body});
  const read=await runTool('read_text',{sessionId:'s',queries:['Seats']},call);
  assert.match(read.matches[0],/Remaining:\t250 available/);
  assert.ok(read.matches[0].length < 300);
});

test('a read script error suggests structured reads without re-running the command',async()=>{
  let calls=0;
  const failed=await runTool('run_script',{sessionId:'s',source:'return ('},async()=>{
    calls++;
    return {ok:false,reason:'script_error',error:'SyntaxError'};
  });
  assert.equal(calls,1);
  assert.equal(failed.ok,false);
  assert.match(failed.hint,/read_text.*section/);
});
test('MCP actions relay unchanged to the shared safety engine (no hidden approval)',async()=>{
  const calls=[];
  const h=createMcpHandler(async(method,params)=>{
    calls.push({method,params});
    return method==='page.click'?{ok:false,confirmationRequired:true,execution:'not_started',risk:'external_write'}:{ok:true,execution:'completed'};
  });
  const click=await h(msg('tools/call',1,{name:'click',arguments:{sessionId:'s',ref:'e27'}}));
  assert.equal(calls[0].method,'page.click');
  assert.equal(calls[0].params.confirmed,undefined);
  assert.equal(click.result.isError,true);
  assert.equal(JSON.parse(click.result.content[0].text).confirmationRequired,true);
  assert.match(JSON.parse(click.result.content[0].text).hint,/Only the user/);
  const done=await h(msg('tools/call',2,{name:'run_saved_action',arguments:{sessionId:'s',actionId:'read_facts'}}));
  assert.equal(done.result.isError,false);
  assert.equal(calls[1].method,'action.run');
  assert.equal(calls[1].params.confirmed,false);
});
test('smart scroll accumulates unique items over bounded rounds and never sends writes',async()=>{
  const calls=[];let i=0;
  const result=await runTool('smart_scroll',{sessionId:'s',rounds:3,limit:4},async(method,params)=>{
    calls.push(method);
    if(method==='page.scroll')return {ok:true};
    i++;
    return {found:true,items:[{title:'A',href:'https://x/a',text:'A'},{title:String(i),href:'https://x/'+i,text:String(i)}]};
  });
  assert.equal(result.ok,true);
  assert.equal(result.items.length,4);
  assert.ok(calls.every(x=>x==='page.list'||x==='page.scroll'));
  assert.equal(calls.filter(x=>x==='page.scroll').length,2);
});
test('stdio wire contains only JSON-RPC and exits after stdin closes',async()=>{
  const child=spawn(process.execPath,['scripts/mcp-server.mjs'],{stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8');child.stdout.on('data',d=>stdout+=d);
  child.stderr.setEncoding('utf8');child.stderr.on('data',d=>stderr+=d);
  child.stdin.write(JSON.stringify(msg('initialize',1,{protocolVersion:'2025-06-18',clientInfo:{name:'test',version:'1'},capabilities:{}}))+'\n');
  child.stdin.write(JSON.stringify(msg('tools/list',2))+'\n');
  child.stdin.write(JSON.stringify(msg('ping',3))+'\n');
  child.stdin.end();
  const exit=await Promise.race([new Promise(r=>child.on('exit',code=>r(code))),new Promise((_,rej)=>setTimeout(()=>{child.kill();rej(new Error('stdio exit timeout'))},5000))]);
  assert.equal(exit,0,stderr);
  const events=stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e=>e.id).sort(),[1,2,3]);
  assert.equal(events.find(e=>e.id===2).result.tools.length,TOOLS.length);
});
test('read and navigation tools reach the daemon with narrowing arguments',async()=>{
  const calls=[];const call=async(method,params)=>{calls.push({method,params});return {ok:true};};
  await runTool('read_text',{sessionId:'s',locator:{css:'.temp'},nth:1,all:true},call);
  assert.deepEqual(calls[0],{method:'page.extract',params:{sessionId:'s',locator:{css:'.temp'},nth:1,all:true,read:'text',learn:false}});
  await runTool('navigate',{sessionId:'s',url:'https://example.com/'},call);
  assert.equal(calls[1].method,'page.goto');
  await runTool('click',{sessionId:'s',locator:{role:'link',name:'hide'},nth:2,within:'Top'},call);
  assert.deepEqual(calls[2].params,{sessionId:'s',locator:{role:'link',name:'hide'},nth:2,within:'Top',preview:true});
  for(const [name,args] of [
    ['read_text',{sessionId:'s',ref:'e1',nth:0}],
    ['read_text',{sessionId:'s',locator:{css:'a'},read:'html'}],
    ['navigate',{sessionId:'s',url:'file:///etc/passwd'}],
    ['wait_for',{sessionId:'s'}],
  ]) assert.throws(()=>validateToolInput(name,args),undefined,name);
  assert.equal(calls.length,3);
});
test('daemon guidance is translated from CLI flags to tool arguments',async()=>{
  assert.deepEqual(locatorFromCliFlags('--role button --name "Save \\"all\\"" --exact'),{role:'button',name:'Save "all"',exact:true});
  assert.equal(locatorFromCliFlags('free text'),null);
  const ambiguous=await runTool('click',{sessionId:'s',locator:{role:'link',name:'hide'}},async()=>({ok:false,ambiguous:true,
    hint:'Several visible elements match. Re-run with --nth N (from candidates), --within "<heading/section text>", or a more specific locator.'}));
  assert.equal(/--nth|--within/.test(ambiguous.hint),false);
  assert.match(ambiguous.hint,/\bnth\b.*\bwithin\b/);
  const snap=await runTool('snapshot',{sessionId:'s'},async()=>({snapshot:{url:'https://x/'+'a'.repeat(400),collapsed:[{tag:'a',name:'More',use:'--text "More" --exact'}]}}));
  assert.deepEqual(snap.snapshot.collapsed[0],{tag:'a',name:'More',locator:{text:'More',exact:true}});
  assert.equal(snap.snapshot.url.length,410); // page URLs stay whole outside listings
});
test('session listings keep long URLs short',async()=>{
  const long='https://accounts.example/signin?'+'q'.repeat(2000);
  const status=await runTool('browser_status',{},async()=>({status:'ok',sessions:[{id:'a',url:long},{id:'b',url:'https://x/'}]}));
  assert.equal(status.sessions[0].url.length,201);
  assert.equal(status.sessions[0].urlTruncated,true);
  assert.deepEqual(status.sessions[1],{id:'b',url:'https://x/'});
});
test('MCP results stay small: session id alias, short close, capped long text',async()=>{
  const open=await runTool('session_open',{url:'https://x.test/'},async()=>({id:'task_1',title:'t'.repeat(500)}));
  assert.equal(open.sessionId,'task_1');assert.equal(open.title.length,161);
  const closed=await runTool('session_close',{sessionId:'task_1'},async()=>({closed:'task_1',learning:{journal:'x'.repeat(900),learningPending:false},requestId:'r'}));
  assert.deepEqual(closed,{ok:true,closed:'task_1',requestId:'r'});
  const read=await runTool('read_text',{sessionId:'s',locator:{css:'body'}},async()=>({value:'v'.repeat(9000)}));
  assert.equal(read.value.length,6000);assert.deepEqual([read.totalLength,read.nextOffset],[9000,6000]);
  const rest=await runTool('read_text',{sessionId:'s',locator:{css:'body'},offset:6000},async()=>({value:'v'.repeat(9000)}));
  assert.equal(rest.value.length,3000);assert.equal(rest.nextOffset,undefined);
});
