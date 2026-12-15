# Hyper-Browsing

**English** · [한국어](README.ko.md)

**AI agents can browse local Chrome in fewer steps, learn site workflows, and work across profiles in parallel.**

| Feature | What your agent can do |
| --- | --- |
| [Fast browsing on the first visit](#tools-by-task) | Find just the controls it needs, read a table in one call, or move through a calendar and verify both dates with one `select_dates` call. No site setup required. |
| [Site memory and learning](#site-memory) | After three sessions with the same steps, Hyper-Browsing can draft a reusable procedure. Agents can share verified procedures across profiles and revisit the live page when a site changes. |
| [Multiple agents and Chrome profiles](#multiple-agents) | Run different profiles in parallel or give two agents separate tabs in the same profile. Agents on the same profile share its login. |
| [Tab reuse and cleanup](#multiple-agents) | Start in one tab, wait for a slot when capacity is full, then close only the tabs that belong to the task. |

[Quick start](#quick-start) · [MCP](docs/MCP.md) · [CLI](docs/COMMANDS.md) · [Agent skill](SKILL.md) · [Timings](#input-timing) · [Privacy](#privacy-and-permissions)

[![npm](https://img.shields.io/npm/v/hyper-browsing)](https://www.npmjs.com/package/hyper-browsing) [![CI](https://github.com/miter37/hyper-browsing/actions/workflows/ci.yml/badge.svg)](https://github.com/miter37/hyper-browsing/actions/workflows/ci.yml) [![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-43853d)](package.json) [![MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

## Live demo · Airbnb without site memory

![Chrome searches Osaka on Airbnb, advances the calendar four months, selects May 10–14, adds two adults and one child, and displays stays on a map](assets/airbnb-search.gif)

[Download MP4 · 30 fps · 2.1 MB](https://raw.githubusercontent.com/miter37/hyper-browsing/main/assets/airbnb-search.mp4) · [Current input timings](#input-timing) · [Agent comparison](#agent-timings)

> “Find a stay in Osaka for two adults and one child, May 10–14. Check the results on the map and stop before booking.”

**One tab, four month advances, both dates verified in 4.46 seconds.** This scripted MCP run used the previous input timing policy with site memory and learning disabled. The recording plays at 1× from the loaded homepage to the results.

## Quick start

Install **Node.js 20+** and **Google Chrome** on Windows, macOS, or Linux. Check the [npm release](https://www.npmjs.com/package/hyper-browsing) from a terminal.

```sh
npx --yes hyper-browsing@0.3.0 --version
```

### Connect an MCP client

Add this entry to your MCP configuration. For a Git checkout, use the [source configuration](docs/MCP.md#from-source).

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

Restart the client and ask the agent to list Chrome profiles, open `https://example.com`, read the heading, and finish the session. The MCP client starts the server and communicates over standard input and output. [MCP setup and troubleshooting](docs/MCP.md)

Agents should prefer a connected Hyper-Browsing MCP server. Use the CLI when MCP is unavailable or lacks a required tool. Never repeat a request across both interfaces.

### Run a terminal session

```sh
npx --yes hyper-browsing@0.3.0 browser profiles
npx --yes hyper-browsing@0.3.0 session open --owner demo --url https://example.com
```

Copy the returned session ID into the commands below. To use a specific profile, add `--profile "NAME"` to the open command using a name from the list. If the response contains a queue ticket, run `session wait --owner demo --ticket TICKET` with the same CLI until the session is ready.

```sh
npx --yes hyper-browsing@0.3.0 snapshot --owner demo --session SESSION_ID --limit 12
npx --yes hyper-browsing@0.3.0 learning report --owner demo --session SESSION_ID
npx --yes hyper-browsing@0.3.0 session close --owner demo --all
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

## Input timing

*In-house measurements · December 2026 · Chrome 160*

Each input independently gets either **no added delay** (50%) or **250–500 ms** (50%). Time spent reading the page between actions counts toward that interval. Both test modes preserve the per-host queue, rendering checks, value checks and rate limits.

| Scripted task | No added delay | Current default |
| --- | ---: | ---: |
| Local calendar · four month advances and two dates | **1.55 s** | **2.22 s** |
| Airbnb · five month advances and two dates | 2.20 s | 2.92 s |
| Airbnb · entire Osaka form, including dates | 9.82 s | 10.39 s |

The local test alternated order across ten pairs with a 260 ms slide animation. Run `node --import tsx tests/benchmark-input-pacing.mjs` from a checkout to repeat it.

On Airbnb, each column averages two runs in fresh browsers, one for June 7–11 and one for June 14–18, 2027. We timed the loaded form through verification of Osaka, two adults and one child, stopping before Search. Times include the price tooltip and UI transitions. During development a moving guest picker closed on scroll. We fixed that behavior, replayed the failing timing and measured both modes again. [Timing records](docs/input-timings.csv) · [Input policy](docs/EXECUTION.md)

<details>
<summary>Read-only checks</summary>

Reading the visible page text after navigation took 44 / 74 ms on Hacker News, 66 / 62 ms on Wikipedia and 52 / 45 ms on GitHub (no delay / default, one pair each). Reads never request an input delay. These single observations illustrate run-to-run variation.

</details>

## Agent timings

*Earlier in-house comparison · December 2026 · 500–1,000 ms spacing*

These runs include agent reasoning and browser startup. The table above isolates scripted interactions.

**Both agents completed all five tasks.** Hyper-Browsing finished the first Airbnb form in **81.4 s**. Plain Playwright was faster on the repeat and on all three lookups.

| Task | Hyper-Browsing CLI | Plain Playwright |
| --- | ---: | ---: |
| Airbnb · Osaka, June 7–11 | **81.4 s** | 222.8 s¹ |
| Airbnb · repeat, June 14–18 | 74.2 s | **67.7 s** |
| Hacker News · first five titles and scores | 25.0 s | **11.9 s** |
| Wikipedia · first five countries and populations | 20.0 s | **15.6 s** |
| GitHub · Playwright description, license and first three folders | 21.9 s | **12.5 s** |

¹ The first Playwright run included a Windows terminal error, a change of helper, file contention and a 30-second locator timeout. On the repeat, both agents reused their helpers and prior experience. Both verified the dates, two adults and one child on the form and stopped before Search.

<details>
<summary>How we measured · self-reported, December 2026</summary>

Two independent agents used the same model (GPT-6.1 Sol, high reasoning), Windows machine and headless Chrome. One used the Hyper-Browsing CLI with site memory and learning off. The other used Playwright 1.63.0 directly, with no skills. Each could prepare a generic helper before seeing the tasks. Playwright's helper opened a page and printed its visible text. The CLI wrapper set the environment and task owner.

Each row represents one attempt per agent. We started the clock when the agent received the task, before Chrome opened, and stopped it when the agent submitted its answer. Times include reasoning, tool calls, retries and network waits. We checked answers against each other and the reported page evidence. Machine load and setup differed between runs. The scripted May recording above is separate.

[Task prompts and elapsed milliseconds](docs/agent-timings.csv)

</details>

<details>
<summary>Earlier CLI recordings · Airbnb and Investing.com</summary>

**Reusing a saved procedure on Airbnb**

![Agent using an existing Airbnb workflow](assets/rec_airbnb.gif)

**Exploring a new page on Investing.com**

![Agent inspecting a page and locating data](assets/rec_investing.gif)

These earlier recordings illustrate the workflows. Interfaces and site availability can change.

</details>

## Multiple agents

1. **Open the first page.** Pass the destination URL to `session_open`. Omit the profile to use the default. Call `browser_profiles` only when you need to look up a profile name.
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
