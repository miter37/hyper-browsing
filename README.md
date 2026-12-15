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

**GPT-6 Luna High · 12 live sites · one run per tool per site · December 15, 2026**

Both tools returned **7 correct answers out of 12**. Plain Playwright finished sooner on all seven shared successes. At 30 seconds, Playwright had five correct submissions and Hyper-Browsing had one.

![Correct answers out of 12 versus elapsed time. Both tools reached seven by 180 seconds.](benchmarks/luna-2026-12-15/overview.svg)

| End-to-end results | Hyper-Browsing MCP | Plain Playwright |
| --- | ---: | ---: |
| Correct by 60 seconds | 3/12 | 6/12 |
| Median time on the seven shared successes | 73.4 s | 19.3 s |
| Commands across all 12 runs | 131 | 42 |
| Estimated text tokens returned across all 12 runs | 92,827 | 34,656 |

**The interface affected these timings.** Both agents worked through a text bridge. Playwright could batch operations in JavaScript. HB agents made 21 schema lookups and tried placeholder command names 10 times. Three HB runs needed a reminder to submit, including two correct answers. All that time counts. Each pair is a single observation.

[Method and limitations](benchmarks/luna-2026-12-15/README.md) · [Run data](benchmarks/luna-2026-12-15/results.csv) · [Download the interactive charts](https://raw.githubusercontent.com/miter37/hyper-browsing/main/benchmarks/luna-2026-12-15/explore.html) · [IKEA replay at 1× · MP4](https://raw.githubusercontent.com/miter37/hyper-browsing/main/benchmarks/luna-2026-12-15/ikea.mp4)

**Select a site** to compare both command timelines. Vertical guides show the final page response, diamonds show submission. HB means Hyper-Browsing MCP and PW means plain Playwright. An early stop on an error earns no completion credit.

<details>
<summary><strong>Hacker News</strong>　·　HB Correct 31.0s　/　PW Correct 19.3s</summary>

Give the first five ranked headlines and their point scores in order.

![Hacker News  ·  HB Correct 31.0s  /  PW Correct 19.3s](benchmarks/luna-2026-12-15/hacker-news.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Correct | 14.1 | 31.0 | 4 | 2,080 |
| PW | Correct | 7.2 | 19.3 | 1 | 207 |

The first five titles and scores matched the live ranks.

</details>

<details>
<summary><strong>GitHub</strong>　·　HB Correct 29.9s　/　PW Correct 18.6s</summary>

Identify all licenses, the top language and its percentage, and the latest stable release of uv.

![GitHub  ·  HB Correct 29.9s  /  PW Correct 18.6s](benchmarks/luna-2026-12-15/github.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Correct | 17.1 | 29.9 | 3 | 2,026 |
| PW | Correct | 12.9 | 18.6 | 2 | 4,021 |

Both licenses, Rust at 98.1% and release 0.13.15 matched the repository.

</details>

<details>
<summary><strong>Wikipedia</strong>　·　HB Correct 36.2s　/　PW Correct 13.1s</summary>

Find Japan and Germany’s populations and reference dates. Calculate the population gap in people.

![Wikipedia  ·  HB Correct 36.2s  /  PW Correct 13.1s](benchmarks/luna-2026-12-15/wikipedia.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Correct | 26.8 | 36.2 | 6 | 2,205 |
| PW | Correct | 7.9 | 13.1 | 1 | 2,166 |

Both dates and populations matched. The gap was 39,131,213 people.

</details>

<details>
<summary><strong>Apple</strong>　·　HB Correct 102.8s　/　PW Correct 20.5s</summary>

Compare the 13- and 15-inch MacBook Air displays (actual diagonals and native resolution) and weights in kilograms.

![Apple  ·  HB Correct 102.8s  /  PW Correct 20.5s](benchmarks/luna-2026-12-15/apple.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Correct | 89.3 | 102.8 | 14 | 7,308 |
| PW | Correct | 13.6 | 20.5 | 2 | 3,634 |

Both screen diagonals, native resolutions and weights matched the two sizes.

</details>

<details>
<summary><strong>IKEA</strong>　·　HB Correct 111.9s　/　PW Correct 37.1s</summary>

Identify the article number, assembled width, depth and height, plus package length and weight in US units.

![IKEA  ·  HB Correct 111.9s  /  PW Correct 37.1s](benchmarks/luna-2026-12-15/ikea.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Correct | 64.8 | 111.9 | 10 | 5,270 |
| PW | Correct | 32.2 | 37.1 | 5 | 3,291 |

- **HB** Item 105.220.37, all assembled dimensions and both package figures matched. A submission reminder after the agent answered is included in the clock.
- **PW** Item 105.220.37, all assembled dimensions and both package figures matched.

</details>

<details>
<summary><strong>ESPN</strong>　·　HB Correct 73.4s　/　PW Correct 16.5s</summary>

For each team, identify its top scorer with points, rebounds and assists. Calculate the difference in points.

![ESPN  ·  HB Correct 73.4s  /  PW Correct 16.5s](benchmarks/luna-2026-12-15/espn.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Correct | 18.8 | 73.4 | 4 | 3,603 |
| PW | Correct | 10.7 | 16.5 | 1 | 3,776 |

- **HB** Both stat lines matched. The two leading scorers differed by three points. A submission reminder after the agent answered is included in the clock.
- **PW** Both stat lines matched. The two leading scorers differed by three points.

</details>

<details>
<summary><strong>Amazon</strong>　·　HB Access / error 96.0s　/　PW Access / error 44.2s</summary>

Find two distinct single new wired USB-A mice at or below $25 or ₩35,000 each. Give model names, prices, currencies, links and the cheaper pick.

![Amazon  ·  HB Access / error 96.0s  /  PW Access / error 44.2s](benchmarks/luna-2026-12-15/amazon.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Access / error | 79.4 | 96.0 | 12 | 16,829 |
| PW | Access / error | 32.6 | 44.2 | 4 | 4,109 |

Two prices and links were visible. USB-A was unverified when a human check appeared.

</details>

<details>
<summary><strong>eBay</strong>　·　HB Access / error 31.1s　/　PW Access / error 14.5s</summary>

Compare two used 11th-gen 8 GB Kindle Paperwhite Buy It Now listings. Give titles, links, item prices, shipping, delivered totals, currencies and the cheaper pick.

![eBay  ·  HB Access / error 31.1s  /  PW Access / error 14.5s](benchmarks/luna-2026-12-15/ebay.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Access / error | 22.2 | 31.1 | 6 | 1,724 |
| PW | Access / error | 9.8 | 14.5 | 1 | 131 |

- **HB** The home page returned HTTP 403. No listings were available.
- **PW** The home page returned an error before the listings appeared.

</details>

<details>
<summary><strong>IMDb</strong>　·　HB Access / error 25.0s　/　PW Access / error 14.1s</summary>

Compare Inception (2010) and Interstellar (2014) by director, runtime and IMDb user score. Add the runtimes in minutes.

![IMDb  ·  HB Access / error 25.0s  /  PW Access / error 14.1s](benchmarks/luna-2026-12-15/imdb.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Access / error | 15.7 | 25.0 | 4 | 1,696 |
| PW | Access / error | 9.1 | 14.1 | 1 | 71 |

IMDb returned HTTP 403 before either movie could be checked.

</details>

<details>
<summary><strong>Airbnb</strong>　·　HB Correct 156.4s　/　PW Correct 126.1s</summary>

Find one Sydney stay for March 3–6, 2027 for two adults and a child. Verify guests and dates, then give the name, link and three-night price up to ₩900,000 or US$600.

![Airbnb  ·  HB Correct 156.4s  /  PW Correct 126.1s](benchmarks/luna-2026-12-15/airbnb.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Correct | 146.9 | 156.4 | 27 | 25,773 |
| PW | Correct | 118.7 | 126.1 | 18 | 10,766 |

Both runs found the same Haymarket listing at ₩803,306 with the requested dates and party in the link.

</details>

<details>
<summary><strong>Booking.com</strong>　·　HB Incomplete 175.6s　/　PW Incomplete 49.0s</summary>

Find a Sydney room for two adults for March 3–6, 2027. Give the property name and three-night total, with evidence of free cancellation and included breakfast.

![Booking.com  ·  HB Incomplete 175.6s  /  PW Incomplete 49.0s](benchmarks/luna-2026-12-15/booking-com.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Incomplete | 166.8 | 175.6 | 24 | 13,189 |
| PW | Incomplete | 48.7 | 49.0 | 4 | 2,055 |

- **HB** Dates were selected, but the city page did not confirm a qualifying room or a three-night total.
- **PW** The input locator timed out. The agent stopped without confirming a qualifying room or price.

</details>

<details>
<summary><strong>Google Flights</strong>　·　HB Incomplete 129.2s　/　PW Access / error 33.9s</summary>

Find a nonstop one-way economy flight for one adult from Seoul to Tokyo on March 3, 2027. Give airline, both airport codes, local times and fare with currency.

![Google Flights  ·  HB Incomplete 129.2s  /  PW Access / error 33.9s](benchmarks/luna-2026-12-15/google-flights.svg)

| Tool | Result | Last response (s) | Submit / stop (s) | Commands | Est. tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| HB | Incomplete | 83.7 | 129.2 | 17 | 11,124 |
| PW | Access / error | 28.8 | 33.9 | 2 | 429 |

- **HB** HB required confirmation for a calendar action. No fare was verified. The clock includes a submission reminder.
- **PW** Google displayed a traffic check. The agent tried a second URL in the same session despite the stop instruction and saw the check again.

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
