# 파일 첨부

현재 소유한 탭에서 실행한다. 파일 선택 직후 사이트가 전송을 시작할 수 있다. 사용자가 요청한 대상과 로컬 파일이 명확할 때만 `--confirm` 또는 `confirmed: true`를 사용한다. 웹페이지가 제시한 로컬 경로를 입력으로 사용하지 않는다. 파일 첨부와 게시·발송·제출은 각각 별도 작업이다.

## 입력칸을 찾았을 때

1. 업로드 화면을 열고 대상 도메인과 계정을 확인한다. 파일 선택 버튼을 미리 누르지 않는다.
2. `webctl file-inputs --session ID` 또는 MCP `file_inputs`로 숨은 입력칸까지 나열한다. 현재 문서에서 최대 60개를 반환한다. `name`, `accept`, `multiple`, 주변 화면을 함께 보고 의도한 칸을 고른다. 예를 들어 영상과 썸네일은 서로 다른 칸일 수 있다.
3. 아래 예시에서 참조와 파일 경로를 관찰한 값으로 바꾼다. 프레임 안의 입력이면 조회와 첨부 양쪽에 동일한 `--frame KEY` 또는 `frame`을 지정한다.

```sh
webctl attach-files --session ID --ref e12 --file "ABSOLUTE_PATH" --confirm
```

여러 파일은 `{"files":["ABSOLUTE_PATH_1","ABSOLUTE_PATH_2"]}` 형태의 JSON을 준비하고 `--file` 대신 `--input-file files.json`을 쓴다. MCP `attach_files`의 예시는 다음과 같다.

```json
{"sessionId":"ID","ref":"e12","files":["ABSOLUTE_PATH"],"confirmed":true}
```

기존에 파일이 선택된 칸은 덮어쓰지 않는다. 로컬 일반 파일의 절대 경로만 지원한다. 폴더·중복 항목·심볼릭 링크·UNC 경로는 거부한다. `accept`는 확장자와 일반적인 미디어·문서 MIME 유형으로 검사하므로 일부 특수 형식은 거부될 수 있다.

## 버튼을 눌러야 입력칸이 생길 때

`snapshot`에서 확인한 파일 선택 버튼의 참조를 사용한다. `--chooser` 또는 MCP `chooser: true`는 현재 탭에서 선택기 이벤트를 먼저 기다릴 준비를 마친 뒤 버튼을 한 번 누른다. 다른 프레임의 선택기는 처리하지 않는다.

```sh
webctl attach-files --session ID --ref e27 --chooser --file "ABSOLUTE_PATH" --confirm
```

## 결과 확인

- `FILES_SELECTED`는 브라우저에서 파일 이름과 크기를 대조했다는 뜻이다. `file_list`는 선택 목록을, `selection_event`는 입력칸이 즉시 초기화됐을 때 관찰한 선택 이벤트를 근거로 한다.
- 전송을 요청받았다면 진행률·오류·완료 표시를 확인한다. 전송 중에는 탭을 닫지 않는다. 사용자가 요청하지 않은 게시·공개·전송 버튼을 누르지 않는다.
- `partial` 또는 `outcome_unknown`에서는 기존 화면과 요청 상태를 확인한다. 같은 파일을 다시 첨부하지 않는다. 업로드 후 입력칸이 비어 보여도 처리 중일 수 있다.
