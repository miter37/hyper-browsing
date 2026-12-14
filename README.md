# Hyper-Browsing

**English** · [한국어](README.ko.md)

**Let AI agents use local Chrome and share what they learn about websites.**

Connect an agent over MCP, run a command from the terminal, or load the [agent skill](SKILL.md). Agents can work in different Chrome profiles, reuse verified procedures, and return to live page controls when a site changes.

[![CI](https://github.com/miter37/hyper-browsing/actions/workflows/ci.yml/badge.svg)](https://github.com/miter37/hyper-browsing/actions/workflows/ci.yml) [![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-43853d)](package.json) [![MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

> **Try asking**
>
> “Use my work profile to compare three hotels. Check the dates and guest count on each results page. Return a table with the total prices, stop before booking, and close your tabs.”

[Quick start](#quick-start) · [Tools](#tools-by-task) · [Multiple agents](#multiple-agents) · [Site memory](#site-memory) · [Privacy](#privacy-and-permissions)

## Quick start

Install **Node.js 20+**, **Google Chrome**, and **Git** on Windows, macOS, or Linux. Run these commands from a terminal.

```sh
git clone https://github.com/miter37/hyper-browsing.git
cd hyper-browsing
npm ci
node bin/hyper-browsing.mjs doctor
```

Choose one of the following ways to run your first task.

### Connect an MCP client

Add this entry to your client's MCP configuration. Replace the example path with the absolute path to your checkout. On Windows, forward slashes work in the JSON path.

```json
{
  "mcpServers": {
    "hyper-browsing": {
      "command": "node",
      "args": [
        "/absolute/path/to/hyper-browsing/bin/hyper-browsing.mjs",
        "mcp"
      ]
    }
  }
}
```

Restart the client and ask the agent to list Chrome profiles, open `https://example.com`, read the heading, and finish the session. The MCP client starts the server and communicates over standard input and output. [MCP setup and troubleshooting](docs/MCP.md)

### Run a terminal session

```sh
node bin/hyper-browsing.mjs browser profiles
node bin/hyper-browsing.mjs session open --owner demo --url https://example.com
```

Copy the returned session ID into the commands below. To use a specific profile, add `--profile "NAME"` to the open command using a name from the list. If the response contains a queue ticket, run `session wait --owner demo --ticket TICKET` with the same CLI until the session is ready.

```sh
node bin/hyper-browsing.mjs snapshot --owner demo --session SESSION_ID --limit 12
node bin/hyper-browsing.mjs learning report --owner demo --session SESSION_ID
node bin/hyper-browsing.mjs session close --owner demo --all
```

The report covers **closed sessions**, so it can be empty on a first visit. Use a unique owner for each concurrent task. The final command closes only that owner's tabs across profiles.

For shell agents, [SKILL.md](SKILL.md) describes the workflow using `./bin/webctl` or `bin\webctl.cmd`. See the [installation guide](docs/INSTALL.md) for package and runtime options.

## Tools by task

| Task | MCP tools | What to check |
| --- | --- | --- |
| Find a control | `snapshot`, `forms`, `wait_for` | Use a current reference and the correct frame. |
| Read many results | `list_items`, `read_table`, `smart_scroll` | Check pagination, filters, and omitted rows. |
| Set a date range | [`select_dates`](docs/CALENDAR.md) | Confirm both dates in the form. |
| Fill a travel search | [`fill_travel`](docs/TRAVEL.md) | Match the city or airport, rooms, guests, and ages. |
| Attach a file | [`file_inputs`, `attach_files`](docs/ATTACHMENTS.md) | Selection can start an upload. Check transfer status separately. |
| Reuse a site procedure | `site_identify`, `run_saved_action`, `verify` | Check the actual result against the request. |

[CLI reference](docs/COMMANDS.md) · [Execution model](docs/EXECUTION.md) · [Verification](docs/VERIFICATION.md)

<details>
<summary>Watch two recorded CLI examples</summary>

**Reusing a saved procedure on Airbnb**

![Agent using an existing Airbnb workflow](assets/rec_airbnb.gif)

**Exploring a new page on Investing.com**

![Agent inspecting a page and locating data](assets/rec_investing.gif)

These earlier recordings illustrate the workflows. Interfaces and site availability can change.

</details>

## Multiple agents

1. **Pick a profile.** Use `browser_profiles` to get current names. Give `session_open` the destination URL so work begins in the first tab.
2. **Reuse the tab.** Use `navigate` for the next page. Request an additional tab only for simultaneous work. Tasks using the same profile can have separate tabs and still share that profile's login and site state.
3. **Wait when busy.** Pass the returned ticket to `session_wait` until it returns a session. Repeating `session_open` can create competing requests.
4. **Finish the task.** Call `session_finish` even on failure or cancellation. It releases the task's tabs and pending requests. Idle cleanup provides a second line of protection.

Repeated clicks without an observed change can trigger `repeat_without_progress`. Inspect the current page before acting again. For repeated snapshots, narrow the query or wait for a specific change. [Profiles and session ownership](docs/BROWSER.md)

## Site memory

A first visit can produce a short note about a search field or filter. On later visits, `siteMemory` can surface the guide, saved actions, and observations. A sequence seen in **three independent sessions** can produce a draft with placeholders such as `{query}`. An agent must check the targets and verification conditions before saving a procedure with `site_knowledge_save`.

| Scope | Contents |
| --- | --- |
| Installed catalog | Reviewed site definitions and code modules distributed with the project |
| Shared locally across profiles | Learned guides, procedures, general notes, repairs, and usage statistics |
| Profile only | Login state, cookies, raw observations, block notices, and account-specific notes marked `scope: "profile"` |

A profile-specific note takes precedence over matching general guidance. Local edits to a site definition take precedence over its installed version. Upstream changes to that definition need review before merging into the local copy.

If a procedure breaks, follow `fallback.mode`. **Observe** the live tab, **verify** a possible side effect, or **pause** for an access or connection problem. A suspended revision stays out of recommendations. An empty search alone does not prove a site changed.

Use `learning_report` to review successful runs, failures, command times, and prevented repeats. [Learning, retention, and repair](docs/LEARNING.md)

## Privacy and permissions

- Chrome and the browser daemon run locally. Page content returned to an agent may reach its model provider.
- Keep credentials, account identifiers, and actual search terms out of reusable knowledge. Review saved scripts and guides before sharing them.
- Confirm external changes with the user. Uploading a file and publishing it require separate decisions. If an action's outcome is unclear, check the site before repeating it.
- Pause for login, CAPTCHA, or rate limits. Privileged evaluation and local Node.js actions are disabled by default. Source checks cannot isolate untrusted code.

## Development

```sh
npm run privacy:install
npm run typecheck
npm test
npm pack --dry-run
```

The optional Git hook checks staged additions for common private data patterns. Run `npm run privacy:check` directly if you already manage your own hooks. Review the diff before publishing.

[Architecture](docs/ARCHITECTURE.md) · [CI workflow](.github/workflows/ci.yml) · [Report a problem](https://github.com/miter37/hyper-browsing/issues) · [MIT license](LICENSE)
