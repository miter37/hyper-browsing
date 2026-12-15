# Hyper-Browsing

[English](README.md) · **한국어**

**AI 에이전트가 내 Chrome에서 더 적은 단계로 웹을 탐색하고, 사이트별 작업을 익히고, 여러 프로필에서 동시에 일합니다.**

| 주요 기능 | 에이전트가 하는 일 |
| --- | --- |
| [첫 방문부터 빠른 탐색](#작업별-도구) | 필요한 버튼과 입력칸만 찾아보고, 표를 한 번에 읽습니다. 달력도 `select_dates` 한 번으로 여러 달을 넘겨 두 날짜를 선택하고 확인합니다. |
| [사이트별 기억과 학습](#사이트-기억) | 같은 작업을 세 번의 독립된 세션에서 반복하면 자동화 절차 초안을 만들 수 있습니다. 검증한 절차는 다른 프로필에서도 사용하고, 사이트가 바뀌면 현재 화면을 다시 살핍니다. |
| [멀티에이전트·멀티프로필](#여러-에이전트로-작업하기) | 서로 다른 Chrome 프로필에서 동시에 작업합니다. 같은 프로필에서도 로그인 상태를 공유하면서 각자 별도 탭을 쓸 수 있습니다. |
| [탭 재사용과 자동 정리](#여러-에이전트로-작업하기) | 첫 탭을 계속 쓰고, 탭 한도에 도달하면 차례를 기다렸다가 이어서 작업합니다. 종료할 때는 자신이 사용한 탭만 닫습니다. |

[빠른 시작](#빠른-시작) · [MCP](docs/MCP.md) · [CLI](docs/COMMANDS.md) · [에이전트 스킬](SKILL.md) · [속도 측정](#입력-속도) · [개인정보와 권한](#개인정보와-권한)

[![npm](https://img.shields.io/npm/v/hyper-browsing)](https://www.npmjs.com/package/hyper-browsing) [![CI](https://github.com/miter37/hyper-browsing/actions/workflows/ci.yml/badge.svg)](https://github.com/miter37/hyper-browsing/actions/workflows/ci.yml) [![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-43853d)](package.json) [![MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

## 실전 시연 · 사이트 기억 없이 Airbnb 숙소 찾기

![Chrome에서 Airbnb 오사카를 검색하고 달력을 네 달 넘겨 5월 10~14일을 선택한 뒤 성인 2명과 아동 1명을 설정하고 지도에서 숙소를 확인하는 장면](assets/airbnb-search.gif)

[고화질 MP4 다운로드 · 30fps · 2.1 MB](https://raw.githubusercontent.com/miter37/hyper-browsing/main/assets/airbnb-search.mp4) · [현재 입력 속도](#입력-속도) · [에이전트 비교](#에이전트-소요-시간)

> “오사카에서 5월 10일부터 14일까지 성인 2명과 아동 1명이 묵을 숙소를 찾아 줘. 지도에서 결과를 확인하고 예약 전에 멈춰 줘.”

**한 탭에서 달력을 네 달 넘기고 두 날짜를 확인하기까지 4.46초**가 걸렸습니다. 이전 입력 정책으로 촬영한 영상입니다. 사이트 기억과 학습을 끄고 MCP 스크립트를 실행해 첫 화면 로드 후부터 검색 결과까지 원속도로 녹화했습니다.

## 빠른 시작

Windows, macOS, Linux에서 **Node.js 20 이상**과 **Google Chrome**을 설치하세요. 다음 명령으로 [npm 배포판](https://www.npmjs.com/package/hyper-browsing)을 실행해 버전을 확인할 수 있습니다.

```sh
npx --yes hyper-browsing@0.3.0 --version
```

### MCP 클라이언트 연결

클라이언트의 MCP 설정에 아래 항목을 추가하세요. Git으로 설치했다면 [소스 설치용 설정](docs/MCP.md#from-source)을 사용할 수 있습니다.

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

클라이언트를 다시 시작한 뒤 에이전트에게 “Chrome 프로필 목록을 확인하고 `https://example.com`을 열어 제목을 읽은 다음 세션을 종료해 줘”라고 요청하세요. 클라이언트가 서버를 실행하고 표준 입출력으로 통신합니다. [MCP 설정과 문제 해결](docs/MCP.md)

에이전트는 연결된 Hyper-Browsing MCP를 우선 사용합니다. MCP가 연결되지 않았거나 필요한 도구가 없을 때는 CLI를 사용하세요. 같은 요청을 두 경로로 보내지 마세요.

### 터미널에서 실행

```sh
npx --yes hyper-browsing@0.3.0 browser profiles
npx --yes hyper-browsing@0.3.0 session open --owner demo --url https://example.com
```

반환된 세션 ID를 아래 명령의 `SESSION_ID` 자리에 넣습니다. 특정 프로필을 쓰려면 목록에서 이름을 확인하고 열기 명령에 `--profile "이름"`을 추가하세요. 대기표를 받았다면 같은 CLI에서 `session wait --owner demo --ticket TICKET`으로 차례가 올 때까지 기다립니다.

```sh
npx --yes hyper-browsing@0.3.0 snapshot --owner demo --session SESSION_ID --limit 12
npx --yes hyper-browsing@0.3.0 learning report --owner demo --session SESSION_ID
npx --yes hyper-browsing@0.3.0 session close --owner demo --all
```

보고서는 **종료된 세션**을 집계하므로 첫 방문에는 통계가 비어 있을 수 있습니다. 병렬 작업마다 서로 다른 `--owner` 값을 사용하세요. 마지막 명령은 모든 프로필에서 해당 작업이 연 탭만 닫습니다.

터미널을 사용하는 에이전트는 [SKILL.md](SKILL.md)에 따라 `./bin/webctl` 또는 `bin\webctl.cmd`를 사용할 수 있습니다. 패키지와 실행 환경 설정은 [설치 안내](docs/INSTALL.md)를 참고하세요.

## 작업별 도구

| 작업 | MCP 도구 | 확인할 내용 |
| --- | --- | --- |
| 화면에서 대상 찾기 | `snapshot`, `forms`, `wait_for` | 최신 화면의 요소 참조와 프레임 |
| 검색 결과와 표 읽기 | `list_items`, `read_table`, `smart_scroll` | 페이지 범위, 필터, 누락된 행 |
| 날짜와 기간 선택 | [`select_dates`](docs/CALENDAR.md) | 선택 후 입력칸에 표시된 시작일과 종료일 |
| 여행 검색 조건 입력 | [`fill_travel`](docs/TRAVEL.md) | 도시·공항, 객실 수, 투숙 인원과 아동 나이 |
| 파일 첨부 | [`file_inputs`, `attach_files`](docs/ATTACHMENTS.md) | 선택 즉시 업로드가 시작될 수 있으므로 전송 상태를 별도로 확인 |
| 저장 절차 재사용 | `site_identify`, `run_saved_action`, `verify` | 실제 결과가 사용자 요청을 충족하는지 확인 |

[CLI 명령 참조](docs/COMMANDS.md) · [실행 방식](docs/EXECUTION.md) · [결과 검증](docs/VERIFICATION.md)

## 입력 속도

*자체 측정 · 2026년 12월 · Chrome 160*

입력마다 독립적으로 **50%는 추가 대기 없이**, 나머지 **50%는 250~500ms 간격으로** 실행합니다. 연속 조작 사이에 화면을 읽으며 보낸 시간은 간격에서 뺍니다. 두 조건 모두 호스트별 대기열, 화면 전환과 입력값 확인, 사이트의 요청 제한을 유지했습니다.

| 스크립트로 실행한 작업 | 추가 대기 없음 | 새 기본 정책 |
| --- | ---: | ---: |
| 로컬 달력 · 네 달 이동 후 날짜 두 개 선택 | **1.55초** | **2.22초** |
| Airbnb · 다섯 달 이동 후 날짜 두 개 선택 | 2.20초 | 2.92초 |
| Airbnb · 날짜를 포함한 오사카 숙소 검색 조건 전체 입력 | 9.82초 | 10.39초 |

로컬 달력은 260ms 전환 애니메이션을 넣고 실행 순서를 번갈아 바꿔 조건별로 10회 측정했습니다. 저장소에서 `node --import tsx tests/benchmark-input-pacing.mjs`로 재현할 수 있습니다.

Airbnb는 2027년 6월 7~11일과 14~18일에 대해 각 조건으로 한 번씩 새 브라우저를 열어 두 기록을 평균했습니다. 첫 화면 로드 후부터 오사카, 날짜, 성인 2명과 아동 1명을 설정하고 확인할 때까지 측정했습니다. 가격 안내가 사라지는 시간과 화면 전환을 포함하며 검색은 누르지 않았습니다. 개발 중 인원 선택창이 스크롤로 닫히는 문제가 있어 수정한 뒤, 실패했던 입력 간격으로 검증하고 두 조건을 다시 측정했습니다. [측정 기록](docs/input-timings.csv) · [입력 정책](docs/EXECUTION.md)

<details>
<summary>읽기 전용 작업도 확인했습니다</summary>

페이지 이동을 마친 뒤 화면 본문을 읽는 시간은 Hacker News에서 44 / 74ms, 위키백과에서 66 / 62ms, GitHub에서 52 / 45ms였습니다. 추가 대기 없음 / 새 기본 정책 순으로 한 번씩 측정했습니다. 읽기에는 원래 입력 간격을 적용하지 않으므로 이 차이로 정책의 효과를 판단할 수 없습니다.

</details>

## 에이전트 소요 시간

*이전 자체 측정 · 2026년 12월 · 입력 간격 500~1,000ms*

아래 기록에는 에이전트의 추론과 브라우저 시작 시간이 포함됩니다. 위 표에서는 스크립트로 실행한 조작 시간을 측정했습니다.

**두 에이전트 모두 다섯 과제를 완료했습니다.** 첫 Airbnb 입력은 Hyper-Browsing이 **81.4초** 만에 마쳤습니다. 날짜를 바꿔 다시 입력할 때와 단순 조회 세 건에서는 Playwright가 더 빨랐습니다.

| 과제 | Hyper-Browsing CLI | Playwright 단독 |
| --- | ---: | ---: |
| Airbnb · 오사카 6월 7~11일 | **81.4초** | 222.8초¹ |
| Airbnb · 재측정 6월 14~18일 | 74.2초 | **67.7초** |
| Hacker News · 상위 5개 글 제목과 점수 | 25.0초 | **11.9초** |
| 위키백과 · 인구 순위 상위 5개국과 인구수 | 20.0초 | **15.6초** |
| GitHub · Playwright 소개, 라이선스, 첫 폴더 3개 | 21.9초 | **12.5초** |

¹ 첫 Playwright 기록에는 Windows 터미널 오류, 실행 도구 교체, 파일 잠금 충돌, 화면 요소를 찾기 위한 30초 대기가 포함됐습니다. 두 번째에는 양쪽 모두 기존 도구와 앞서 익힌 조작법을 활용했습니다. 두 번 모두 날짜, 성인 2명, 아동 1명을 입력하고 화면에서 확인한 뒤 검색 직전에 멈췄습니다.

<details>
<summary>자체 측정 방법 · 2026년 12월</summary>

에이전트 두 개에 동일한 모델(GPT-6.1 Sol, 추론 강도 높음)을 지정하고 같은 Windows PC에서 화면을 띄우지 않는 Chrome을 사용했습니다. 한쪽은 사이트 기억과 학습을 끈 Hyper-Browsing CLI만, 다른 쪽은 스킬 없이 Playwright 1.63.0만 사용했습니다. 과제 공개 전 Playwright 쪽은 페이지를 열고 본문을 출력하는 도구를, CLI 쪽은 환경과 작업 소유자를 설정하는 도구를 준비했습니다.

표의 각 행은 한쪽당 한 번씩 측정한 결과입니다. Chrome을 열기 전 과제를 공개한 순간부터 답안을 제출할 때까지의 시간에 추론, 도구 호출, 재시도, 네트워크 대기가 포함됩니다. 양쪽 답안과 화면에서 확인한 내용을 대조했습니다. 실행마다 PC 부하와 준비 상태에 차이가 있었습니다. 위의 5월 시연은 별도로 스크립트를 실행해 녹화했습니다.

[과제 원문과 밀리초 단위 기록](docs/agent-timings.csv)

</details>

<details>
<summary>이전 버전 CLI 시연 · Airbnb와 Investing.com</summary>

**Airbnb에서 저장한 절차 재사용하기**

![저장한 절차로 에어비앤비를 조작하는 화면](assets/rec_airbnb.gif)

**Investing.com에서 처음 보는 페이지 탐색하기**

![페이지 구조를 살펴보고 필요한 데이터를 찾는 화면](assets/rec_investing.gif)

이전 버전의 시연 영상입니다. 현재 사이트의 화면과 동작은 달라질 수 있습니다.

</details>

## 여러 에이전트로 작업하기

1. **첫 페이지를 엽니다.** `session_open`에 목적지 URL을 전달합니다. 프로필을 지정하지 않으면 기본값으로 바로 열립니다. 이름을 확인해야 할 때만 `browser_profiles`를 사용합니다.
2. **열어 둔 탭을 재사용합니다.** 다음 페이지로 이동할 때는 `navigate`를 사용합니다. 동시에 봐야 할 때만 탭을 추가합니다. 같은 프로필을 쓰는 작업은 탭이 달라도 로그인 상태와 장바구니 같은 사이트 정보를 공유할 수 있습니다.
3. **대기표로 차례를 기다립니다.** 대기 중에는 받은 티켓을 `session_wait`에 전달합니다. `session_open`을 반복하면 같은 작업이 여러 번 대기열에 들어갈 수 있습니다.
4. **작업을 종료합니다.** 성공·실패·취소에 관계없이 `session_finish`로 해당 작업의 탭과 대기 요청을 정리합니다. 남은 탭에는 유휴 정리 정책도 적용됩니다.

화면 변화 없이 같은 클릭이 이어지면 `repeat_without_progress`가 반환될 수 있습니다. 현재 화면을 다시 확인하세요. 같은 화면을 반복해서 읽는 경우 검색 범위를 좁히거나 필요한 변화가 나타날 때까지 기다립니다. [프로필과 세션 관리](docs/BROWSER.md)

## 사이트 기억

첫 방문에서 확인한 검색창이나 필터의 동작을 짧은 메모로 남길 수 있습니다. 재방문 시 `siteMemory`로 기존 가이드, 저장한 동작, 관찰 결과를 확인할 수 있습니다. **서로 다른 세션 세 개**에서 같은 절차가 관찰되면 `{query}` 같은 변수를 넣은 초안을 제안합니다. 에이전트는 실제 조작 대상과 검증 조건을 확인한 뒤 `site_knowledge_save`로 절차를 등록합니다.

| 저장 범위 | 내용 |
| --- | --- |
| 설치본 | 프로젝트와 함께 배포하는 사이트 정의와 코드 모듈 |
| 로컬 프로필 공용 | 학습한 가이드, 스크립트, 일반 메모, 수정 이력, 사용 통계 |
| 개별 프로필 | 로그인 상태, 쿠키, 원시 관찰 기록, 차단 기록, `scope: "profile"`로 지정한 계정별 메모 |

특정 프로필에서만 설정 메뉴를 볼 수 없다면 해당 프로필에만 예외 메모를 남깁니다. 같은 조건의 공용 안내보다 이 메모가 우선합니다. 로컬에서 수정한 사이트 정의도 설치본보다 우선하므로, 이후 설치본이 바뀌면 변경 내용을 검토해 로컬 사본에 반영해야 합니다.

저장 동작이 실패하면 `fallback.mode`를 확인합니다. `observe`는 현재 탭을 다시 읽고, `verify`는 이미 반영된 작업이 있는지 확인하며, `pause`는 인증·연결 문제부터 해결하라는 뜻입니다. 고장으로 중지된 버전은 추천에서 빠집니다. 검색 결과가 0건이라는 이유만으로 절차를 중지하지는 않습니다.

`learning_report`로 실행 성공률, 실패 횟수, 명령 처리 시간, 차단한 반복 작업을 확인할 수 있습니다. [학습·보관·복구 정책](docs/LEARNING.md)

## 개인정보와 권한

- Chrome과 브라우저 데몬은 로컬에서 실행합니다. 에이전트에게 전달한 페이지 내용은 연결된 모델 제공자가 처리할 수 있습니다.
- 재사용 지식에는 인증 정보, 계정 식별자, 실제 검색어를 넣지 않습니다. 스크립트와 가이드를 외부에 공유하기 전에 내용을 검토하세요.
- 외부에 영향을 주는 작업은 사용자 승인을 확인합니다. 파일 업로드와 게시 승인은 구분합니다. 실행 결과가 불확실하면 다시 누르기 전에 반영 여부를 확인합니다.
- 로그인, CAPTCHA, 요청 제한을 만나면 자동 재시도를 멈춥니다. 권한이 큰 코드 평가와 로컬 Node.js 액션은 기본적으로 꺼져 있습니다. 소스 검사만으로 신뢰할 수 없는 코드를 격리할 수는 없습니다.

## 개발 및 기여

```sh
npm run privacy:install
npm run typecheck
npm test
npm pack --dry-run
```

선택 사항인 Git 훅은 커밋하려고 스테이징한 내용에서 알려진 개인정보 패턴을 검사합니다. 기존 훅을 관리하고 있다면 `npm run privacy:check`를 직접 실행할 수 있습니다. 공개 전에는 변경 내용도 직접 검토하세요.

[아키텍처](docs/ARCHITECTURE.md) · [CI 구성](.github/workflows/ci.yml) · [문제 신고](https://github.com/miter37/hyper-browsing/issues) · [MIT 라이선스](LICENSE)
