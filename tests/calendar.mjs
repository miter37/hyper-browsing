import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { browserOptions } from './browser-options.mjs';
import { dismissAnnoyances } from '../src/runtime/discovery-tools.ts';
import { referencesFor } from '../src/runtime/references.ts';
import { captureSnapshot } from '../src/runtime/snapshot.ts';
import { selectDates } from '../src/engine/calendar.ts';
import { resolveUnique } from '../src/engine/locators.ts';
import { mapCommandToRpc } from '../scripts/webctl-rpc.mjs';

let browser;
test.before(async () => { browser = await chromium.launch(browserOptions()); });
test.after(async () => { await browser?.close(); });
async function fixture(t, html) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.setContent(html);
  return page;
}

test('invalid dates and reversed ranges fail before interaction', async t => {
  const page = await fixture(t, '<input type="date">');
  for (const input of [{start:'2027-02-29'}, {start:'2028-02-29',end:'2027-10-01'}, {start:'2027-10-01',maxMoves:60}]) {
    assert.equal((await selectDates(page, input)).execution, 'not_started');
  }
  const input = { start:'2028-02-29', startField:{css:'input'} };
  const rpc = mapCommandToRpc(['select-dates'], { session:'s', frame:'widget', input:JSON.stringify(input) }, new Set());
  assert.deepEqual(rpc, {method:'page.selectDates',params:{sessionId:'s',frame:'widget',input}});
});

test('native date inputs validate actual min/max, leap day and repeated calls', async t => {
  const page = await fixture(t, '<label>Start<input type=date></label><label>End<input type=date max=2028-03-03></label>');
  const input = { start:'2028-02-29', end:'2028-03-03', startField:{label:'Start'}, endField:{label:'End'} };
  assert.equal((await selectDates(page, input)).outcome, 'APPLIED');
  assert.equal((await selectDates(page, input)).actions, 0);
  const blocked = await selectDates(page, {...input, end:'2028-03-04'});
  assert.equal(blocked.reason, 'date_unavailable');
  assert.equal(await page.getByLabel('End').inputValue(), '2028-03-03');
});

test('jQuery-style popup advances across the year, reopens for return and never repeats a delayed move', async t => {
  const page = await fixture(t, `<input readonly id=a><input readonly id=b><div hidden class="ui-datepicker"></div>
    <script>
      let year=2026, month=11, field;
      const popup=document.querySelector('.ui-datepicker');
      function render() {
        popup.innerHTML='<div class="ui-datepicker-title"><span class="ui-datepicker-year">'+year+'</span><span class="ui-datepicker-month">'+(month+1)+'월</span></div>'+
        '<a href="#" class="ui-datepicker-next" title="다음달">→</a><table><tr>'+
        [10,13].map(d=>'<td data-handler="selectDay" data-year="'+year+'" data-month="'+month+'"><a href="#">'+d+'</a></td>').join('')+'</tr></table>';
      }
      document.querySelectorAll('input').forEach(i=>i.onclick=()=>{field=i;popup.hidden=false;render()});
      popup.onclick=e=>{
        e.preventDefault();
        if(e.target.title) setTimeout(()=>{if(++month===12){month=0;year++}render()},125);
        else {field.value=year+'/'+(month+1)+'/'+e.target.textContent;popup.hidden=true}
      }
    </script>`);
  const result = await selectDates(page, {start:'2027-02-10',end:'2027-02-13',startField:{css:'#a'},endField:{css:'#b'}});
  assert.equal(result.outcome,'APPLIED',JSON.stringify(result));
  assert.equal(result.moves,2);
  assert.equal(await page.locator('#b').inputValue(),'2027/2/13');
});

test('two-month shared range chooses the right month, omits adjacent-month duplicates and checks both dates', async t => {
  const page = await fixture(t, `<input id=range readonly onclick="document.querySelector('dialog').showModal()">
    <dialog><div role=grid aria-label="September 2027"><button>10</button><button data-outside="true">13</button></div>
    <div role=grid aria-label="October 2027"><button>10</button><button>13</button></div></dialog>
    <script>
      document.querySelector('dialog').onclick=e=>{
        const input=document.querySelector('input');
        const m=e.target.parentElement.getAttribute('aria-label').split(' ')[0];
        input.value+=(input.value?' - ':'')+m+' '+e.target.textContent+', 2027';
      }
    </script>`);
  const input={start:'2027-09-10',end:'2027-10-13',startField:{css:'#range'},calendar:'dialog'};
  const result=await selectDates(page,input);
  assert.equal(result.outcome,'APPLIED',JSON.stringify(result));
  assert.equal(await page.locator('#range').inputValue(),'September 10, 2027 - October 13, 2027');
  assert.equal((await selectDates(page,input)).actions,0);
});

test('disabled, ambiguous and submitting days never trigger an action', async t => {
  const page = await fixture(t, `<form onsubmit="window.submitted=true;return false">
    <button data-date="2027-09-10" type=button disabled>10</button>
    <button data-date="2027-09-11" type=button>11</button><button data-date="2027-09-11" type=button>11</button>
    <button data-date="2027-09-12">12</button></form>`);
  for(const [day,reason] of [[10,'date_unavailable'],[11,'ambiguous_date'],[12,'unsafe_calendar_control']]){
    const result = await selectDates(page,{start:'2027-09-'+day});
    assert.equal(result.reason,reason);
    assert.equal(result.execution,'not_started');
  }
  assert.equal(await page.evaluate(()=>window.submitted),undefined);
});

test('never claims success on click alone or retries a partial range', async t => {
  const page = await fixture(t, `<div data-calendar>
    <button aria-label="Friday, September 10th, 2027" onclick="this.setAttribute('aria-pressed','true')">10</button>
    <button aria-label="September 11, 2027" disabled>11</button>
    <button aria-label="September 12, 2027">12</button></div>`);
  const result = await selectDates(page,{start:'2027-09-10',end:'2027-09-11'});
  assert.equal(result.execution,'partial');
  assert.deepEqual(result.picked,['2027-09-10']);
  assert.equal(result.reason,'date_unavailable');
  assert.equal((await selectDates(page,{start:'2027-09-12'})).reason,'date_not_verified');
});

test('same-label map and list controls carry distinguishable contexts', async t => {
  const page = await fixture(t, '<div class="txtBlock"><ul><li>Airport</li></ul></div><div class="mapBlock"><ul><li>Airport</li></ul></div>');
  const result = await resolveUnique(page,{text:'Airport'});
  assert.ok(result.ambiguous);
  assert.deepEqual(result.candidates.map(c=>c.context),['list','map']);
  assert.equal((await resolveUnique(page,{text:'Airport'},undefined,500,'list')).resolvedBy,'within');
});

test('year and month selectors jump directly without touching unrelated selects', async t => {
  const page=await fixture(t,`<select class=year><option>2026</option><option>2031</option></select>
    <div class="ui-datepicker">
      <div class="ui-datepicker-title">
        <select class="ui-datepicker-year"><option>2026</option><option>2031</option></select>
        <select class="ui-datepicker-month"><option value="11">12월</option><option value="0">1월</option></select>
      </div>
      <table><tr><td><button onclick="this.setAttribute('aria-pressed','true')">10</button></td></tr></table>
    </div>`);
  const result=await selectDates(page,{start:'2031-01-10',maxMoves:2});
  assert.equal(result.outcome,'APPLIED',JSON.stringify(result));
  assert.equal(result.moves,2);
  assert.equal(await page.locator('.year').inputValue(),'2026');
});

test('date tokens repeated by nested grid cells are counted once and verify a shortened display', async t => {
  const page=await fixture(t,`<button id=trip>Dates</button>
    <table><tr>${[10,13].map(day=>`<td role="gridcell" aria-label="2030년 9월 ${day}일"><span role="checkbox" data-date="2030-09-${day}">${day}</span></td>`).join('')}</tr></table>
    <script>document.querySelector('table').onclick=e=>{
      e.target.parentElement.setAttribute('aria-selected','true');
      document.querySelector('#trip').textContent+=' 9월 '+e.target.textContent+'일';
    }</script>`);
  const input={start:'2030-09-10',end:'2030-09-13',startField:{css:'#trip'}};
  assert.equal((await selectDates(page,input)).outcome,'APPLIED');
  assert.equal((await selectDates(page,input)).actions,0);
});

test('a full date in the second month wins over a shared caption, including checkout date instructions', async t => {
  const page = await fixture(t, `<section role="grid" aria-label="April 2027 May 2027">
    <button aria-label="14, Friday, May 2027. Available. Select as checkout date. Lower price."
      onclick="this.setAttribute('aria-selected','true')">14</button>
    <button aria-label="15, Saturday, May 2027. Confirm purchase. Select as checkout date."
      onclick="this.remove()">15</button>
  </section>`);
  const {elements} = await captureSnapshot(page, {references:referencesFor(page), limit:10});
  assert.equal(elements.find(e => e.name?.startsWith('14,')).date, '2027-05-14');
  const selected = await selectDates(page, {start:'2027-05-14'});
  assert.equal(selected.outcome, 'APPLIED', JSON.stringify(selected));
  const refused = await selectDates(page, {start:'2027-05-15'});
  assert.equal(refused.reason, 'unsafe_calendar_control');
  assert.equal(await page.getByText('15').count(), 1);
});

test('descriptive month controls work in both directions without matching unrelated actions', async t => {
  const page = await fixture(t, `
    <button aria-label="Move forward to switch to the next month." onclick="grid.setAttribute('aria-label','February 2030')">→</button>
    <button aria-label="Move backward to switch to the previous month." onclick="grid.setAttribute('aria-label','January 2030')">←</button>
    <button aria-label="Move forward to switch to the next month and book" onclick="this.remove()">Book</button>
    <section id="grid" role="grid" aria-label="January 2030">
      <button onclick="this.setAttribute('aria-selected','true')">10</button>
      <button onclick="this.setAttribute('aria-selected','true')">12</button>
    </section>`);
  for (const start of ['2030-02-10', '2030-01-12']) {
    const result = await selectDates(page, {start});
    assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
    assert.equal(result.moves, 1);
  }
  assert.equal(await page.getByText('Book').count(), 1);
});

test('backwards month navigation respects the travel budget', async t => {
  const page=await fixture(t,`<button aria-label="Previous month" onclick="document.querySelector('section').setAttribute('aria-label','December 2029')">←</button>
    <section role="grid" aria-label="January 2030"><button onclick="this.setAttribute('aria-selected','true')">10</button></section>`);
  assert.equal((await selectDates(page,{start:'2029-12-10',maxMoves:0})).reason,'month_limit');
  const result=await selectDates(page,{start:'2029-12-10'});
  assert.equal(result.moves,1);
  assert.equal(result.outcome,'APPLIED');
});

test('a sliding calendar waits for the incoming month and verifies the original trigger by reference', async t => {
  const page = await fixture(t, `<button id=trip>Choose dates</button>
    <button aria-label="다음 달로 전환하려면 앞으로 이동하세요.">→</button>
    <section><button data-travel-day="2030-02-10">10</button></section>
    <script>
      const panel = document.querySelector('section');
      const label = document.querySelector('#trip');
      let month = 2;
      window.ignored = 0;
      document.querySelector('[aria-label]').onclick = () => {
        if (panel.getAnimations().length) { window.ignored++; return; }
        month++;
        panel.innerHTML = [10,13].map(d =>
          '<button data-travel-day="2030-0'+month+'-'+d+'">'+d+'</button>').join('');
        panel.animate([{opacity:0.7}, {opacity:1}], {duration:250});
      };
      panel.onclick = e => {
        if (panel.getAnimations().length) { window.ignored++; return; }
        const day = e.target.textContent;
        e.target.setAttribute('aria-label', day+'. 선택한 체크'+(day==='10'?'인':'아웃')+' 날짜');
        label.textContent = (day==='10'?'':label.textContent+' - ')+month+'월 '+day+'일';
      };
    </script>`);
  const references = referencesFor(page);
  const snapshot = await captureSnapshot(page, {references, limit:10});
  const {ref} = snapshot.elements.find(e => e.name === 'Choose dates');
  const result = await selectDates(page, {start:'2030-04-10', end:'2030-04-13', startField:{ref}});
  assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
  assert.equal(result.moves, 2);
  assert.equal(await page.evaluate(() => window.ignored), 0);
  assert.equal((await references.resolve(ref)).reason, 'stale_ref');
});

test('weekday labels without ISO attributes work and selection instructions are not evidence', async t => {
  const page = await fixture(t, `<button aria-label="10, Friday, September 2027"
    onclick="this.setAttribute('aria-pressed','true')">10</button>
    <button aria-label="13, Monday, September 2027. 체크아웃 날짜로 선택하세요.">13</button>`);
  assert.equal((await selectDates(page, {start:'2027-09-10'})).outcome, 'APPLIED');
  assert.equal((await selectDates(page, {start:'2027-09-13'})).reason, 'date_not_verified');
});

test('conflicting dates, unrelated metadata and mismatched day numbers cannot direct clicks', async t => {
  const page = await fixture(t, `<section onclick="window.clicked=true">
    <button data-travel-day="2030-03-10" aria-label="March 11, 2030">10</button>
    <button data-option-date="2030-03-10">11</button>
    <button data-created="2030-03-10">10</button>
    <button data-iso="2030-03-13">13</button></section>`);
  const result = await selectDates(page, {start:'2030-03-10'});
  assert.equal(result.execution, 'not_started');
  assert.equal(await page.evaluate(() => window.clicked), undefined);
});

test('a range advancing to a changed end field does not click its stale trigger', async t => {
  const page = await fixture(t, `<button id="from">Arrival</button><button id="to" aria-expanded="false">Departure</button>
    <div role="dialog" hidden>
      <button><span aria-label="2030년 4월 10일"></span>10</button>
      <button><span aria-label="2030년 4월 13일"></span>13</button>
    </div>
    <script>
      const panel = document.querySelector('[role=dialog]');
      const from = document.querySelector('#from'), to = document.querySelector('#to');
      from.onclick = () => panel.hidden = false;
      to.onclick = () => window.reopened = true;
      panel.onclick = e => {
        from.textContent = '2030-04-10';
        const first = e.target.closest('button').textContent === '10';
        to.textContent = first ? '2030-04-11' : '2030-04-13';
        to.setAttribute('aria-expanded', String(first));
        panel.hidden = !first;
      };
    </script>`);
  const {elements} = await captureSnapshot(page, {references:referencesFor(page), limit:8});
  const result = await selectDates(page, {start:'2030-04-10', end:'2030-04-13',
    startField:elements.find(e=>e.name==='Arrival').ref, endField:elements.find(e=>e.name==='Departure').ref});
  assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
  assert.equal(result.actions, 3);
  assert.equal(await page.evaluate(() => window.reopened), undefined);
});

test('collapsed grid must retain full selected dates inside the original calendar', async t => {
  const page = await fixture(t, `<input id=a readonly value="1월 1일"><input id=b readonly value="1월 2일">
    <section role=application>
      <div role=gridcell><span aria-label="2030-04-10"></span>10</div>
      <div role=gridcell><span aria-label="2030-04-13"></span>13</div>
    </section>
    <script>
      const panel = document.querySelector('section');
      panel.onclick = e => {
        e.target.setAttribute('aria-selected','true');
        if(e.target.textContent === '10') {a.value = '4월 10일'; b.value = '';}
        else {b.value = '4월 13일'; panel.hidden = true; panel.innerHTML = panel.innerHTML;}
      };
    </script>`);
  const {elements} = await captureSnapshot(page, {references:referencesFor(page), limit:8});
  const fields = elements.filter(e => e.role === 'textbox');
  const result = await selectDates(page, {start:'2030-04-10', end:'2030-04-13',
    startField:fields[0].ref, endField:fields[1].ref});
  assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
  assert.equal(result.actions, 3);
});

test('only an empty shield belonging to a dismissed consent banner is removed', async t => {
  const page = await fixture(t, `<style>.dark-filter,.banner {position:fixed;inset:0}</style>
    <button>Dates</button>
    <div id=consent-container><div class=dark-filter></div><div class=banner>Cookie privacy</div></div>
    <div class=dark-filter id=unrelated></div>`);
  await dismissAnnoyances(page, {fast:true});
  assert.equal(await page.locator('#consent-container .dark-filter').isVisible(), false);
  assert.equal(await page.locator('#unrelated').isVisible(), true);
  const result = await selectDates(page, {start:'2030-04-10', startField:{css:'button'}});
  assert.equal(result.reason, 'calendar_obstructed');
  assert.equal(result.execution, 'not_started');
});
