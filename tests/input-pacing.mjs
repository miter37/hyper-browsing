import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { browserOptions } from './browser-options.mjs';
import { executePrimitive } from '../src/engine/execute.ts';
import { runBatch } from '../src/engine/batch.ts';
import { inputDelay, sampleInputDelayMs } from '../src/engine/input-pacing.ts';

async function fixture(t,html){const browser=await chromium.launch(browserOptions());const page=await browser.newPage();await page.setContent(html);t.after(()=>browser.close());return page;}

test('half the draws skip spacing and the other half cover every integer from 250 through 500', () => {
  const skipped = sampleInputDelayMs(max => { assert.equal(max, 2); return 0; });
  assert.equal(skipped, 0);
  for (let offset = 0; offset <= 250; offset++) {
    const bounds = [];
    const delay = sampleInputDelayMs(max => {
      bounds.push(max);
      return bounds.length === 1 ? 1 : offset;
    });
    assert.deepEqual(bounds, [2, 251]);
    assert.equal(delay, 250 + offset);
  }
});

test('zero spacing still checks the current value before Enter', async t => {
  t.mock.method(inputDelay, 'sampleMs', () => 0);
  const page = await fixture(t, `<form onsubmit="event.preventDefault();window.sent=true">
    <input id="q" type="search" oninput="this.value='changed'"><button>Search</button></form>`);
  const result = await executePrimitive(page, 'fill', {locator:{css:'#q'}, value:'query', submit:true});
  assert.equal(result.reason, 'value_mismatch');
  assert.equal(result.submitted, false);
  assert.equal(await page.evaluate(() => window.sent), undefined);
});

test('first fill and its Enter submission each receive an input pause',async t=>{
 t.mock.method(inputDelay, 'sampleMs', () => 250);
 const page=await fixture(t,'<form onsubmit="event.preventDefault();window.submittedAt=Date.now()"><input id="q" type="search" oninput="window.inputAt=Date.now()"><button>Search</button></form>');await page.evaluate(()=>window.startedAt=Date.now());
 const result=await executePrimitive(page,'fill',{locator:{css:'#q'},value:'query',submit:true});assert.equal(result.ok,true);
 const times=await page.evaluate(()=>({start:window.startedAt,input:window.inputAt,submit:window.submittedAt}));assert.ok(times.input-times.start>=240,JSON.stringify(times));assert.ok(times.submit-times.input>=240,JSON.stringify(times));
});

test('a value changed during submission pause is checked again and never submitted',async t=>{
 t.mock.method(inputDelay, 'sampleMs', () => 250);
 const page=await fixture(t,'<form onsubmit="event.preventDefault();window.submitted=1"><input id="q" type="search" oninput="setTimeout(()=>this.value=\'changed\',200)"><button>Search</button></form>');
 const result=await executePrimitive(page,'fill',{locator:{css:'#q'},value:'requested',submit:true});assert.equal(result.reason,'value_mismatch');assert.equal(result.submitted,false);assert.equal(await page.evaluate(()=>window.submitted||0),0);
});

test('batch inputs retain the configured pause',async t=>{
 t.mock.method(inputDelay, 'sampleMs', () => 250);
 const page=await fixture(t,'<input id="a" oninput="window.aAt=Date.now()"><input id="b" oninput="window.bAt=Date.now()">');
 const result=await runBatch(page,{commands:[{op:'fill',locator:{css:'#a'},value:'A'},{op:'fill',locator:{css:'#b'},value:'B'}]});assert.equal(result.ok,true);
 const gap=await page.evaluate(()=>window.bAt-window.aAt);assert.ok(gap>=240,String(gap));
});

test('opening and selecting a custom dropdown are separately paced',async t=>{
 t.mock.method(inputDelay, 'sampleMs', () => 250);
 const page=await fixture(t,'<div role="combobox" tabindex="0" onclick="window.openAt=Date.now();document.querySelector(\'#option\').hidden=false">Colors</div><div id="option" hidden role="option" onclick="window.pickAt=Date.now()">Blue</div>');
 const result=await executePrimitive(page,'select',{locator:{role:'combobox'},option:'Blue'});assert.equal(result.ok,true);
 const gap=await page.evaluate(()=>window.pickAt-window.openAt);assert.ok(gap>=240,String(gap));
});

test('a submission becoming payment during the pause is refused before Enter',async t=>{
 t.mock.method(inputDelay, 'sampleMs', () => 250);
 const page=await fixture(t,'<form onsubmit="event.preventDefault();window.paid=1"><input id="q" type="search" oninput="setTimeout(()=>document.querySelector(\'button\').textContent=\'Pay now\',200)"><button>Search</button></form>');
 const result=await executePrimitive(page,'fill',{locator:{css:'#q'},value:'query',submit:true});assert.equal(result.confirmationRequired,true);assert.equal(result.submitted,false);assert.equal(result.execution,'completed');assert.equal(result.submissionExecution,'not_started');assert.equal(await page.evaluate(()=>window.paid||0),0);
});
