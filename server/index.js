import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { db, getVoice, getUserGpu, allSettings, setSetting, getSetting } from './db.js';
import { PORT, ROOT, dirs, MOCK_GPU, PUBLIC_BASE_URL, DEV_LOGIN } from './config.js';
import {
  upsertSsoUser, revokeSessions, startSession, endSession, sessionMiddleware, requireUser, requireAdmin,
  publicUser, verifyWorkerToken, httpError, parseCookies,
} from './auth.js';
import * as sso from './sso.js';
import { encrypt, decrypt, mask } from './secrets.js';
import { listGpus } from './runpod.js';
import { ensurePrivateRepo } from './hf.js';
import { importEpub } from './epub.js';
import { SCRIPT, SENTENCE_BY_ID } from './script.js';
import { oauthRoutes } from './oauth.js';
import { mcpRoutes } from './mcp.js';
import { subscribe } from './live.js';
import { userId$, connectorsOf, managedBy, setConnectors, dropManaged } from './connectors.js';
import { listStories, getStory, createStory, saveStory, setPending, restoreVersion, deleteStory, publishStory } from './stories.js';
import {
  startScheduler, runTrainingBatch, requestSynthesis, requestSynthesisAll, dispatchSynthesis, saveSynthAudio, cancelJob,
  saveTrainResult, workerDone, sweepOrphanPods, gpuConfig, DEFAULT_GPU_IDS,
} from './jobs.js';

const app = express();
app.disable('x-powered-by');
app.use(sessionMiddleware);

// ───────────────────────── AI 커넥터 (OAuth + MCP) ─────────────────────────
// Claude·ChatGPT·Gemini 가 커스텀 커넥터로 /mcp 에 붙는다. OAuth 토큰은 /mcp 에서만 통한다 (/api 는 세션 쿠키만 본다).
const rawJson = (res, status, obj, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const oauth = oauthRoutes({
  json: rawJson,
  fail: (status, msg) => { throw httpError(status, msg); },
  clean: (v, n) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n),
  clientIp: (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress,
  origin: () => PUBLIC_BASE_URL,
  getAuth: (req) => (req.user ? { user: { id: req.user.id, username: userId$(req.user), name: req.user.name || '' } } : null),
  managedCount: (id) => managedBy(id).length,
  loginUrl: (ret) => (DEV_LOGIN && !process.env.SSO_CLIENT_ID ? `/auth/dev-login?return=${encodeURIComponent(ret)}` : `/auth/sso/start?return=${encodeURIComponent(ret)}`),
});
const mcp = mcpRoutes({ json: rawJson, oauth });
app.use((req, res, next) => {
  const url = new URL(req.originalUrl, 'http://local');
  if (url.pathname === '/mcp') return mcp.handle(req, res).catch(next);
  if (url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/oauth-')) {
    return oauth.handle(req, res, url).then((done) => { if (!done) next(); }).catch((e) => rawJson(res, e.status || 500, { error: e.status ? e.message : '서버 오류' }));
  }
  next();
});

const upload = multer({ dest: dirs.tmp, limits: { fileSize: 200 * 1024 * 1024 } });
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const json = express.json({ limit: '1mb' });

// ───────────────────────── 인증 (Begent SSO) ─────────────────────────
const REDIRECT_URI = `${PUBLIC_BASE_URL}/auth/sso/callback`; // SSO 에 등록한 값과 정확히 같아야 한다
const TX_COOKIE_ATTRS = `HttpOnly; SameSite=Lax; Path=/auth/sso${PUBLIC_BASE_URL.startsWith('https://') ? '; Secure' : ''}`;

app.get('/auth/sso/start', (req, res) => {
  if (!process.env.SSO_CLIENT_ID) throw httpError(503, 'SSO 설정(SSO_CLIENT_ID)이 없어요.');
  const { url, txCookie } = sso.startLogin({ redirectUri: REDIRECT_URI, returnTo: req.query.return || '/' });
  res.append('Set-Cookie', `sso_tx=${txCookie}; Max-Age=600; ${TX_COOKIE_ATTRS}`);
  res.redirect(url);
});

app.get('/auth/sso/callback', wrap(async (req, res) => {
  try {
    const { claims, returnTo } = await sso.finishLogin({ query: req.query, txCookie: parseCookies(req.headers.cookie).sso_tx, redirectUri: REDIRECT_URI });
    res.append('Set-Cookie', `sso_tx=; Max-Age=0; ${TX_COOKIE_ATTRS}`);
    const user = upsertSsoUser(claims);
    startSession(res, user);
    res.redirect(returnTo || '/');
  } catch (e) {
    res.status(400).type('html').send(`<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
      <body style="font-family:sans-serif;text-align:center;padding:60px 20px;background:#fff7ef;color:#3d2c24">
      <h2>로그인하지 못했어요</h2><p>${String(e.message).replace(/[<>&]/g, '')}</p>
      <p><a href="/auth/sso/start">다시 시도</a> · <a href="/">처음으로</a></p></body>`);
  }
}));

// SSO 가 보내는 알림: 탈퇴, 정보 변경, 통합 로그아웃
app.post('/auth/sso/webhook', express.text({ type: () => true, limit: '1mb' }), (req, res) => {
  let ev;
  try { ev = sso.verifyWebhook(req.body, req.headers['x-sso-signature']); } catch { return res.status(401).end(); }
  const user = db.prepare('SELECT * FROM users WHERE sso_sub = ?').get(ev.data?.sub);
  if (user) {
    if (ev.type === 'user.deleted') deleteUserData(user.id).catch(e => console.error('탈퇴 처리 오류', e));
    else if (ev.type === 'user.updated') {
      db.prepare('UPDATE users SET name = COALESCE(?, name), email = COALESCE(?, email), username = COALESCE(?, username) WHERE id = ?')
        .run(ev.data.name || null, ev.data.email || null, ev.data.preferred_username || null, user.id);
    } else if (ev.type === 'user.logout') revokeSessions(user.id);
  }
  res.status(200).end();
});

/** Begent 계정 탈퇴 시: 엄마 목소리 녹음·모델·합성 음성·올린 책까지 모두 지운다 */
async function deleteUserData(userId) {
  revokeSessions(userId);
  // GPU Pod 를 먼저 정리한다 (사용자 RunPod 키가 지워지기 전에)
  for (const j of db.prepare(`SELECT id FROM jobs WHERE user_id = ? AND status IN ('queued','running')`).all(userId)) await cancelJob(j.id, '탈퇴').catch(() => {});
  await sweepOrphanPods(userId).catch(() => {});
  const books = db.prepare('SELECT id FROM books WHERE owner_id = ?').all(userId);
  for (const b of books) fs.rmSync(path.join(dirs.books, String(b.id)), { recursive: true, force: true });
  for (const d of [dirs.recordings, dirs.voices, dirs.audio]) fs.rmSync(path.join(d, String(userId)), { recursive: true, force: true });
  db.prepare('DELETE FROM users WHERE id = ?').run(userId); // 나머지 행은 ON DELETE CASCADE
  console.log(`사용자 ${userId} 탈퇴 처리 (책 ${books.length}권 포함 삭제)`);
}

if (DEV_LOGIN) {
  // 로컬 개발 전용: SSO 없이 가짜 sub 로 로그인
  app.get('/auth/dev-login', (req, res) => {
    const name = String(req.query.name || '개발엄마');
    const user = upsertSsoUser({ sub: `dev-${name}`, name, preferred_username: name, email: `${name}@dev.local` });
    startSession(res, user);
    const ret = String(req.query.return || '/');
    res.redirect(ret.startsWith('/') && !ret.startsWith('//') ? ret : '/');
  });
}

app.post('/api/auth/logout', (req, res) => {
  endSession(req, res);
  res.json({ redirect: process.env.SSO_CLIENT_ID ? sso.logoutUrl(`${PUBLIC_BASE_URL}/`) : '/' });
});
app.get('/api/me', (req, res) => res.json({
  user: req.user ? { ...publicUser(req.user), myId: userId$(req.user), connectors: connectorsOf(req.user.id).map((u) => u.username) } : null,
  devLogin: DEV_LOGIN, ssoAccountUrl: sso.ssoAccountUrl,
}));
app.patch('/api/me', requireUser, json, (req, res) => {
  if (req.body.childName !== undefined) {
    db.prepare('UPDATE users SET child_name = ? WHERE id = ?').run(String(req.body.childName).trim().slice(0, 30) || null, req.user.id);
  }
  res.json({ user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)) });
});

// ───────────────────────── 엄마 목소리 ─────────────────────────
function voiceSummary(userId) {
  const voice = getVoice(userId);
  const recs = db.prepare('SELECT sentence_id, duration FROM recordings WHERE user_id = ?').all(userId);
  const job = db.prepare(`SELECT status, progress, created_at, finished_at FROM jobs WHERE type = 'train' AND user_id = ? ORDER BY id DESC LIMIT 1`).get(userId);
  return {
    status: voice.status,
    error: voice.error,
    modelVersion: voice.model_version,
    submittedAt: voice.submitted_at,
    trainedAt: voice.trained_at,
    recordedSeconds: recs.reduce((s, r) => s + r.duration, 0),
    recorded: Object.fromEntries(recs.map(r => [r.sentence_id, r.duration])),
    minMinutes: Number(getSetting('min_recorded_minutes')),
    gpuConfigured: MOCK_GPU || !!getUserGpu(userId)?.verified_at,
    hasModel: !!voice.model_ref,
    job: job || null,
  };
}

app.get('/api/voice', requireUser, (req, res) => res.json({ ...voiceSummary(req.user.id), script: SCRIPT }));

app.put('/api/voice/recordings/:sid', requireUser, upload.single('audio'), (req, res) => {
  const sentence = SENTENCE_BY_ID.get(Number(req.params.sid));
  if (!sentence || !req.file) throw httpError(400, '잘못된 녹음이에요.');
  const voice = getVoice(req.user.id);
  if (['submitted', 'training'].includes(voice.status)) {
    fs.rmSync(req.file.path, { force: true });
    throw httpError(409, '학습 중에는 녹음을 바꿀 수 없어요.');
  }
  const duration = Math.max(0, Math.min(60, Number(req.body.duration) || 0));
  if (duration < 1) { fs.rmSync(req.file.path, { force: true }); throw httpError(400, '녹음이 너무 짧아요.'); }
  const mime = req.file.mimetype || 'audio/webm';
  const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : 'webm';
  const dir = path.join(dirs.recordings, String(req.user.id));
  fs.mkdirSync(dir, { recursive: true });
  const file = `s${String(sentence.id).padStart(3, '0')}.${ext}`;
  const old = db.prepare('SELECT file FROM recordings WHERE user_id = ? AND sentence_id = ?').get(req.user.id, sentence.id);
  if (old && old.file !== file) fs.rmSync(path.join(dir, old.file), { force: true });
  fs.renameSync(req.file.path, path.join(dir, file));
  db.prepare(`INSERT INTO recordings (user_id, sentence_id, text, file, mime, duration) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, sentence_id) DO UPDATE SET file = excluded.file, mime = excluded.mime, duration = excluded.duration, created_at = datetime('now')`)
    .run(req.user.id, sentence.id, sentence.text, file, mime, duration);
  res.json(voiceSummary(req.user.id));
});

app.get('/api/voice/recordings/:sid/audio', requireUser, (req, res) => {
  const r = db.prepare('SELECT * FROM recordings WHERE user_id = ? AND sentence_id = ?').get(req.user.id, Number(req.params.sid));
  if (!r) throw httpError(404, '녹음이 없어요.');
  res.type(r.mime).sendFile(path.join(dirs.recordings, String(req.user.id), r.file));
});

app.delete('/api/voice/recordings/:sid', requireUser, (req, res) => {
  const voice = getVoice(req.user.id);
  if (['submitted', 'training'].includes(voice.status)) throw httpError(409, '학습 중에는 녹음을 지울 수 없어요.');
  const r = db.prepare('SELECT * FROM recordings WHERE user_id = ? AND sentence_id = ?').get(req.user.id, Number(req.params.sid));
  if (r) {
    fs.rmSync(path.join(dirs.recordings, String(req.user.id), r.file), { force: true });
    db.prepare('DELETE FROM recordings WHERE user_id = ? AND sentence_id = ?').run(req.user.id, r.sentence_id);
  }
  res.json(voiceSummary(req.user.id));
});

// 제출하면 바로 그 사용자의 RunPod 계정에 학습 Pod 를 만든다
app.post('/api/voice/submit', requireUser, wrap(async (req, res) => {
  const s = voiceSummary(req.user.id);
  if (['submitted', 'training'].includes(s.status)) throw httpError(409, '이미 학습하고 있어요.');
  if (s.recordedSeconds < s.minMinutes * 60) throw httpError(400, `녹음이 최소 ${s.minMinutes}분 이상 필요해요.`);
  if (!MOCK_GPU) gpuConfig(req.user.id); // GPU 설정이 없으면 409
  db.prepare(`UPDATE voices SET status = 'submitted', submitted_at = datetime('now'), error = NULL WHERE user_id = ?`).run(req.user.id);
  await runTrainingBatch({ userId: req.user.id });
  res.json(voiceSummary(req.user.id));
}));

// ───────────────────────── 동화책 ─────────────────────────
function canSeeBook(user, book) {
  return book && (book.is_public || book.owner_id === user.id || user.is_admin);
}
function loadBook(req) {
  const book = db.prepare('SELECT * FROM books WHERE id = ?').get(Number(req.params.id));
  if (!canSeeBook(req.user, book)) throw httpError(404, '책을 찾을 수 없어요.');
  return book;
}
function bookJson(b, userId) {
  return {
    id: b.id, title: b.title, author: b.author, isPublic: !!b.is_public, pageCount: b.page_count,
    mine: b.owner_id === userId, cover: b.cover ? `/api/books/${b.id}/images/${b.cover}` : null,
  };
}

app.get('/api/books', requireUser, (req, res) => {
  const books = db.prepare('SELECT * FROM books WHERE owner_id = ? OR is_public = 1 ORDER BY created_at DESC').all(req.user.id);
  const voice = getVoice(req.user.id);
  const ready = new Map(db.prepare(`SELECT book_id, COUNT(*) n FROM page_audio WHERE user_id = ? AND model_version = ? GROUP BY book_id`)
    .all(req.user.id, voice.model_version).map(r => [r.book_id, r.n]));
  const textPages = new Map(db.prepare(`SELECT book_id, COUNT(*) n FROM pages WHERE trim(text) != '' GROUP BY book_id`).all().map(r => [r.book_id, r.n]));
  const preparing = new Set(db.prepare(`SELECT book_id FROM jobs WHERE type = 'synth' AND user_id = ? AND status IN ('queued','running')`)
    .all(req.user.id).map(r => r.book_id));
  res.json({
    voiceReady: voice.status === 'ready',
    books: books.map(b => ({
      ...bookJson(b, req.user.id),
      momVoiceReady: voice.status === 'ready' && (ready.get(b.id) || 0) >= (textPages.get(b.id) || 0),
      preparing: preparing.has(b.id),
    })),
  });
});

app.post('/api/books', requireUser, upload.single('epub'), wrap(async (req, res) => {
  if (!req.file) throw httpError(400, 'EPUB 파일을 선택해 주세요.');
  const r = db.prepare('INSERT INTO books (owner_id, title) VALUES (?, ?)').run(req.user.id, '가져오는 중…');
  const bookId = Number(r.lastInsertRowid);
  const outDir = path.join(dirs.books, String(bookId));
  try {
    const parsed = await importEpub(fs.readFileSync(req.file.path), outDir);
    const isPublic = req.user.is_admin && req.body.isPublic === '1' ? 1 : 0;
    db.prepare('UPDATE books SET title = ?, author = ?, cover = ?, page_count = ?, is_public = ? WHERE id = ?')
      .run(parsed.title, parsed.author, parsed.coverFile, parsed.pages.length, isPublic, bookId);
    const ins = db.prepare('INSERT INTO pages (book_id, idx, text, image) VALUES (?, ?, ?, ?)');
    parsed.pages.forEach((p, i) => ins.run(bookId, i, p.text, p.image));
    res.json({ book: bookJson(db.prepare('SELECT * FROM books WHERE id = ?').get(bookId), req.user.id) });
  } catch (e) {
    db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
    fs.rmSync(outDir, { recursive: true, force: true });
    throw httpError(400, e.message);
  } finally {
    fs.rmSync(req.file.path, { force: true });
  }
}));

app.get('/api/books/:id', requireUser, (req, res) => {
  const book = loadBook(req);
  const voice = getVoice(req.user.id);
  const audio = new Set(db.prepare('SELECT idx FROM page_audio WHERE user_id = ? AND book_id = ? AND model_version = ?')
    .all(req.user.id, book.id, voice.model_version).map(r => r.idx));
  const pages = db.prepare('SELECT idx, text, image FROM pages WHERE book_id = ? ORDER BY idx').all(book.id).map(p => ({
    idx: p.idx,
    text: p.text,
    image: p.image ? `/api/books/${book.id}/images/${p.image}` : null,
    audio: audio.has(p.idx) ? `/api/books/${book.id}/audio/${p.idx}?v=${voice.model_version}` : null,
  }));
  const job = db.prepare(`SELECT id, status, progress, error FROM jobs WHERE type = 'synth' AND user_id = ? AND book_id = ? ORDER BY id DESC LIMIT 1`)
    .get(req.user.id, book.id);
  res.json({ book: bookJson(book, req.user.id), pages, voiceStatus: voice.status, synthJob: job || null, mock: MOCK_GPU });
});

app.patch('/api/books/:id', requireUser, json, (req, res) => {
  const book = loadBook(req);
  if (!req.user.is_admin) throw httpError(403, '관리자만 공개 설정을 바꿀 수 있어요.');
  if (typeof req.body.isPublic === 'boolean') db.prepare('UPDATE books SET is_public = ? WHERE id = ?').run(req.body.isPublic ? 1 : 0, book.id);
  res.json({ ok: true });
});

app.delete('/api/books/:id', requireUser, (req, res) => {
  const book = loadBook(req);
  if (book.owner_id !== req.user.id && !req.user.is_admin) throw httpError(403, '내가 올린 책만 지울 수 있어요.');
  db.prepare('DELETE FROM books WHERE id = ?').run(book.id);
  fs.rmSync(path.join(dirs.books, String(book.id)), { recursive: true, force: true });
  for (const u of fs.readdirSync(dirs.audio)) fs.rmSync(path.join(dirs.audio, u, String(book.id)), { recursive: true, force: true });
  res.json({ ok: true });
});

app.get('/api/books/:id/images/:file', requireUser, (req, res) => {
  const book = loadBook(req);
  const file = path.basename(req.params.file);
  res.set('Cache-Control', 'private, max-age=86400').sendFile(path.join(dirs.books, String(book.id), file));
});

app.get('/api/books/:id/audio/:idx', requireUser, (req, res) => {
  const book = loadBook(req);
  const a = db.prepare('SELECT file FROM page_audio WHERE user_id = ? AND book_id = ? AND idx = ?').get(req.user.id, book.id, Number(req.params.idx));
  if (!a) throw httpError(404, '아직 음성이 없어요.');
  res.set('Cache-Control', 'private, max-age=86400').sendFile(path.join(dirs.audio, String(req.user.id), String(book.id), a.file));
});

// 요청하면 바로 Pod 를 만든다 (그 사용자의 합성 Pod 가 이미 돌고 있으면 끝난 뒤 이어서)
const kickSynthesis = () => dispatchSynthesis().catch(e => console.error('[jobs] 합성 시작 오류', e.message));

app.post('/api/books/:id/synthesize', requireUser, (req, res) => {
  const book = loadBook(req);
  const jobId = requestSynthesis(req.user.id, book.id);
  kickSynthesis();
  res.json({ jobId });
});

// 엄마 목소리가 없는 모든 책을 한꺼번에 (Pod 하나로 묶인다)
app.post('/api/books/synthesize-all', requireUser, (req, res) => {
  const jobIds = requestSynthesisAll(req.user.id);
  kickSynthesis();
  res.json({ jobIds });
});

// ───────────────────────── 동화 만들기 (AI 와 함께) ─────────────────────────
// API 키 방식은 브라우저가 AI 를 직접 부르고 결과를 여기로 저장한다. 커넥터 방식은 AI 가 /mcp 도구로 같은 함수를 부른다.
app.get('/api/events', requireUser, (req, res) => subscribe(req, res));
app.get('/api/stories', requireUser, (req, res) => res.json({ stories: listStories(req.user.id) }));
app.post('/api/stories', requireUser, json, (req, res) => res.json({ story: createStory(req.user.id, req.body || {}) }));
app.get('/api/stories/:id', requireUser, (req, res) => res.json({ story: getStory(req.user.id, req.params.id) }));
app.put('/api/stories/:id', requireUser, json, (req, res) => {
  const { title, idea, author, pages, by, request } = req.body || {};
  res.json({ story: saveStory(req.user.id, req.params.id, { title, idea, author, pages, by: by || (pages ? '✍️ 직접 고침' : undefined), request }) });
});
app.post('/api/stories/:id/pending', requireUser, json, (req, res) => {
  const { kind, request, ai } = req.body || {};
  if (kind && !['generate', 'revise'].includes(kind)) throw httpError(400, 'kind 는 generate 또는 revise 예요.');
  res.json({ story: setPending(req.user.id, req.params.id, { kind, request, ai }) });
});
app.post('/api/stories/:id/restore', requireUser, json, (req, res) => res.json({ story: restoreVersion(req.user.id, req.params.id, req.body?.version) }));
app.post('/api/stories/:id/publish', requireUser, wrap(async (req, res) => res.json(await publishStory(req.user.id, req.params.id))));
app.delete('/api/stories/:id', requireUser, (req, res) => { deleteStory(req.user.id, req.params.id); res.json({ ok: true }); });

// 연결된 AI (웹 "AI 연결" 화면)
app.get('/api/ai/grants', requireUser, (req, res) => {
  const auth = { user: { id: req.user.id } };
  res.json({ grants: oauth.listGrants(auth), connected: oauth.connectedAis(auth, connectorsOf(req.user.id).map((u) => u.id)), mcpUrl: `${PUBLIC_BASE_URL}/mcp` });
});

// AI 커넥터 계정 (대리): 다른 사람 계정의 AI 가 나 대신 동화를 만들게 한다 (쉼표로 여러 명)
const connectorState = (u) => ({ myId: userId$(u), accounts: connectorsOf(u.id), managed: managedBy(u.id) });
app.get('/api/me/connector', requireUser, (req, res) => res.json(connectorState(req.user)));
app.put('/api/me/connector', requireUser, json, (req, res) => { setConnectors(req.user, req.body?.usernames); res.json(connectorState(req.user)); });
app.delete('/api/me/connector/managed/:id', requireUser, (req, res) => { dropManaged(req.user, req.params.id); res.json(connectorState(req.user)); });
app.delete('/api/ai/grants/:id', requireUser, (req, res) => { oauth.dropGrant({ user: { id: req.user.id } }, req.params.id); res.json({ ok: true }); });

// ───────────────────────── 내 GPU 설정 (RunPod + 허깅페이스) ─────────────────────────
function gpuSummary(userId) {
  const g = getUserGpu(userId);
  let gpuIds = [];
  try { gpuIds = JSON.parse(g?.gpu_ids || '[]'); } catch { /* 빈 목록 */ }
  const last = db.prepare(`SELECT id, type, status, gpu, cost_per_hr, started_at, finished_at, pod_deleted_at FROM jobs
    WHERE user_id = ? AND pod_id IS NOT NULL ORDER BY id DESC LIMIT 10`).all(userId);
  return {
    mock: MOCK_GPU,
    configured: !!(g?.runpod_key_enc && g?.hf_token_enc && g?.hf_repo),
    runpodKey: g?.runpod_key_enc ? mask(decrypt(g.runpod_key_enc)) : '',
    hfToken: g?.hf_token_enc ? mask(decrypt(g.hf_token_enc)) : '',
    hfRepo: g?.hf_repo || '',
    gpuIds: gpuIds.length ? gpuIds : DEFAULT_GPU_IDS,
    cloud: g?.cloud || 'SECURE',
    verifiedAt: g?.verified_at || null,
    verifyError: g?.verify_error || null,
    recentPods: last,
  };
}

async function verifyGpu(userId) {
  const cfg = gpuConfig(userId);
  try {
    await listGpus(cfg.apiKey);
    const hf = await ensurePrivateRepo(cfg.hfToken, cfg.hfRepo);
    db.prepare(`UPDATE user_gpu SET verified_at = datetime('now'), verify_error = NULL WHERE user_id = ?`).run(userId);
    return hf;
  } catch (e) {
    db.prepare(`UPDATE user_gpu SET verified_at = NULL, verify_error = ? WHERE user_id = ?`).run(String(e.message).slice(0, 500), userId);
    throw httpError(400, e.message);
  }
}

app.get('/api/gpu', requireUser, (req, res) => res.json(gpuSummary(req.user.id)));

// 비밀 값은 새로 입력했을 때만 바꾼다 (빈 값이면 기존 유지)
app.put('/api/gpu', requireUser, json, wrap(async (req, res) => {
  const b = req.body || {};
  const cur = getUserGpu(req.user.id);
  const hfRepo = b.hfRepo !== undefined ? String(b.hfRepo).trim() : cur?.hf_repo;
  if (hfRepo && !/^[\w.-]+\/[\w.-]+$/.test(hfRepo)) throw httpError(400, '허깅페이스 저장소는 "계정/저장소" 형식이어야 해요.');
  const gpuIds = Array.isArray(b.gpuIds) ? b.gpuIds.map(String).filter(Boolean).slice(0, 10) : null;
  const cloud = ['SECURE', 'COMMUNITY'].includes(b.cloud) ? b.cloud : (cur?.cloud || 'SECURE');
  db.prepare(`INSERT INTO user_gpu (user_id, runpod_key_enc, hf_token_enc, hf_repo, gpu_ids, cloud, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET runpod_key_enc = excluded.runpod_key_enc, hf_token_enc = excluded.hf_token_enc,
      hf_repo = excluded.hf_repo, gpu_ids = excluded.gpu_ids, cloud = excluded.cloud, updated_at = excluded.updated_at`)
    .run(req.user.id,
      b.runpodKey ? encrypt(String(b.runpodKey).trim()) : cur?.runpod_key_enc || null,
      b.hfToken ? encrypt(String(b.hfToken).trim()) : cur?.hf_token_enc || null,
      hfRepo || null,
      JSON.stringify(gpuIds ?? JSON.parse(cur?.gpu_ids || '[]')),
      cloud);
  let hf = null;
  if (gpuSummary(req.user.id).configured) hf = await verifyGpu(req.user.id);
  res.json({ ...gpuSummary(req.user.id), repoCreated: !!hf?.created });
}));

// 내 RunPod 계정에서 쓸 수 있는 GPU 와 시간당 가격
app.get('/api/gpu/catalog', requireUser, wrap(async (req, res) => {
  const { apiKey } = gpuConfig(req.user.id);
  const gpus = await listGpus(apiKey).catch(e => { throw httpError(400, e.message); });
  res.json({ gpus: gpus.filter(g => g.memory >= 16).map(g => ({ id: g.id, name: g.name, memory: g.memory, secure: g.secure, community: g.community, price: g.price }))
    .sort((a, b) => (a.price?.secure || 99) - (b.price?.secure || 99)) });
}));

// 내 RunPod 계정에 남은 이 서비스의 Pod 를 지금 정리
app.post('/api/gpu/sweep', requireUser, wrap(async (req, res) => {
  gpuConfig(req.user.id);
  res.json(await sweepOrphanPods(req.user.id));
}));

app.delete('/api/gpu', requireUser, wrap(async (req, res) => {
  for (const j of db.prepare(`SELECT id FROM jobs WHERE user_id = ? AND status IN ('queued','running')`).all(req.user.id)) await cancelJob(j.id, 'GPU 설정 삭제');
  await sweepOrphanPods(req.user.id).catch(() => {});
  db.prepare('DELETE FROM user_gpu WHERE user_id = ?').run(req.user.id);
  res.json(gpuSummary(req.user.id));
}));

// ───────────────────────── 관리자 ─────────────────────────
app.get('/api/admin/overview', requireUser, requireAdmin, (req, res) => {
  const users = db.prepare(`SELECT u.id, u.email, u.username, u.name, u.child_name, u.is_admin, u.created_at,
      COALESCE(v.status, 'recording') voice_status, v.model_version, v.submitted_at, v.trained_at,
      (SELECT COALESCE(SUM(duration), 0) FROM recordings r WHERE r.user_id = u.id) recorded_seconds,
      (SELECT COUNT(*) FROM books b WHERE b.owner_id = u.id) book_count,
      (g.runpod_key_enc IS NOT NULL AND g.hf_token_enc IS NOT NULL AND g.hf_repo IS NOT NULL) gpu_configured, g.verified_at gpu_verified_at
    FROM users u LEFT JOIN voices v ON v.user_id = u.id LEFT JOIN user_gpu g ON g.user_id = u.id ORDER BY u.id`).all();
  const jobs = db.prepare(`SELECT j.id, j.type, j.user_id, j.book_id, j.status, j.pod_id, j.gpu, j.cost_per_hr, j.pod_deleted_at,
      j.progress, j.error, j.created_at, j.started_at, j.finished_at, COALESCE(u.username, u.email, u.name) email, b.title book_title FROM jobs j JOIN users u ON u.id = j.user_id
    LEFT JOIN books b ON b.id = j.book_id ORDER BY j.id DESC LIMIT 50`).all();
  const books = db.prepare(`SELECT b.id, b.title, b.is_public, b.page_count, COALESCE(u.username, u.email, u.name) owner FROM books b JOIN users u ON u.id = b.owner_id ORDER BY b.id DESC`).all();
  res.json({ settings: allSettings(), users, jobs, books, mock: MOCK_GPU, publicBaseUrl: PUBLIC_BASE_URL, serverTime: new Date().toString() });
});

app.put('/api/admin/settings', requireUser, requireAdmin, json, (req, res) => {
  const b = req.body;
  for (const k of ['min_recorded_minutes', 'sovits_epochs', 'gpt_epochs', 'synth_batch_max_pages',
    'train_max_hours', 'synth_max_minutes_base', 'synth_max_seconds_per_page']) {
    if (b[k] !== undefined) {
      const n = Number(b[k]);
      if (!Number.isFinite(n) || n < 0) throw httpError(400, `${k} 값이 올바르지 않아요.`);
      setSetting(k, n);
    }
  }
  res.json({ settings: allSettings() });
});

app.post('/api/admin/train-now', requireUser, requireAdmin, wrap(async (req, res) => {
  res.json({ started: await runTrainingBatch() });
}));

app.post('/api/admin/synth-now', requireUser, requireAdmin, wrap(async (req, res) => {
  await dispatchSynthesis();
  res.json({ ok: true });
}));

app.post('/api/admin/sweep-pods', requireUser, requireAdmin, wrap(async (req, res) => {
  res.json(await sweepOrphanPods());
}));

app.post('/api/admin/jobs/:id/cancel', requireUser, requireAdmin, wrap(async (req, res) => {
  await cancelJob(Number(req.params.id), '관리자가 취소함');
  res.json({ ok: true });
}));

app.post('/api/admin/users/:id/reset-voice', requireUser, requireAdmin, (req, res) => {
  db.prepare(`UPDATE voices SET status = CASE WHEN model_ref IS NULL THEN 'recording' ELSE 'ready' END, error = NULL WHERE user_id = ? AND status IN ('failed','training','submitted')`)
    .run(Number(req.params.id));
  res.json({ ok: true });
});

// ───────────────────────── RunPod 워커 전용 ─────────────────────────
function workerJob(req, purpose) {
  const jobId = Number(req.params.id);
  if (!verifyWorkerToken(jobId, purpose, req.query.token)) throw httpError(403, 'invalid token');
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job || job.status !== 'running') throw httpError(410, 'job not running');
  return job;
}

app.get('/worker/jobs/:id/dataset', (req, res) => {
  const job = workerJob(req, 'dataset');
  res.sendFile(path.join(dirs.datasets, `job${job.id}.zip`));
});

// Pod 가 시작하면 작업 명세를 받아 간다
app.get('/worker/jobs/:id/spec', (req, res) => {
  const job = workerJob(req, 'spec');
  if (!job.spec) throw httpError(404, 'no spec');
  res.type('json').send(job.spec);
});

// 학습 결과: 모델을 사용자 허깅페이스 저장소에 올린 위치·리비전
app.post('/worker/jobs/:id/result', json, (req, res) => {
  const job = workerJob(req, 'result');
  saveTrainResult(job.id, req.body || {});
  res.json({ ok: true });
});

// Pod 스크립트가 끝났다 (성공·실패 모두). 작업이 이미 끝났어도 Pod 삭제를 위해 받는다
app.post('/worker/jobs/:id/done', express.json({ limit: '64kb' }), wrap(async (req, res) => {
  const jobId = Number(req.params.id);
  if (!verifyWorkerToken(jobId, 'done', req.query.token)) throw httpError(403, 'invalid token');
  await workerDone(jobId, req.body || {});
  res.json({ ok: true });
}));

app.post('/worker/jobs/:id/progress', json, (req, res) => {
  const job = workerJob(req, 'progress');
  db.prepare('UPDATE jobs SET progress = ? WHERE id = ?').run(String(req.body.message || '').slice(0, 200), job.id);
  res.json({ ok: true });
});

app.put('/worker/jobs/:id/audio/:idx', express.raw({ type: () => true, limit: '50mb' }), (req, res) => {
  const job = workerJob(req, 'audio');
  const type = String(req.headers['content-type'] || '');
  const ext = type.includes('wav') ? 'wav' : type.includes('ogg') ? 'ogg' : 'mp3';
  saveSynthAudio(job.id, Number(req.params.idx), req.body, ext);
  res.json({ ok: true });
});

// Pod 가 내려받는 워커 스크립트 (비밀 값 없음)
for (const f of ['pod_boot.sh', 'momreads_task.py']) {
  app.get(`/worker/files/${f}`, (_req, res) => res.type('text/plain').sendFile(path.join(ROOT, 'worker', f)));
}

// ───────────────────────── 정적 파일 / 오류 ─────────────────────────
app.use(express.static(path.join(ROOT, 'public'), { extensions: ['html'] }));
app.use('/api', (_req, _res, next) => next(httpError(404, '없는 주소예요.')));
app.use((err, _req, res, _next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? '서버 오류가 났어요.' : err.message });
});

app.listen(PORT, () => {
  console.log(`엄마가 읽어줄게 서버: http://localhost:${PORT}`);
  startScheduler();
});
