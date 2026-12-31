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
② "엄마 목소리 만들기" 제출 → 관리자가 정한 시각(기본 매일 02:00)에 학습 시작
③ 서버가 그 사용자의 RunPod 계정에 GPU Pod 를 만든다 (RunPod REST API v2)
     Pod: 사용자 허깅페이스 저장소에서 실행 환경 묶음을 받아 복원 (없으면 설치 후 저장, 최초 1회)
          → 녹음을 받아 GPT-SoVITS 파인튜닝 → 모델을 사용자 허깅페이스 비공개 저장소에 업로드
     작업이 끝나면 Pod 는 삭제된다
④ 책을 열고 "엄마 목소리로 준비하기" (또는 서재의 "모든 책 준비하기")
     요청을 잠시 모았다가 여러 책을 Pod 하나로 합성
     Pod: 허깅페이스에서 모델을 받아(빠름) 페이지별 mp3 를 만들어 서버에 올림 → Pod 삭제
⑤ 이후 읽을 때는 저장된 mp3 만 재생 (GPU 사용 없음)
```

엄마 목소리가 준비되기 전에는 브라우저 내장 한국어 TTS 로 읽어 줍니다.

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
| `samples/` | 시험용 EPUB 생성, 가짜 RunPod·허깅페이스 서버 |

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
