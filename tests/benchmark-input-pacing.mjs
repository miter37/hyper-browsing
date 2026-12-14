// Run with node --import tsx tests/benchmark-input-pacing.mjs.
// No network, accounts, daemon, or saved site procedures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { browserOptions } from './browser-options.mjs';
import { inputDelay, sampleInputDelayMs } from '../src/engine/input-pacing.ts';
import { selectDates } from '../src/engine/calendar.ts';

const fixture = `
  <button aria-label="Next month">Next month</button>
  <section role="grid" aria-label="January 2027"><button>10</button><button>14</button></section>
  <script>
    const grid = document.querySelector('section');
    const months = ['January', 'February', 'March', 'April', 'May'];
    let month = 0;
    document.querySelector('button').onclick = () => {
      if (grid.getAnimations().length) return;
      grid.setAttribute('aria-label', months[++month] + ' 2027');
      grid.animate([{transform:'translateX(75px)'}, {transform:'translateX(0)'}], {duration:260});
    };
    grid.onclick = e => {
      if (!grid.getAnimations().length) e.target.setAttribute('aria-selected', 'true');
    };
  </script>`;

async function trial(browser, mode) {
  const page = await browser.newPage();
  try {
    await page.setContent(fixture);
    inputDelay.sampleMs = mode === 'mixed' ? sampleInputDelayMs : () => 0;
    const result = await selectDates(page, { start: '2027-05-10', end: '2027-05-14' });
    assert.equal(result.outcome, 'APPLIED', JSON.stringify(result));
    assert.equal(result.moves, 4);
    assert.equal(result.actions, 6);
    assert.deepEqual(await page.locator('[aria-selected="true"]').allTextContents(), ['10', '14']);
    return result.elapsedMs;
  } finally {
    inputDelay.sampleMs = sampleInputDelayMs;
    await page.close();
  }
}

const browser = await chromium.launch(browserOptions());
try {
  const rows = [];
  for (let i = 0; i < 10; i++) {
    const order = i % 2 ? ['mixed', 'off'] : ['off', 'mixed'];
    const row = { pair: i + 1, first: order[0] };
    for (const mode of order) row[mode] = await trial(browser, mode);
    rows.push(row);
  }
  const mean = key => rows.reduce((sum, row) => sum + row[key], 0) / rows.length;
  console.log(JSON.stringify({ chrome: browser.version(), rows, meanMs: { off: mean('off'), mixed: mean('mixed') } }, null, 2));
} finally {
  await browser.close();
}
