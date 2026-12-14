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

## Tools

| MCP name | Purpose |
| --- | --- |
| `browser_status` | Inspect Chrome status |
| `browser_doctor` | Diagnose the browser; with `fix: true`, repair it safely: reattach or relaunch, clear stale locks, sweep idle tabs, restore the login backup |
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
