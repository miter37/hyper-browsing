import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { browserOptions } from './browser-options.mjs';
import { SessionStore } from '../src/browserd/session-store.ts';
import { navigate } from '../src/engine/navigate.ts';

const article = '<p>' + 'A fully rendered paragraph on a local page. '.repeat(8) + '</p>';
const table = '<table>' + '<tr><td>Visible result for the current query</td></tr>'.repeat(12) + '</table>';

test('adaptive reading in Chrome', async t => {
  const browser = await chromium.launch(browserOptions());
  t.after(() => browser.close());

  async function open(t, body, status = 200) {
    const context = await browser.newContext();
    t.after(() => context.close());
    await context.route('**/*', route => {
      if (route.request().url().endsWith('/pending')) return; // unrelated long poll
      return route.fulfill({ status, contentType: 'text/html', body: '<!doctype html><body>' + body });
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

  await t.test('saved steps still wait and an explicit wait stays bounded', async t => {
    const { page } = await open(t, article + '<script>fetch("/pending")</script>');
    const saved = await navigate(page, 'https://example.test/next');
    assert.equal(saved.network, 'busy');
    const explicit = await navigate(page, 'https://example.test/final', { allowEarlyRead: true, settleMs: 100 });
    assert.equal(explicit.network, 'busy');
  });
});
