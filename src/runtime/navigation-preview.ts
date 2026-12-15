import type { Page } from "playwright";

/** Optional, best-effort first read. Stay in the navigation's tab lock, without any extra navigation or waits. */
export async function navigationPreview(page: Page, result: {
  url?: string; navigationError?: unknown; status?: number | string; interstitial?: string;
  blocked?: unknown; pageState?: {state?:string; blocked?:unknown};
}, focus?: string[], fieldsOnly = false, factsOnly = false, matchesOnly = false) {
  const url = result.url;
  if (!url || !/^https?:\/\//i.test(url) || result.navigationError || result.blocked || result.pageState?.blocked ||
      (result.pageState?.state && result.pageState.state !== "ready") || result.interstitial === "still" ||
      (Number(result.status) >= 400 && result.interstitial !== "passed")) return;

  return page.evaluate(({expected, terms, fieldsOnly, factsOnly, matchesOnly}) => {
    const body = document.body;
    if (!body || location.href !== expected || document.contentType !== "text/html") return;
    // Object methods stay self-contained when tsx serializes this callback for the browser.
    const dom = {
      visible(el: Element) { return el.getClientRects().length > 0 && getComputedStyle(el).visibility === "visible"; },
      tidy(s: string) { return s.replace(/\s+/g, " ").trim(); },
      fold(s: string) { return s.replace(/[-_:–—]/g," ").toLowerCase(); },
      link(a: HTMLAnchorElement) {
        if (!/^https?:$/.test(a.protocol) || a.href.length > 240 || a.username || a.password ||
            /[?&#](?:access_token|token|auth|signature|session(?:id)?|api[_-]?key|password|secret)=/i.test(a.href)) return;
        return a.href;
      },
    };
    const main = document.querySelector<HTMLElement>('main, [role="main"]');
    const root = main && dom.visible(main) ? main : body;
    // Do not automatically read login, payment or editing surfaces. Never read field values.
    const sensitive = 'input[type=password],input[autocomplete*="cc-"],input[autocomplete="one-time-code"],textarea,[contenteditable]:not([contenteditable=false])';
    if (Array.from(body.querySelectorAll(sensitive)).some(dom.visible)) return;
    const fields: {role:string; label:string; scope?:string; locator?:{placeholder:string; exact:true}|{label:string; exact:true}}[] = [];
    for (const field of body.querySelectorAll<HTMLInputElement>(
      'input:not([type]), input[type=text], input[type=search], input[role=combobox], input[role=searchbox]')) {
      if (fields.length === 3) break;
      if (!dom.visible(field) || !["search","text"].includes(field.type) || field.disabled || field.readOnly ||
          field.closest('[aria-hidden=true], [inert]')) continue;
      if (fieldsOnly && field.type !== "search" && !field.matches('[role=searchbox], [role=combobox]') &&
          !field.closest('[role=search]') && document.activeElement !== field) continue;
      const named = field.getAttribute("aria-label") || field.labels?.[0]?.innerText;
      const label = dom.tidy(named || field.placeholder || "");
      if (!label) continue;
      // A placeholder is not an accessible name. Use the observed strategy and let normal
      // locator resolution check uniqueness and visibility again at action time.
      const locator = label.length > 90 || /[{}]/.test(label) ? undefined :
        named ? {label, exact:true as const} : {placeholder:label, exact:true as const};
      const controlled = field.getAttribute("aria-controls")?.trim();
      const table = controlled && document.getElementById(controlled);
      const scope = table && table.matches('table,[role=table],[role=grid],[role=treegrid]') && dom.visible(table) ? "table" :
        field.closest('header,nav,[role=banner],[role=navigation]') ? "header/navigation" : undefined;
      fields.push({ ...(scope ? {scope} : {}), role: field.getAttribute("role") || (field.type === "search" ? "searchbox" : "textbox"),
        label: label.slice(0, 90), ...(locator ? {locator} : {}) });
    }

    // A lone site search needs no extra scope unless a grid may have its own filter.
    if (fields.length===1 && fields[0].scope==="header/navigation" && !body.querySelector('table,[role=table],[role=grid],[role=treegrid]'))
      delete fields[0].scope;
    if (fieldsOnly) return fields.length ? {partial:true,fields} : undefined;
    // When search is behind a button, expose a single observed opener, never a submit action.
    let searchOpener;
    if (!fields.some(f => f.role === "searchbox" || /search|검색/i.test(f.label))) {
      let inspected = 0;
      for (const el of body.querySelectorAll<HTMLElement>('button,[role=button],a[href][aria-haspopup=dialog]')) {
        if (++inspected > 60) break;
        if (el.closest('form,[aria-hidden=true],[inert]') || el.matches(':disabled,[aria-disabled=true]')) continue;
        const name = dom.tidy(el.getAttribute('aria-label') || el.textContent || "");
        if (!/^(?:(?:select to )?(?:open|show|toggle) (?:the )?)?search(?: (?:box|dialog|menu|bar|panel))?$|^검색(?:창)?(?: 열기)?$/i.test(name) || !dom.visible(el)) continue;
        if (searchOpener) { searchOpener = undefined; break; }
        searchOpener = {role:el.matches('a:not([role=button])')?"link":"button",name,exact:true};
      }
    }

    // Prefer the main heading over menus. Keep several lines together, so labels and numbers retain context.
    const title = root.querySelector<HTMLElement>('h1, [role=heading][aria-level="1"]');
    const heading = title && dom.visible(title) ? title.innerText.trim() : "";
    const text = root.innerText.trim();
    const start = heading ? Math.max(0, text.indexOf(heading)) : 0;
    const links: {title:string; href?:string; context?:string}[] = [];
    const seen = new Set<string>();
    let inspected = 0;
    if (!factsOnly) for (const h of root.querySelectorAll<HTMLElement>('h2, h3, h4, [role=heading]')) {
      if (++inspected > 48 || links.length === 5) break;
      if (h.closest('header,footer,nav,aside,[role=navigation],[aria-hidden=true]')) continue;
      if (!dom.visible(h)) continue;
      const label = dom.tidy(h.innerText);
      if (!label) continue;
      const row = h.closest<HTMLElement>('li, article, tr, [role=listitem], [role=row], [role=article]');
      let a = h.closest<HTMLAnchorElement>("a[href]") || h.querySelector<HTMLAnchorElement>("a[href]");
      // A card may put a labelled overlay next to its heading. Never infer a
      // destination by proximity or pick between multiple matches.
      if (!a) {
        const card = row || h.parentElement;
        if (!card || card === root || card === body || !root.contains(card)) continue;
        const candidates = card.querySelectorAll<HTMLAnchorElement>('a[href][aria-label], a[href][aria-labelledby]');
        if (candidates.length > 16) continue;
        for (const link of candidates) {
          const labelledBy = link.getAttribute("aria-labelledby")?.trim();
          const sameName = labelledBy ? h.id === labelledBy && document.getElementById(labelledBy) === h
            : dom.tidy(link.getAttribute("aria-label") || "") === label;
          if (!sameName || !dom.visible(link) || link.closest('[aria-hidden=true]') ||
              link.closest('li, article, tr, [role=listitem], [role=row], [role=article]') !== row) continue;
          if (a) { a = null; break; }
          a = link;
        }
      }
      if (!a || !dom.visible(a) || !/^https?:$/.test(a.protocol) || seen.has(a.href)) continue;
      seen.add(a.href);
      // Don't turn a long tracking URL into a broken URL by cutting it in the middle.
      const href = dom.link(a);
      // Keep a result's details next to its title. Never borrow the next record's data.
      const summary = row && row.querySelectorAll('h2, h3, h4, [role=heading]').length === 1
        ? dom.tidy(row.innerText).slice(0, 320) : "";
      const context = summary.startsWith(label) ? summary.slice(label.length).trim() : summary;
      links.push({ title: label.slice(0, 128), ...(href ? {href} : {}), ...(context ? {context:context.slice(0, 170)} : {}) });
    }
    // A document fragment can point to a deep section whose title also occurs in a
    // table of contents. Start at the actual target, not the first matching string.
    let passage = "";
    // pushState can update the hash without updating :target.
    let anchor: HTMLElement | null = null;
    if (location.hash) {
      try { anchor = document.getElementById(decodeURIComponent(location.hash.slice(1))); } catch { /* malformed URL fragment */ }
      anchor ??= root.querySelector<HTMLElement>(":target");
    }
    if (anchor && root.contains(anchor) && dom.visible(anchor)) {
      let node: Element | null = anchor;
      for (let steps=0; node && node !== root && steps<32 && passage.length<2800; steps++) {
        if (node instanceof HTMLElement && dom.visible(node)) passage += node.innerText.trim() + "\n";
        while (node && node !== root && !node.nextElementSibling) node = node.parentElement;
        node = node === root ? null : node?.nextElementSibling ?? null;
      }
    }
    // Heading permalinks are not result cards. Keep the full lead of an article.
    const cards = links.filter(l => l.context || (l.href && l.href.split('#')[0] !== expected.split('#')[0]));
    // Skipping link collection for a facts read must not double the text
    // budget on a page consisting of cards. Keep deep matches separately.
    const linkedList = cards.length >= 3 || (factsOnly && text.length>1400 &&
      root.querySelectorAll('h2 a[href],h3 a[href],h4 a[href],[role=heading] a[href]').length>=3);
    const leadLimit = linkedList ? 1400 : 2800;
    const excerpt = (passage.trim().slice(0,2800) || text.slice(start, start + leadLimit))
      .replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n");
    // A list of releases, discussions or records may have no linked headings.
    // Keep the destinations of links in the excerpt, including distinct labels for the same URL.
    if (!links.length && (!factsOnly || excerpt.length<300)) {
      const excerptText = dom.tidy(excerpt);
      const byUrl = new Map<string, Set<string>>();
      const labelCounts = new Map<string,number>();
      let scanned = 0;
      for (const a of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
        if (++scanned > 96 || byUrl.size >= 24) break;
        if (a.closest('nav,header,footer,aside,[role=navigation],[role=menu],[aria-hidden=true]') ||
            !dom.link(a) ||
            a.href.split("#")[0] === expected.split("#")[0] || !dom.visible(a)) continue;
        const block = a.closest('li,tr,article,p,dd,[role=row],[role=listitem]');
        if (!main && !block) continue;
        if (block?.matches("tr") && block.querySelectorAll("a[href]").length > 6) continue;
        const label = dom.tidy(a.innerText);
        if (!label || !excerptText.includes(label)) continue;
        const labels = byUrl.get(a.href) || new Set<string>();
        if (labels.has(label)) continue;
        labels.add(label);
        byUrl.set(a.href, labels);
        labelCounts.set(label,(labelCounts.get(label) || 0)+1);
      }
      let budget = 1350;
      for (const [href,labels] of byUrl) {
        if (links.length === 12) break;
        // A repeated generic label like "More" with different destinations needs a scoped read.
        const title = [...labels].filter(t=>labelCounts.get(t)===1).join(" · ").slice(0,128);
        if (!title) continue;
        if (href.length+title.length > budget) continue;
        links.push({title,href});
        budget -= href.length+title.length;
      }
    }
    // Surface the requested evidence even when it is beyond the opening excerpt.
    // Search visible text only. Adjacent hits share one excerpt and a fixed response budget.
    const matches: string[] = [];
    let excerptChars = 0;
    if (terms.length) {
      // A destination label can be part of a longer requested phrase, even outside <main>.
      const wanted = new Set(terms.map(t=>dom.tidy(t).toLowerCase()).filter(Boolean));
      // Long manuals may start with hundreds of unrelated navigation links.
      // Exact section links should take precedence over incidental partial labels.
      const sections: {title:string; href:string}[] = [];
      let anchors = 0;
      if (!factsOnly) for (const a of root.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
        if (++anchors > 500 || sections.length >= Math.min(6,wanted.size)) break;
        if (!(a instanceof HTMLAnchorElement) || !a.hash || a.closest('[aria-hidden=true]')) continue;
        const key = dom.tidy(a.textContent || "").toLowerCase();
        if (!wanted.has(key) || sections.some(link=>link.title.toLowerCase()===key) || !dom.visible(a)) continue;
        const href = dom.link(a);
        const title = dom.tidy(a.innerText);
        if (href && href.split("#")[0]===expected.split("#")[0] && title.toLowerCase()===key) sections.push({title,href});
      }
      if (sections.length) {
        const rest=links.filter(link=>!sections.some(s=>s.href===link.href));
        links.splice(0,links.length,...sections,...rest.slice(0,Math.max(0,8-sections.length)));
      }
      let scanned = 0, extra = sections.length;
      for (const a of body.querySelectorAll<HTMLAnchorElement>("a[href]")) {
        if (++scanned > 160 || extra >= 3) break;
        if (!(a instanceof HTMLAnchorElement)) continue;
        const label = dom.tidy(a.innerText);
        const key = label.toLowerCase();
        if (!wanted.has(key) && !(key.length>=4 && [...wanted].some(t=>(" "+t+" ").includes(" "+key+" ")))) continue;
        if (!dom.visible(a) || a.closest('[aria-hidden=true]')) continue;
        const href = dom.link(a);
        if (href && !links.some(link=>link.href===href)) {
          links.push({title:label,href});
          extra++;
        }
      }
      // Keep line boundaries aligned with the flattened excerpts. A short
      // label on its own line is usually a better anchor than a long modifier
      // repeated in menus. Never use inferred phrases for an explicit focus.
      const lines = factsOnly && (matchesOnly || text.length>leadLimit) ? text.replace(/\s+/g,s=>s.includes('\n')?'\n':' ') : '';
      const bodyText = lines ? lines.replace(/\n/g,' ') : dom.tidy(text);
      const snippet = matchesOnly ? '' : dom.tidy(excerpt);
      // Compare punctuation variants without changing offsets into the displayed text.
      const lower = dom.fold(bodyText);
      const offsets: number[] = [];
      const secondary: {at:number;piece:string}[]=[];
      for (const term of terms) {
        if (matches.length>=6) break;
        const query = dom.fold(dom.tidy(term));
        if (!query) continue;
        const hits: {at:number;size:number;score:number}[]=[];
        if (lines && query.includes(' ') && !lower.includes(query)) {
          const words=[...new Set(query.split(/[^\p{L}\p{N}]+/u).filter(t=>t.length>=4 || /^[가-힣]{2,}$/.test(t)))].slice(0,8);
          for (const word of words) {
            if (/^(?:with|from|this|that|first|most|current|latest|total|maximum|minimum|regular|standard)$/.test(word)) continue;
            let at=-1;
            for (let i=0;i<20;i++) {
              at=lower.indexOf(word,at+1);
              if (at<0) break;
              const end=at+word.length;
              const left=lines.slice(Math.max(0,at-50),at).split('\n').pop()!;
              const right=lines.slice(end,end+50).split('\n')[0];
              const close=lower.slice(Math.max(0,at-45),end+55);
              const distinct=words.filter(w=>w!==word && close.includes(w)).length;
              const label=!left && !right ? 6 : left.length+right.length<24 ? 2 : 0;
              // A number in the same sentence is a stronger lead than an
              // incidental identifier in a code example. Keep explicit focus literal.
              const numeric=/\d[\d,.]*\s*$/.test(left) || /^\s*[:：]?\s*\d/.test(right);
              const code=/\w_\w|[a-z]\w*\s*=\s*[\w'"]|=>|[.]\w+\(/i.test(bodyText.slice(Math.max(0,at-45),end+55));
              const score=label+distinct*4+Number(/\d/.test(close))+Number(close.indexOf(word)!==close.lastIndexOf(word))
                +Number(numeric)*3-Number(code)*5;
              hits.push({at,size:word.length,score});
            }
          }
          hits.sort((a,b)=>b.score-a.score || a.at-b.at);
        } else {
          let at=-1;
          for (let i=0;i<16;i++) {
            at=lower.indexOf(query,at+1);
            if (at<0) break;
            hits.push({at,size:query.length,score:0});
          }
        }
        let added = 0;
        for (const {at,size} of hits) {
          if (matches.length>=6) break;
          if (offsets.some(pos => Math.abs(pos - at) < 100)) continue;
          const local = bodyText.slice(Math.max(0,at-30),at+size+60);
          if (snippet.includes(local) || matches.some(piece=>piece.includes(local))) continue;
          const piece = bodyText.slice(Math.max(0,at-95), at+size+135);
          if (!added || /\d/.test(local)) {
            if (factsOnly && added && terms.length>1) {
              secondary.push({at,piece});
              break;
            }
            matches.push(piece);
            offsets.push(at);
            if (++added === 2 || query.length < 4) break;
          }
        }
      }
      // Spend one slot per requested field before adding a second hit.
      for (const {at,piece} of secondary) {
        if (matches.length>=6) break;
        if (offsets.some(pos=>Math.abs(pos-at)<100)) continue;
        matches.push(piece);
        offsets.push(at);
      }
      // Coalesce only intersecting spans of this observation. Similar wording
      // in different sections is not evidence that the two conditions agree.
      excerptChars = matches.reduce((sum,piece)=>sum+piece.length,0);
      if (matches.length>1) {
        const spans = matches.slice(0,matchesOnly?3:6).map((piece,rank)=>{
          const start=Math.max(0,offsets[rank]-95);
          return {start,end:start+piece.length,rank};
        }).sort((a,b)=>a.start-b.start);
        const merged:typeof spans=[];
        for (const span of spans) {
          const last=merged.at(-1);
          if (!last || span.start>=last.end) merged.push(span);
          else {
            last.end=Math.max(last.end,span.end);
            last.rank=Math.min(last.rank,span.rank);
          }
        }
        matches.length=0;
        for (const {start,end} of merged.sort((a,b)=>a.rank-b.rank)) matches.push(bodyText.slice(start,end));
      }
    }
    if (matchesOnly) return matches.length ? {partial:true, matches:matches.slice(0,3)} : undefined;
    // Share space between the lead and the evidence already returned separately.
    // Do not cut a row to save a few bytes. Never remove a requested phrase from the lead.
    const linkChars = links.reduce((n,l)=>n+l.title.length+(l.href?.length||0)+(l.context?.length||0),0);
    const evidenceChars = linkChars + excerptChars;
    const target = Math.max(1400, 3200-evidenceChars);
    let lead = excerpt;
    if (!passage && excerpt.length > target + 150) {
      const end = excerpt.indexOf("\n",target);
      if (end > 0 && end < target + 260) {
        const tail = dom.tidy(excerpt.slice(end)).toLowerCase();
        const leadText = dom.tidy(excerpt.slice(0,end)).toLowerCase();
        const losesTerm = terms.some(t=>{
          const key = dom.tidy(t).toLowerCase();
          return key && tail.includes(key) && !leadText.includes(key);
        });
        if (!losesTerm) lead = excerpt.slice(0,end);
      }
    }
    const disclosures: {label:string;locator:{text:string;exact:true}|{role:"button";name:string;exact:true}}[] = [];
    let checked=0;
    for (const control of root.querySelectorAll<HTMLElement>('details:not([open]) > summary,[aria-controls][aria-expanded=false]:not(input)')) {
      if (++checked>48 || disclosures.length>=3) break;
      if (control.closest('nav,header,footer,[aria-hidden=true]') || !dom.visible(control)) continue;
      const label = dom.tidy(control.innerText);
      if (!label || label.length>90 || /[{}]/.test(label)) continue;
      if (!dom.tidy(lead.slice(0,800)).includes(label) &&
          !terms.some(t=>t.length>=3 && dom.fold(label).includes(dom.fold(t)))) continue;
      const name = dom.tidy(control.getAttribute("aria-label") || label);
      const useRole = control.matches('button,[role=button]') && !control.hasAttribute('aria-labelledby') &&
        name.length <= 90 && !/[{}]/.test(name);
      disclosures.push({label,locator:useRole ? {role:"button",name,exact:true} : {text:label,exact:true}});
    }
    if (!lead && !fields.length && !links.length && !matches.length && !disclosures.length && !searchOpener) return;
    // Coverage describes only rendered text in this root, never page readiness or linked content.
    const whole = lead && !passage && !start && text.length <= leadLimit && lead === excerpt && !disclosures.length;
    return {
      partial: true, ...(fields.length ? {fields} : {}), ...(links.length ? {links} : {}),
      ...(lead ? {text: lead} : {}), ...(matches.length ? {matches} : {}),
      ...(whole ? {fullVisibleText: root === body ? "body" : "main"} : {}),
      ...(disclosures.length ? {disclosures} : {}),
      ...(searchOpener ? {searchOpener} : {}),
    };
  }, {expected:url, fieldsOnly, factsOnly, matchesOnly, terms:Array.isArray(focus) ? focus.slice(0,factsOnly?16:6).filter(t=>typeof t==="string" && t.length<=80) : []}).catch(() => undefined);
}
