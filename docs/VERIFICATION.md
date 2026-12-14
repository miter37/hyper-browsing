# 읽기 전용 결과 검증

`webctl verify --session ID --input-file checks.json`은 현재 화면을 읽어 기대값과 비교한다. 클릭·입력·학습·자산 저장 없이 사용하며 최대 20개 조건, 기본 1회 검증 예산은 5초다. 입력의 `checks` 배열에 검증할 조건을 넣는다.

```json
{
  "checks": [
    {"type":"url_param","name":"checkin","expected":"2026-11-17"},
    {"type":"url_param","name":"checkout","expected":"2026-11-19"},
    {"type":"element","target":{"ref":"e27"},"read":"checked","op":"equals","expected":true},
    {"type":"element","target":{"locator":{"label":"Adults","exact":true}},"read":"value","op":"equals","expected":"2"},
    {"type":"element","target":{"locator":{"css":"[data-testid=property-card]"},"nth":0},"read":"text","op":"contains","expected":"2 nights"}
  ]
}
```

참조·locator·라벨·카드 구조는 현재 페이지에서 관찰한 것만 지정한다. 위 예시는 한 사이트의 보편적인 선택자를 뜻하지 않는다. URL 조건과 화면의 적용 조건, 읽은 가격의 숙박 기준을 함께 확인한다.

| 조건 | 입력 |
|---|---|
| URL 쿼리 | `type: url_param`, `name`, 문자열 `expected`. 같은 이름의 값이 여러 개면 UNKNOWN |
| 요소 | `type: element`, `target`, `read`, `op`, 필요 시 `expected` |
| 대상 | 기존 locator 또는 ref 하나. locator에는 `nth`·`within` 가능; ref에는 불가 |
| 읽기 | `text`, `value`, `attribute`, `checked`, `selected`. attribute는 속성 이름 필요 |
| 비교 | `equals`, `contains`, `exists`. 텍스트는 공백을 정리한 뒤 대소문자를 구분한다 |
| 기대값 | checked/selected는 boolean, 다른 읽기는 문자열. exists는 기대값 생략 |

모든 조건의 판정과 근거를 반환한다. 확인된 불일치가 하나라도 있으면 NOT_APPLIED, 전부 충족하면 APPLIED, 모호함·오래된 ref·읽기 실패·예산 종료·페이지 교체는 UNKNOWN이다. 빈 배열은 UNKNOWN이며 로딩·차단·부분 관찰 페이지에서도 성공을 인증하지 않는다. 비밀번호·결제·OTP 필드는 반환값을 숨긴다.

APPLIED는 **지정한 조건에 대한 읽기 검증**이다. 이전 쓰기가 실행됐다는 증거, 구매 승인, 조건에서 빠진 사용자 요구까지의 성공을 뜻하지 않는다. 결과가 0개인 화면도 적용 조건과 정상 결과 안내를 확인하면 유효하며 결과가 반드시 하나 이상이어야 한다는 조건을 자동 추가하지 않는다.

## 화면이 비동기로 갱신되는 경우

검색 결과가 바뀌는 동안 이전 값이나 임시 성공 메시지가 보일 수 있다. 다음 입력은 URL과 결과 제목이 모두 바뀌고, 첫 일치부터 300ms 이상 이어지는 관찰에서 두 조건이 매번 충족될 때 통과한다.

```json
{
  "waitMs": 4000,
  "stableMs": 300,
  "checks": [
    {"type":"url_param","name":"q","expected":"coffee"},
    {"type":"element","target":{"locator":{"css":"main h1"}},"read":"text","op":"contains","expected":"coffee"}
  ]
}
```

- CLI는 이 JSON을 입력 파일로 쓰고 MCP는 `verify.input`에 넣는다. `waitMs`는 전체 대기 예산(100~15000ms)이다. `stableMs`는 기본 0이며 0~5000ms에서 대기 예산보다 작게 설정한다.
- 중간 관찰에서 조건이 깨지거나 문서가 이동하면 일치 시간을 다시 센다. 두 관찰 사이의 짧은 변화는 놓칠 수 있다. 차단이나 만료된 참조는 다시 관찰해야 한다.
- `attempts`와 `elapsedMs`는 읽기 횟수와 경과 시간이다. 대기가 끝나도 확정할 수 없으면 `verification_timeout`과 UNKNOWN을 반환한다. 마지막 관찰의 세부 값은 진단용이다. 클릭·결제·제출을 자동으로 반복하지 않는다.
- `frame`을 지정한 URL 조건은 그 프레임의 주소를 검사한다.

## 금액 검산

선택 화면의 실제 표시 총액과 명세를 대조한다. 각 항목은 화면에서 읽은 단가와 수량을 입력한다. 세금이 이미 포함된 단가에 세금을 또 더하지 않는다.

```json
{
  "checks": [{
    "type": "total",
    "target": {"locator":{"css":"#grand-total"}},
    "currency": "KRW",
    "parts": [{"minor":6000,"quantity":2},{"minor":500}]
  }]
}
```

이 예시는 6,000원 두 개에 500원을 더한 12,500원이 화면에 있는지 확인한다. `minor`는 원·엔·센트·펜스 단위 정수이며 수량은 기본 1이다. KRW·JPY·USD·EUR·GBP를 지원한다. 통화가 명확한 금액 하나가 있는 요소만 지정한다. 모호한 통화 기호, 여러 금액이 섞인 문단, 지원하지 않는 숫자 표기는 UNKNOWN으로 남긴다. 판정은 지정한 항목과 총액이 맞는지에 한정된다. 누락된 비용이 없다는 보장은 없다.
