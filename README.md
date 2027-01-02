# 엄마가 읽어줄게 (momreads)

엄마 목소리로 동화책을 읽어 주는 웹앱입니다.
엄마가 대본을 20분 정도 녹음하면 그 목소리로 TTS 모델을 파인튜닝하고, EPUB 동화책을 페이지마다 엄마 목소리로 읽어 줍니다.

- 서비스: <https://momreads.begentgroup.com>
- 소스: <https://github.com/dongja94/momreads>
- 음성 모델: [GPT-SoVITS](https://github.com/RVC-Boss/GPT-SoVITS) v2 (한국어, MIT)
- GPU: **사용자마다 자기 [RunPod](https://www.runpod.io/) 계정**을 쓰고, 학습한 모델은 **자기 [허깅페이스](https://huggingface.co/) 비공개 저장소**에 보관합니다.

## 동작 방식

```
① 엄마가 웹에서 대본 180문장 녹음 (약 20분)
② "엄마 목소리 만들기" 를 누르면 바로 학습 시작 (사용자마다 자기 RunPod 을 쓰므로 예약 시각이 없음)
③ 서버가 그 사용자의 RunPod 계정에 GPU Pod 를 만든다 (RunPod REST API v2)
     Pod: 사용자 허깅페이스 저장소에서 실행 환경 묶음을 받아 복원 (없으면 설치 후 저장, 최초 1회)
          → 녹음을 받아 GPT-SoVITS 파인튜닝 → 모델을 사용자 허깅페이스 비공개 저장소에 업로드
     작업이 끝나면 Pod 는 삭제된다
④ 책을 열고 "엄마 목소리로 준비하기" (또는 서재의 "모든 책 준비하기")
     요청하면 바로 합성 시작. "모든 책 준비하기" 는 여러 책을 Pod 하나로 합성
     Pod: 허깅페이스에서 모델을 받아(빠름) 페이지별 mp3 를 만들어 서버에 올림 → Pod 삭제
⑤ 이후 읽을 때는 저장된 mp3 만 재생 (GPU 사용 없음)
```

엄마 목소리가 준비되기 전에는 브라우저 내장 한국어 TTS 로 읽어 줍니다.

## AI 와 함께 동화 만들기

앱의 **동화 만들기** 화면(`#/create`)에서 제목과 간단한 이야기를 쓰면 AI 가 그림책 동화(8~14쪽, 쪽마다 글 + 이모지)로 써 줍니다.

1. 제목·간단한 이야기 → **AI 에게 동화 만들어 달라고 하기**
2. 고치고 싶은 점을 써서 **AI 에게 고쳐 달라고 하기** (글과 이모지를 직접 고칠 수도 있음). 고칠 때마다 버전이 남아 되돌릴 수 있습니다.
3. 마음에 들면 **확정하고 서재에 올리기** → 서버가 EPUB(표지 + 쪽마다 이모지 그림)을 만들어 내 서재에 넣습니다. 그 뒤 엄마 목소리로 준비하면 됩니다.

AI 는 두 가지로 쓸 수 있습니다 (**AI 연결** 화면, `#/ai`).

| | 커넥터 방식 | API 키 방식 |
|---|---|---|
| 누가 쓰나 | 사용자의 Claude·ChatGPT·Gemini 앱/웹이 우리 MCP 커넥터로 동화를 읽고 저장 | 브라우저가 사용자의 API 키로 Claude·GPT·Gemini API 를 직접 호출 |
| 요금 | 사용자의 AI 구독 (API 요금 없음) | 사용한 만큼 API 요금 |
| 연결 | 커넥터 주소 `https://<서비스 주소>/mcp` 를 커스텀 커넥터로 추가 → Begent 로그인 → 허용 | 키를 넣으면 끝. **키는 그 기기(localStorage)에만 저장되고 서버로 보내지 않음** |

- MCP 도구: `list_stories`, `get_story`, `save_story`, `create_story`, `publish_story`, `list_my_users`. AI 가 저장하면 열린 화면이 실시간(SSE)으로 바뀝니다.
- **AI 커넥터 계정 (가족 AI 함께 쓰기)**: 내 AI 가 없으면 AI 연결 화면의 "AI 커넥터 계정" 에 가족(커넥터를 연결한 사람)의 아이디를 쉼표로 적습니다. 그러면 AI 에게 보내는 부탁 글 끝에 `[엄마가 읽어줄게 ID: 내아이디]` 가 붙고, 그 가족 계정의 AI 가 도구에 `user:"내아이디"` 를 넣어 부르면 결과가 **내 동화**로 저장되어 내 화면에 바로 나타납니다. 권한은 맡기는 사람이 아이디를 적어야만 생기고(매 호출 확인), 커넥터 쪽에서도 "빼기" 로 끊을 수 있습니다.
- OAuth 2.1(PKCE, 동적 등록)로 연결하고, 발급한 토큰은 `/mcp` 에서만 통합니다. AI 는 동화만 읽고 쓸 수 있고 책·녹음·GPU 설정은 건드리지 못합니다.
- 연결 테스트: `DEV_LOGIN=1 MOCK_GPU=1 PORT=3123 PUBLIC_BASE_URL=http://localhost:3123 DATA_DIR=<임시> npm start` 후 `node test/connector.test.mjs`

## 종이 동화책을 ebook 으로 만드는 법

앱의 **ebook 만들기** 화면(`#/guide`)에 같은 안내와 복사용 요청 문장이 있습니다.

1. **동영상 찍기** — 밝은 곳에서 책을 평평하게 펴고, 휴대폰을 책 위에서 내려다보게 들고 **표지부터 한 쪽씩 넘기며** 찍습니다. 쪽마다 2~3초씩 멈춰 글자가 또렷하게 보이게 하고, 손가락이 글자를 가리지 않게 합니다.
2. **PC 로 옮기기** — 동영상을 [Claude 데스크톱 앱](https://claude.ai/download)이나 [Antigravity](https://antigravity.google)(Gemini)가 설치된 PC 로 옮기고(USB, 카카오톡 '나에게 보내기', 클라우드 등), 파일 위치를 복사합니다. Windows 는 파일 탐색기에서 오른쪽 버튼 → '경로로 복사'(`Ctrl + Shift + C`), Mac 은 Finder 에서 `Option` 을 누른 채 오른쪽 버튼 → '경로 이름 복사'.
3. **AI 에게 요청하기** — 동영상을 채팅에 첨부하는 것이 아니라 **AI 에게 동영상 파일의 위치(경로)를 알려 주어야** 만들어 줍니다. Claude 데스크톱 앱이면 채팅에, Antigravity 면 동영상이 있는 폴더를 연 뒤 에이전트 채팅에 아래 요청 문장(첫 줄에 경로)을 보내고, 파일을 읽거나 저장하거나 명령을 실행해도 되는지 물으면 허용합니다.
4. **확인하고 올리기** — AI 가 알려 준 위치(보통 동영상과 같은 폴더)의 `.epub` 을 서재에 올리고 쪽마다 그림과 글이 맞는지 확인합니다. 틀린 곳은 같은 대화에서 고쳐 달라고 합니다.

요청 문장 (앱이 EPUB 의 XHTML 한 파일을 한 쪽 — 그림 1장 + 글 — 으로 읽기 때문에 그 구조에 맞췄습니다):

```text
동영상 파일 위치: (여기에 동영상 파일 경로를 붙여 넣으세요. 예: C:\Users\내이름\Videos\토끼책.mp4)

위 동영상은 종이 동화책을 표지부터 한 쪽씩 넘기며 찍은 거야. 이 동영상으로 EPUB 3 전자책 파일을 만들어 줘.

- 책의 쪽(또는 펼친 두 쪽)마다 XHTML 파일을 하나씩 만들고, 책 순서대로 spine 에 넣어 줘.
- 각 XHTML 에는 그 쪽의 그림(동영상에서 가장 선명한 장면을 골라 책 부분만 잘라 바르게 펴고 밝기를 맞춘 이미지) 1장과, 그 쪽에 인쇄된 글을 그대로 넣어 줘.
- 글은 한 글자도 바꾸거나 요약하지 말고 책에 적힌 대로 옮겨 줘. 그림 속 글씨도 본문이면 포함해 줘. 손가락이나 그림자는 지워 줘.
- 표지 이미지는 manifest 에 properties="cover-image" 로 표시해 줘.
- 제목과 지은이는 표지에서 읽어서 메타데이터(dc:title, dc:creator)에 넣고, 언어는 ko 로 해 줘.
- 글자를 읽기 어려운 쪽이 있으면 짐작해서 채우지 말고 몇 쪽인지 알려 줘.
- 다 만들면 동영상과 같은 폴더에 "책 제목.epub" 으로 저장하고, 저장한 위치를 알려 줘.
```

### ⚠️ 저작권

- **내가 구매한 책**을 **우리 가족이 집에서 보려고** ebook 으로 만드는 것은 저작권법 제30조의 '사적 이용을 위한 복제'로 허용됩니다.
- 하지만 이렇게 만든 ebook 을 **다른 사람에게 주거나, 인터넷·단톡방·카페에 올리거나, 판매하면 저작권법 위반**입니다. 저작권 침해는 5년 이하의 징역 또는 5천만 원 이하의 벌금에 처해질 수 있습니다(제136조).
- 어린이집·유치원·학원 등에서 여러 아이에게 들려주는 것은 가정 안의 사적 이용을 넘어설 수 있습니다.
- 앱에 올린 책은 올린 사람만 볼 수 있습니다. 관리자가 책을 모두에게 공개할 때는 저작권 확인 창이 뜹니다 — 직접 만들었거나 저작권자의 허락을 받은 책만 공개하세요.

이 안내는 일반적인 내용이며 법률 자문이 아닙니다.

### GPU Pod 가 반드시 삭제되도록

요금이 계속 나가지 않게 여러 겹으로 지킵니다.

1. Pod 의 `entrypoint` 가 작업 스크립트이고 `restarts: { policy: "NEVER", terminateOnExit: true }` → 스크립트가 끝나면(성공·실패·시간 초과) RunPod 이 Pod 를 삭제
2. 워커가 끝났다고 알리면(`/worker/jobs/:id/done`) 서버가 즉시 `DELETE /v2/pods/{id}`
3. 30초마다 상태 확인 — 멈춤·오류 상태면 삭제
4. 최대 시간(학습 4시간, 합성은 쪽수에 비례)을 넘기면 강제 삭제. 스크립트도 `timeout` 으로 감싼다
5. 15분마다 청소 — 사용자 계정의 `momreads-` 로 시작하는 Pod 중 진행 중인 작업이 아닌 것은 삭제 (사용자의 다른 Pod 는 건드리지 않음)

## 구성

| 경로 | 내용 |
|---|---|
| `server/` | Node.js(Express) 서버. SQLite(`node:sqlite`), 로그인, 녹음, EPUB 가져오기, GPU 작업 스케줄러 |
| `server/runpod.js` | RunPod REST API **v2** 클라이언트 (`https://api.runpod.io/v2`) |
| `server/hf.js` | 허깅페이스 토큰 확인, 비공개 저장소 생성 |
| `server/secrets.js` | 사용자 API 키·토큰 암호화 저장 (AES-256-GCM) |
| `public/` | 웹 화면 (빌드 없는 순수 JS) — 서재 / 엄마 목소리 녹음 / 동화 읽기 / GPU 설정 / 관리 |
| `worker/pod_boot.sh` | Pod 시작 스크립트: 실행 환경 복원·설치 |
| `worker/momreads_task.py` | Pod 워커: 학습(→ 허깅페이스 업로드), 합성(허깅페이스에서 모델 다운로드) |
| `deploy/` | nginx 설정 예시 |
| `server/stories.js` | AI 와 함께 만드는 동화: 초안·버전 저장, EPUB 만들어 서재에 올리기 |
| `server/oauth.js`, `server/mcp.js` | AI 커넥터: OAuth 인가 서버, MCP 도구 |
| `server/live.js` | 실시간 알림 (SSE) |
| `public/ai.js`, `public/create.js` | AI 연동(커넥터·API 키) 계층, 동화 만들기·AI 연결 화면 |
| `samples/` | 시험용 EPUB 생성, 가짜 RunPod·허깅페이스 서버 |
| `test/` | 커넥터 e2e 테스트 |

## 사용자가 준비할 것 (GPU 설정 화면)

1. RunPod 가입, 크레딧 충전, **API 키**(Pods 읽기·쓰기, Catalog 읽기)
2. 허깅페이스 **비공개 모델 저장소** (없으면 앱이 만들어 줌)
3. 허깅페이스 **Fine-grained 토큰** — 그 저장소에 Write 권한
4. 쓸 GPU 선택 (기본: RTX 4090 → A5000 → A6000 → L4 → 3090 순서로 시도)

키와 토큰은 서버에 암호화해서 저장하고 화면에는 끝 4자리만 보여 줍니다. Pod 에는 허깅페이스 토큰만 들어가고, RunPod 키는 서버 밖으로 나가지 않습니다.

## 로그인

Begent SSO (OpenID Connect + PKCE) 로만 로그인합니다.

- `/auth/sso/start` → SSO → `/auth/sso/callback` 에서 id_token 검증 후 `sso_sub` 로 사용자를 찾거나 만들고 앱 세션 발급
- `/auth/sso/webhook`: `user.updated`(이름·이메일 갱신), `user.logout`(세션 폐기), `user.deleted`(Pod 정리 후 녹음·음성·올린 책까지 삭제)
- 관리자: `ADMIN_SSO_SUBS` 에 넣은 sub, 비어 있으면 처음 로그인한 사람

## 로컬 실행

```bash
npm install
DEV_LOGIN=1 MOCK_GPU=1 npm start          # http://localhost:3000 , "개발용 로그인" + 모의 GPU
node samples/make-sample-epub.mjs         # 시험용 동화책 samples/sample-tokki.epub
```

GPU 없이 실제 Pod 흐름(서명 URL, 완료 알림, Pod 삭제, 청소)을 시험하려면:

```bash
node samples/fake-gpu-cloud.mjs           # 가짜 RunPod v2 + 허깅페이스 (:3999)
RUNPOD_API_BASE=http://localhost:3999 HF_ENDPOINT=http://localhost:3999/hf DEV_LOGIN=1 npm start
# GPU 설정 화면에서 RunPod 키 rpa_test_key, 허깅페이스 토큰 hf_test_token, 저장소 tester/momreads-voice
```

## 배포 (docker compose + nginx)

```bash
cp .env.example .env      # 값 채우기 (chmod 600)
docker compose up -d --build
```

| 변수 | 설명 |
|---|---|
| `APP_SECRET` | 긴 무작위 문자열. 세션·워커 URL 서명과 사용자 키 암호화에 쓰므로 **바꾸면 등록된 키를 다시 입력해야 함** |
| `PUBLIC_BASE_URL` | 서비스 공개 주소. GPU Pod 가 이 주소로 녹음을 받고 결과를 올림 (https 필수) |
| `SSO_CLIENT_ID` / `SSO_CLIENT_SECRET` / `SSO_WEBHOOK_SECRET` | Begent SSO 앱 등록 값 |
| `ADMIN_SSO_SUBS` | 관리자 SSO sub (쉼표 구분) |
| `MOCK_GPU` | `1` 이면 Pod 를 만들지 않는 모의 모드 |
| `POD_IMAGE` | GPU Pod 이미지 (기본 `runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404`) |

nginx 는 `deploy/` 의 설정을 참고하세요. 녹음 업로드를 위해 `client_max_body_size` 를 넉넉히 둡니다.

## 알려진 한계

- GPT-SoVITS 학습·추론 단계는 저장소 webui 의 절차(1-get-text → 2-get-hubert → 3-get-semantic → s2_train → s1_train)를 따라 작성했지만 **실제 GPU 에서는 아직 검증하지 않았습니다.** 첫 실행 때 관리 화면의 오류 로그를 보며 맞춰야 할 수 있습니다.
- 실행 환경을 처음 설치할 때는 GPT-SoVITS `main` 을 씁니다 (`GSV_REF` 로 고정 가능). 한 번 성공하면 사용자 허깅페이스의 묶음을 계속 쓰므로 이후에는 바뀌지 않습니다.

## 라이선스

[MIT](LICENSE)
