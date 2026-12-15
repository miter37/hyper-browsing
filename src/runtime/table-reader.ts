import type { Page } from "playwright";

/**
 * Reads data tables: HTML <table> and ARIA grids/tables (role=grid, table, treegrid), including open shadow roots.
 *
 * Grids drawn on a canvas or virtualised for speed often keep their cells in the DOM as zero-size, screen-reader-only
 * elements. They are hidden from sight, not from the page: a cell counts as present unless it is display:none,
 * visibility:hidden, inert or aria-hidden. Element-visibility reads (read_text, list_items) skip such cells, so a
 * table is read here, as rows and columns, with paging and an optional row filter that runs in the page.
 */
export interface TableFilter { column: string; op: ">" | ">=" | "<" | "<=" | "=" | "!=" | "contains"; value: string | number }
export interface TableOptions { query?: string; index?: number; offset?: number; limit?: number; where?: TableFilter[]; rowTerms?: string[]; columns?: string[]; links?: boolean; maxChars?: number }

const TABLE_SCRIPT = String.raw`(opts) => {
  const ws = /\s+/g;
  // display:contents rows (common in grids) have no box, so checkVisibility() would call them hidden: walk the
  // ancestors for display:none instead (visibility is inherited, so the element's own value is enough).
  const noneCache = new Map();
  const displayNone = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (noneCache.has(el)) return noneCache.get(el);
    const parent = el.parentElement || (el.getRootNode() && el.getRootNode().host) || null;
    const v = getComputedStyle(el).display === 'none' || displayNone(parent);
    noneCache.set(el, v);
    return v;
  };
  const hidden = (el) => {
    if (el.closest('[aria-hidden="true"],[inert],[hidden]')) return true;
    return getComputedStyle(el).visibility === 'hidden' || displayNone(el);
  };
  // innerText when the element is laid out; otherwise the text of its descendants that are not hidden.
  const textOf = (el) => {
    if (el.offsetWidth || el.offsetHeight) return (el.innerText || '').replace(ws, ' ').trim();
    const parts = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) parts.push(c.nodeValue);
        else if (c.nodeType === 1 && !hidden(c)) walk(c);
      }
    };
    walk(el);
    return parts.join(' ').replace(ws, ' ').trim();
  };
  const roots = [document];
  const found = [];
  for (let i = 0; i < roots.length && i < 50; i++) {
    const root = roots[i];
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
    for (const t of root.querySelectorAll('table, [role=grid], [role=table], [role=treegrid]')) {
      if (t.tagName !== 'TABLE' && t.closest('table')) continue;
      if (hidden(t)) continue;
      found.push(t);
    }
  }
  const CELL = '[role=gridcell],[role=cell],[role=columnheader],[role=rowheader]';
  const shape = (t) => {
    let rows;
    if (t.tagName === 'TABLE') rows = [...t.rows].filter((r) => r.closest('table') === t);
    else rows = [...t.querySelectorAll('[role=row]')].filter((r) => r.parentElement && r.parentElement.closest('[role=grid],[role=table],[role=treegrid]') === t);
    rows = rows.filter((r) => !hidden(r));
    const cellsOf = (r) => {
      const cells = r.tagName === 'TR' ? [...r.cells] : [...r.querySelectorAll(CELL)].filter((c) => c.closest('[role=row]') === r);
      return cells.filter((c) => !hidden(c));
    };
    const isHead = (r) => {
      const cs = cellsOf(r);
      return cs.length > 0 && (r.parentElement?.tagName === 'THEAD' || cs.every((c) => c.tagName === 'TH' || c.getAttribute('role') === 'columnheader'));
    };
    // Preserve the column hierarchy for grouped headers. A group title alone cannot
    // identify the individual values below it. Repeated headers in the body are skipped.
    const headers = [];
    const body = [];
    for (const r of rows) {
      if (!isHead(r)) body.push(r);
      else if (!body.length) headers.push(r);
    }
    const columns = [];
    const until = [];
    for (let level = 0; level < headers.length; level++) {
      let pos = 0;
      for (const cell of cellsOf(headers[level])) {
        while (until[pos] > level) pos++;
        const title = textOf(cell) || cell.getAttribute('aria-label') || cell.getAttribute('abbr') || cell.title || '';
        const height = cell.rowSpan === 0 ? headers.length : cell.rowSpan || Number(cell.getAttribute('aria-rowspan')) || 1;
        const width = cell.colSpan || Number(cell.getAttribute('aria-colspan')) || 1;
        // Bound work even with a malformed or enormous author-supplied span.
        const end = Math.min(1000, pos + Math.max(1, Math.floor(width)));
        for (; pos < end; pos++) {
          until[pos] = level + height;
          columns[pos] = [columns[pos],title.replace(ws,' ').trim()].filter(Boolean).join(' / ');
        }
      }
    }
    return { el: t, rows: body, cellsOf, columns };
  };
  const label = (t) => (t.getAttribute('aria-label') || t.querySelector('caption')?.innerText || '').replace(ws, ' ').trim().slice(0, 80);
  let tables = found.map(shape).filter((s) => s.rows.length > 0);
  // Layout tables (one column, or a table only holding other tables) are not data.
  tables = tables.filter((s) => s.rows.some((r) => s.cellsOf(r).length > 1));
  if (!tables.length) return { found: false, reason: 'no_table', hint: 'No data table or grid on this page. For a list of cards use list_items; for data the page loaded use page_data.' };
  const summary = tables.map((s, i) => ({ index: i, rows: s.rows.length, columns: s.columns.slice(0, 10), label: label(s.el) || undefined }));
  const rowTerms = [...new Set((opts.rowTerms || []).map(value => value.trim().toLowerCase()))];
  const rowCache = new Map();
  const readRow = (s, row, cache=false) => {
    if (rowCache.has(row)) return rowCache.get(row);
    const values = s.cellsOf(row).map(c => textOf(c).replace(/\t/g, ' '));
    if (cache) rowCache.set(row, values);
    return values;
  };
  let pick;
  if (Number.isInteger(opts.index)) pick = tables[opts.index];
  else if (opts.query) {
    const q = opts.query.toLowerCase();
    pick = tables.find((s) => s.columns.some((c) => c.toLowerCase().includes(q)) || label(s.el).toLowerCase().includes(q))
      || tables.find((s) => textOf(s.el).toLowerCase().includes(q));
  } else {
    const bySize = tables.slice().sort((a, b) => b.rows.length - a.rows.length);
    pick = bySize[0];
    // A small current table often sits above a large archive. Compare distinct
    // requested terms across visible cells only. Keep the size tie-breaker and
    // never silently change an explicit table selection or an existing filter.
    if (rowTerms.length && bySize.length > 1 && !opts.where?.length && !opts.columns?.length &&
        bySize.reduce((n,s)=>n+s.rows.length,0) <= 2000) {
      let best = 0;
      for (const s of bySize) {
        const remaining = new Set(rowTerms);
        for (const row of s.rows) {
          for (const v of readRow(s,row,true)) {
            const text = v.toLowerCase();
            for (const term of remaining) if (text.includes(term)) remaining.delete(term);
          }
          if (!remaining.size) break;
        }
        const coverage = rowTerms.length - remaining.size;
        if (coverage > best) { best = coverage; pick = s; }
        if (!remaining.size) break;
      }
    }
  }
  if (!pick) return { found: false, reason: 'no_match', tables: summary.slice(0, 12), hint: 'No table matches; pick one by index.' };

  const width = Math.max(pick.columns.length, ...pick.rows.slice(0, 50).map((r) => pick.cellsOf(r).length));
  const columns = Array.from({ length: width }, (_, i) => pick.columns[i] || 'col' + (i + 1));
  const colIndex = (name) => {
    const n = String(name).toLowerCase();
    let i = columns.findIndex((c) => c.toLowerCase() === n);
    if (i < 0) i = columns.findIndex((c) => c.toLowerCase().includes(n));
    return i;
  };
  const num = (v) => {
    let s = String(v).trim().replace(/[$€£¥₩,\s]/g, '');
    let neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    const m = s.match(/^([+-]?\d*\.?\d+)(%|[kKmMbBtT])?$/);
    if (!m) return NaN;
    const mult = { k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[(m[2] || '').toLowerCase()] || 1;
    return (neg ? -1 : 1) * Number(m[1]) * mult;
  };
  const filters = (opts.where || []).map((f) => ({ ...f, i: colIndex(f.column) }));
  const missing = filters.filter((f) => f.i < 0).map((f) => f.column);
  if (missing.length) return { found: true, ok: false, reason: 'unknown_column', missing, columns, hint: 'Filter on one of columns.' };
  const pass = (vals) => filters.every((f) => {
    const v = vals[f.i] ?? '';
    if (f.op === 'contains') return v.toLowerCase().includes(String(f.value).toLowerCase());
    const a = num(v), b = typeof f.value === 'number' ? f.value : num(f.value);
    if (f.op === '=' || f.op === '!=') {
      const eq = !Number.isNaN(a) && !Number.isNaN(b) ? a === b : v.toLowerCase() === String(f.value).toLowerCase();
      return f.op === '=' ? eq : !eq;
    }
    if (Number.isNaN(a) || Number.isNaN(b)) return false;
    return f.op === '>' ? a > b : f.op === '>=' ? a >= b : f.op === '<' ? a < b : a <= b;
  });
  const projection = opts.columns?.length ? opts.columns.map(colIndex) : [];
  const unknownColumns = (opts.columns || []).filter((_,i) => projection[i] < 0);
  const keep = projection.length ? projection.filter((i) => i >= 0) : columns.map((_, i) => i);
  // A projection with a guessed identifier header can silently separate
  // values from their entities. Keep a matching cell when the header missed.
  const recoverKey = unknownColumns.length && rowTerms.length;
  if (!recoverKey && !keep.length) return {found:true,ok:false,reason:'unknown_column',columns,unknownColumns};
  const keys = new Set();
  const matched = [];
  const numericKeys = rowTerms.length && rowTerms.every(term => /^\d+(?:\.\d+)*$/.test(term)) ? new Set(rowTerms) : null;
  const exact = new Set();
  const keysSeen = new Set();
  for (const r of pick.rows) {
    const vals = readRow(pick,r);
    if (!pass(vals)) continue;
    if (rowTerms.length && !vals.some(v => {
      const text = v.toLowerCase();
      return rowTerms.some(term => text.includes(term));
    })) continue;
    if (recoverKey) {
      const key = vals.findIndex(v => rowTerms.includes(v.toLowerCase()));
      if (key >= 0 && !keep.includes(key)) keys.add(key);
    }
    const row = recoverKey ? vals.slice() : keep.map((i) => vals[i] ?? '');
    if (opts.links) {
      const a = r.querySelector('a[href]');
      row.push(a ? a.href : '');
    }
    // A short numeric key can also be a substring of dates or prices.
    // Keep every match but bring complete key rows into the first page.
    if (numericKeys && numericKeys.has(vals[0])) { exact.add(row); keysSeen.add(vals[0]); }
    matched.push(row);
  }
  if (recoverKey) {
    keep.unshift(...keys);
    if (!keep.length) return {found:true,ok:false,reason:'unknown_column',columns,unknownColumns};
    for (let j=0;j<matched.length;j++) {
      const vals=matched[j];
      const link=opts.links ? vals.pop() : undefined;
      matched[j]=keep.map(i=>vals[i] ?? '');
      if (opts.links) matched[j].push(link);
      if (exact.delete(vals)) exact.add(matched[j]);
    }
  }
  const keysFirst = numericKeys && keysSeen.size === numericKeys.size && exact.size < matched.length;
  if (keysFirst) matched.sort((a,b) => Number(exact.has(b))-Number(exact.has(a)));
  // Unnamed columns that are empty in every row (selection boxes, icons) only cost tokens.
  let names = [...keep.map((i) => columns[i]), ...(opts.links ? ['link'] : [])];
  const drop = new Set(names.map((n, j) => (/^col\d+$/.test(n) && matched.every((r) => !r[j]) ? j : -1)).filter((j) => j >= 0));
  if (drop.size) {
    names = names.filter((_, j) => !drop.has(j));
    for (let k = 0; k < matched.length; k++) matched[k] = matched[k].filter((_, j) => !drop.has(j));
  }
  const offset = Math.max(0, opts.offset || 0);
  const limit = Math.max(1, Math.min(opts.limit || 50, 500));
  const budget = Math.max(2000, Math.min(opts.maxChars || 15000, 40000));
  const header = names.join('\t');
  // A collapsed table can have more rows behind a nearby disclosure. Never
  // inspect the hidden values or activate the control on the user's behalf.
  let next;
  if (!matched.length && rowTerms.length && !filters.length && !opts.offset) {
    const candidates=[];
    const base=pick.el.nextElementSibling ? pick.el :
      pick.el.parentElement?.childElementCount===1 ? pick.el.parentElement : null;
    let sibling=base?.nextElementSibling;
    for (let i=0;i<2 && sibling;i++,sibling=sibling.nextElementSibling) {
      if (sibling.matches('table,[role=grid],[role=table],form')) break;
      const selector='a:not([href]),button,[role=button],[aria-expanded=false]';
      const controls=sibling.matches(selector) ? [sibling] : [...sibling.querySelectorAll(selector)].slice(0,4);
      for (const control of controls) {
        if (hidden(control) || !control.getClientRects().length || control.closest('form,a[href],nav') ||
            control.matches(':disabled,[aria-disabled=true],[aria-expanded=true],[type=submit]')) continue;
        const text=textOf(control);
        if (text.length>80 || !/^(?:(?:see|view|show|display|expand|load)\s+(?:all|more)\b|더\s*보기|전체\s*보기|모두\s*보기)/i.test(text)) continue;
        candidates.push(text);
      }
      if (!controls.length) break;
    }
    if (candidates.length===1) next={tool:'click',locator:{text:candidates[0],exact:true},
      ...(opts.rowTerms.length<=8 && opts.rowTerms.every(t=>t.length<=80)?{want:opts.rowTerms}:{})};
  }
  const lines = [];
  let size = header.length, i = offset;
  for (; i < matched.length && lines.length < limit; i++) {
    const line = matched[i].join('\t');
    if (lines.length && size + line.length + 1 > budget) break;
    lines.push(line); size += line.length + 1;
  }
  // The rendered row count can be one page of a filtered or virtualized grid.
  // Preserve the site's own scope and wording. Never infer a count from a number
  // elsewhere on the page, or from an ARIA row count that may include headers.
  const root = pick.el.getRootNode();
  const descriptions = (pick.el.getAttribute('aria-describedby') || '').split(ws).filter(Boolean).slice(0, 6);
  const status = descriptions.map(id => root.getElementById?.(id))
    .filter(el => el && !hidden(el) && el.getClientRects().length && el.matches('[role=status],[aria-live],output'))
    .map(textOf).filter(s => s.length <= 220 && /\d/.test(s));
  const count = pick.el.getAttribute('aria-rowcount');
  const ariaRowCount = count && /^[1-9]\d{0,8}$/.test(count) ? Number(count) : undefined;
  const scoped = status.length || ariaRowCount > pick.rows.length || count === '-1';
  return {
    found: true,
    table: { index: tables.indexOf(pick), label: label(pick.el) || undefined,
      ...(status.length ? {status:[...new Set(status)]} : {}),
      ...(scoped ? {rowScope:'totalRows and matchedRows cover rendered rows only.',ariaRowCount} : {}),
      totalRows: pick.rows.length },
    matchedRows: matched.length,
    ...(next?{next,hint:'No visible row matched. Check the nearby disclosure before using next.'}:{}),
    ...(unknownColumns.length ? {unknownColumns} : {}),
    ...(keysFirst ? {order:'Exact first-column keys first, followed by other substring matches.',exactKeyRows:exact.size} : {}),
    offset, returned: lines.length,
    nextOffset: i < matched.length ? i : undefined,
    format: 'tsv: first line is the header, one row per line, tab-separated',
    tsv: [header, ...lines].join('\n'),
    otherTables: tables.length > 1 ? summary.filter((s) => s.index !== tables.indexOf(pick)).slice(0, 6) : undefined,
  };
}`;

export async function readTable(page: Page, options: TableOptions = {}) {
  return page.evaluate(`(${TABLE_SCRIPT})(${JSON.stringify(options)})`);
}
