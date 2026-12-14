import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { browserOptions } from './browser-options.mjs';
import { attachFiles, fileInputs } from '../src/engine/attachments.ts';
import { frameView } from '../src/browserd/frame-view.ts';
import { referencesFor } from '../src/runtime/references.ts';
import { captureSnapshot } from '../src/runtime/snapshot.ts';
import { mapCommandToRpc } from '../scripts/webctl-rpc.mjs';
import { runTool } from '../scripts/mcp-tools.mjs';

let browser, root, video, second, picture;
test.before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'hb-files-'));
  video = path.join(root, '영상 one.mp4');
  second = path.join(root, 'two.MOV');
  picture = path.join(root, 'image.png');
  for (const file of [video, second, picture]) await fs.writeFile(file, 'fixture');
  browser = await chromium.launch(browserOptions());
});
test.after(async () => {
  await browser?.close();
  if (root) await fs.rm(root, {recursive:true, force:true});
});
async function fixture(t, html) {
  const page = await browser.newPage();
  t.after(() => page.context().close());
  await page.setContent(html);
  return page;
}
const trigger = async page => (await captureSnapshot(page, {references:referencesFor(page),limit:10}))
  .elements.find(el => el.name === 'Select files').ref;

test('hidden inputs have stable refs, selection is scoped and paths stay local', async t => {
  const page = await fixture(t, '<input type=file hidden accept="image/*"><input type=file hidden aria-label="Movie" accept="video/*" multiple>');
  const {inputs} = await fileInputs(page);
  assert.equal(inputs.length, 2);
  const {ref} = inputs[1];
  assert.equal((await fileInputs(page)).inputs[1].ref, ref);
  assert.equal(inputs[1].hidden, true);
  const args = {ref,files:[video,second],confirmed:true};
  const r = await attachFiles(page, args);
  assert.equal(r.outcome, 'FILES_SELECTED', JSON.stringify(r));
  assert.equal(r.count, 2);
  assert.equal(r.bytes, 14);
  assert.equal(JSON.stringify(r).includes(path.basename(video)), false);
  assert.deepEqual(await page.locator('input').evaluateAll(els => els.map(el=>el.files.length)),[0,2]);
  assert.equal((await attachFiles(page, args)).reason,'files_already_selected');
});

test('confirmation precedes filesystem access and changes, including file chooser', async t => {
  const page = await fixture(t, '<button onclick="window.clicked=true">Select files</button>');
  const ref = await trigger(page);
  for (const path of [video, 'missing']) {
    const r = await attachFiles(page, {ref,files:[path],chooser:true});
    assert.equal(r.confirmationRequired,true);
    assert.equal(r.execution,'not_started');
  }
  assert.equal(await page.evaluate(()=>window.clicked),undefined);
});

test('invalid files, disabled inputs, unsupported types, directories and duplicates fail closed', async t => {
  const page = await fixture(t,'<input type=file accept=".mp4"><input type=file disabled><input type=file webkitdirectory>');
  const {inputs} = await fileInputs(page);
  for (const [i, files, reason] of [
    [0,[picture],'file_type_not_accepted'], [0,[video,second],'multiple_not_allowed'],
    [0,[video,video],'duplicate_file'], [0,[root],'file_unavailable'], [0,[path.join(root,'absent.mp4')],'file_unavailable'],
    [0,['relative.mp4'],'absolute_local_path_required'], [1,[video],'file_input_unavailable'], [2,[video],'file_input_unavailable'],
  ]) {
    const r=await attachFiles(page,{ref:inputs[i].ref,files,confirmed:true});
    assert.equal(r.reason,reason,JSON.stringify(r));
    assert.equal(r.execution,'not_started');
    assert.ok(!JSON.stringify(r).includes(path.basename(root)));
  }
  assert.equal(await page.locator('input').first().evaluate(el=>el.files.length),0);
});

test('file picker created by a visible button is captured, with no native dialog or extra tab',async t=>{
  const page=await fixture(t,`<button id=pick>Select files</button>
    <script>pick.onclick = () => {
      const input = document.createElement('input');
      input.type='file';input.hidden=true;input.accept='video/mp4';
      document.body.appendChild(input);
      input.onchange=()=>{window.chosen=input.files[0].name; input.value='';input.remove()};
      input.click();
    }</script>`);
  const r=await attachFiles(page,{ref:await trigger(page),files:[video],confirmed:true,chooser:true});
  assert.equal(r.proof,'selection_event',JSON.stringify(r));
  assert.equal(await page.evaluate(()=>window.chosen),path.basename(video));
  assert.equal(page.context().pages().length,1);
  assert.equal(page.listenerCount('filechooser'),0);
});

test('a reference cannot move across tabs, frames, replaced controls or file type changes',async t=>{
  const page=await fixture(t,'<iframe name=widget srcdoc="<input type=file>"></iframe><input type=file>');
  const other=await fixture(t,'<input type=file>');
  const inner=frameView(page,page.frame({name:'widget'}));
  const args={ref:(await fileInputs(inner)).inputs[0].ref,files:[video],confirmed:true};
  assert.equal((await attachFiles(other,args)).reason,'stale_ref');
  assert.equal((await attachFiles(page,args)).reason,'wrong_file_frame');
  assert.equal((await attachFiles(inner,args)).outcome,'FILES_SELECTED');
  args.ref=(await fileInputs(page)).inputs[0].ref;
  await page.locator('input').evaluate(el=>el.accept='image/*');
  assert.equal((await attachFiles(page,args)).reason,'stale_ref');
  args.ref=(await fileInputs(page)).inputs[0].ref;
  await page.locator('input').evaluate(el=>el.replaceWith(el.cloneNode()));
  assert.equal((await attachFiles(page,args)).reason,'stale_ref');
});

test('a submit button cannot serve as a chooser trigger',async t=>{
  const page=await fixture(t,'<form onsubmit="window.sent=true;return false"><button>Select files</button></form>');
  const r=await attachFiles(page,{ref:await trigger(page),files:[video],confirmed:true,chooser:true});
  assert.equal(r.reason,'unsafe_file_trigger');
  assert.equal(await page.evaluate(()=>window.sent),undefined);
});

test('CLI and MCP address the same frame, approval and paths', async () => {
  const args={ref:'e123',sessionId:'s',files:[video],frame:'widget',confirmed:true,chooser:true};
  const flags={session:'s',file:video,ref:'e123',frame:'widget'};
  const cli=mapCommandToRpc(['attach-files'],flags,new Set(['chooser','confirm']));
  assert.deepEqual(cli,{method:'page.attachFiles',params:args});
  let rpc;
  await runTool('attach_files',args,async(method,params)=>{rpc={method,params};return {ok:true}});
  assert.deepEqual(rpc,cli);
  assert.throws(()=>mapCommandToRpc(['attach-files'],{...flags,css:'input'},new Set()));
  assert.throws(()=>mapCommandToRpc(['attach-files'],{...flags,input:'{}'},new Set()));
  const inputFile=path.join(root,'list.json');
  await fs.writeFile(inputFile, '\uFEFF'+JSON.stringify({files:[video,second]}));
  const multi=mapCommandToRpc(['attach-files'],{session:'s',ref:'e1','input-file':inputFile},new Set());
  assert.deepEqual(multi.params.files,[video,second]);
  assert.equal(multi.params.confirmed,false);
});
