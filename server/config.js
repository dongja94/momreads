import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// .env 파일이 있으면 읽는다 (간단한 KEY=VALUE 형식)
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

export const PORT = Number(process.env.PORT || 3000);
export const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || 'data');
// RunPod 워커가 이 서버에 접속할 때 쓰는 공개 주소 (예: https://momreads.example.com)
export const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
export const SECRET = process.env.APP_SECRET || 'change-me-in-production';
// RunPod REST API v2 주소 (테스트 때만 바꾼다). 키는 사용자마다 각자 등록한다
export const RUNPOD_API_BASE = (process.env.RUNPOD_API_BASE || 'https://api.runpod.io').replace(/\/$/, '');
// GPU Pod 기본 이미지 (RunPod 공식 PyTorch 이미지)
export const POD_IMAGE = process.env.POD_IMAGE || 'runpod/pytorch:1.0.2-cu1281-torch280-ubuntu2404';
// 1 이면 GPU 없이 흐름만 시험하는 모의 모드 (Pod 를 만들지 않는다)
export const MOCK_GPU = process.env.MOCK_GPU === '1';
// 쉼표로 구분한 SSO sub 목록. 이 사람들은 관리자 (없으면 처음 로그인한 사람이 관리자)
export const ADMIN_SSO_SUBS = (process.env.ADMIN_SSO_SUBS || '').split(',').map(s => s.trim()).filter(Boolean);
// 로컬 개발용 로그인 (/auth/dev-login). 운영에서는 절대 켜지 않는다
export const DEV_LOGIN = process.env.DEV_LOGIN === '1' && !PUBLIC_BASE_URL.startsWith('https://');

export const dirs = {
  recordings: path.join(DATA_DIR, 'recordings'),
  voices: path.join(DATA_DIR, 'voices'),
  books: path.join(DATA_DIR, 'books'),
  audio: path.join(DATA_DIR, 'audio'),
  datasets: path.join(DATA_DIR, 'datasets'),
  tmp: path.join(DATA_DIR, 'tmp'),
};
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
