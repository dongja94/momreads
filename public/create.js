// 동화 만들기 (AI 와 함께) + AI 연결 설정 화면
// AI 는 두 가지로 부른다: API 키(브라우저가 바로) / 커넥터(사용자의 Claude·ChatGPT·Gemini 가 MCP 로 읽고 씀 → 실시간 이벤트로 화면 갱신)
import { h, modal, copyText, openExternal } from './util.js';
import {
  aiConf, AIS, API_AIS, aiOptions, apiOptions, pickAi, pickApi, anyAiCanMake, sendToAi, connectorPrompt,
  writeStoryWithApi, syncConnectedAis,
} from './ai.js';

// ───────────────────────── 실시간 이벤트 ─────────────────────────
let es = null;
const handlers = new Set();
function live(fn) {
  if (!es) {
    es = new EventSource('/api/events');
    es.addEventListener('story-updated', (e) => { let d = {}; try { d = JSON.parse(e.data); } catch {} for (const f of handlers) f(d); });
  }
  handlers.add(fn);
  return () => handlers.delete(fn);
}
export function stopLive() { es?.close(); es = null; handlers.clear(); }

// 로그인 뒤 한 번: 커넥터가 연결된 AI 를 켠다
export async function syncAis(api, toast) {
  try {
    const [r, c] = await Promise.all([api('/api/ai/grants'), api('/api/me/connector')]);
    aiConf.forUser = c.accounts.length ? c.myId : '';
    const fresh = syncConnectedAis(r.connected);
    if (fresh.length) toast(`${fresh.map((k) => AIS[k].name).join(', ')} 커넥터가 연결되어 있어 동화 만들기에 쓸 수 있게 켰어요.`);
  } catch { /* 무시 */ }
}

// 빈 값(null·false)은 건너뛰고 화면을 바꾼다 (replaceChildren 은 null 을 글자로 넣는다)
const show = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
const firstEmoji = (e) => (e ? [...new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(e)][0]?.segment : '') || '📝';
const fmtDate = (s) => (s ? s.replace('T', ' ').slice(0, 16) : '');
const canUseAi = () => aiConf.hasKey || anyAiCanMake();

// AI 고르기 select: 키가 있는 API(바로) + 쓰기 되는 커넥터 AI(부탁). 키가 있으면 API 가 먼저
function aiSelect() {
  const sel = h('select', { class: 'ai-select' },
    apiOptions({ label: (a) => `⚡ ${a.name} API 로 바로 (내 키)` }),
    aiOptions({ make: true, selected: !aiConf.hasKey, label: (a) => `${a.icon} ${a.name} 에 부탁 (커넥터)` }));
  if (!sel.value && sel.options.length) sel.selectedIndex = 0;
  return sel;
}
function aiHint(sel) {
  const v = sel.value || '';
  if (v.startsWith('api:')) return `${API_AIS[v.slice(4)].name} API 로 이 화면에서 바로 써요. 한 번에 ${API_AIS[v.slice(4)].cost[aiConf.modelOf(v.slice(4))] || ''} 정도 API 요금이 나와요.`;
  if (v.startsWith('ai:')) return `${AIS[v.slice(3)].name} 가 열리면 보내기를 눌러 주세요. ${AIS[v.slice(3)].name} 에 "엄마가 읽어줄게" 커넥터가 연결되어 있어야 해요. 다 쓰면 이 화면에 바로 나타나요.`;
  return '';
}
const noAiCard = () => h('div', { class: 'card', style: 'background:var(--warn-soft);box-shadow:none' },
  '🤖 동화를 쓸 AI 가 아직 없어요. ', h('a', { href: '#/ai', text: 'AI 연결' }), ' 에서 Claude·ChatGPT·Gemini 커넥터를 연결하거나 API 키를 넣어 주세요.');

// API 로 쓰고 있는 동화: id → 글 (화면을 옮겨도 진행 표시가 이어지게)
const busyMap = new Map();
function setBusy(id, text) {
  if (text) busyMap.set(id, text); else busyMap.delete(id);
  window.dispatchEvent(new CustomEvent('story-busy', { detail: { id } }));
}

/** 고른 AI 로 만들기/고치기. API 면 바로 써서 저장, 커넥터면 "기다리는 중" 표시 후 AI 로 넘긴다 */
async function runAi({ api, toast, story, who, request = '' }) {
  const p = pickApi(who);
  if (p) {
    setBusy(story.id, `⚡ ${API_AIS[p].name} 가 동화를 ${request ? '고치고' : '쓰고'} 있어요…`);
    try {
      const r = await writeStoryWithApi({ p, story, request });
      await api(`/api/stories/${story.id}`, { method: 'PUT', body: { title: r.title, pages: r.pages, by: r.by, request } });
      toast(request ? '고친 내용을 저장했어요!' : '동화를 만들었어요!');
    } catch (e) { toast(e.message, true); }
    finally { setBusy(story.id, null); }
    return;
  }
  if (pickAi(who)) {
    const kind = request || story.pages.length ? 'revise' : 'generate';
    await api(`/api/stories/${story.id}/pending`, { method: 'POST', body: { kind, request, ai: aiConf.ai.name } });
    const msg = sendToAi(kind === 'revise' ? connectorPrompt.revise(story, request || '더 재미있고 읽기 좋게 다듬어 줘') : connectorPrompt.generate(story));
    if (msg) toast(msg);
    return;
  }
  toast('AI 를 골라 주세요.', true);
}

// ───────────────────────── 동화 목록 / 새로 만들기 ─────────────────────────
export async function viewStories(ctx) {
  const { $app, api, toast, me } = ctx;
  const { stories } = await api('/api/stories');
  const who = aiSelect();
  const hint = h('p', { class: 'hint', text: aiHint(who) });
  who.onchange = () => { hint.textContent = aiHint(who); };
  const title = h('input', { type: 'text', maxlength: 60, placeholder: '예: 달님을 만나러 간 토끼 토리' });
  const idea = h('textarea', { rows: 5, maxlength: 3000, placeholder: '간단한 이야기를 써 주세요.\n예: 잠이 안 오는 토끼 토리가 달님을 만나러 언덕에 올라가요. 가는 길에 부엉이와 반딧불이를 만나 친구가 되고, 달님이 들려준 자장가를 듣고 포근하게 잠들어요.' });
  const author = h('input', { type: 'text', maxlength: 40, value: me?.childName ? `엄마와 ${me.childName}` : '엄마', placeholder: '지은이' });
  const go = h('button', { text: '✨ AI 에게 동화 만들어 달라고 하기', disabled: !canUseAi() });
  go.onclick = async () => {
    if (!title.value.trim()) { toast('제목을 써 주세요.', true); title.focus(); return; }
    if (!idea.value.trim()) { toast('간단한 이야기를 써 주세요.', true); idea.focus(); return; }
    go.disabled = true;
    try {
      const { story } = await api('/api/stories', { method: 'POST', body: { title: title.value, idea: idea.value, author: author.value } });
      const value = who.value;
      location.hash = `#/create/${story.id}`;
      // 편집 화면으로 간 뒤 시작 (진행 표시는 그 화면이 이벤트로 받는다)
      runAi({ api, toast, story, who: value });
    } catch (e) { toast(e.message, true); go.disabled = false; }
  };

  show($app, 
    h('h1', { text: '✨ AI 와 함께 동화 만들기' }),
    h('p', { class: 'sub', text: '제목과 간단한 이야기를 쓰면 AI 가 그림책 동화로 만들어 줘요. 마음에 안 드는 곳은 고쳐 달라고 하고, 다 되면 ebook 으로 만들어 서재에 올려요.' }),
    canUseAi() ? null : noAiCard(),
    h('div', { class: 'card' },
      h('h2', { text: '새 동화' }),
      h('label', { class: 'field' }, '제목', title),
      h('label', { class: 'field' }, '간단한 이야기', idea),
      h('label', { class: 'field' }, '지은이', author),
      h('label', { class: 'field' }, '쓸 AI', who),
      hint,
      h('div', { class: 'row' }, go, h('a', { class: 'btn btn-plain', href: '#/ai', text: '🤖 AI 연결 설정' }))),
    h('h2', { text: `만든 동화 (${stories.length})`, style: 'margin-top:28px' }),
    stories.length
      ? h('div', { class: 'story-list' }, stories.map((s) => h('a', { class: 'card story-item', href: `#/create/${s.id}` },
        h('div', { class: 'story-emoji', text: firstEmoji(s.pages[0]?.emoji) }),
        h('div', { class: 'txt' },
          h('strong', { text: s.title }),
          h('div', { class: 'hint' },
            s.pages.length ? `${s.pages.length}쪽 · ` : '내용 없음 · ',
            s.pending ? h('span', { class: 'badge warn', text: '⏳ AI 가 쓰는 중' }) : s.bookId ? h('span', { class: 'badge ok', text: s.publishedVersion === s.version ? '서재에 있음' : '서재에 있음 · 고친 내용 있음' }) : h('span', { class: 'badge idle', text: '초안' }),
            ` · ${fmtDate(s.updatedAt)}`)))))
      : h('div', { class: 'card empty' }, h('div', { class: 'emoji', text: '📝' }), h('p', { text: '아직 만든 동화가 없어요.' })),
  );
  ctx.onCleanup(live(() => { if (location.hash === '#/create') viewStories(ctx); }));
}

// ───────────────────────── 동화 편집 ─────────────────────────
export async function viewStory(ctx, id) {
  const { $app, api, toast } = ctx;
  let story = (await api(`/api/stories/${id}`)).story;
  let dirty = false;
  const who = aiSelect();
  const onBusy = (e) => { if (e.detail.id === story.id) draw(); };
  window.addEventListener('story-busy', onBusy);
  ctx.onCleanup(() => window.removeEventListener('story-busy', onBusy));
  ctx.onCleanup(live(async (d) => {
    if (d.storyId !== story.id) return;
    if (d.deleted) { location.hash = '#/create'; return; }
    const before = story.version;
    story = (await api(`/api/stories/${id}`)).story;
    if (story.version !== before && !busyMap.has(story.id)) toast(`${story.lastBy || 'AI'} 가 새 내용을 보냈어요!`);
    if (dirty && story.version !== before) dirty = false;
    draw();
  }));

  function draw() {
    const busy = busyMap.get(story.id) || null;
    const hint = h('p', { class: 'hint', text: aiHint(who) });
    who.onchange = () => { hint.textContent = aiHint(who); };
    const titleIn = h('input', { type: 'text', maxlength: 60, value: story.title });
    const ideaIn = h('textarea', { rows: 4, maxlength: 3000, value: story.idea });
    const authorIn = h('input', { type: 'text', maxlength: 40, value: story.author });
    const saveInfo = h('button', { class: 'btn-plain btn-sm', text: '제목·이야기 저장' });
    saveInfo.onclick = async () => {
      try { story = (await api(`/api/stories/${story.id}`, { method: 'PUT', body: { title: titleIn.value, idea: ideaIn.value, author: authorIn.value } })).story; toast('저장했어요.'); draw(); }
      catch (e) { toast(e.message, true); }
    };

    // 쪽들: 직접 고칠 수 있다
    const edits = story.pages.map((p) => ({ ...p }));
    const saveEdits = h('button', { text: '✍️ 직접 고친 내용 저장', hidden: true });
    const markDirty = () => { dirty = true; saveEdits.hidden = false; };
    saveEdits.onclick = async () => {
      try { story = (await api(`/api/stories/${story.id}`, { method: 'PUT', body: { pages: edits } })).story; dirty = false; toast('고친 내용을 저장했어요.'); draw(); }
      catch (e) { toast(e.message, true); }
    };
    const pages = h('div', { class: 'story-pages' }, edits.map((p, i) => {
      const emo = h('input', { type: 'text', class: 'page-emoji', value: p.emoji, maxlength: 16, title: '그림 대신 보여 줄 이모지', oninput: (e) => { p.emoji = e.target.value; markDirty(); } });
      const ta = h('textarea', { rows: 3, maxlength: 250, value: p.text, oninput: (e) => { p.text = e.target.value; markDirty(); count.textContent = `${e.target.value.length}/250`; } });
      const count = h('span', { class: 'hint', text: `${p.text.length}/250` });
      return h('div', { class: 'story-page' }, h('div', { class: 'page-no', text: `${i + 1}쪽` }), emo, h('div', { class: 'page-body' }, ta, count));
    }));

    const request = h('textarea', { rows: 3, maxlength: 2000, placeholder: '예: 부엉이가 나오는 장면을 한 쪽 더 늘려 주세요. / 마지막에 토리가 엄마에게 안기는 장면으로 끝내 주세요. / 더 짧고 쉬운 말로 바꿔 주세요.' });
    const reviseBtn = h('button', { text: '🔁 AI 에게 고쳐 달라고 하기', disabled: !!busy || !!story.pending || !canUseAi() });
    reviseBtn.onclick = async () => {
      if (!request.value.trim()) { toast('고치고 싶은 점을 써 주세요.', true); request.focus(); return; }
      if (dirty && !confirm('직접 고친 내용을 아직 저장하지 않았어요. 저장하지 않고 AI 에게 고쳐 달라고 할까요?')) return;
      await runAi({ api, toast, story, who: who.value, request: request.value.trim() });
    };
    const genBtn = h('button', { text: '✨ AI 에게 동화 만들어 달라고 하기', disabled: !!busy || !!story.pending || !canUseAi() });
    genBtn.onclick = () => runAi({ api, toast, story, who: who.value });

    const publishBtn = h('button', { text: story.bookId ? '📚 고친 내용으로 서재의 책 바꾸기' : '📚 이 내용으로 확정하고 서재에 올리기', disabled: !story.pages.length || !!busy || !!story.pending || (story.bookId && story.publishedVersion === story.version) });
    publishBtn.onclick = async () => {
      if (dirty) { toast('직접 고친 내용을 먼저 저장해 주세요.', true); return; }
      const msg = story.bookId
        ? '서재에 있는 책을 지금 내용으로 바꿀까요?\n이 책으로 만들어 둔 엄마 목소리 음성은 지워지고, 다시 준비해야 해요.'
        : `「${story.title}」 ${story.pages.length}쪽을 ebook 으로 만들어 서재에 올릴까요?`;
      if (!confirm(msg)) return;
      publishBtn.disabled = true;
      try {
        const r = await api(`/api/stories/${story.id}/publish`, { method: 'POST' });
        story = r.story;
        toast(r.replaced ? '서재의 책을 새 내용으로 바꿨어요!' : '서재에 올렸어요!');
        draw();
      } catch (e) { toast(e.message, true); publishBtn.disabled = false; }
    };

    const waiting = story.pending ? h('div', { class: 'card waiting' },
      h('strong', { text: `⏳ ${story.pending.ai || 'AI'} 가 ${story.pending.kind === 'revise' ? '고치고' : '쓰고'} 있어요` }),
      h('p', { class: 'hint', text: `${story.pending.ai || 'AI'} 창에서 보내기를 눌렀는지 확인해 주세요. 다 쓰면 이 화면에 바로 나타나요.` }),
      story.pending.request ? h('p', { class: 'hint', text: `요청: ${story.pending.request}` }) : null,
      h('div', { class: 'row' },
        h('button', { class: 'btn-plain btn-sm', text: '요청 글 다시 보내기', onclick: () => { pickAi(who.value); const m = sendToAi(story.pending.kind === 'revise' ? connectorPrompt.revise(story, story.pending.request || '') : connectorPrompt.generate(story)); if (m) toast(m); } }),
        h('button', { class: 'btn-plain btn-sm', text: '기다리기 그만', onclick: async () => { story = (await api(`/api/stories/${story.id}/pending`, { method: 'POST', body: {} })).story; draw(); } }))) : null;
    const busyCard = busy ? h('div', { class: 'card waiting' }, h('strong', { text: busy }), h('p', { class: 'hint', text: '30초~1분쯤 걸려요. 이 화면을 떠나지 말아 주세요.' })) : null;

    const versions = story.versions?.length > 1 ? h('details', { class: 'card' },
      h('summary', { text: `📜 이전 버전 (${story.versions.length})` }),
      h('div', { class: 'versions' }, story.versions.map((v) => h('div', { class: 'row version' },
        h('div', { class: 'txt', style: 'flex:1' },
          h('strong', { text: `${v.version}번째 ${v.version === story.version ? '(지금)' : ''}` }), ' ',
          h('span', { class: 'hint', text: `${v.by || ''} · ${fmtDate(v.createdAt)}` }),
          v.request ? h('div', { class: 'hint', text: `요청: ${v.request}` }) : null),
        v.version === story.version ? null : h('button', { class: 'btn-plain btn-sm', text: '이 버전으로 되돌리기', onclick: async () => {
          if (!confirm(`${v.version}번째 버전으로 되돌릴까요? (지금 내용도 버전으로 남아요)`)) return;
          try { story = (await api(`/api/stories/${story.id}/restore`, { method: 'POST', body: { version: v.version } })).story; toast('되돌렸어요.'); draw(); }
          catch (e) { toast(e.message, true); }
        } }))))) : null;

    show($app, 
      h('div', { class: 'row', style: 'margin-bottom:8px' }, h('a', { class: 'btn btn-plain btn-sm', href: '#/create', text: '← 동화 목록' }), h('div', { class: 'spacer' }),
        h('span', { class: 'hint', text: `#${story.id} · ${story.version ? `${story.version}번째 버전${story.lastBy ? ` · ${story.lastBy}` : ''}` : '아직 내용 없음'}` })),
      h('h1', { text: `${story.pages[0]?.emoji || '📝'} ${story.title}` }),
      canUseAi() ? null : noAiCard(),
      story.bookId ? h('div', { class: 'card', style: 'background:var(--ok-soft);box-shadow:none' },
        `📚 서재에 올렸어요${story.publishedVersion !== story.version ? ' (그 뒤로 고친 내용이 있어요 — 아래 버튼으로 책을 바꿀 수 있어요)' : ''}. `,
        h('a', { href: `#/read/${story.bookId}`, text: '책 열기' })) : null,
      waiting, busyCard,
      h('details', { class: 'card', open: !story.pages.length },
        h('summary', { text: '제목과 간단한 이야기' }),
        h('label', { class: 'field' }, '제목', titleIn),
        h('label', { class: 'field' }, '간단한 이야기', ideaIn),
        h('label', { class: 'field' }, '지은이', authorIn),
        saveInfo),
      h('div', { class: 'card' },
        h('label', { class: 'field' }, '쓸 AI', who), hint,
        story.pages.length ? null : genBtn),
      story.pages.length ? h('div', { class: 'card' },
        h('div', { class: 'row' }, h('h2', { text: `내용 (${story.pages.length}쪽)`, style: 'margin:0' }), h('div', { class: 'spacer' }), saveEdits),
        h('p', { class: 'hint', text: '글과 이모지를 직접 고칠 수도 있어요.' }),
        pages) : null,
      story.pages.length ? h('div', { class: 'card' },
        h('h2', { text: '고치고 싶은 점' }),
        request,
        h('div', { class: 'row', style: 'margin-top:10px' }, reviseBtn)) : null,
      story.pages.length ? h('div', { class: 'card' },
        h('h2', { text: '확정하기' }),
        h('p', { class: 'hint', text: '내용이 마음에 들면 ebook(EPUB)으로 만들어 내 서재에 올려요. 표지와 쪽마다 이모지 그림이 들어가요. 올린 책은 나만 볼 수 있어요.' }),
        publishBtn) : null,
      versions,
      h('div', { class: 'row', style: 'margin-top:20px' }, h('div', { class: 'spacer' }),
        h('button', { class: 'btn-danger btn-sm', text: '이 동화 지우기', onclick: async () => {
          if (!confirm(`「${story.title}」 초안을 지울까요?${story.bookId ? '\n(서재에 올린 책은 그대로 남아요)' : ''}`)) return;
          await api(`/api/stories/${story.id}`, { method: 'DELETE' });
          location.hash = '#/create';
        } })),
    );
  }
  draw();
}

// ───────────────────────── AI 연결 설정 ─────────────────────────
export async function viewAiSettings(ctx) {
  const { $app, api, toast } = ctx;
  const [r, c] = await Promise.all([api('/api/ai/grants'), api('/api/me/connector')]);
  aiConf.forUser = c.accounts.length ? c.myId : '';
  syncConnectedAis(r.connected);
  const mcpUrl = r.mcpUrl;

  // 👪 AI 커넥터 계정 (대리): 가족의 AI 를 빌려 쓴다. 그 사람 계정에 연결된 AI 가 내 동화를 만들어 내 화면에 넣어 준다
  const connIn = h('input', { type: 'text', value: c.accounts.map((u) => u.username).join(', '), placeholder: '예: 아빠아이디, 할머니아이디 (쉼표로 여러 개, 비우면 내 계정만)', autocomplete: 'off' });
  const saveConn = async (v) => {
    try {
      const x = await api('/api/me/connector', { method: 'PUT', body: { usernames: v } });
      aiConf.forUser = x.accounts.length ? x.myId : '';
      toast(x.accounts.length ? `${x.accounts.map((u) => u.name || u.username).join(', ')} 님의 AI 를 함께 쓸게요.` : '내 계정의 AI 만 써요.');
      viewAiSettings(ctx);
    } catch (e) { toast(e.message); }
  };
  const connPanel = h('div', { class: 'card' },
    h('h2', { text: '👪 AI 커넥터 계정 (가족 AI 함께 쓰기)' }),
    h('p', { text: '내 AI 가 없거나 가족의 Claude·ChatGPT·Gemini 를 빌려 쓰고 싶으면, 그 AI 에 커넥터를 연결한 사람의 아이디를 적으세요. 그 사람 AI 가 만든 동화가 내 "동화 만들기" 에 바로 들어와요.' }),
    h('p', { class: 'hint' }, '내 아이디: ', h('strong', { text: c.myId }), ' ',
      h('button', { class: 'btn-plain btn-sm', text: '📋 복사', onclick: async () => { await copyText(c.myId); toast('내 아이디를 복사했어요.'); } })),
    h('label', { class: 'field' }, 'AI 커넥터 계정 아이디', connIn),
    h('div', { class: 'row' },
      h('button', { class: 'btn-sm', text: '저장', onclick: () => saveConn(connIn.value) }),
      c.accounts.length ? h('button', { class: 'btn-plain btn-sm', text: '비우기', onclick: () => saveConn('') }) : null),
    h('p', { class: 'hint', text: c.accounts.length
      ? `AI 를 고르면 부탁 글 끝에 "[엄마가 읽어줄게 ID: ${c.myId}]" 가 붙어요. 그러면 ${c.accounts.map((u) => u.name || u.username).join(', ')} 님 계정으로 연결된 AI 가 내 동화로 처리해요. 그 AI 앱(그 사람의 Claude 등)에서 부탁 글을 붙여 넣으면 돼요.`
      : '비워 두면 내 계정으로 연결한 AI 만 써요. 적은 사람은 내 동화를 AI 로 읽고 고칠 수 있게 되니 믿는 가족만 적으세요.' }),
    c.managed.length ? h('div', {},
      h('h3', { text: '내 AI 를 함께 쓰는 사람' }),
      h('p', { class: 'hint', text: '이 사람들이 나를 AI 커넥터 계정으로 적었어요. 내 AI 에 그 사람 부탁 글을 붙여 넣으면 그 사람 동화로 저장돼요.' }),
      c.managed.map((u) => h('div', { class: 'row version' },
        h('div', { style: 'flex:1' }, h('strong', { text: u.name || u.username }), ' ', h('span', { class: 'hint', text: u.username })),
        h('button', { class: 'btn-plain btn-sm', text: '빼기', onclick: async () => {
          if (!confirm(`${u.name || u.username} 님이 더 이상 내 AI 를 쓰지 못하게 할까요?`)) return;
          await api(`/api/me/connector/managed/${u.id}`, { method: 'DELETE' });
          viewAiSettings(ctx);
        } })))) : null);

  const conn = Object.entries(AIS).map(([k, ai]) => {
    const on = h('input', { type: 'checkbox', checked: aiConf.enabled.includes(k) });
    on.onchange = () => { aiConf.enabled = on.checked ? [...aiConf.enabled, k] : aiConf.enabled.filter((x) => x !== k); };
    const connected = r.connected.includes(k);
    return h('details', { class: 'api-block' },
      h('summary', {}, h('span', { text: `${ai.icon} ${ai.name}` }), ' ',
        h('span', { class: `badge ${connected ? 'ok' : 'idle'}`, text: connected ? '연결됨' : '연결 안 됨' })),
      h('label', { class: 'switch' }, on, ' 동화 만들기에서 이 AI 쓰기'),
      h('p', { text: ai.summary }),
      h('ol', { class: 'guide-list' }, ai.steps.map((s) => h('li', { text: s }))),
      ai.limits?.length ? h('ul', { class: 'guide-list hint' }, ai.limits.map((s) => h('li', { text: s }))) : null,
      h('div', { class: 'row' },
        h('button', { class: 'btn-plain btn-sm', text: '📋 커넥터 주소 복사', onclick: async () => { await copyText(mcpUrl); toast('커넥터 주소를 복사했어요.'); } }),
        h('button', { class: 'btn-ghost btn-sm', text: `${ai.name} 설정 열기`, onclick: () => openExternal(ai.setupUrl) })));
  });

  const grants = r.grants.length
    ? h('div', {}, r.grants.map((g) => h('div', { class: 'row version' },
      h('div', { style: 'flex:1' }, h('strong', { text: g.name }), ' ', h('span', { class: 'hint', text: `연결 ${new Date(g.createdAt).toLocaleString()}${g.lastUsed ? ` · 마지막 사용 ${new Date(g.lastUsed).toLocaleString()}` : ''}` })),
      h('button', { class: 'btn-danger btn-sm', text: '연결 끊기', onclick: async () => {
        if (!confirm(`${g.name} 연결을 끊을까요? 그 AI 는 더 이상 동화를 읽거나 쓸 수 없어요.`)) return;
        await api(`/api/ai/grants/${g.id}`, { method: 'DELETE' });
        viewAiSettings(ctx);
      } }))))
    : h('p', { class: 'hint', text: '아직 연결된 AI 가 없어요.' });

  const apiBlocks = Object.entries(API_AIS).map(([p, a]) => {
    const key = h('input', { type: 'password', placeholder: aiConf.keyOf(p) ? '••••••••  (저장됨 — 바꾸려면 새 키 입력)' : a.keyHint, autocomplete: 'off' });
    const model = h('select', {}, a.models.map(([id, label, price]) => h('option', { value: id, text: `${label} (${price})`, selected: id === aiConf.modelOf(p) })));
    const cost = h('p', { class: 'hint' });
    const drawCost = () => { cost.textContent = `동화 한 번 만들기·고치기에 ${a.cost[model.value] || '?'} 정도 (가격: 토큰 100만 개당 입력/출력)`; };
    model.onchange = () => { aiConf.setModel(p, model.value); drawCost(); };
    drawCost();
    return h('details', { class: 'api-block' },
      h('summary', {}, h('span', { text: `${a.icon} ${a.name} API` }), ' ', aiConf.keyOf(p) ? h('span', { class: 'badge ok', text: '키 있음' }) : null),
      h('label', { class: 'field' }, 'API 키', key),
      h('label', { class: 'field' }, '모델', model),
      cost,
      h('div', { class: 'row' },
        h('button', { class: 'btn-sm', text: '저장', onclick: () => { if (key.value.trim()) aiConf.setKey(p, key.value); aiConf.setModel(p, model.value); toast('이 기기에 저장했어요.'); viewAiSettings(ctx); } }),
        aiConf.keyOf(p) ? h('button', { class: 'btn-plain btn-sm', text: '키 지우기', onclick: () => { aiConf.setKey(p, ''); toast('키를 지웠어요.'); viewAiSettings(ctx); } }) : null,
        h('button', { class: 'btn-ghost btn-sm', text: '키 받기', onclick: () => openExternal(a.keyUrl) })),
      h('p', { class: 'hint', text: `키는 이 기기(브라우저)에만 저장되고 서버로 보내지 않아요. 사용한 만큼 ${a.vendor} 에 요금이 나와요.` }));
  });

  show($app, 
    h('h1', { text: '🤖 AI 연결' }),
    h('p', { class: 'sub', text: '동화 만들기에 쓸 AI 를 연결해요. 두 가지 방법 중 편한 것을 쓰세요 (둘 다 해도 돼요).' }),
    h('div', { class: 'card' },
      h('h2', { text: '① 내 AI 앱에 커넥터 연결 (API 요금 없음)' }),
      h('p', { text: '쓰고 있는 Claude·ChatGPT·Gemini 에 "엄마가 읽어줄게" 를 커넥터로 한 번 연결해 두면, 동화 만들기에서 AI 를 고를 때 그 AI 가 열리고 동화를 직접 써서 이 앱에 넣어 줘요. 내 AI 구독으로 쓰므로 따로 요금이 없어요.' }),
      h('div', { class: 'row mcp-url' }, h('code', { text: mcpUrl }), h('button', { class: 'btn-plain btn-sm', text: '📋 복사', onclick: async () => { await copyText(mcpUrl); toast('커넥터 주소를 복사했어요.'); } })),
      h('p', { class: 'hint', text: '연결할 때 Begent 계정으로 로그인하고 "허용" 을 누르면 돼요. AI 는 내 동화만 읽고 쓸 수 있고, 책·녹음·GPU 설정은 건드릴 수 없어요.' }),
      conn,
      h('h3', { text: '연결된 AI' }),
      grants),
    connPanel,
    h('div', { class: 'card' },
      h('h2', { text: '② API 키로 바로 쓰기 (선택)' }),
      h('p', { text: 'API 키가 있으면 다른 앱을 열지 않고 이 화면에서 바로 동화를 만들 수 있어요.' }),
      apiBlocks),
  );
}
