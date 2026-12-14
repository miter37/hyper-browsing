import type { Page } from "playwright";

export type Counter = "rooms" | "adults" | "children" | "infants";

// Run in the browser. A stepper is one labelled row with opposite controls and one value.
// Age ranges and counts from neighbouring rows must not participate in the reading.
function counters(root: Element) {
  const rows: { key: Counter; value: number; minus: Element; plus: Element }[] = [];
  const kinds: [Counter, RegExp][] = [
    ["rooms", /^(?:객실|방|rooms?\b|客室|部屋)/i],
    ["adults", /^(?:성인|어른|adults?\b|大人)/i],
    ["children", /^(?:아동|어린이|소아|자녀|child(?:ren)?\b|kids?\b|子供|小児)/i],
    ["infants", /^(?:유아|영아|infants?\b|bab(?:y|ies)\b|幼児)/i],
  ];
  const controls = new Map<Element, number>();
  for (const node of root.querySelectorAll('button,[role=button],i[class*=plus],i[class*=minus],[data-action]')) {
    if (!node.getClientRects().length || node.closest('[inert],[aria-hidden=true]:not(i)') ||
        getComputedStyle(node).visibility !== "visible") continue;
    const button = node.closest('button') || node;
    const name = [node.getAttribute("aria-label"), node.querySelector("[aria-label]")?.getAttribute("aria-label"),
      node.getAttribute("title"), node.getAttribute("data-action"), node.textContent?.trim(),
      node.matches("i") ? node.className : ""].join(" ").trim();
    const inc = /추가|늘리|더하|증가|올리|増や|increase|increment|\badd\b|plus|^[+＋]$/i.test(name);
    const dec = /빼기|감소|줄이|빼세요|내리|減ら|decrease|decrement|\bremove\b|minus|^[−－–-]$/i.test(name);
    if (inc !== dec) controls.set(button, inc ? 1 : -1);
  }
  if (controls.size > 100) return rows;
  for (const [plus, direction] of controls) {
    if (direction < 0) continue;
    for (let row = plus.parentElement, i = 0; row && i < 6 && root.contains(row); row = row.parentElement, i++) {
      const pair = [...controls.keys()].filter(el => row!.contains(el));
      if (pair.length > 2) break;
      const minus = pair.find(el => controls.get(el) === -1);
      if (!minus) continue;
      const lines = row.innerText.split(/\n/).map(s => s.trim()).filter(Boolean);
      const labels = kinds.filter(([, pattern]) => lines.some(s => pattern.test(s)));
      if (labels.length !== 1) continue;
      const inputs = [...row.querySelectorAll<HTMLInputElement>('input:not([type=hidden])')].filter(el => el.offsetWidth);
      const values = inputs.length ? inputs.map(el => el.value) : lines
        .map(s => s.replace(/^[−－–-]\s*|\s*[+＋]$/g, ""))
        .filter(s => /^\d{1,2}(?:명|개)?$/.test(s));
      if (values.length !== 1 || !/^\d{1,2}(?:명|개)?$/.test(values[0])) continue;
      rows.push({ key: labels[0][0], value: parseInt(values[0], 10), minus, plus });
      break;
    }
  }
  // A picker can expose its outgoing or incoming controls before they accept input.
  // Wait for the whole panel instead of accidentally choosing one of two copies.
  if (rows.length && document.getAnimations().some(animation => {
    const effect = animation.effect;
    if (animation.playState !== "running" || !(effect instanceof KeyframeEffect) ||
        !Number.isFinite(effect.getTiming().iterations)) return false;
    const panel = effect.target;
    return panel && rows.some(({ plus, minus }) => panel.contains(plus) && panel.contains(minus));
  })) return [];
  return rows;
}

export async function readCounters(page: Page, scope?: string) {
  const root = page.locator(scope || "xpath=/html").filter({ visible: true });
  if (await root.count() !== 1) return;
  return root.evaluateHandle(counters, undefined, { timeout: 800 });
}

export async function readAges(page: Page, scope?: string) {
  const root = page.locator(scope || "xpath=/html").filter({ visible: true });
  return root.evaluateHandle(container => {
    const result: Element[] = [];
    for (const node of container.querySelectorAll('select,button[aria-haspopup],[role=combobox]')) {
      if (!node.getClientRects().length || node.matches('input') || node.closest('[inert],[aria-hidden=true]')) continue;
      const label = [node.getAttribute("aria-label"), node.getAttribute("title"), node.textContent,
        node.parentElement?.innerText.slice(0, 90), node.parentElement?.parentElement?.innerText.slice(0, 90)].join(" ");
      if (!/나이|연령|세 미만|years? old|age\b|歳|年齢/i.test(label)) continue;
      if (node instanceof HTMLSelectElement && Array.from(node.options).filter(o => /^\d{1,2}\s*(?:세|살|歳|years?)?$/i.test(o.label.trim())).length < 2) continue;
      result.push(node);
    }
    return result;
  }, undefined, { timeout: 800 });
}
