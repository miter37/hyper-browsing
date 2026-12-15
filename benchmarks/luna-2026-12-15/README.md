# Luna High on 12 live sites

[English results](../../README.md#agent-timings) · [한국어 결과](../../README.ko.md#에이전트-소요-시간) · [CSV](results.csv) · [Tasks and command traces](results.json) · [Download the interactive HTML](https://raw.githubusercontent.com/miter37/hyper-browsing/main/benchmarks/luna-2026-12-15/explore.html) · [IKEA replay](ikea.mp4)

On December 15, 2026, we ran 24 independent GPT-6 Luna agents with high reasoning effort. Each received one Korean task on one live site. There was one attempt per tool on each site. All 24 runs are included. We made no changes to the browsing software during the comparison.

![Verified answers over time for Hyper-Browsing MCP and plain Playwright](overview.svg)

| Correct answers by deadline | 15 s | 30 s | 60 s | 90 s | 120 s | 180 s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Hyper-Browsing MCP | 0 | 1 | 3 | 4 | 6 | 7 |
| Plain Playwright | 1 | 5 | 6 | 6 | 6 | 7 |

Both tools answered the same seven tasks correctly. Plain Playwright finished first on all seven in this sample. A short run that ended at a blocked page contributes zero to the completion curve.

| Timing on shared successes | HB | Playwright |
| --- | ---: | ---: |
| Median submission time, 7 pairs | 73.4 s | 19.3 s |
| 90th percentile, nearest rank, 7 pairs | 156.4 s | 126.1 s |
| Median time to final page response, 7 pairs | 26.8 s | 12.9 s |
| Median submission time excluding both pairs that needed a reminder, 5 pairs | 36.2 s | 19.3 s |

With seven observations the nearest-rank 90th percentile is the maximum. The last two rows are diagnostic views. The primary measure includes all submission delays. One attempt cannot estimate a site's typical speed or reliability.

## What the agents saw

- We fixed the prompts and grading rules before starting. The starting URLs, original Korean prompts and English summaries appear in [results.json](results.json). We gave no selectors, answers, site instructions or task-specific helpers. Site skills, site memory and learning were off. Agents could use the public UI, with no external search, direct data requests, sign-in, purchases or approval overrides.
- We used [Hyper-Browsing at 2d1ec49](https://github.com/miter37/hyper-browsing/tree/2d1ec4971fa46044184f1367aa9661d0f8d9375c) and Playwright 1.63.0 on one Windows machine with Node 24.20.0 and headless Chrome. We dispatched HB first for odd-numbered sites and Playwright first for even-numbered sites. Up to three runs overlapped. Every run used a fresh agent and isolated browser state.
- Both runners used a local PowerShell text bridge. The drivers and bridge were ready before task reveal. Chrome startup occurred inside the clock. HB used a local daemon and the stdio MCP server. The bridge exposed initialization instructions, tool names and argument signatures, with schema lookup on demand. It excluded saved actions, site tools, uploads and repair. Plain Playwright received a persistent blank page and context on first use, and could execute multiple UI operations per async JavaScript command.
- We targeted English and 1440 × 900. HB set the browser window size and Playwright set the viewport. IKEA captures measured 1424 × 749 and 1440 × 900 respectively. Airbnb rendered in different languages. Load, page variants, access checks and network conditions could differ. These numbers describe this particular agent and bridge setup.

## How we scored the runs

Timing starts when the task is revealed and ends when the bridge accepts the answer or reaches 180 seconds. Reasoning, tool discovery, retries within the run, network waits, any explicit close and submission all count. Automatic teardown is outside the clock. The last page response is the end of the last browser command, including unsuccessful attempts, before any final close. It does not establish when the agent first had enough evidence.

We checked every requested field, calculation and required link against the visible evidence from that run. Equivalent formats were accepted. Access errors, unsupported answers and incomplete tasks did not earn credit. Each curve counts verified submissions by the displayed deadline divided by 12. Each site chart counts bridge commands over time. It uses its own axis range and shows no per-site probability.

- Both agents found matching prices on Amazon, but the product pages required a human check before USB-A could be verified. Both encountered errors on eBay and IMDb. Neither verified the requested Booking.com room.
- On Google Flights, HB stopped when its confirmation policy flagged a calendar action. Playwright saw a traffic check and tried a second URL within the same run despite the stop instruction. The second page showed the same check. Both received zero credit.
- On IKEA, ESPN and Google Flights, HB agents answered in chat before submitting through the bridge. A reminder asked them to submit their existing answer only. They did no more browsing. The delays remain in the reported times.
- We selected IKEA in advance for a side-by-side replay. Each side uses real browser captures sampled at about two frames per second, aligned to task reveal and played back at original speed. The last available frame remains on screen after the tab closes. The long wait before HB submission includes the reminder.

## Counting commands and text

| Across the 12 attempts per tool | HB | Playwright |
| --- | ---: | ---: |
| Page commands, including failed attempts | 88 | 42 |
| Schema lookups | 21 | 0 |
| Invalid command names | 10 | 0 |
| Explicit close commands | 12 | 0 |
| All bridge commands | 131 | 42 |
| Estimated returned text tokens | 92,827 | 34,656 |

The HB introduction used a placeholder for a tool name. In nine runs Luna typed `TOOL` or `MCP` literally, for ten rejected commands. That is a weakness of the text interface used here. A client exposing native typed tools may behave differently. A Playwright command can batch several operations. Command counts are not counts of browser actions.

Each event records the command name, start offset and duration in milliseconds, estimated response tokens and whether the bridge caught an error. A returned object can also report an unsuccessful action. No raw browser logs, command arguments or profile data are included. Text estimates use `o200k_base` over the tool introduction and each returned text payload. Responses were capped at 14,000 characters before a truncation notice, affecting three HB responses. Estimates omit agent prompts, generated code and answers, the elapsed-time line, reasoning, images, and costs outside the bridge. They cannot be used as billing totals.

## 한국어 측정 안내

2026년 12월 15일에 사이트 12곳에서 도구별로 새 Luna High 세션을 한 번씩 실행했습니다. 각 실행에 같은 한국어 과제와 시작 주소를 주고 사이트 스킬, 기억, 학습을 껐습니다. 과제 공개부터 제출까지 최대 180초를 측정했습니다. 브라우저 시작, 추론, 명령 오류, 재시도, 제출 지연을 포함했습니다. 각 세션에서 확인한 화면과 필수 항목을 대조했고 차단과 미완료도 전체 12건에 포함했습니다.

두 도구 모두 7개를 맞혔습니다. 먼저 답을 말하고 나중에 제출한 HB의 IKEA와 ESPN 두 쌍을 제외하면 나머지 5쌍의 제출 중앙값은 HB 36.2초, Playwright 19.3초입니다. 전체 7쌍에서 마지막 페이지 응답까지의 시간 중앙값은 각각 26.8초와 12.9초입니다. Google Flights에서도 HB에 제출을 다시 안내했습니다. Playwright는 같은 세션에서 차단 후 주소를 한 번 더 열었고 다시 차단됐습니다.

HB는 브리지에서 명령 이름을 직접 입력했습니다. 9개 세션에서 예시의 `TOOL` 또는 `MCP`를 그대로 입력해 총 10회 거절됐습니다. Playwright는 한 명령에 여러 조작을 묶을 수 있었습니다. 화면 크기, 언어, 사이트별 접근 가능 여부에도 차이가 있었습니다. 토큰은 브리지 안내와 응답 텍스트의 추정치입니다. [HTML 파일](https://raw.githubusercontent.com/miter37/hyper-browsing/main/benchmarks/luna-2026-12-15/explore.html)을 내려받아 브라우저에서 열면 사이트와 시각을 선택할 수 있습니다.
