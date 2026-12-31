"""
엄마가 읽어줄게 - GPU Pod 워커 (pod_boot.sh 가 GPT-SoVITS venv 로 실행)

작업 명세(MOMREADS_SPEC_URL 의 JSON):
  train : 엄마 녹음으로 GPT-SoVITS v2 를 파인튜닝 → 사용자 허깅페이스 비공개 저장소에 올리고 위치·리비전을 서버에 알림
  synth : 허깅페이스에서 모델을 받아 여러 책의 페이지를 mp3 로 합성 → 서버에 올림

서버와 주고받는 파일은 모두 서버가 발급한 서명 URL 로만 오간다.
끝나면 종료 코드로 성공(0)/실패를 알린다. 서버 완료 알림과 Pod 삭제는 pod_boot 를 감싼 스크립트가 한다.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile

import requests

GSV = "/opt/gsv"
PRE = f"{GSV}/GPT_SoVITS/pretrained_models"
BERT = f"{PRE}/chinese-roberta-wwm-ext-large"
HUBERT = f"{PRE}/chinese-hubert-base"
S2G = f"{PRE}/gsv-v2final-pretrained/s2G2333k.pth"
S2D = f"{PRE}/gsv-v2final-pretrained/s2D2333k.pth"
S1 = f"{PRE}/gsv-v2final-pretrained/s1bert25hz-5kh-longer-epoch=12-step=369668.ckpt"
PY = sys.executable
HF_TOKEN = os.environ["HF_TOKEN"]
HF_REPO = os.environ["HF_REPO"]


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def report(spec, msg):
    log(msg)
    try:
        requests.post(spec["progress_url"], json={"message": msg}, timeout=15)
    except Exception as e:  # 진행 보고 실패는 작업을 멈추지 않는다
        log("진행 보고 실패:", e)


def download(url, dest):
    with requests.get(url, stream=True, timeout=120) as r:
        r.raise_for_status()
        with open(dest, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)


def run(cmd, env_extra=None):
    env = os.environ.copy()
    env["PYTHONPATH"] = f"{GSV}:{GSV}/GPT_SoVITS:" + env.get("PYTHONPATH", "")
    env.update({k: str(v) for k, v in (env_extra or {}).items()})
    log("$", " ".join(cmd))
    p = subprocess.run(cmd, cwd=GSV, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    print(p.stdout[-4000:], flush=True)
    if p.returncode != 0:
        raise RuntimeError(f"명령 실패 ({p.returncode}): {' '.join(cmd[:3])}")
    return p.stdout


def ffmpeg_to_wav(src, dst, sr=32000):
    # 앞뒤 무음 제거 + 음량 정규화 + 32kHz 모노
    af = ("silenceremove=start_periods=1:start_silence=0.1:start_threshold=-45dB,areverse,"
          "silenceremove=start_periods=1:start_silence=0.1:start_threshold=-45dB,areverse,"
          "loudnorm=I=-20:TP=-2:LRA=11")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", src, "-af", af, "-ac", "1", "-ar", str(sr), dst], check=True)


def wav_seconds(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                         capture_output=True, text=True).stdout.strip()
    return float(out or 0)


# ───────────────────────── 학습 ─────────────────────────
def train(spec):
    job = spec["job_id"]
    work = tempfile.mkdtemp(prefix=f"train{job}-")
    exp_name = f"mom{job}"
    exp_dir = f"{work}/exp/{exp_name}"
    wav_dir = f"{work}/wav"
    os.makedirs(exp_dir, exist_ok=True)
    os.makedirs(wav_dir, exist_ok=True)

    report(spec, "1단계: 녹음 내려받기")
    ds_zip = f"{work}/dataset.zip"
    download(spec["dataset_url"], ds_zip)
    ds = f"{work}/ds"
    zipfile.ZipFile(ds_zip).extractall(ds)
    meta = json.load(open(f"{ds}/metadata.json", encoding="utf-8"))

    report(spec, f"1단계: 녹음 {len(meta['items'])}개 정리")
    lines, clips = [], []
    for i, it in enumerate(meta["items"]):
        name = f"{i:04d}.wav"
        dst = f"{wav_dir}/{name}"
        try:
            ffmpeg_to_wav(f"{ds}/{it['file']}", dst)
        except subprocess.CalledProcessError:
            log("변환 실패, 건너뜀:", it["file"])
            continue
        sec = wav_seconds(dst)
        if sec < 0.8:
            continue
        text = " ".join(it["text"].split())
        lines.append(f"{name}|mom|ko|{text}")
        clips.append((sec, dst, text))
    if len(lines) < 20:
        raise RuntimeError(f"쓸 수 있는 녹음이 너무 적어요 ({len(lines)}개).")
    list_file = f"{work}/train.list"
    open(list_file, "w", encoding="utf-8").write("\n".join(lines) + "\n")

    common = {"inp_text": list_file, "inp_wav_dir": wav_dir, "exp_name": exp_name, "opt_dir": exp_dir,
              "i_part": 0, "all_parts": 1, "_CUDA_VISIBLE_DEVICES": 0, "is_half": "True", "version": "v2"}

    report(spec, "2단계: 텍스트·음성 특징 추출")
    run([PY, "-s", "GPT_SoVITS/prepare_datasets/1-get-text.py"], {**common, "bert_pretrained_dir": BERT})
    os.replace(f"{exp_dir}/2-name2text-0.txt", f"{exp_dir}/2-name2text.txt")
    run([PY, "-s", "GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py"], {**common, "cnhubert_base_dir": HUBERT})
    run([PY, "-s", "GPT_SoVITS/prepare_datasets/3-get-semantic.py"],
        {**common, "pretrained_s2G": S2G, "s2config_path": "GPT_SoVITS/configs/s2.json"})
    with open(f"{exp_dir}/6-name2semantic.tsv", "w", encoding="utf-8") as f:
        f.write("item_name\tsemantic_audio\n")
        f.write(open(f"{exp_dir}/6-name2semantic-0.tsv", encoding="utf-8").read())
    os.remove(f"{exp_dir}/6-name2semantic-0.tsv")

    batch = int(spec.get("batch_size") or 8)

    # SoVITS (음색)
    sovits_epochs = int(spec.get("sovits_epochs") or 8)
    report(spec, f"3단계: 음색(SoVITS) 학습 {sovits_epochs}회")
    sovits_out = f"{work}/sovits_weights"
    os.makedirs(sovits_out, exist_ok=True)
    s2 = json.load(open(f"{GSV}/GPT_SoVITS/configs/s2.json"))
    s2["train"].update({"batch_size": batch, "epochs": sovits_epochs, "text_low_lr_rate": 0.4,
                        "pretrained_s2G": S2G, "pretrained_s2D": S2D, "if_save_latest": True,
                        "if_save_every_weights": True, "save_every_epoch": sovits_epochs, "gpu_numbers": "0",
                        "grad_ckpt": False, "lora_rank": 32})
    s2["model"]["version"] = "v2"
    s2["data"]["exp_dir"] = s2["s2_ckpt_dir"] = exp_dir
    s2.update({"save_weight_dir": sovits_out, "name": exp_name, "version": "v2"})
    s2_cfg = f"{work}/s2.json"
    json.dump(s2, open(s2_cfg, "w"))
    run([PY, "-s", "GPT_SoVITS/s2_train.py", "--config", s2_cfg], {"_CUDA_VISIBLE_DEVICES": 0})
    sovits_w = sorted(glob.glob(f"{sovits_out}/*.pth"), key=os.path.getmtime)
    if not sovits_w:
        raise RuntimeError("SoVITS 가중치가 만들어지지 않았어요.")

    # GPT (말투·억양)
    gpt_epochs = int(spec.get("gpt_epochs") or 15)
    report(spec, f"4단계: 말투(GPT) 학습 {gpt_epochs}회")
    import yaml
    gpt_out = f"{work}/gpt_weights"
    os.makedirs(gpt_out, exist_ok=True)
    s1 = yaml.safe_load(open(f"{GSV}/GPT_SoVITS/configs/s1longer-v2.yaml"))
    s1["train"].update({"batch_size": batch, "epochs": gpt_epochs, "precision": "16-mixed",
                        "save_every_n_epoch": gpt_epochs, "if_save_every_weights": True, "if_save_latest": True,
                        "if_dpo": False, "half_weights_save_dir": gpt_out, "exp_name": exp_name})
    s1.update({"pretrained_s1": S1, "train_semantic_path": f"{exp_dir}/6-name2semantic.tsv",
               "train_phoneme_path": f"{exp_dir}/2-name2text.txt", "output_dir": f"{exp_dir}/logs_s1_v2"})
    s1_cfg = f"{work}/s1.yaml"
    yaml.safe_dump(s1, open(s1_cfg, "w"), allow_unicode=True)
    run([PY, "-s", "GPT_SoVITS/s1_train.py", "--config_file", s1_cfg], {"_CUDA_VISIBLE_DEVICES": 0, "hz": "25hz"})
    gpt_w = sorted(glob.glob(f"{gpt_out}/*.ckpt"), key=os.path.getmtime)
    if not gpt_w:
        raise RuntimeError("GPT 가중치가 만들어지지 않았어요.")

    # 참조 음성: 3~10초 사이에서 6초에 가장 가까운 문장 (합성 때 음색 기준)
    candidates = [c for c in clips if 3.0 <= c[0] <= 10.0] or clips
    ref_sec, ref_wav, ref_text = min(candidates, key=lambda c: abs(c[0] - 6.0))

    report(spec, "5단계: 모델을 허깅페이스 비공개 저장소에 올리기")
    out = f"{work}/model"
    os.makedirs(out)
    shutil.copy(gpt_w[-1], f"{out}/gpt.ckpt")
    shutil.copy(sovits_w[-1], f"{out}/sovits.pth")
    shutil.copy(ref_wav, f"{out}/ref.wav")
    json.dump({"version": "v2", "ref_text": ref_text, "ref_seconds": ref_sec, "clips": len(clips),
               "sovits_epochs": sovits_epochs, "gpt_epochs": gpt_epochs, "model_version": spec.get("model_version")},
              open(f"{out}/meta.json", "w", encoding="utf-8"), ensure_ascii=False)
    from huggingface_hub import HfApi
    commit = HfApi(token=HF_TOKEN).upload_folder(
        repo_id=HF_REPO, folder_path=out, path_in_repo=spec["model_path"],
        commit_message=f"momreads: 엄마 목소리 v{spec.get('model_version')}")
    revision = getattr(commit, "oid", None) or "main"
    r = requests.post(spec["result_url"], json={"path": spec["model_path"], "revision": revision,
                                                "ref_text": ref_text, "clips": len(clips)}, timeout=30)
    r.raise_for_status()
    shutil.rmtree(work, ignore_errors=True)
    log(f"학습 완료: {HF_REPO}/{spec['model_path']}@{revision[:10]}")


# ───────────────────────── 합성 ─────────────────────────
def clean_text(t):
    t = t.replace("\n", " ").replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")
    return " ".join(t.split())


def synth(spec):
    import numpy as np
    from huggingface_hub import hf_hub_download

    m = spec["model"]
    report(spec, "모델 내려받기 (허깅페이스)")
    files = {}
    for name in ("gpt.ckpt", "sovits.pth", "ref.wav"):
        files[name] = hf_hub_download(m["repo"], f"{m['path']}/{name}", revision=m.get("revision") or "main",
                                      token=HF_TOKEN, local_dir="/opt/voice")

    sys.path[:0] = [GSV, f"{GSV}/GPT_SoVITS"]
    os.chdir(GSV)
    from TTS_infer_pack.TTS import TTS, TTS_Config
    tts = TTS(TTS_Config({"custom": {
        "device": "cuda", "is_half": True, "version": "v2",
        "t2s_weights_path": files["gpt.ckpt"], "vits_weights_path": files["sovits.pth"],
        "bert_base_path": BERT, "cnhuhbert_base_path": HUBERT,
    }}))

    work = tempfile.mkdtemp(prefix=f"synth{spec['job_id']}-")
    items = spec["items"]
    t0 = time.time()
    for n, it in enumerate(items, 1):
        text = clean_text(it["text"])
        if not text:
            continue
        params = {
            "text": text, "text_lang": "ko",
            "ref_audio_path": files["ref.wav"], "prompt_text": m.get("ref_text", ""), "prompt_lang": "ko",
            "top_k": 15, "top_p": 1.0, "temperature": 1.0, "repetition_penalty": 1.35,
            "text_split_method": "cut5", "batch_size": 1, "speed_factor": 0.95,
            "split_bucket": True, "return_fragment": False, "fragment_interval": 0.35,
            "seed": -1, "parallel_infer": True,
        }
        sr, parts = 32000, []
        for sr, audio in tts.run(params):
            parts.append(audio)
        audio = np.concatenate(parts) if parts else np.zeros(1, dtype=np.int16)
        if audio.dtype != np.int16:
            audio = (np.clip(audio, -1, 1) * 32767).astype(np.int16)
        tag = f"b{it.get('book_id', 0)}-p{it['idx']}"
        raw, mp3 = f"{work}/{tag}.pcm", f"{work}/{tag}.mp3"
        audio.tofile(raw)
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "s16le", "-ar", str(sr), "-ac", "1", "-i", raw,
                        "-af", "apad=pad_dur=0.3", "-codec:a", "libmp3lame", "-q:a", "3", mp3], check=True)
        with open(mp3, "rb") as f:
            requests.put(it["upload_url"], data=f, headers={"Content-Type": "audio/mpeg"}, timeout=300).raise_for_status()
        os.remove(raw)
        os.remove(mp3)
        if n % 10 == 0 or n == len(items):
            report(spec, f"합성 {n}/{len(items)}쪽 ({time.time() - t0:.0f}초)")
    shutil.rmtree(work, ignore_errors=True)


def main():
    spec = requests.get(os.environ["MOMREADS_SPEC_URL"], timeout=60).json()
    log(f"작업 {spec['job_id']} ({spec['mode']})")
    if spec["mode"] == "train":
        train(spec)
    elif spec["mode"] == "synth":
        synth(spec)
    else:
        raise SystemExit(f"알 수 없는 mode: {spec['mode']}")


if __name__ == "__main__":
    main()
