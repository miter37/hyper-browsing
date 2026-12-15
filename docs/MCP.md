# Native MCP integration

Hyper-Browsing exposes its real Chrome automation engine through a **local stdio Model Context Protocol server**. Claude Desktop, Cursor, Claude Code and other MCP-capable clients can invoke structured tools without constructing shell commands.

The MCP adapter uses the existing **token-authenticated localhost BrowserDaemon RPC**. It does not launch a second Playwright browser, bypass confirmation, or copy Chrome cookies to an external service.

## From npm

With Node.js 20+ and local Chrome installed, add this entry to a client that uses `mcpServers`. It starts the [npm release](https://www.npmjs.com/package/hyper-browsing) over stdio.

```json
{
  "mcpServers": {
    "hyper-browsing": {
      "command": "npx",
      "args": ["--yes", "hyper-browsing@0.3.0", "mcp"]
    }
  }
}
```

Restart the client and call `browser_profiles` to check the connection. The first launch may take longer while npm downloads the package.

## From source

Requires Node.js 20+, installed Google Chrome and local dependencies.

```bash
git clone https://github.com/miter37/hyper-browsing.git
cd hyper-browsing
npm ci
node bin/hyper-browsing.mjs mcp
```

The MCP process speaks JSON-RPC over stdin/stdout. It is meant to be started by an MCP client, not used as an interactive terminal. The first actual tool call starts or reuses the browser daemon. The first daemon records a runtime home for the machine user. Other entry points reuse it. A source checkout initially defaults to `.runtime` and an npm installation to `~/.hyper-browsing`. Set `WEBAGENT_RUNTIME_DIR` to select a separate runtime. Within one runtime, profiles share learned procedures and statistics while retaining their own browser state and raw observations.

### Client configuration

For Claude Desktop or Cursor, add a local stdio MCP server entry and replace the absolute path:

```json
{
  "mcpServers": {
    "hyper-browsing": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/hyper-browsing/bin/hyper-browsing.mjs", "mcp"]
    }
  }
}
```

On Windows, use a full path such as `C:\\work\\hyper-browsing\\bin\\hyper-browsing.mjs` (JSON strings require doubled backslashes). The MCP settings location differs by client; use its current "Add MCP server" interface.

## Choose the first call

For a search, filter or click, start with `session_open`. Use `lookup` for a self-contained read. A field's optional `scope` distinguishes a header or navigation search from a control linked to a table. Check the result after filling. A matching input value alone does not confirm a filter was applied.

For a paged grid, `table.totalRows` and `matchedRows` refer to rendered data. Check `table.status` for a visible, linked description of the filtered count. A grid's `ariaRowCount` may include headers. If the total is unclear, report the observed range.

## Read one page

For several pages with the same fields use `lookup_many` with `urls` (2–4 observed HTTP URLs) and `want`. It reads in order and stops at access limits, failed cleanup, a retained tab, or the output budget. Inspect `results` and the one-based `stoppedAt` before continuing. Never repeat completed steps.

In interactive sessions a unique input in `preview.fields` may have a short `ref`. Use it with `fill` and the same session ID. A replaced input requires a fresh observation. Repeated successful `read_facts` calls can omit unchanged pairs and list their names in `delta.unchangedFields`. Use `full:true` for the current answer in isolation. In `facts.check`, `also` groups fields sharing the same comparison evidence. Keep the column and section headings when interpreting values.

Send the fields on the first call for comparisons, even on long articles. A lookup with at least two requested fields may report `earlyRead:true` when the HTML has been parsed and a document already contains the requested table or definition-list evidence. It does not interact with the page in this mode. A late script could still change an unmarked value. Set `auto:false` to wait for DOMContentLoaded and skip automatic panel interactions. Interactive tabs always use normal navigation.

In a comparison, `mentioned_in_comparison` points to a column containing the requested phrase. Verify the entire cell and its row heading. A mention alone does not establish a value.

Identical `lookup` requests that overlap on one MCP connection can share a successful result if the temporary tab has already closed by the time the result is delivered. A new request after completion reads the page again. A retained tab or uncertain result belongs to the original caller.

Call `lookup` with `url` for a short text preview. Add `want` as an array of field names for a targeted read, or pass `rowTerms` as an array of names for a table. Table mode takes precedence and returns matching rows with their original headers. A clean table miss can fall back to `want`. Verify the evidence before answering. A preview may cover only part of the document.

For a comparison, prefix each field with its tab name, as in `{"url":"https://example.org/specs","want":["Model A weight","Model B weight"]}`. A targeted lookup can switch to an explicitly requested tab or expand an informational section when a missing field points to one clear control. It checks each change before reading again. The initial `facts` and `preview` stay separate from subsequent `panels` in visit order. Read the excerpts as evidence and verify units. A closed tab does not establish that every field was found.

This is a local decision loop with no extra model call. It permits up to three panel interactions per lookup and stops starting new ones after eight seconds or 6,000 characters of collected panel data. The last action may finish beyond those thresholds. Set `auto:false` to read only the current view. Plain links, table suggestions and form controls require manual review. If `stop` is present, inspect the retained session before continuing. Never replay a click with uncertain outcome.

For layouts without named columns, also check `preview.text`. Some pages put an item's details on a separate row. When no table matches, a partial preview may still provide useful text. Check that the displayed names, values and units belong together.

The tool uses a separate temporary tab in the default profile. A result with `closed: true` needs no cleanup. Existing interactive tabs stay open. If the result includes a queue ticket, use `session_wait` and finish that session explicitly. Use `session_open` from the outset when you need a particular profile, navigation or interaction.

If `closed` is false and `facts.next` or `table.next` points to a relevant disclosure, the temporary tab stays available. Reuse its `sessionId` with `click` and the supplied `locator` and optional `want`. The control is a suggestion. A missing row does not establish that an item is unavailable. Finish with `session_close` for this tab. If cleanup failed, inspect the returned error before continuing.

When search suggestions appear as buttons or links, `fill` may return `preview.choices` with fresh references. Verify the label and pass the matching `ref` to `click`. The tool does not automatically choose a result.

## Run known steps in one client turn

Use `browse` when you already know the controls or the read you need after opening a page. It takes either a starting `url` or a live `sessionId`. Send one to eight steps with the tool name in `op` and its arguments alongside it. The server runs them in order on one tab. Browser operations still take time, but the agent does not need to read a response and plan another call between steps.

Open and filter a table in one call.

```json
{"url":"https://example.org/standings","steps":[{"op":"read_table","rowTerms":["North","South"],"links":true}]}
```

Compare two states of an open page using a control already seen in the UI.

```json
{
  "sessionId":"current-tab",
  "steps":[
    {"op":"read_text","queries":["Weight","Resolution"]},
    {"op":"click","locator":{"role":"tab","name":"Large","exact":true}},
    {"op":"wait_for","text":"Large model specs"},
    {"op":"read_text","queries":["Weight","Resolution"]}
  ]
}
```

Available operations are `read_text`, `read_table`, `list_items`, `read_facts`, `snapshot`, `run_script` (existing read-only checks), `click`, `fill`, `select`, targeted `press` and `wait_for`. Omit `sessionId`, `frame`, `full` and `confirmed` inside steps. Use individual calls for frames, approvals, travel forms, custom profiles and decisions that require new evidence.

The opening preview and redundant intermediate action previews are skipped. Ask for `preview: true`, `want` or `focus` on compatible actions if needed. By default a step returns up to 12 table rows or controls, or 6 list items. The runner stops before the next step after 30 seconds or 12,000 characters of step results. An in-flight operation can exceed these soft limits.

Check `results` in order. A stop preserves completed steps and returns `reason`, `detail` and a one-based `stoppedAt` (0 for opening). A changed destination requires review before further input. There is no rollback. Inspect the live tab before continuing and never replay an uncertain action. For a queued open, call `session_wait` with the ticket, check the page, then send only the unstarted steps with the returned session ID. End the task with `session_finish({})`.

## Ask for several fields at once

Use row names or short labels in `want`. If a request combines a row name with a column label, `facts.check` can show the whole matching row. A second field from that row may point to the first with `sameEvidenceAs`. Check the actual headers and units. When a requested `read_table` column is missing, inspect `unknownColumns`. With `rowTerms`, the response may keep a column that identifies the matching rows.

For an inactive variant or a collapsed section, inspect `facts.next`. Pass its `locator` and `want` to `click` with the current `sessionId`. For autocomplete, use `fill` without submitting. If the input has a linked listbox, `preview.options` can contain up to five visible choices in the page language. Pass a matching option as the `locator` of `click` only when it identifies the intended choice. Use a fresh snapshot if the options are incomplete or ambiguous.

For calculations, request the inputs in `want`. For a prose summary, start with the URL alone and read `preview.text`. When `preview.fullVisibleText` is `main` or `body`, the text includes that region's visible text at read time, with whitespace normalized. The preview is still partial for links, hidden panels and later updates. If the requested evidence is present, cite the returned URL and stop reading.

Include `want` when opening a page, navigating, or clicking a known disclosure. On an open tab, call `read_facts` with the same session ID and the field names. Use one to sixteen short labels, preferably in the page language. Common English and Korean labels also have aliases. A comma-separated string works for simple names.

```json
{"url":"https://example.org/catalog/desk","want":["Price","Width","Depth","Shipping fee"]}
```

Read `facts.source` and check the item and units. Each `found` entry reports the visible label, verbatim value, extraction method and available context. These are page observations. Confirm any conditions such as membership pricing. The reader does no unit conversions or model calls.

Use `check` for competing values, related phrases, matching table rows and unopened panels. A number that also appears in the URL is only a clue. A `missing` field may still appear in the partial preview. Use that evidence before requesting another read. If a relevant panel is suggested in `facts.next`, pass its `locator` and `want` to `click` with the current `sessionId`. Avoid reopening a panel already checked. Use `read_table` or a single `read_text` with `queries` for remaining gaps. Report unresolved questions as unknown.

Reads inspect the rendered main document. They can briefly recheck loading markers and open at most one matching native HTML details panel per request. The panel stays open and its label is returned in `expanded`. Use `expand: false` to prevent this. The reader never automatically clicks a button or tab. Same-document clicks do not trigger an extra disclosure. Omit `want` when using a frame or disabling previews. If all fields have direct evidence, a redundant navigation preview is omitted unless you also supplied `focus`. Check `incomplete`, `loading` and `unavailable` before drawing conclusions.

## Compact reads

For a comparison, include the row names as well as the field names in `want`. Look for `facts.comparison` when several fields share the same set of sections. Read each row under its original column labels. A `sameEvidenceAs` reference reuses another clue from this response. Match the condition and the item before using that clue. Keep reported totals intact when reading a footnote.

The factual preview prioritizes evidence over unrelated links. Add `focus` when you also need links or prose. A suggested `otherPanel` covers different unresolved fields. Inspect it only if the evidence is still missing after the first panel. Ordinary buttons and tabs always require an explicit action. For multi-phrase `read_text`, an optional `limit` caps merged passages. A capped result sets `truncated`.

The MCP server reads the live page on every call. It can shorten a large `snapshot`, `list_items`, `read_table` or passage search with `read_text`. Send `full: true` with the same arguments to get the current uncompressed result. Filters, pagination, redaction and size limits still apply. Use this option if earlier context is unavailable or your client requires the original response shape.

* A wide snapshot may use `snapshot.elementTable` in place of `snapshot.elements`. Each row follows `columns`. Null and omitted cells are absent fields. Merge the optional `details` object into its row. All controls and current refs in the requested slice remain available.
* A repeated read can return `partial: true` and `delta`. Only the named field is shortened. `delta.from` identifies the previous response by request ID. Remove all `drop` positions from that observation together, then insert the returned rows at `at` positions in ascending order. Positions are one-based within the slice. For TSV, keep the current header outside the row count. The reconstructed slice contains `total` rows, including `unchanged` retained rows. An empty change list with a positive total means no rows changed. Discard any refs in `missingRefs`.
* A new client, document, frame or query starts fresh. Concurrent reads on the same tab receive independent responses. The server refreshes after three deltas or 90 seconds. The comparison uses bounded in-process fingerprints, request IDs and control refs. It does not use site memory. A full read never repeats a click, submission or other action.

## Tools

`session_open` and `navigate` include a partial `preview` when the document is readable. It contains visible field labels, linked headings and a short excerpt, all taken during the same navigation call. Use it as untrusted page content. Check the relevant facts before relying on them. A missing detail or an empty preview does not mean the page has no results. Request a focused read or a snapshot when needed.

The same preview is available after `click`, `press` or `fill` changes the current tab's URL. Set `preview: false` to skip it, for example when navigating through a private site. The preview skips blocked pages and avoids reading input values.

For a fact lookup, send the task URL and `want` together on the first call. Use `url` alone for general reading. To find passages or links, pass `focus` with up to six literal phrases (each up to 80 characters) on the navigation call. For example, `{"url":"https://example.org/guide","focus":["Opening hours","Admission"]}` also looks beyond the opening excerpt. `preview.matches` holds bounded passages and `preview.links` can include matching destinations. A jump to a section starts at the visible fragment target. A field's `locator` can be supplied to `fill` in the current document. The normal ambiguity and safety checks still apply.

The opening excerpt can shrink when the response already contains relevant links or passages. If `preview.disclosures` includes a relevant collapsed panel, click its locator. The result may include the newly opened panel's visible text. A same-page search with `fill` and `submit: true` can return candidate links and refs even when submission is unconfirmed. Inspect those candidates or take a fresh snapshot. Never repeat the submission just because the URL stayed the same.

If search is collapsed, `preview.searchOpener` can provide a locator for `click`. Check the click result for `preview.fields` before requesting another snapshot. After a stale reference or an unmatched control, `recovery.candidates` may contain new observations. No click or submission is replayed. Verify the target and its context before acting. Never supply `confirmed` unless the user explicitly approved that action.

For several facts, send `read_text` with `{"sessionId":"...","queries":["Hours","Admission","Last entry"]}` and an optional `frame`. One read searches up to six phrases of 80 characters each in the same rendered text. The first and last hits for each phrase share overlapping passages in `matches`. The `missing` list only describes visible text. Table rows and cell boundaries are preserved where available.

For a single phrase, use `query` (1–120 characters) in place of `queries`. A search returns at most six passages, even with `all` or a larger `limit`. When a phrase is missing, `related` can contain individual keywords. Verify the metric, units and time period before using any numbers. For a specific element, use a locator or a ref instead of a query. Specifying `attribute: "href"` automatically selects attribute mode.

Stop reading when the requested facts, units and sources are clear. Check the specific item and column for each claim. When comparing several entries, `read_table` accepts `rowTerms` such as `["Madrid","Oslo"]`. Rows must contain at least one of the case-insensitive substrings in a cell and satisfy all `where` conditions. Filtering runs before column selection and pagination. Grouped column names include their parent header, such as `Morning / High`.

When several tables contain up to 2,000 rows in total, a `rowTerms` lookup without other filters or column selection prefers the table covering the most distinct terms. Specifying `index` or `query` takes precedence. For numeric terms that all appear as exact first-column keys, the exact rows precede incidental matches in dates or prices. Other matching rows remain available through pagination.

| MCP name | Purpose |
| --- | --- |
| `browser_status` | Inspect Chrome status |
| `browser_doctor` | Diagnose the browser; with `fix: true`, repair it safely: reattach or relaunch, clear stale locks, sweep idle tabs, restore the login backup |
| `lookup` | Read fields, including verified detail panels and named comparison tabs |
| `session_open`, `session_list`, `session_close` | Manage tabs |
| `navigate`, `back` | Move an existing tab |
| `snapshot`, `list_items`, `forms` | Compact page inspection |
| `read_text` | Read text, values or attributes of elements; long text in parts (`offset`/`nextOffset`) |
| `read_table` | Read a table or grid as TSV rows in one call, with a row filter (`where`) run in the page and paging. Reads canvas-drawn and virtualised grids whose zero-size cells `read_text` cannot see |
| `page_data` | Read the JSON the page loaded from its own site (fetch/XHR since the session opened) and JSON embedded in its HTML |
| `run_script` | Run a read-only page script and return its JSON result; scripts that could change the page or the site are refused before running |
| `screenshot`, `wait_for` | Capture the tab or wait for a text or CSS match. Use visible/attached for any match and hidden/detached for all matches. Check satisfied |
| `scroll`, `hover` | Reach lazy content and hover menus |
| `file_inputs` | List observed file controls including hidden inputs in the selected document. |
| `attach_files` | Attach approved local paths to an input ref or capture a picker with `chooser: true`. Verify upload progress separately. See [Attachments](ATTACHMENTS.md). |
| `fill_travel` | Set observed trip fields in order, including locations, dates, people, ages, options and times. See [Travel inputs](TRAVEL.md). Stop on ambiguity or a partial outcome. |
| `select_dates` | Select one date or a range and verify the resulting fields. Read [Calendar](CALENDAR.md) for supported widgets and partial outcomes. |
| `smart_scroll` | Collect items from overlapping viewports. Pass selector for a scrollable panel and frame for an iframe. Check stopReason and totalObserved |
| `dismiss_annoyances` | Evidence-based popup handling |
| `verify` | Read-only page assertions |
| `click`, `fill`, `select`, `press` | Verified actions on observed targets |
| `site_identify`, `learning_notes` | Read what is already known about the site (`guide:<section>` reads a section of the site guide) |
| `learning_report` | Review completed sessions for this site across local profiles, including reuse, failures, and command duration. |
| `site_memory_draft`, `site_memory_save` | Review, save, or remove site facts. Set `scope: "profile"` on an individual note for account-specific UI differences. Use `removeScope: "profile"` to remove the exception. |
| `site_repair` | Save a working control or URL template for a saved action that failed |
| `site_knowledge_save` | Save a guide (SKILL.md sections) and actions (goto/click/fill/script steps) for the current site, creating it if new; read actions are tried once and kept only if they work |
| `action_list`, `run_saved_action` | Reuse site assets |
| `request_status` | Check uncertain requests without replay |

Use the exact `frame` key from a snapshot to inspect a visible child document. Ad frames contribute to `adFrames` only. If several frames match, the tool returns `ambiguous_frame` without acting. Inspect their titles and contents before choosing one. Temporary `@frame-` keys expire when the frame navigates. An element reference can identify its child frame from the same tab. References cannot cross tabs or override an explicitly selected sibling frame.

For long lists, pass `nextOffset` back as `offset` with the same query and selector while the list stays in the DOM. For recycled rows use `smart_scroll`. Reaching an edge does not guarantee that a remote feed is exhausted.

For asynchronous updates, include `waitMs` and optionally `stableMs` alongside `checks` in `verify.input`. Only assertions are repeated. Treat a timeout as UNKNOWN. See [verification](VERIFICATION.md).

Targets take exactly one of `locator` or `ref`. An ambiguous locator is rejected with its candidates; retry with `nth` (0-based) or `within`. Locator suggestions in results are returned as `locator` objects, ready to pass back as arguments.

**Safety contract:** `click`, `fill`, `press` and `run_saved_action` use the existing shared risk/confirmation engine. If a tool returns `confirmationRequired`, stop and ask the user. Only pass `confirmed: true` for a specific operation that the user has explicitly authorized. No raw arbitrary JavaScript `eval` or unrestricted Node execution is exposed through MCP.

The JSON-RPC protocol includes `initialize`, `ping`, `tools/list`, and `tools/call` over newline-delimited stdio. Browser errors are returned as MCP tool errors rather than silently retried. A lost RPC response reports `outcome_unknown`; use `request_status` or inspect the current page instead of resending a write.

**Scope:** This initial MCP transport covers the core browser primitives and bounded scrolling through the shared daemon, not every optional legacy `scripts/tools.mjs` capability (for example raw WebSocket sniffing). Clients should respect website terms and only automate accounts they are authorized to use.
