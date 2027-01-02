// AI 와 함께 만드는 동화: 초안 저장, 버전 기록, 확정하면 EPUB 으로 만들어 서재에 올린다.
// 웹 API(API 키 방식·직접 고치기)와 MCP 도구(커넥터 방식)가 같은 함수를 쓰고, 바뀔 때마다 실시간 이벤트를 보낸다.
import JSZip from 'jszip';
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { dirs } from './config.js';
import { importEpub } from './epub.js';
import { httpError } from './auth.js';
import { toUser } from './live.js';

db.exec(`
CREATE TABLE IF NOT EXISTS stories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  idea TEXT NOT NULL DEFAULT '',          -- 엄마가 쓴 간단한 이야기(줄거리)
  author TEXT NOT NULL DEFAULT '',
  pages TEXT NOT NULL DEFAULT '[]',       -- JSON [{ text, emoji }]
  version INTEGER NOT NULL DEFAULT 0,
  last_by TEXT,                           -- 마지막으로 쓴 것: 'Claude (커넥터)', 'Claude API', '직접 고침' …
  pending TEXT,                           -- 커넥터 AI 에게 부탁하고 기다리는 중: JSON { kind, request, ai, at }
  book_id INTEGER REFERENCES books(id) ON DELETE SET NULL,
  published_version INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS stories_user ON stories(user_id);
CREATE TABLE IF NOT EXISTS story_versions (
  story_id INTEGER NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  pages TEXT NOT NULL,
  by TEXT,
  request TEXT,                           -- 이 버전을 만들 때 받은 수정 요청
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (story_id, version)
);
`);

export const LIMITS = { title: 60, idea: 3000, request: 2000, pages: 30, pageText: 250, emoji: 8 };

// AI 에게 주는 동화 쓰기 규칙 (MCP get_story 와 API 키 방식 프롬프트가 같은 내용을 쓴다)
export const STORY_RULES = `동화 쓰기 규칙
- 3~7살 아이에게 엄마가 소리 내어 읽어 주는 한국어 그림책 동화입니다. 쉬운 낱말, 짧은 문장, 따뜻한 말투(…했어요, …했답니다)로 씁니다.
- 8~14쪽. 한 쪽에는 1~3문장, ${LIMITS.pageText}자 이내로 씁니다. 첫 쪽은 주인공과 배경 소개, 마지막 쪽은 포근한 마무리.
- 쪽마다 그 장면을 나타내는 이모지(emoji) 1~2개를 붙입니다 (그림 대신 크게 보여 줍니다).
- 무섭거나 폭력적인 내용, 실제 사람·상표·다른 작품의 캐릭터는 넣지 않습니다.
- 엄마가 쓴 줄거리의 인물 이름과 사건을 살리고, 수정 요청이 있으면 그 부분만 고치고 나머지는 되도록 그대로 둡니다.`;

function row(userId, id) {
  const s = db.prepare('SELECT * FROM stories WHERE id = ? AND user_id = ?').get(Number(id), userId);
  if (!s) throw httpError(404, `동화 ${id} 을(를) 찾을 수 없어요.`);
  return s;
}

function toJson(s, withVersions = false) {
  const out = {
    id: s.id, title: s.title, idea: s.idea, author: s.author, pages: JSON.parse(s.pages), version: s.version,
    lastBy: s.last_by, pending: s.pending ? JSON.parse(s.pending) : null, bookId: s.book_id,
    publishedVersion: s.published_version, createdAt: s.created_at, updatedAt: s.updated_at,
  };
  if (withVersions) {
    out.versions = db.prepare('SELECT version, title, by, request, created_at FROM story_versions WHERE story_id = ? ORDER BY version DESC').all(s.id)
      .map(v => ({ version: v.version, title: v.title, by: v.by, request: v.request, createdAt: v.created_at }));
  }
  return out;
}

const text = (v, max) => String(v ?? '').replace(/\r/g, '').trim().slice(0, max);

/** AI·사람이 보낸 쪽 목록을 정리한다. 잘못되면 사람이 읽을 수 있는 오류 */
export function cleanPages(pages) {
  if (!Array.isArray(pages)) throw httpError(400, 'pages 는 [{ text, emoji }] 목록이어야 해요.');
  const out = pages.map(p => ({
    text: text(typeof p === 'string' ? p : p?.text, 1000),
    emoji: text(typeof p === 'string' ? '' : p?.emoji, 16),
  })).filter(p => p.text);
  if (!out.length) throw httpError(400, '쪽이 하나도 없어요.');
  if (out.length > LIMITS.pages) throw httpError(400, `쪽은 ${LIMITS.pages}쪽까지예요 (보낸 것: ${out.length}쪽).`);
  const long = out.findIndex(p => p.text.length > LIMITS.pageText);
  if (long >= 0) throw httpError(400, `${long + 1}쪽 글이 ${out[long].text.length}자예요. 한 쪽은 ${LIMITS.pageText}자 이내로 나눠 주세요.`);
  for (const p of out) p.emoji = [...p.emoji].slice(0, LIMITS.emoji).join('');
  return out;
}

export function listStories(userId) {
  return db.prepare('SELECT * FROM stories WHERE user_id = ? ORDER BY updated_at DESC, id DESC').all(userId).map(s => toJson(s));
}

export function getStory(userId, id) {
  return toJson(row(userId, id), true);
}

export function createStory(userId, { title, idea, author, pages, by, request } = {}) {
  const t = text(title, LIMITS.title);
  if (!t) throw httpError(400, '제목을 써 주세요.');
  const i = text(idea, LIMITS.idea);
  const r = db.prepare('INSERT INTO stories (user_id, title, idea, author) VALUES (?, ?, ?, ?)').run(userId, t, i, text(author, 40));
  const id = Number(r.lastInsertRowid);
  if (pages) return saveStory(userId, id, { pages, by, request });
  toUser(userId, 'story-updated', { storyId: id });
  return getStory(userId, id);
}

/**
 * 내용 저장. pages 를 주면 새 버전으로 기록한다 (이전 내용으로 되돌릴 수 있게).
 * by: 누가 썼는지 (화면에 보임), request: 이 버전을 만든 수정 요청
 */
export function saveStory(userId, id, { title, idea, author, pages, by, request } = {}) {
  const s = row(userId, id);
  const sets = [];
  const vals = [];
  if (title !== undefined) { const t = text(title, LIMITS.title); if (!t) throw httpError(400, '제목을 비울 수 없어요.'); sets.push('title = ?'); vals.push(t); }
  if (idea !== undefined) { sets.push('idea = ?'); vals.push(text(idea, LIMITS.idea)); }
  if (author !== undefined) { sets.push('author = ?'); vals.push(text(author, 40)); }
  if (pages !== undefined) {
    const clean = cleanPages(pages);
    const version = s.version + 1;
    const newTitle = title !== undefined ? text(title, LIMITS.title) : s.title;
    db.prepare('INSERT INTO story_versions (story_id, version, title, pages, by, request) VALUES (?, ?, ?, ?, ?, ?)')
      .run(s.id, version, newTitle, JSON.stringify(clean), text(by, 60) || null, text(request, LIMITS.request) || null);
    sets.push('pages = ?', 'version = ?', 'last_by = ?', 'pending = NULL');
    vals.push(JSON.stringify(clean), version, text(by, 60) || null);
  }
  if (!sets.length) return getStory(userId, id);
  sets.push("updated_at = datetime('now')");
  db.prepare(`UPDATE stories SET ${sets.join(', ')} WHERE id = ?`).run(...vals, s.id);
  toUser(userId, 'story-updated', { storyId: s.id, by: text(by, 60) });
  return getStory(userId, id);
}

/** 커넥터 AI 에게 부탁했다고 표시 (화면에 "기다리는 중", get_story 에 요청이 보임). kind: generate | revise | null(취소) */
export function setPending(userId, id, { kind, request, ai } = {}) {
  const s = row(userId, id);
  const v = kind ? JSON.stringify({ kind, request: text(request, LIMITS.request), ai: text(ai, 30), at: new Date().toISOString() }) : null;
  db.prepare('UPDATE stories SET pending = ? WHERE id = ?').run(v, s.id);
  toUser(userId, 'story-updated', { storyId: s.id });
  return getStory(userId, id);
}

export function restoreVersion(userId, id, version) {
  const s = row(userId, id);
  const v = db.prepare('SELECT * FROM story_versions WHERE story_id = ? AND version = ?').get(s.id, Number(version));
  if (!v) throw httpError(404, `${version}번째 버전이 없어요.`);
  return saveStory(userId, id, { title: v.title, pages: JSON.parse(v.pages), by: `${v.version}번째 버전으로 되돌림` });
}

export function deleteStory(userId, id) {
  const s = row(userId, id);
  db.prepare('DELETE FROM stories WHERE id = ?').run(s.id);
  toUser(userId, 'story-updated', { storyId: s.id, deleted: true });
}

// ───────────────────────── EPUB 만들기 ─────────────────────────
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COLORS = [['#ffe6dc', '#ffb59c'], ['#e3f2ff', '#9ccaff'], ['#e8f7e4', '#a6dc98'], ['#fff3cf', '#ffd66b'], ['#f1e6ff', '#c9a6ff'], ['#ffe3ee', '#ffa6c6']];

function wrapTitle(t, n = 9) {
  const words = t.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (cur && (cur + ' ' + w).length > n) { lines.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 3);
}

function coverSvg(title, author, emoji) {
  const lines = wrapTitle(title);
  const y0 = 470 - (lines.length - 1) * 42;
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800" viewBox="0 0 800 800">
<rect width="800" height="800" rx="40" fill="#ff8c66"/><rect x="40" y="40" width="720" height="720" rx="32" fill="#fff7ef"/>
<text x="400" y="300" font-size="180" text-anchor="middle">${esc(emoji || '📖')}</text>
${lines.map((l, i) => `<text x="400" y="${y0 + i * 84}" font-size="68" font-weight="800" fill="#3d2c24" text-anchor="middle" font-family="sans-serif">${esc(l)}</text>`).join('\n')}
${author ? `<text x="400" y="690" font-size="34" fill="#8a7468" text-anchor="middle" font-family="sans-serif">${esc(author)}</text>` : ''}
</svg>`;
}

function pageSvg(emoji, i) {
  const [bg, ring] = COLORS[i % COLORS.length];
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
<rect width="800" height="600" rx="36" fill="${bg}"/><circle cx="400" cy="300" r="200" fill="${ring}" opacity=".45"/>
<text x="400" y="370" font-size="200" text-anchor="middle">${esc(emoji || '✨')}</text>
</svg>`;
}

const xhtml = (title, body) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="ko" xml:lang="ko">
<head><meta charset="utf-8"/><title>${esc(title)}</title></head>
<body>${body}</body></html>`;

/** 동화 내용으로 EPUB 3 파일(Buffer)을 만든다. 표지 + 쪽마다 (이모지 그림 + 글) */
export async function buildEpub({ title, author, pages }) {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  const items = [];
  const spine = [];
  zip.file('OEBPS/images/cover.svg', coverSvg(title, author, pages[0]?.emoji));
  items.push('<item id="cover-img" href="images/cover.svg" media-type="image/svg+xml" properties="cover-image"/>');
  zip.file('OEBPS/cover.xhtml', xhtml(title, `<section epub:type="cover"><img src="images/cover.svg" alt="${esc(title)}"/></section>`));
  items.push('<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>');
  spine.push('<itemref idref="cover"/>');
  pages.forEach((p, i) => {
    const n = String(i + 1).padStart(3, '0');
    zip.file(`OEBPS/images/p${n}.svg`, pageSvg(p.emoji, i));
    items.push(`<item id="img${n}" href="images/p${n}.svg" media-type="image/svg+xml"/>`);
    const paras = p.text.split('\n').map(l => l.trim()).filter(Boolean).map(l => `<p>${esc(l)}</p>`).join('');
    zip.file(`OEBPS/p${n}.xhtml`, xhtml(`${title} ${i + 1}`, `<div><img src="images/p${n}.svg" alt=""/></div>${paras}`));
    items.push(`<item id="p${n}" href="p${n}.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="p${n}"/>`);
  });
  zip.file('OEBPS/nav.xhtml', xhtml(title, `<nav epub:type="toc"><ol><li><a href="cover.xhtml">${esc(title)}</a></li></ol></nav>`));
  items.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
  const uid = `urn:uuid:${crypto.randomUUID()}`;
  zip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="ko">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">${uid}</dc:identifier><dc:title>${esc(title)}</dc:title>${author ? `<dc:creator>${esc(author)}</dc:creator>` : ''}<dc:language>ko</dc:language>
<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
</metadata>
<manifest>${items.join('')}</manifest>
<spine>${spine.join('')}</spine>
</package>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', mimeType: 'application/epub+zip' });
}

function removeBook(bookId) {
  db.prepare('DELETE FROM books WHERE id = ?').run(bookId);
  fs.rmSync(path.join(dirs.books, String(bookId)), { recursive: true, force: true });
  if (fs.existsSync(dirs.audio)) for (const u of fs.readdirSync(dirs.audio)) fs.rmSync(path.join(dirs.audio, u, String(bookId)), { recursive: true, force: true });
}

/**
 * 확정: EPUB 을 만들어 내 서재에 올린다. 이미 올린 동화면 그 책을 새 내용으로 바꾼다
 * (예전 책의 엄마 목소리 음성은 내용이 바뀌었으니 지운다).
 */
export async function publishStory(userId, id) {
  const s = row(userId, id);
  const pages = JSON.parse(s.pages);
  if (!pages.length) throw httpError(400, '아직 내용이 없어요. 먼저 AI 에게 동화를 만들어 달라고 해 주세요.');
  if (s.pending) throw httpError(409, 'AI 가 고치고 있는 중이에요. 끝난 뒤에 올려 주세요.');
  const old = s.book_id && db.prepare('SELECT id FROM books WHERE id = ? AND owner_id = ?').get(s.book_id, userId);
  if (old && db.prepare(`SELECT 1 FROM jobs WHERE book_id = ? AND status IN ('queued','running') LIMIT 1`).get(old.id)) {
    throw httpError(409, '이 책을 엄마 목소리로 준비하고 있어요. 끝난 뒤에 다시 올려 주세요.');
  }
  const epub = await buildEpub({ title: s.title, author: s.author, pages });
  const bookId = Number(db.prepare('INSERT INTO books (owner_id, title) VALUES (?, ?)').run(userId, '만드는 중…').lastInsertRowid);
  const outDir = path.join(dirs.books, String(bookId));
  try {
    const parsed = await importEpub(epub, outDir);
    db.prepare('UPDATE books SET title = ?, author = ?, cover = ?, page_count = ? WHERE id = ?')
      .run(parsed.title, parsed.author, parsed.coverFile, parsed.pages.length, bookId);
    const ins = db.prepare('INSERT INTO pages (book_id, idx, text, image) VALUES (?, ?, ?, ?)');
    parsed.pages.forEach((p, i) => ins.run(bookId, i, p.text, p.image));
  } catch (e) {
    removeBook(bookId);
    throw httpError(500, `ebook 을 만들지 못했어요: ${e.message}`);
  }
  if (old) removeBook(old.id);
  db.prepare("UPDATE stories SET book_id = ?, published_version = ?, updated_at = datetime('now') WHERE id = ?").run(bookId, s.version, s.id);
  toUser(userId, 'story-updated', { storyId: s.id, published: true, bookId });
  return { story: getStory(userId, id), bookId, replaced: !!old };
}
