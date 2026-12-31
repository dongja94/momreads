import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(path.join(DATA_DIR, 'momreads.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// 초기 버전(로컬 비밀번호 로그인) 스키마에서 옮겨 오기: 사용자가 없으면 SSO 스키마로 다시 만든다
{
  const cols = db.prepare(`PRAGMA table_info(users)`).all().map(c => c.name);
  if (cols.length && !cols.includes('sso_sub')) {
    const n = db.prepare('SELECT COUNT(*) n FROM users').get().n;
    if (n === 0) db.exec('DROP TABLE IF EXISTS sessions; DROP TABLE users;');
    else throw new Error('기존 로컬 계정이 있어 자동으로 SSO 스키마로 바꿀 수 없어요. 계정 연결 마이그레이션이 필요합니다.');
  }
}

db.exec(`
-- 로그인은 Begent SSO 로만 한다. sso_sub(= SSO 의 영구 사용자 ID)로 로컬 사용자를 찾는다.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sso_sub TEXT UNIQUE,
  email TEXT,
  username TEXT,
  name TEXT NOT NULL,
  child_name TEXT,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

-- 엄마 목소리 녹음 (대본 문장 하나당 한 행)
CREATE TABLE IF NOT EXISTS recordings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sentence_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  file TEXT NOT NULL,
  mime TEXT NOT NULL,
  duration REAL NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, sentence_id)
);

-- 사용자별 목소리 상태
-- status: recording | submitted | training | ready | failed
CREATE TABLE IF NOT EXISTS voices (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'recording',
  model_file TEXT,
  model_version INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT,
  trained_at TEXT,
  error TEXT
);

CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  author TEXT,
  cover TEXT,
  is_public INTEGER NOT NULL DEFAULT 0,
  page_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS pages (
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  text TEXT NOT NULL,
  image TEXT,
  PRIMARY KEY (book_id, idx)
);

-- 사용자 목소리로 합성된 페이지 음성
CREATE TABLE IF NOT EXISTS page_audio (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  model_version INTEGER NOT NULL,
  file TEXT NOT NULL,
  PRIMARY KEY (user_id, book_id, idx)
);

-- GPU 작업 (train | synth)
-- status: queued | running | done | failed
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  book_id INTEGER REFERENCES books(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued',
  runpod_id TEXT,
  progress TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 사용자별 GPU 설정: 각자 자신의 RunPod 계정과 허깅페이스 비공개 저장소를 쓴다. 키·토큰은 암호화해서 저장
CREATE TABLE IF NOT EXISTS user_gpu (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  runpod_key_enc TEXT,
  hf_token_enc TEXT,
  hf_repo TEXT,
  gpu_ids TEXT NOT NULL DEFAULT '[]',   -- 우선순위 순서의 GPU id 목록 (JSON)
  cloud TEXT NOT NULL DEFAULT 'SECURE',
  verified_at TEXT,
  verify_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// 기존 DB 에 새 컬럼 추가
function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}
addColumn('voices', 'model_ref', 'TEXT');        // 허깅페이스 위치 JSON {repo, path, revision, ref_text}
addColumn('jobs', 'pod_id', 'TEXT');             // RunPod Pod id (합성 묶음은 여러 작업이 같은 Pod 공유)
addColumn('jobs', 'gpu', 'TEXT');
addColumn('jobs', 'cost_per_hr', 'REAL');
addColumn('jobs', 'pod_deleted_at', 'TEXT');
addColumn('jobs', 'worker_done', 'INTEGER NOT NULL DEFAULT 0'); // 워커가 끝났다고 알렸는지
addColumn('jobs', 'spec', 'TEXT');               // Pod 가 받아 갈 작업 명세 JSON (묶음의 대표 작업에만)
addColumn('jobs', 'result', 'TEXT');             // 워커가 돌려준 결과 JSON

const DEFAULT_SETTINGS = {
  training_enabled: '1',
  training_time: '02:00',        // 매일 이 시각(서버 현지 시간)에 학습 실행
  training_max_per_run: '3',     // 한 번에 학습할 최대 사용자 수
  training_last_run: '',         // YYYY-MM-DD
  min_recorded_minutes: '15',    // 학습 제출에 필요한 최소 녹음 분량
  sovits_epochs: '8',
  gpt_epochs: '15',
  synth_batch_wait_sec: '120',   // 합성 요청을 이만큼 모았다가 Pod 하나로 보낸다 (Pod 시작 비용이 커서 넉넉히)
  synth_batch_max_pages: '600',  // Pod 하나에 담을 최대 쪽수
  train_max_hours: '4',          // 학습 Pod 최대 시간. 넘으면 강제 삭제
  synth_max_minutes_base: '40',  // 합성 Pod 최대 시간 = 기본 + 쪽당 시간
  synth_max_seconds_per_page: '20',
};
const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);

export function getSetting(key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
}
export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}
export function allSettings() {
  return Object.fromEntries(db.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value]));
}

export function getUserGpu(userId) {
  return db.prepare('SELECT * FROM user_gpu WHERE user_id = ?').get(userId) || null;
}

export function getVoice(userId) {
  let v = db.prepare('SELECT * FROM voices WHERE user_id = ?').get(userId);
  if (!v) {
    db.prepare('INSERT INTO voices (user_id) VALUES (?)').run(userId);
    v = db.prepare('SELECT * FROM voices WHERE user_id = ?').get(userId);
  }
  return v;
}
