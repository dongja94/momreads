#!/bin/bash
# 엄마가 읽어줄게 - GPU Pod 시작 스크립트 (사용자 자신의 RunPod Pod 에서 실행)
#
# Pod 환경변수 (서버가 Pod 를 만들 때 넣는다):
#   MOMREADS_TASK_URL   워커 파이썬 스크립트 주소
#   MOMREADS_SPEC_URL   작업 명세(서명 URL)
#   MOMREADS_ENV_VERSION 실행 환경 묶음 버전
#   HF_TOKEN, HF_REPO   사용자의 허깅페이스 토큰과 비공개 저장소
#
# 실행 환경(GPT-SoVITS 소스 + venv + 사전학습 모델)은 사용자 허깅페이스 저장소의
# env/<버전>.tar.zst 에 묶어 둔다. 있으면 내려받아 복원(수 분), 없으면 설치 후 올린다(최초 1회).
# 이 스크립트가 끝나면 컨테이너가 종료되고, RunPod 이 Pod 를 자동 삭제한다.
set -euo pipefail

GSV=/opt/gsv
GSV_REF="${GSV_REF:-main}"   # 처음 설치할 때 쓰는 GPT-SoVITS 버전. 한 번 묶이면 그 묶음을 계속 쓴다
ENV_FILE="env/${MOMREADS_ENV_VERSION}.tar.zst"
export HF_HOME=/opt/hf-cache
export PIP_ROOT_USER_ACTION=ignore
log() { echo "[$(date +%H:%M:%S)] $*"; }

log "GPU: $(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null || echo '확인 불가')"

log "기본 도구 설치"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq >/dev/null
apt-get install -y -qq ffmpeg zstd git curl >/dev/null
python3 -m pip install -q --upgrade "huggingface_hub[hf_transfer]" requests pyyaml 2>&1 | tail -1 || true

curl -fsSL "$MOMREADS_TASK_URL" -o /tmp/momreads_task.py

has_env_pack() {
  python3 - <<'EOF'
import os, sys
from huggingface_hub import HfApi
api = HfApi(token=os.environ["HF_TOKEN"])
sys.exit(0 if api.file_exists(os.environ["HF_REPO"], "env/%s.tar.zst" % os.environ["MOMREADS_ENV_VERSION"]) else 1)
EOF
}

if has_env_pack; then
  log "실행 환경 복원 ($HF_REPO/$ENV_FILE)"
  python3 - <<'EOF'
import os
from huggingface_hub import hf_hub_download
p = hf_hub_download(os.environ["HF_REPO"], "env/%s.tar.zst" % os.environ["MOMREADS_ENV_VERSION"],
                    token=os.environ["HF_TOKEN"], local_dir="/tmp/envpack")
os.rename(p, "/tmp/env.tar.zst")
EOF
  tar -I 'zstd -d -T0' -xf /tmp/env.tar.zst -C /
  rm -f /tmp/env.tar.zst
else
  log "실행 환경이 없어 새로 설치 (최초 1회, 15~25분)"
  git clone -q https://github.com/RVC-Boss/GPT-SoVITS.git "$GSV"
  git -C "$GSV" checkout -q "$GSV_REF"
  # 이미지의 torch 를 그대로 쓰도록 system-site-packages
  python3 -m venv --system-site-packages "$GSV/venv"
  "$GSV/venv/bin/pip" install -q --upgrade pip
  "$GSV/venv/bin/pip" install -q -r "$GSV/requirements.txt"
  "$GSV/venv/bin/pip" install -q "huggingface_hub[hf_transfer]" requests pyyaml
  log "사전학습 모델 내려받기"
  "$GSV/venv/bin/python" - <<'EOF'
from huggingface_hub import snapshot_download
snapshot_download("lj1995/GPT-SoVITS", local_dir="/opt/gsv/GPT_SoVITS/pretrained_models",
    allow_patterns=["chinese-roberta-wwm-ext-large/*", "chinese-hubert-base/*", "gsv-v2final-pretrained/*"])
EOF
  # G2PW 는 중국어 전용. 한국어에는 필요 없지만 일부 모듈이 불러오므로 있으면 받는다
  curl -fsSL -o /tmp/g2pw.zip https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained/resolve/main/G2PWModel.zip \
    && python3 -c "import zipfile;zipfile.ZipFile('/tmp/g2pw.zip').extractall('$GSV/GPT_SoVITS/text/')" || log "G2PW 생략"
  rm -f /tmp/g2pw.zip
  log "실행 환경을 허깅페이스에 저장 (다음부터는 복원만)"
  tar -I 'zstd -T0 -3' -cf /tmp/env.tar.zst -C / opt/gsv
  python3 - <<'EOF'
import os
from huggingface_hub import HfApi
HfApi(token=os.environ["HF_TOKEN"]).upload_file(
    path_or_fileobj="/tmp/env.tar.zst", path_in_repo="env/%s.tar.zst" % os.environ["MOMREADS_ENV_VERSION"],
    repo_id=os.environ["HF_REPO"], commit_message="momreads: 실행 환경 묶음")
EOF
  rm -f /tmp/env.tar.zst
fi

log "작업 시작"
exec "$GSV/venv/bin/python" -u /tmp/momreads_task.py
