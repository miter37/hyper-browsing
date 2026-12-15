import test from "node:test";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { getConfig } from "../src/config.ts";
import { DEFAULT_SWEEP } from "../src/browserd/session-store.ts";
import { BrowserDaemon } from "../src/browserd/server.ts";
import { ProfileCatalog, selectProfile } from "../src/browserd/profile-catalog.ts";
import { postRpc } from "../scripts/rpc-transport.mjs";
import { mapCommandToRpc } from "../scripts/webctl-rpc.mjs";
import { runTool } from "../scripts/mcp-tools.mjs";

test("profile matches are exact and unambiguous", () => {
  const items = [{directory:"Default",displayName:"Work"}, {directory:"Profile 1",displayName:"Work"}];
  assert.throws(() => selectProfile(items, "Work"), /Ambiguous/);
  assert.throws(() => selectProfile(items, "Wo"), /Unknown/);
  assert.equal(selectProfile(items, "profile 1"), items[1]);
});

test("a named installation default keeps one physical profile across repeated opens", async t => {
  const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), "hb-named-"));
  t.after(() => fs.rm(runtimeDir, {recursive:true,force:true}));
  const config = { ...getConfig(), runtimeDir, chromeProfileName:"QA-Workspace",
    chromeUserDataDir:undefined, chromeProfileStrategy:"managed" };
  const root = path.join(runtimeDir, "chrome-profiles", "QA-Workspace-user-data");
  await fs.mkdir(path.join(root, "Default"), {recursive:true});
  await fs.writeFile(path.join(root, "Local State"), JSON.stringify({profile:{info_cache:{Default:{name:"QA-Workspace"}}}}));
  const catalog = new ProfileCatalog(config);
  assert.equal(await catalog.resolve({}), config);
  assert.equal(await catalog.resolve({}, "QA-Workspace"), config);
});

test("fast CLI and MCP pass profile and concurrency options", async () => {
  const args = {url:"https://example.org", profile:"Research", isolated:true, additional:true};
  const fast = mapCommandToRpc(["session","open"], args, new Set(["isolated","new-tab"]));
  const mcp = await runTool("session_open", args, async (method,params)=>({method,params}));
  assert.equal(fast.method,mcp.method);
  assert.deepEqual(JSON.parse(JSON.stringify(fast.params)),args);
  assert.deepEqual(mcp.params,{...args,preview:true});
  const plain = await runTool("session_open", {...args,preview:false}, async (method,params)=>({method,params}));
  assert.deepEqual(plain.params,{...args,preview:false});
  assert.equal(await runTool("session_finish", {}, async method=>method), "session.closeAll");
  assert.equal(mapCommandToRpc(["session","wait"], {ticket:"q"}, new Set()).method, "session.wait");
  const resumed = await runTool("session_wait", {ticket:"q"}, async (method,params) => {
    assert.equal(method,"session.wait");
    assert.equal(params.ticket,"q");
    return {id:"returned",resumed:true};
  });
  assert.equal(resumed.sessionId,"returned");
});

test("named Chrome profiles, task reuse, concurrent windows and final shutdown", {timeout: 120000}, async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),"hb-profiles-"));
  const runtimeDir = path.join(tmp,"runtime");
  const root = path.join(runtimeDir,"chrome-profiles","Default-user-data");
  const names = {Default:"Work", "Profile 1":"Studio", "Profile 2":"Research"};
  const cache = {};
  for (const [directory,name] of Object.entries(names)) {
    await fs.mkdir(path.join(root,directory),{recursive:true});
    await fs.writeFile(path.join(root,directory,"Preferences"),JSON.stringify({profile:{name}}));
    cache[directory] = {name};
  }
  const state = JSON.stringify({profile:{info_cache:cache}});
  await fs.writeFile(path.join(root,"Local State"),state);
  await fs.writeFile(path.join(runtimeDir,"profile-preference.json"), JSON.stringify({
    userDataDir:root, profileDirectory:"Profile 2", profileName:"Research",
  }));
  const site = http.createServer((req,res) => {
    res.setHeader("Content-Type","text/html");
    res.end(`<title>${req.url}</title><h1>${req.url}</h1><a href="/popup" target="_blank" rel="opener">open</a>`);
  });
  await new Promise(r => site.listen(0,"127.0.0.1",r));
  const url = "http://127.0.0.1:" + site.address().port;
  const config = {...getConfig(),runtimeDir,port:0,headless:true,cdpPort:undefined,chromeUserDataDir:undefined,chromeProfileName:undefined};
  const daemon = new BrowserDaemon(config);
  await daemon.start();
  const endpoint = "http://127.0.0.1:" + daemon.server.address().port;
  const token = (await fs.readFile(path.join(runtimeDir,"browserd.token"),"utf8")).trim();
  const rpc = async (owner,method,params={}) => {
    const r = await postRpc({endpoint,token,method,params:{owner,...params}});
    if (!r.rpcOk) throw Object.assign(new Error(r.result.error), {execution:r.result.execution});
    return r.result;
  };
  const open = (owner,profile,page,additional=false) => rpc(owner,"session.open",{url:url+page,profile,additional});
  t.after(async () => {
    for (const worker of daemon.allWorkers()) await worker.chrome.quitManaged().catch(()=>{});
    await daemon.stop();
    site.close();
    await fs.rm(tmp,{recursive:true,force:true,maxRetries:5});
  });
  assert.equal((await rpc("A","browser.profiles")).profiles.filter(p=>p.managed).length,3);
  await assert.rejects(open("A","Missing","/wrong"),{execution:"not_started"});
  assert.equal((await rpc("A","browser.status")).instances.length,0);
  const renamed = JSON.parse(state);
  renamed.profile.info_cache.Default.name = "Renamed";
  await fs.writeFile(path.join(root,"Local State"),JSON.stringify(renamed));
  const refreshed = await rpc("A","browser.profiles");
  assert.ok(refreshed.profiles.some(p => p.displayName === "Renamed"));
  await assert.rejects(open("A","Work","/stale"),{execution:"not_started"});
  await fs.writeFile(path.join(root,"Local State"),state);
  const [a,b,c,d] = await Promise.all([open("A","Work","/a"),open("B","Work","/b"),open("C","Studio","/c"),open("D",undefined,"/d")]);
  assert.deepEqual([a.profile,b.profile,c.profile,d.profile],["Work","Work","Studio","Research"]);
  const live = daemon.allWorkers().filter(w=>w.context);
  assert.equal(live.length,3);
  const pids = live.map(w=>w.chrome.getState().pid);
  assert.equal(new Set(pids).size,3);
  for (const w of live) {
    const s = w.chrome.getState();
    assert.equal(names[s.profileDirectory],s.displayName);
    assert.equal(w.context.pages().length,s.displayName === "Work" ? 2 : 1);
    assert.ok(!w.context.pages().some(p=>p.url()==="about:blank"));
  }
  assert.notEqual(a.id,b.id);
  const display = live.find(w => w.sessions.has(a.id)).chrome.getState().headless ? "hide" : "reveal";
  assert.equal((await rpc("A","browser." + display,{sessionId:a.id})).status,"unchanged");
  await assert.rejects(rpc("A", display === "hide" ? "browser.reveal" : "browser.hide", {sessionId:a.id}), /Another task/);
  // Saturate only this profile. Two waiters compete for the next slot while an unrelated
  // profile continues. No close, wait or session cleanup may hold the other side's gate.
  const maxTabs = DEFAULT_SWEEP.maxTabs;
  DEFAULT_SWEEP.maxTabs = 2;
  try {
    const q1 = await open("first","Work","/first");
    const q2 = await open("second","Work","/second");
    assert.equal(q1.position,1);
    assert.equal(q2.position,2);
    assert.equal(q1.execution,"not_started");
    assert.equal((await open("first","Work","/repeat")).ticket,q1.ticket);
    await assert.rejects(rpc("second","session.wait",{ticket:q1.ticket}),{execution:"not_started"});
    const cancel = await rpc("cancel","session.open",{profile:"Work",url:url+"/never",isolated:true});
    assert.equal(live.find(w=>w.sessions.has(a.id)).isolatedPool,undefined);
    const cancelled = rpc("cancel","session.wait",{ticket:cancel.ticket});
    const rejection = assert.rejects(cancelled,{execution:"not_started"});
    await rpc("cancel","session.closeAll");
    await rejection;
    assert.equal((await rpc("C","session.list"))[0].id,c.id);
    const waitingSecond = rpc("second","session.wait",{ticket:q2.ticket});
    const waitingFirst = rpc("first","session.wait",{ticket:q1.ticket});
    await rpc("A","session.close",{sessionId:a.id});
    const first = await waitingFirst;
    assert.ok(first.resumed && first.url.endsWith("/first"));
    assert.equal((await rpc("second","browser.status")).waiting[0].position,1);
    assert.equal((await rpc("second","session.list")).length,0);
    await rpc("first","session.closeAll");
    const second = await waitingSecond;
    assert.ok(second.resumed && second.url.endsWith("/second"));
    await assert.rejects(rpc("second","session.wait",{ticket:q2.ticket}),{execution:"not_started"});
    await rpc("second","session.closeAll");
    Object.assign(a,await open("A","Work","/a"));
  } finally {
    DEFAULT_SWEEP.maxTabs = maxTabs;
  }
  await assert.rejects(rpc("A","session.close",{sessionId:b.id}), /another task/);
  await assert.rejects(rpc("A","browser.repair",{sessionId:a.id}), /Another task/);
  const [repeat,next] = await Promise.all([open("A","Default","/again"),open("A","Work","/next")]);
  assert.equal(repeat.id,a.id);
  assert.equal(next.id,a.id);
  const extra = await open("A","Work","/extra",true);
  assert.notEqual(extra.id,a.id);
  const worker = live.find(w => w.sessions.has(a.id));
  const page = worker.sessions.get(a.id);
  await Promise.all([page.waitForEvent("popup"),page.locator("a").click()]);
  await new Promise(r => setTimeout(r,150));
  assert.equal((await rpc("A","session.list")).length,3);
  const last = await open("A","Work","/limit",true);
  await assert.rejects(open("A","Work","/overflow",true),{execution:"not_started"});
  assert.equal(worker.context.pages().length,5);
  await rpc("A","session.close",{sessionId:last.id});
  const closed = await rpc("A","session.close",{sessionId:a.id});
  assert.equal(closed.closedPopups.length,1);
  assert.equal(closed.browserClosed,false);
  assert.deepEqual((await rpc("A","session.closeAll")).closed,[extra.id]);
  assert.equal(worker.context.pages().length,1);
  assert.equal((await rpc("B","session.list"))[0].id,b.id);
  const exited = spawnSync(process.execPath, ["-e",""], {windowsHide:true});
  assert.equal(exited.status, 0);
  const orphan = `mcp-${exited.pid}-${randomUUID()}`;
  const survivor = `mcp-${process.pid}-${randomUUID()}`;
  await open(survivor,"Work","/survivor");
  await open(orphan,"Work","/gone");
  await worker.reapDisconnected();
  assert.equal((await rpc(orphan,"session.list")).length,0);
  assert.equal((await rpc(survivor,"session.list")).length,1);
  assert.equal((await rpc("B","session.list"))[0].id,b.id);
  await rpc(survivor,"session.closeAll");
  assert.equal((await rpc("B","session.close",{sessionId:b.id})).browserClosed,true);
  await rpc("C","session.closeAll");
  const abandoned = live.find(w=>w.sessions?.has(d.id));
  abandoned.sessions.lastUsed.set(d.id, Date.now() - 24 * 3600000);
  await abandoned.sweepTabs();
  await abandoned.releaseIdle();
  assert.equal((await rpc("A","browser.status")).instances.length,0);
  for (const pid of pids) assert.throws(()=>process.kill(pid,0));
  assert.equal(await fs.readFile(path.join(root,"Local State"),"utf8"),state);
});

test("fast CLI scopes reads and actions to the chosen frame", () => {
  const frame = "@frame-example";
  const flags = { session: "s", frame, selector: "#panel", offset: "250" };
  const list = mapCommandToRpc(["list"], flags, new Set());
  assert.equal(list.params.offset, "250");
  assert.equal(list.params.selector, "#panel");
  for (const command of ["list", "snapshot", "wait-for", "verify", "scroll", "click"]) {
    assert.equal(mapCommandToRpc([command], { ...flags, css: "button" }, new Set()).params.frame, frame);
  }
  assert.throws(() => mapCommandToRpc(["snapshot"], {}, new Set(["frame"])), /Missing --frame/);
  assert.throws(() => mapCommandToRpc(["session", "open"], flags, new Set()), /does not accept --frame/);
});

test("a missing close acknowledgement cannot hold the profile indefinitely", async () => {
  const { closeWithin } = await import("../src/browserd/close-timeout.ts");
  await assert.rejects(closeWithin(new Promise(() => {}), 20), /timed out/);
  assert.equal(await closeWithin(Promise.resolve("closed")), "closed");
});
