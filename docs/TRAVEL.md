# 여행 검색 조건 입력

CLI의 `webctl fill-travel --session ID --input-file trip.json`에 아래 형태의 JSON을 전달한다. MCP `fill_travel`에는 같은 객체에 `sessionId`를 더한다. 별도 프레임은 CLI `--frame KEY`, MCP `frame`으로 지정한다.

```json
{
  "steps": [
    {"kind":"place","field":{"ref":"e3"},"query":"Osaka","region":"Japan"},
    {"kind":"dates","input":{"start":"2030-04-05","end":"2030-04-08","startField":{"ref":"e7"}}},
    {"kind":"guests","field":{"ref":"e8"},"rooms":1,"adults":2,"ages":[10]}
  ]
}
```

예시 참조는 현재 탭의 snapshot에서 본 값으로 바꾼다. 입력할 항목과 순서는 사이트에 맞춰 정한다. 자동으로 다음 창이 열리거나 표시 이름이 바뀌면 이전 참조가 만료될 수 있다. 그 경우 현재 상태를 관찰한 뒤 남은 단계만 구성한다.

| 단계 | 지원 범위 |
|---|---|
| place | 직접 입력할 수 있는 도시·공항·지점 검색칸과 자동완성 목록. 검색어와 다른 표시 이름은 name, 정확한 지역·국가 토큰은 region, 공항 코드는 code에 쓴다. 목록에 표준 역할이 없으면 관찰한 후보 행의 CSS를 options에 지정한다. 중복되면 후보를 확인한다. |
| guests | 같은 행에 이름, 숫자, 증감 버튼이 있는 객실과 인원 선택기. 이미 열려 있으면 field를 생략한다. rooms, adults, children, infants 중 요청한 항목만 지정한다. ages는 사이트의 나이 입력칸 순서대로 전달하며 개수가 children과 같아야 한다. 객실별로 행이 중복되면 scope에 한 객실 영역의 고유 CSS를 지정한다. |
| dates | [날짜 선택](CALENDAR.md)과 같은 입력을 input에 넣는다. |
| choice | 기본 select의 표시 문구 label을 정확히 선택한다. 좌석 등급, 운전자 연령대, 차량 대여 시간처럼 사이트가 제공하는 선택지에 쓴다. |
| time | 기본 time 입력에 현지 시각 HH:MM을 넣는다. 사이트의 최소·최대 시각과 간격을 확인한다. |

항공과 렌터카에서 관찰한 필드에 적용할 수 있는 예시다.

```json
{
  "steps": [
    {"kind":"place","field":{"ref":"e2"},"query":"KIX","name":"Osaka","code":"KIX"},
    {"kind":"choice","field":{"ref":"e9"},"label":"Economy"},
    {"kind":"time","field":{"ref":"e10"},"value":"11:30"}
  ]
}
```

- 한 요청은 최대 12단계다. 각 단계의 관찰 결과는 results, 중단 위치는 0부터 세는 stoppedAt에 담긴다. APPLIED는 각 입력 시점의 확인 결과다. 다음 단계가 이전 조건을 바꿀 수 있으므로 마지막에 전체 조건을 확인한다. 검색, 예약, 결제, 창의 확인 버튼은 자동 실행하지 않는다.
- 결과가 partial 또는 outcome_unknown이면 전체 요청을 반복하지 않는다. 나이가 필요하면 사용자가 준 값만 쓴다. 아동·유아 구분과 객실별 인원 배분을 추정하지 않는다.
- 일반 입력, 달력, 인원 조절 및 이동은 같은 데몬의 호스트별 순서를 따른다. 대기 중 화면을 읽을 수 있다. 서버 제한이 있으면 rate_limited와 retryAfterMs를 존중한다. 인증 화면에서는 verification_required로 멈춘다. 자동 재전송·새 탭·프로필 전환으로 재시도하지 않는다. 사이트에서 허용하는 절차를 따른다.
- 공용 대기는 프로세스 메모리에 유지된다. 서로 다른 호스트, 별도 데몬, 페이지 자체의 네트워크 요청 및 임의 사용자 스크립트 내부 동작까지 통제하지 않는다.
