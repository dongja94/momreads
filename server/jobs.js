// GPU 작업: 사용자 자신의 RunPod 계정에 Pod 를 만들어 학습·합성하고, 끝나면 반드시 Pod 를 삭제한다.
//
// Pod 삭제 안전장치 (겹겹이):
//  1. Pod 의 entrypoint 가 우리 스크립트이고 restarts=NEVER + terminateOnExit → 스크립트가 끝나면 RunPod 이 Pod 를 삭제
//  2. 워커가 /done 을 알리면 서버가 즉시 DELETE
//  3. 상태 확인(30초)에서 멈춤·오류 상태면 DELETE
//  4. 최대 시간 초과 시 강제 DELETE (스크립트 안의 timeout 도 같은 역할)
//  5. 주기 청소: 사용자 계정의 'momreads-' Pod 중 진행 중인 작업이 아닌 것은 DELETE
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { db, getSetting, setSetting, getVoice, getUserGpu } from './db.js';
import { dirs, MOCK_GPU, POD_IMAGE, PUBLIC_BASE_URL } from './config.js';
import { signWorkerToken } from './auth.js';
import { decrypt } from './secrets.js';
import { createPod, deletePod, getPod, listPods } from './runpod.js';

const log = (...a) => console.log(new Date().toISOString(), '[jobs]', ...a);
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const POD_PREFIX = 'momreads-';
// 이 문자열이 바뀌면 사용자 허깅페이스 저장소의 실행 환경 묶음을 새로 만든다
export const ENV_VERSION = 'gsv-v2-2026-12-31a';
export const DEFAULT_GPU_IDS = ['NVIDIA GeForce RTX 4090', 'NVIDIA RTX A5000', 'NVIDIA RTX A6000', 'NVIDIA L4', 'NVIDIA GeForce RTX 3090'];

function workerUrl(jobId, purpose, suffix) {
  return `${PUBLIC_BASE_URL}/worker/jobs/${jobId}/${suffix}?token=${signWorkerToken(jobId, purpose, 12 * 3600)}`;
}

/** 사용자의 GPU 설정(복호화). 없으면 오류 */
export function gpuConfig(userId) {
  const g = getUserGpu(userId);
  if (!g?.runpod_key_enc || !g?.hf_token_enc || !g?.hf_repo) {
    throw Object.assign(new Error('GPU 설정(RunPod API 키, 허깅페이스 토큰·저장소)을 먼저 등록해 주세요.'), { status: 409 });
  }
  let ids = [];
  try { ids = JSON.parse(g.gpu_ids); } catch { /* 기본값 사용 */ }
  return {
    apiKey: decrypt(g.runpod_key_enc),
    hfToken: decrypt(g.hf_token_enc),
    hfRepo: g.hf_repo,
    gpuIds: ids.length ? ids : DEFAULT_GPU_IDS,
    cloud: g.cloud || 'SECURE',
  };
}

/** Pod 를 만든다. 스크립트가 끝나면(성공·실패·시간 초과 모두) 컨테이너가 종료되어 RunPod 이 Pod 를 삭제한다 */
async function launchPod(userId, jobId, kind, maxSeconds) {
  const cfg = gpuConfig(userId);
  const script = [
    'cd /tmp',
    'for i in 1 2 3 4 5; do curl -fsSL "$MOMREADS_BOOT_URL" -o /tmp/boot.sh && break; sleep 5; done',
    `timeout ${Math.round(maxSeconds)} bash /tmp/boot.sh 2>&1 | tee /tmp/job.log`,
    'code=${PIPESTATUS[0]}',
    'tail -c 3000 /tmp/job.log > /tmp/tail.txt',
    `python3 -c "import json,sys;print(json.dumps({'code':int(sys.argv[1]),'log':open('/tmp/tail.txt',errors='replace').read()}))" "$code" > /tmp/done.json 2>/dev/null || echo "{\\"code\\":$code}" > /tmp/done.json`,
    'curl -fsS -m 30 -X POST -H "Content-Type: application/json" --data-binary @/tmp/done.json "$MOMREADS_DONE_URL" || true',
    'exit $code',
  ].join('\n');
  const { pod, gpuId } = await createPod(cfg.apiKey, {
    name: `${POD_PREFIX}${kind}-u${userId}-j${jobId}`,
    image: POD_IMAGE,
    gpuIds: cfg.gpuIds,
    cloud: cfg.cloud,
    disk: 80,
    script,
    env: {
      MOMREADS_BOOT_URL: `${PUBLIC_BASE_URL}/worker/files/pod_boot.sh`,
      MOMREADS_TASK_URL: `${PUBLIC_BASE_URL}/worker/files/momreads_task.py`,
      MOMREADS_SPEC_URL: workerUrl(jobId, 'spec', 'spec'),
      MOMREADS_DONE_URL: workerUrl(jobId, 'done', 'done'),
      MOMREADS_ENV_VERSION: ENV_VERSION,
      HF_TOKEN: cfg.hfToken,
      HF_REPO: cfg.hfRepo,
      HF_HUB_ENABLE_HF_TRANSFER: '1',
      PYTHONUNBUFFERED: '1',
    },
  });
  log(`Pod ${pod.id} 생성 (${kind}, 작업 ${jobId}, ${gpuId}, $${pod.cost ?? '?'}/h)`);
  return { podId: pod.id, gpuId, cost: pod.cost ?? null };
}

// ───────────────────────── 학습 ─────────────────────────
async function buildDataset(userId, jobId) {
  const recs = db.prepare('SELECT * FROM recordings WHERE user_id = ? ORDER BY sentence_id').all(userId);
  const zip = new JSZip();
  const items = [];
  for (const r of recs) {
    const src = path.join(dirs.recordings, String(userId), r.file);
    if (!fs.existsSync(src)) continue;
    zip.file(`audio/${r.file}`, fs.readFileSync(src));
    items.push({ file: `audio/${r.file}`, text: r.text, duration: r.duration });
  }
  zip.file('metadata.json', JSON.stringify({ language: 'ko', items }, null, 1));
  const out = path.join(dirs.datasets, `job${jobId}.zip`);
  fs.writeFileSync(out, await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
  return { file: out, count: items.length };
}

/** 제출된(submitted) 사용자들의 학습을 시작한다. 스케줄러나 관리자의 "지금 실행"이 부른다. */
export async function runTrainingBatch({ force = false } = {}) {
  const max = Number(getSetting('training_max_per_run')) || 1;
  const users = db.prepare(`SELECT user_id FROM voices WHERE status = 'submitted' ORDER BY submitted_at LIMIT ?`).all(max);
  log(`학습 배치 시작 (대상 ${users.length}명${force ? ', 수동 실행' : ''})`);
  const started = [];
  for (const { user_id: userId } of users) {
    if (!MOCK_GPU) {
      try { gpuConfig(userId); } catch (e) {
        db.prepare(`UPDATE voices SET status = 'failed', error = ? WHERE user_id = ?`).run(e.message, userId);
        continue;
      }
    }
    const jobId = Number(db.prepare(`INSERT INTO jobs (type, user_id, status, started_at) VALUES ('train', ?, 'running', ?)`).run(userId, now()).lastInsertRowid);
    try {
      const ds = await buildDataset(userId, jobId);
      const voice = getVoice(userId);
      const spec = {
        mode: 'train',
        job_id: jobId,
        dataset_url: workerUrl(jobId, 'dataset', 'dataset'),
        progress_url: workerUrl(jobId, 'progress', 'progress'),
        result_url: workerUrl(jobId, 'result', 'result'),
        model_path: 'voice/current', // 사용자 허깅페이스 저장소 안 위치 (덮어쓰고, 리비전으로 고정해 쓴다)
        model_version: voice.model_version + 1,
        sovits_epochs: Number(getSetting('sovits_epochs')) || 8,
        gpt_epochs: Number(getSetting('gpt_epochs')) || 15,
      };
      db.prepare(`UPDATE voices SET status = 'training', error = NULL WHERE user_id = ?`).run(userId);
      db.prepare('UPDATE jobs SET spec = ?, progress = ? WHERE id = ?').run(JSON.stringify(spec), `녹음 ${ds.count}개 준비, GPU Pod 만드는 중`, jobId);
      if (MOCK_GPU) {
        db.prepare('UPDATE jobs SET pod_id = ? WHERE id = ?').run(`mock-${jobId}`, jobId);
        mockTrain(jobId);
      } else {
        const p = await launchPod(userId, jobId, 'train', Number(getSetting('train_max_hours') || 4) * 3600);
        db.prepare('UPDATE jobs SET pod_id = ?, gpu = ?, cost_per_hr = ?, progress = ? WHERE id = ?')
          .run(p.podId, p.gpuId, p.cost, 'GPU Pod 시작 중', jobId);
      }
      started.push(jobId);
    } catch (e) {
      failJob(jobId, e.message);
    }
  }
  return started;
}

// ───────────────────────── 합성 (여러 책을 Pod 하나로 묶음) ─────────────────────────
function pendingPages(userId, bookId, modelVersion) {
  return db.prepare(`SELECT p.idx, p.text FROM pages p
    LEFT JOIN page_audio a ON a.book_id = p.book_id AND a.idx = p.idx AND a.user_id = ? AND a.model_version = ?
    WHERE p.book_id = ? AND a.idx IS NULL AND trim(p.text) != '' ORDER BY p.idx`).all(userId, modelVersion, bookId);
}

function assertCanSynthesize(userId) {
  const voice = getVoice(userId);
  if (!voice.model_ref) throw Object.assign(new Error('엄마 목소리가 아직 준비되지 않았어요.'), { status: 409 });
  if (!MOCK_GPU) gpuConfig(userId);
  return voice;
}

/** 책 한 권의 합성을 대기열에 넣는다. 이미 대기·진행 중이면 그 작업 id, 할 일이 없으면 null */
export function requestSynthesis(userId, bookId) {
  const voice = assertCanSynthesize(userId);
  const active = db.prepare(`SELECT id FROM jobs WHERE type = 'synth' AND user_id = ? AND book_id = ? AND status IN ('queued','running')`).get(userId, bookId);
  if (active) return active.id;
  const pages = pendingPages(userId, bookId, voice.model_version);
  if (!pages.length) return null;
  return Number(db.prepare(`INSERT INTO jobs (type, user_id, book_id, status, progress) VALUES ('synth', ?, ?, 'queued', ?)`)
    .run(userId, bookId, `대기 중 (0/${pages.length})`).lastInsertRowid);
}

/** 사용자가 볼 수 있는 모든 책 중 엄마 목소리가 없는 책을 한꺼번에 대기열에 넣는다 */
export function requestSynthesisAll(userId) {
  assertCanSynthesize(userId);
  const books = db.prepare('SELECT id FROM books WHERE owner_id = ? OR is_public = 1 ORDER BY created_at').all(userId);
  return books.map(b => requestSynthesis(userId, b.id)).filter(Boolean);
}

let dispatching = false;
/** 대기 중인 합성을 사용자별로 묶어 Pod 하나로 보낸다 */
export async function dispatchSynthesis({ force = false } = {}) {
  if (dispatching) return;
  dispatching = true;
  try {
    const waitSec = Number(getSetting('synth_batch_wait_sec')) || 0;
    const maxPages = Number(getSetting('synth_batch_max_pages')) || 600;
    const users = db.prepare(`SELECT user_id, MIN(created_at) oldest FROM jobs WHERE type = 'synth' AND status = 'queued' GROUP BY user_id`).all();
    for (const { user_id: userId, oldest } of users) {
      const ageSec = (Date.now() - Date.parse(oldest.replace(' ', 'T') + 'Z')) / 1000;
      if (!force && ageSec < waitSec) continue;
      // 이 사용자의 합성 Pod 가 이미 돌고 있으면 끝난 뒤 다음 묶음으로
      if (db.prepare(`SELECT 1 FROM jobs WHERE type = 'synth' AND user_id = ? AND status = 'running' LIMIT 1`).get(userId)) continue;
      const queued = db.prepare(`SELECT * FROM jobs WHERE type = 'synth' AND user_id = ? AND status = 'queued' ORDER BY id`).all(userId);
      let voice;
      try { voice = assertCanSynthesize(userId); } catch (e) {
        for (const j of queued) failJob(j.id, e.message);
        continue;
      }
      const batch = [];
      let total = 0;
      for (const job of queued) {
        const pages = pendingPages(userId, job.book_id, voice.model_version);
        if (!pages.length) { db.prepare(`UPDATE jobs SET status = 'done', finished_at = ? WHERE id = ?`).run(now(), job.id); continue; }
        if (batch.length && total + pages.length > maxPages) break;
        batch.push({ job, pages });
        total += pages.length;
      }
      if (!batch.length) continue;
      const ids = batch.map(b => b.job.id);
      const lead = ids[0]; // 묶음의 대표 작업: 명세·완료 알림·Pod 이름에 쓴다
      const mark = db.prepare(`UPDATE jobs SET status = 'running', started_at = ?, progress = ? WHERE id = ?`);
      for (const b of batch) mark.run(now(), `0/${b.pages.length}`, b.job.id);
      const spec = {
        mode: 'synth',
        job_id: lead,
        progress_url: workerUrl(lead, 'progress', 'progress'),
        model: JSON.parse(voice.model_ref),
        items: batch.flatMap(b => b.pages.map(p => ({
          book_id: b.job.book_id, idx: p.idx, text: p.text,
          upload_url: workerUrl(b.job.id, 'audio', `audio/${p.idx}`),
        }))),
      };
      db.prepare('UPDATE jobs SET spec = ? WHERE id = ?').run(JSON.stringify(spec), lead);
      log(`합성 묶음: 사용자 ${userId}, 책 ${batch.length}권, ${total}쪽 (작업 ${ids.join(',')})`);
      try {
        if (MOCK_GPU) {
          for (const id of ids) db.prepare('UPDATE jobs SET pod_id = ? WHERE id = ?').run(`mock-${lead}`, id);
          mockSynth(batch);
        } else {
          const maxSec = Number(getSetting('synth_max_minutes_base') || 40) * 60 + total * Number(getSetting('synth_max_seconds_per_page') || 20);
          const p = await launchPod(userId, lead, 'synth', maxSec);
          const set = db.prepare('UPDATE jobs SET pod_id = ?, gpu = ?, cost_per_hr = ? WHERE id = ?');
          for (const id of ids) set.run(p.podId, p.gpuId, p.cost, id);
        }
      } catch (e) {
        for (const id of ids) failJob(id, e.message);
      }
    }
  } finally {
    dispatching = false;
  }
}

// ───────────────────────── 워커 알림 처리 ─────────────────────────
/** 학습 결과: 워커가 모델을 사용자 허깅페이스 저장소에 올린 뒤 알려 준다 */
export function saveTrainResult(jobId, result) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  const cfg = getUserGpu(job.user_id);
  const ref = {
    repo: cfg?.hf_repo || String(result.repo || ''),
    path: String(result.path || 'voice/current'),
    revision: String(result.revision || 'main'),
    ref_text: String(result.ref_text || ''),
    clips: Number(result.clips) || 0,
  };
  db.prepare('UPDATE jobs SET result = ? WHERE id = ?').run(JSON.stringify(ref), jobId);
}

/** 워커 스크립트가 끝났다는 알림 (성공·실패 모두). Pod 는 바로 지운다 */
export async function workerDone(jobId, { code, log: tail } = {}) {
  const lead = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!lead) return;
  const group = lead.pod_id ? db.prepare('SELECT * FROM jobs WHERE pod_id = ?').all(lead.pod_id) : [lead];
  db.prepare(`UPDATE jobs SET worker_done = 1 WHERE id IN (${group.map(() => '?').join(',')})`).run(...group.map(j => j.id));
  for (const job of group) {
    if (!['queued', 'running'].includes(job.status)) continue;
    if (Number(code) === 0) completeJob(job.id);
    else failJob(job.id, `GPU 작업 실패 (종료 코드 ${code}${Number(code) === 124 ? ', 시간 초과' : ''})${tail ? `\n${String(tail).slice(-1500)}` : ''}`);
  }
  if (lead.pod_id) await removePod(lead.user_id, lead.pod_id, '작업 끝남');
}

// ───────────────────────── 완료/실패 ─────────────────────────
function completeJob(jobId) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || !['queued', 'running'].includes(job.status)) return;
  if (job.type === 'train') {
    if (!job.result) return failJob(jobId, '워커가 학습 결과를 알려 주지 않았어요.');
    const voice = getVoice(job.user_id);
    const version = voice.model_version + 1;
    db.prepare(`UPDATE voices SET status = 'ready', model_ref = ?, model_version = ?, trained_at = ?, error = NULL WHERE user_id = ?`)
      .run(job.result, version, now(), job.user_id);
    log(`작업 ${jobId}: 사용자 ${job.user_id} 목소리 v${version} 준비 완료`);
    cleanupDataset(jobId);
  }
  db.prepare(`UPDATE jobs SET status = 'done', finished_at = ?, progress = CASE WHEN type = 'train' THEN '완료' ELSE progress END WHERE id = ?`).run(now(), jobId);
}

function failJob(jobId, message) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || !['queued', 'running'].includes(job.status)) return;
  log(`작업 ${jobId} 실패: ${String(message).split('\n')[0]}`);
  db.prepare(`UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?`).run(String(message).slice(0, 2500), now(), jobId);
  if (job.type === 'train') {
    // 예전에 만든 목소리가 있으면 그것을 계속 쓰고(ready), 없으면 실패 상태
    const v = getVoice(job.user_id);
    db.prepare(`UPDATE voices SET status = ?, error = ? WHERE user_id = ?`)
      .run(v.model_ref ? 'ready' : 'failed', `목소리 학습에 실패했어요: ${String(message).split('\n')[0].slice(0, 200)}`, job.user_id);
    cleanupDataset(jobId);
  }
}

function cleanupDataset(jobId) {
  fs.rm(path.join(dirs.datasets, `job${jobId}.zip`), { force: true }, () => {});
}

/** 워커가 페이지 음성 하나를 올렸을 때 */
export function saveSynthAudio(jobId, idx, buffer, ext) {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  const voice = getVoice(job.user_id);
  const dir = path.join(dirs.audio, String(job.user_id), String(job.book_id));
  fs.mkdirSync(dir, { recursive: true });
  const file = `${idx}-v${voice.model_version}.${ext}`;
  fs.writeFileSync(path.join(dir, file), buffer);
  const old = db.prepare('SELECT file FROM page_audio WHERE user_id = ? AND book_id = ? AND idx = ?').get(job.user_id, job.book_id, idx);
  if (old && old.file !== file) fs.rm(path.join(dir, old.file), { force: true }, () => {});
  db.prepare(`INSERT INTO page_audio (user_id, book_id, idx, model_version, file) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, book_id, idx) DO UPDATE SET model_version = excluded.model_version, file = excluded.file`)
    .run(job.user_id, job.book_id, idx, voice.model_version, file);
  const total = (job.progress || '0/0').split('/')[1];
  const done = db.prepare(`SELECT COUNT(*) n FROM page_audio WHERE user_id = ? AND book_id = ? AND model_version = ?`).get(job.user_id, job.book_id, voice.model_version).n;
  db.prepare('UPDATE jobs SET progress = ? WHERE id = ?').run(`${Math.min(done, Number(total) || done)}/${total}`, jobId);
}

// ───────────────────────── Pod 정리 ─────────────────────────
async function removePod(userId, podId, why) {
  if (!podId) return;
  if (podId.startsWith('mock-')) {
    db.prepare(`UPDATE jobs SET pod_deleted_at = ? WHERE pod_id = ? AND pod_deleted_at IS NULL`).run(now(), podId);
    return;
  }
  try {
    const { apiKey } = gpuConfig(userId);
    await deletePod(apiKey, podId);
    db.prepare(`UPDATE jobs SET pod_deleted_at = ? WHERE pod_id = ? AND pod_deleted_at IS NULL`).run(now(), podId);
    log(`Pod ${podId} 삭제 (${why})`);
  } catch (e) {
    log(`Pod ${podId} 삭제 실패, 다음 확인 때 다시 시도: ${e.message}`);
  }
}

function maxSecondsFor(job, pages) {
  if (job.type === 'train') return Number(getSetting('train_max_hours') || 4) * 3600 + 600;
  return Number(getSetting('synth_max_minutes_base') || 40) * 60 + pages * Number(getSetting('synth_max_seconds_per_page') || 20) + 600;
}

/** 30초마다: 진행 중 Pod 상태 확인, 끝난 작업의 Pod 삭제 보장 */
async function watchPods() {
  if (MOCK_GPU) return;
  const rows = db.prepare(`SELECT * FROM jobs WHERE pod_id IS NOT NULL AND pod_deleted_at IS NULL ORDER BY id`).all();
  const groups = new Map();
  for (const j of rows) groups.set(j.pod_id, [...(groups.get(j.pod_id) || []), j]);
  for (const [podId, jobs] of groups) {
    const userId = jobs[0].user_id;
    const active = jobs.filter(j => ['queued', 'running'].includes(j.status));
    if (!active.length) { await removePod(userId, podId, '작업 끝남'); continue; }
    let apiKey;
    try { apiKey = gpuConfig(userId).apiKey; } catch (e) {
      for (const j of active) failJob(j.id, e.message);
      continue;
    }
    const started = Date.parse(jobs[0].started_at.replace(' ', 'T') + 'Z');
    const pages = active.reduce((s, j) => s + (Number((j.progress || '0/0').split('/')[1]) || 0), 0);
    if ((Date.now() - started) / 1000 > maxSecondsFor(jobs[0], pages)) {
      for (const j of active) failJob(j.id, '최대 시간을 넘겨 GPU Pod 를 강제로 삭제했어요.');
      await removePod(userId, podId, '시간 초과');
      continue;
    }
    try {
      const pod = await getPod(apiKey, podId);
      if (['EXITED', 'ERROR', 'TERMINATED'].includes(pod.status)) {
        // 워커의 /done 이 먼저 오면 이미 처리됨. 여기까지 왔다면 알림 없이 끝난 것
        const code = pod.restarts?.lastExitCode;
        for (const j of active) failJob(j.id, `GPU Pod 가 중간에 멈췄어요 (${pod.status}${code != null ? `, 종료 코드 ${code}` : ''}).`);
        await removePod(userId, podId, `상태 ${pod.status}`);
      } else if (['PROVISIONING', 'STARTING'].includes(pod.status)) {
        for (const j of active.filter(j => j.type === 'train')) {
          db.prepare(`UPDATE jobs SET progress = ? WHERE id = ? AND (progress IS NULL OR progress NOT LIKE '%단계%')`).run(`GPU Pod 시작 중 (${pod.status})`, j.id);
        }
      }
    } catch (e) {
      if (e.status === 404) {
        for (const j of active) failJob(j.id, 'GPU Pod 가 사라졌어요 (RunPod 에서 삭제됨).');
        db.prepare(`UPDATE jobs SET pod_deleted_at = ? WHERE pod_id = ?`).run(now(), podId);
      } else log(`Pod ${podId} 상태 확인 실패: ${e.message}`);
    }
  }
}

/** 주기 청소: 사용자 계정에 남은 'momreads-' Pod 중 진행 중인 작업이 아닌 것을 삭제 */
export async function sweepOrphanPods(onlyUserId) {
  if (MOCK_GPU) return { deleted: 0 };
  let deleted = 0;
  const users = onlyUserId ? [{ user_id: onlyUserId }] : db.prepare('SELECT user_id FROM user_gpu WHERE runpod_key_enc IS NOT NULL').all();
  const activePods = new Set(db.prepare(`SELECT pod_id FROM jobs WHERE status = 'running' AND pod_id IS NOT NULL`).all().map(r => r.pod_id));
  for (const { user_id: userId } of users) {
    try {
      const { apiKey } = gpuConfig(userId);
      for (const pod of await listPods(apiKey)) {
        if (!pod.name?.startsWith(POD_PREFIX) || activePods.has(pod.id)) continue;
        // 막 만들어져 아직 DB 에 id 가 기록되기 전일 수 있으니 5분 이내 Pod 는 건너뛴다
        if (pod.createdAt && Date.now() - Date.parse(pod.createdAt) < 5 * 60_000) continue;
        await deletePod(apiKey, pod.id);
        db.prepare(`UPDATE jobs SET pod_deleted_at = ? WHERE pod_id = ? AND pod_deleted_at IS NULL`).run(now(), pod.id);
        deleted++;
        log(`남아 있던 Pod ${pod.id} (${pod.name}) 삭제`);
      }
    } catch (e) {
      log(`사용자 ${userId} Pod 청소 실패: ${e.message}`);
    }
  }
  return { deleted };
}

/** 작업 취소. 합성 묶음이면 같은 Pod 의 다른 책도 함께 취소되고 Pod 는 삭제된다 */
export async function cancelJob(jobId, why = '취소됨') {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || !['queued', 'running'].includes(job.status)) return;
  if (job.pod_id) {
    const group = db.prepare(`SELECT id FROM jobs WHERE pod_id = ? AND status IN ('queued','running')`).all(job.pod_id);
    for (const g of group) failJob(g.id, g.id === jobId ? why : `같은 묶음의 작업 ${jobId} 이(가) 취소됨`);
    await removePod(job.user_id, job.pod_id, '취소');
  } else failJob(jobId, why);
}

// ───────────────────────── 스케줄러 ─────────────────────────
function localDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function schedulerTick() {
  if (getSetting('training_enabled') !== '1') return;
  const d = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const today = localDate(d);
  if (hhmm >= getSetting('training_time') && getSetting('training_last_run') !== today) {
    setSetting('training_last_run', today);
    await runTrainingBatch();
  }
}

export function startScheduler() {
  log(MOCK_GPU ? '모의 GPU 모드 (Pod 를 만들지 않음)' : '사용자별 RunPod(v2) Pod 모드');
  if (MOCK_GPU) for (const j of db.prepare(`SELECT id FROM jobs WHERE status = 'running'`).all()) failJob(j.id, '서버 재시작');
  const every = (ms, fn, name) => setInterval(() => fn().catch(e => log(`${name} 오류`, e.message)), ms);
  every(30_000, schedulerTick, '스케줄러');
  every(30_000, watchPods, 'Pod 확인');
  every(10_000, dispatchSynthesis, '합성 묶음');
  every(15 * 60_000, sweepOrphanPods, 'Pod 청소');
  schedulerTick().catch(() => {});
  watchPods().catch(() => {});
  setTimeout(() => sweepOrphanPods().catch(() => {}), 60_000);
}

// ───────────────────────── 모의(GPU 없음) 모드 ─────────────────────────
function mockTrain(jobId) {
  const steps = ['1단계: 데이터 준비', '3단계: 음색 학습', '4단계: 말투 학습'];
  steps.forEach((s, i) => setTimeout(() => db.prepare('UPDATE jobs SET progress = ? WHERE id = ?').run(`${s} (모의)`, jobId), i * 2000));
  setTimeout(() => {
    saveTrainResult(jobId, { path: 'voice/current', revision: 'mock', ref_text: '모의', clips: 0 });
    workerDone(jobId, { code: 0 });
  }, steps.length * 2000 + 1000);
}

function toneWav(seconds) {
  const sr = 16000, n = Math.floor(sr * seconds);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / 800, (n - i) / 800);
    buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / sr) * 3000 * env * (Math.floor(i / (sr / 4)) % 2)), 44 + i * 2);
  }
  return buf;
}

function mockSynth(batch) {
  let delay = 0;
  const lead = batch[0].job.id;
  for (const { job, pages } of batch) {
    for (const p of pages) {
      setTimeout(() => {
        if (db.prepare('SELECT status FROM jobs WHERE id = ?').get(job.id)?.status !== 'running') return;
        saveSynthAudio(job.id, p.idx, toneWav(Math.min(8, 1 + p.text.length / 12)), 'wav');
      }, (delay += 300));
    }
  }
  setTimeout(() => workerDone(lead, { code: 0 }), delay + 300);
}
