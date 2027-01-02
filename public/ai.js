// AI 연동 계층 (app-ai-integration 스킬 템플릿 — 풀고 운영 검증 — 을 엄마가 읽어줄게에 맞춘 것)
//  (1) 커넥터 방식 — 사용자의 AI(Claude·ChatGPT·Gemini) 앱/웹으로 짧은 요청을 넘기면 AI 가 우리 MCP 커넥터로 동화를 읽고 써 준다 (API 요금 없음)
//  (2) API 키 방식 — 설정에 넣은 Claude·GPT·Gemini API 키로 브라우저가 직접 부른다 (키는 이 기기에만, 서버로 보내지 않음)
// 화면에서는 한 select 에 apiOptions()(value "api:<p>") + aiOptions()(value "ai:<k>") 를 같이 넣고,
// pickApi(value) 가 값을 주면 *WithApi({ p }) 를, pickAi(value) 가 true 면 sendToAi(connectorPrompt.x(...)) 를 부른다.
import { native, copyText, openExternal, h, modal } from './util.js';

const NS = 'momreads';            // localStorage 접두어
const APP = '엄마가 읽어줄게';     // 요청 글·안내에 쓰는 앱 이름
const PROVIDER = `${NS}.ai`;        // 마지막으로 고른 커넥터 AI
const ENABLED = `${NS}.ais`;        // 쓰는 커넥터 AI 들
const SEEN = `${NS}.aisSeen`;       // 연결을 보고 자동으로 켠 적 있는 AI
const LAST_API = `${NS}.apiAi`;     // 마지막으로 고른 API
const FOR = `${NS}.connectorFor`;   // 다른 사람 AI(커넥터 계정)를 빌려 쓸 때 요청 글에 붙일 내 아이디
const keyName = (p) => `${NS}.apiKey.${p}`;
const modelName = (p) => `${NS}.model.${p}`;

// ---------- API 키 방식에서 쓸 AI ----------
// 가격: 토큰 100만 개당 입력/출력 (각 회사 가격표, 2027년 1월 — 풀고와 같은 표). cost 는 동화 한 편(만들기·고치기 1번)의 대략 비용
export const API_AIS = {
  claude: {
    name: 'Claude', icon: '🟠', keyHint: 'sk-ant-...', keyUrl: 'https://platform.claude.com/settings/keys', vendor: 'Anthropic',
    models: [
      ['claude-sonnet-5-6', 'Claude Sonnet 5.6 — 추천, 빠르고 똑똑함', '$2 / $10'],
      ['claude-haiku-5-5', 'Claude Haiku 5.5 — 가장 저렴', '$0.10 / $0.50'],
      ['claude-opus-5-6', 'Claude Opus 5.6 — 가장 똑똑함, 비쌈', '$4 / $20'],
    ],
    cost: { 'claude-sonnet-5-6': '약 40~60원', 'claude-haiku-5-5': '약 2~4원', 'claude-opus-5-6': '약 80~120원' },
  },
  chatgpt: {
    name: 'GPT', icon: '🟢', keyHint: 'sk-...', keyUrl: 'https://platform.openai.com/api-keys', vendor: 'OpenAI',
    models: [
      ['gpt-6.2-sol', 'GPT-6.2 Sol — 추천, 빠르고 똑똑함', '$2 / $10'],
      ['gpt-6-luna', 'GPT-6 Luna — 가장 저렴', '$0.10 / $0.50'],
      ['gpt-6.3-astra', 'GPT-6.3 Astra — 가장 똑똑함, 비쌈', '$8 / $40'],
    ],
    cost: { 'gpt-6.2-sol': '약 40~60원', 'gpt-6-luna': '약 2~4원', 'gpt-6.3-astra': '약 160~240원' },
  },
  gemini: {
    name: 'Gemini', icon: '🔵', keyHint: 'AIza...', keyUrl: 'https://aistudio.google.com/apikey', vendor: 'Google',
    models: [
      ['gemini-helium', 'Gemini Helium — 추천, 빠르고 똑똑함', '$1.50 / $7.50'],
      ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite — 가장 저렴', '$0.30 / $2.50'],
      ['gemini-4-carbon', 'Gemini 4 Carbon — 가장 똑똑함, 비쌈', '$4 / $20'],
    ],
    cost: { 'gemini-helium': '약 30~45원', 'gemini-3.5-flash-lite': '약 10~15원', 'gemini-4-carbon': '약 80~120원' },
  },
};

// ---------- 커넥터 방식에서 쓸 AI ----------
// caps: connector — MCP 로 데이터를 읽을 수 있음 / write — 쓰기 도구를 쓸 수 있음 / prefill — 주소로 질문을 채워 열 수 있음
// verified: 실제로 확인했는지 (확인 전이면 설정 화면에 "아직 확인하지 않았습니다" 를 보여 준다)
export const AIS = {
  claude: {
    name: 'Claude', icon: '🟠', pkg: 'com.anthropic.claude',
    open: (t) => `https://claude.ai/new${t && t.length <= 6000 ? `?q=${encodeURIComponent(t)}` : ''}`,
    caps: { connector: true, write: true, prefill: true }, verified: true,
    summary: `${APP} 커넥터로 데이터를 직접 보고, 결과를 이 앱으로 보내 줍니다.`,
    limits: ['무료 요금제도 커스텀 커넥터를 1개까지 쓸 수 있습니다.'],
    steps: ['PC 브라우저에서 claude.ai → 맞춤 설정 → 커넥터 를 엽니다.', `"커스텀 커넥터 추가" 에서 이름은 ${APP}, 주소는 아래 주소를 넣습니다.`, '연결을 누르고 로그인·허용하면 끝! 휴대폰·태블릿 Claude 앱에서도 바로 쓸 수 있습니다.'],
    setupUrl: 'https://claude.ai/customize/connectors',
  },
  chatgpt: {
    name: 'ChatGPT', icon: '🟢', pkg: 'com.openai.chatgpt',
    open: (t) => `https://chatgpt.com/${t && t.length <= 6000 ? `?q=${encodeURIComponent(t)}` : ''}`,
    caps: { connector: true, write: true, prefill: true }, verified: true,
    summary: `ChatGPT 에 ${APP} 를 MCP 서버(앱)로 연결하면 데이터를 읽고 결과를 보내 줄 수 있습니다.`,
    limits: ['쓰기 도구는 요금제에 따라 막힐 수 있습니다 (Business·Enterprise·Edu 에서만 된다는 보고).', '연결은 PC 웹(chatgpt.com)에서 합니다.'],
    steps: ['PC 브라우저에서 chatgpt.com → 설정 → 앱(커넥터) 을 엽니다. 없으면 "고급 → 개발자 모드" 를 켭니다.', `"사용자 지정 MCP 서버/앱 만들기" 에서 이름은 ${APP}, 주소는 아래 주소, 인증은 OAuth.`, '로그인 화면이 나오면 로그인하고 허용합니다.'],
    setupUrl: 'https://chatgpt.com/#settings',
  },
  gemini: {
    name: 'Gemini', icon: '🔵', pkg: 'com.google.android.apps.bard',
    open: () => 'https://gemini.google.com/app',
    caps: { connector: true, write: true, prefill: false }, verified: true,
    summary: `Gemini 에 ${APP} 를 커스텀 앱(MCP)으로 연결하면 데이터를 읽고 결과를 보내 줄 수 있습니다.`,
    limits: ['주소로 질문을 채워 열 수 없어서, 질문을 복사해 두고 Gemini 를 엽니다. 입력창에 붙여넣기 하면 질문이 들어갑니다.'],
    steps: ['PC 브라우저에서 gemini.google.com → 설정 → 연결된 앱 을 엽니다.', '"커스텀 앱 추가" 에 아래 주소를 넣습니다.', '로그인 화면이 나오면 로그인하고 허용합니다.'],
    setupUrl: 'https://gemini.google.com/app',
  },
};

export const aiConf = {
  // 커넥터 계정(대리)
  get forUser() { return localStorage.getItem(FOR) || ''; },
  set forUser(v) { if (v) localStorage.setItem(FOR, v); else localStorage.removeItem(FOR); },
  // API 키 방식
  keyOf(p) { return localStorage.getItem(keyName(p)) || ''; },
  setKey(p, v) { if (v && v.trim()) localStorage.setItem(keyName(p), v.trim()); else localStorage.removeItem(keyName(p)); },
  modelOf(p) { const m = localStorage.getItem(modelName(p)); const ms = API_AIS[p].models; return ms.some(([id]) => id === m) ? m : ms[0][0]; },
  setModel(p, v) { localStorage.setItem(modelName(p), v); },
  get apiList() { return Object.keys(API_AIS).filter((p) => this.keyOf(p)); },
  get hasKey() { return this.apiList.length > 0; },
  get api() { const l = this.apiList; const p = localStorage.getItem(LAST_API); return l.includes(p) ? p : l[0] || 'claude'; },
  set api(p) { localStorage.setItem(LAST_API, p); },
  // 커넥터 방식
  get provider() { const p = localStorage.getItem(PROVIDER); return AIS[p] ? p : 'claude'; },
  set provider(v) { localStorage.setItem(PROVIDER, v); if (!this.enabled.includes(v)) this.enabled = [...this.enabled, v]; },
  get enabled() {
    let v = [];
    try { v = JSON.parse(localStorage.getItem(ENABLED) || '[]'); } catch {}
    v = Array.isArray(v) ? v.filter((k) => AIS[k]) : [];
    return v.length ? v : [this.provider];
  },
  set enabled(list) {
    const v = Object.keys(AIS).filter((k) => list.includes(k));
    localStorage.setItem(ENABLED, JSON.stringify(v));
    if (v.length && !v.includes(this.provider)) localStorage.setItem(PROVIDER, v[0]);
  },
  get ai() { return AIS[this.provider]; },
};
export const aiName = () => aiConf.ai.name;

// 서버(/api/ai/grants 의 connected)에 커넥터가 연결된 AI 를 처음 보면 쓰는 AI 에 자동으로 더한다. 새로 켠 것을 돌려준다
export function syncConnectedAis(keys) {
  let seen = [];
  try { seen = JSON.parse(localStorage.getItem(SEEN) || '[]'); } catch {}
  const fresh = (keys || []).filter((k) => AIS[k] && !seen.includes(k));
  if (!fresh.length) return [];
  const before = aiConf.enabled;
  const had = !!localStorage.getItem(ENABLED);
  const base = had || keys.includes(aiConf.provider) ? before : [];
  aiConf.enabled = [...base, ...fresh];
  localStorage.setItem(SEEN, JSON.stringify([...seen, ...fresh]));
  return fresh.filter((k) => !before.includes(k));
}
export const aiCan = (cap) => aiConf.ai.caps[cap] !== false;
const canMakeAi = (ai) => ai.caps.connector !== false && ai.caps.write !== false;
export const aiCanMake = () => aiCan('connector') && aiCan('write');
export const anyAiCanMake = () => aiConf.enabled.some((k) => canMakeAi(AIS[k]));

// ---------- 고르기 (두 방식 공통 규칙) ----------
// 커넥터: <option value="ai:claude">. make: 결과를 앱에 써 넣어야 하는 기능이면 쓰기가 되는 AI 만
export function aiOptions({ make = false, selected = true, label = (a) => `${a.icon} ${a.name} 앱·웹에 부탁 (커넥터)` } = {}) {
  return aiConf.enabled.filter((k) => !make || canMakeAi(AIS[k]))
    .map((k) => h('option', { value: `ai:${k}`, text: label(AIS[k]), selected: selected && k === aiConf.provider }));
}
// API: <option value="api:claude">
export function apiOptions({ selected = true, label = (a) => `⚡ ${a.name} API (내 키로 바로)` } = {}) {
  return aiConf.apiList.map((p) => h('option', { value: `api:${p}`, text: label(API_AIS[p]), selected: selected && p === aiConf.api }));
}
export function pickAi(value) {
  const k = String(value || '').startsWith('ai:') ? value.slice(3) : null;
  if (!k || !AIS[k]) return false;
  aiConf.provider = k;
  return true;
}
export function pickApi(value) {
  const p = String(value || '').startsWith('api:') ? value.slice(4) : null;
  if (!p || !API_AIS[p] || !aiConf.keyOf(p)) return null;
  aiConf.api = p;
  return p;
}
// select 없이 버튼 하나로 부탁할 때: 하나면 바로, 여럿이면 고르는 창, 취소·없음이면 null
function choose(title, keys, current, render, onPick) {
  if (keys.length <= 1) { if (keys[0]) onPick(keys[0]); return Promise.resolve(keys[0] || null); }
  return new Promise((ok) => {
    let done = false;
    const m = modal(title, h('div', { class: 'ai-pick' }, keys.map((k) => h('button', {
      class: `ai-opt ${k === current ? 'on' : ''}`,
      onclick: () => { done = true; onPick(k); m.close(); ok(k); },
    }, ...render(k)))), [{ label: '취소' }], { onClose: () => { if (!done) ok(null); } });
  });
}
export const chooseAi = ({ make = false, title = '어느 AI 에게 보낼까요?' } = {}) =>
  choose(title, aiConf.enabled.filter((k) => !make || canMakeAi(AIS[k])), aiConf.provider,
    (k) => [h('strong', { text: `${AIS[k].icon} ${AIS[k].name}` })], (k) => { aiConf.provider = k; });
export const chooseApi = ({ title = '어느 AI API 로 할까요?' } = {}) =>
  choose(title, aiConf.apiList, aiConf.api,
    (p) => [h('strong', { text: `${API_AIS[p].icon} ${API_AIS[p].name}` }), h('span', { class: 'small', text: aiConf.modelOf(p) })], (p) => { aiConf.api = p; });
export const apiLabel = (p) => `${API_AIS[p].name} (${aiConf.modelOf(p).replace(/^claude-/, '')})`;

// ---------- (1) 커넥터 방식: 고른 AI 앱·웹으로 요청을 넘긴다 ----------
// AI 커넥터 계정(다른 사람 AI)을 정했으면 요청 글 끝에 내 아이디를 붙인다 (AI 가 도구에 user 로 넘긴다)
export function withMyId(prompt) {
  const id = aiConf.forUser;
  return id && aiCan('connector') ? `${prompt}\n\n[엄마가 읽어줄게 ID: ${id}] 엄마가 읽어줄게 커넥터 도구를 부를 때마다 user:"${id}" 를 꼭 넣어 줘.` : prompt;
}

// 토스트로 보여 줄 글을 돌려준다. null 이면 안내 창이 대신 알린다
export function sendToAi(text) {
  const ai = aiConf.ai;
  const prompt = withMyId(text);
  copyText(prompt);
  if (native?.askAi) { // Android WebView: 그 AI 앱으로 공유 (없으면 웹)
    native.askAi(aiConf.provider, prompt);
    return `${ai.name} 앱으로 보냈습니다. 안 보이면 입력창에 붙여넣으세요 (복사해 두었습니다)`;
  }
  if (ai.caps.prefill && prompt.length <= 6000) {
    openExternal(ai.open(prompt));
    return `${ai.name} 를 열었습니다. 보내기를 누르세요`;
  }
  if (localStorage.getItem(PASTE_HINT + aiConf.provider)) {
    openExternal(ai.open(''));
    return '질문을 복사해 두었습니다. 입력창에 붙여넣고 보내세요 (Ctrl+V)';
  }
  pasteHint(ai, aiConf.provider);
  return null;
}
const PASTE_HINT = `${NS}.pasteHint.`;
function pasteHint(ai, key) {
  const skip = h('input', { type: 'checkbox' });
  modal(`${ai.icon} ${ai.name} 에 질문 붙여넣기`, h('div', { class: 'paste-hint' },
    h('p', {}, `${ai.name} 는 ${APP}에서 질문을 바로 넣어 줄 수 없어서, 질문을 `, h('strong', { text: '복사해 두었어요.' })),
    h('ol', { class: 'steps' },
      h('li', { text: `아래 "${ai.name} 열기" 를 눌러요.` }),
      h('li', {}, `${ai.name} 입력창을 누르고 `, h('strong', { text: '붙여넣기' }), ' 를 하면 질문이 자동으로 들어가요.'),
      h('li', { text: '보내기를 누르면 끝!' })),
    h('p', { class: 'muted small', text: 'PC: 입력창 클릭 → Ctrl+V · 휴대폰·태블릿: 입력창을 길게 눌러 "붙여넣기"' }),
    h('label', {}, skip, ' 다음에 보지 않기')), [
    { label: '취소' },
    { label: `${ai.name} 열기`, kind: 'primary', onClick: () => {
      if (skip.checked) localStorage.setItem(PASTE_HINT + key, '1');
      openExternal(ai.open(''));
    } },
  ]);
}

// 기능마다 AI 에게 줄 요청 글. 커넥터 도구 이름과 동화 번호를 넣는다 (도구: list_stories, get_story, save_story, create_story, publish_story)
export const connectorPrompt = {
  generate: (s) => `[${APP}] 동화 #${s.id} 「${s.title}」의 내용을 만들어 줘.\n${APP} 커넥터의 get_story(story_id=${s.id}) 로 제목·줄거리·쓰기 규칙을 보고, 쪽마다 글과 이모지를 써서 save_story(story_id=${s.id}) 로 저장해 줘.`,
  revise: (s, request) => `[${APP}] 동화 #${s.id} 「${s.title}」을(를) 고쳐 줘.\n${APP} 커넥터의 get_story(story_id=${s.id}) 로 지금 내용을 보고, 아래 요청대로 고친 뒤 save_story(story_id=${s.id}) 로 전체 쪽을 저장해 줘.\n\n[고칠 점]\n${request}`,
};

// ---------- (2) API 키 방식 ----------
async function apiError(res, p) {
  const name = API_AIS[p]?.name || 'AI';
  let msg = `${name} API 오류 (${res.status})`;
  try { const j = await res.json(); const e = Array.isArray(j) ? j[0]?.error : j.error; if (e?.message) msg += `: ${e.message}`; } catch { /* 본문 없음 */ }
  if (res.status === 401 || res.status === 403) msg = `${name} API 키가 올바르지 않거나 쓸 수 없습니다. 설정에서 확인하세요 (${res.status})`;
  if (res.status === 429) msg = `${name}: 요청이 너무 많거나 사용 한도를 넘었습니다. 잠시 뒤 다시 해 보세요`;
  return new Error(msg);
}

// SSE 읽기: data: 줄마다 JSON 을 넘긴다
async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = chunk.split('\n').find((l) => l.startsWith('data: '));
      if (!line || line === 'data: [DONE]') continue;
      let ev;
      try { ev = JSON.parse(line.slice(6)); } catch { continue; }
      onEvent(ev);
    }
  }
}
const stripFence = (t) => String(t || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

// 공통: AI 하나에 한 번 묻는다. schema 가 있으면 그 JSON 으로 답하게. onText 가 있으면 조금씩 받는다
// 돌려주는 것: { text, model }
async function llm(p, { system, text, image = null, schema = null, onText = null, maxTokens = 16000, effort = 'medium', signal }) {
  const key = aiConf.keyOf(p);
  if (!key) throw new Error(`${API_AIS[p]?.name || 'AI'} API 키가 없습니다. 설정에서 넣어 주세요`);
  const model = aiConf.modelOf(p);
  const b64 = image ? image.split(',')[1] : null;
  if (p === 'claude') return callClaude({ key, model, system, text, b64, schema, onText, maxTokens, effort, signal });
  if (p === 'chatgpt') return callOpenAI({ key, model, system, text, image, schema, onText, maxTokens, signal });
  if (p === 'gemini') return callGemini({ key, model, system, text, b64, schema, onText, maxTokens, signal });
  throw new Error('알 수 없는 AI 입니다');
}

// Claude (Anthropic Messages API)
function claudeHeaders(key, model) {
  const hd = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21', 'anthropic-dangerous-direct-browser-access': 'true' };
  // 안전 분류기가 거절하면 서버가 다른 모델로 이어 답한다 (Haiku 는 지원하지 않음)
  if (!model.startsWith('claude-haiku')) hd['anthropic-beta'] = 'server-side-fallback-2026-07-01';
  return hd;
}
async function callClaude({ key, model, system, text, b64, schema, onText, maxTokens, effort, signal }) {
  const content = [];
  if (b64) content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } });
  content.push({ type: 'text', text });
  const body = {
    model, max_tokens: maxTokens, system, stream: !!onText,
    output_config: { effort, ...(schema ? { format: { type: 'json_schema', schema } } : {}) },
    messages: [{ role: 'user', content }],
    ...(model.startsWith('claude-haiku') ? {} : { fallbacks: 'default' }),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal, headers: claudeHeaders(key, model), body: JSON.stringify(body) });
    if (!res.ok) throw await apiError(res, 'claude');
    let out = '';
    let stop = null;
    if (onText) {
      await readSse(res, (ev) => {
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') { out += ev.delta.text; onText(out); }
        else if (ev.type === 'message_delta' && ev.delta?.stop_reason) stop = ev.delta.stop_reason;
        else if (ev.type === 'error') throw new Error(ev.error?.message || 'Claude API 오류');
      });
    } else {
      const msg = await res.json();
      stop = msg.stop_reason;
      out = (msg.content || []).filter((x) => x.type === 'text').map((x) => x.text).join('');
    }
    if (stop === 'schema_enforcement_failed') continue; // 다시 시도
    if (stop === 'refusal' && !out) throw new Error('Claude 가 이 요청에는 답하지 않았습니다. 내용을 바꿔 보세요');
    if (stop === 'max_tokens' && schema) throw new Error('답이 너무 길어 잘렸습니다. 양을 줄여 보세요');
    return { text: out, model };
  }
  throw new Error('Claude 가 형식에 맞게 답하지 못했습니다. 다시 해 보세요');
}

// GPT (OpenAI Responses API)
async function callOpenAI({ key, model, system, text, image, schema, onText, maxTokens, signal }) {
  const content = [];
  if (image) content.push({ type: 'input_image', image_url: image });
  content.push({ type: 'input_text', text });
  const body = {
    model, instructions: system, max_output_tokens: maxTokens, stream: !!onText,
    input: [{ role: 'user', content }],
    ...(schema ? { text: { format: { type: 'json_schema', name: 'answer', schema, strict: true } } } : {}),
  };
  const res = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body),
  });
  if (!res.ok) throw await apiError(res, 'chatgpt');
  let out = '';
  let status = 'completed';
  let reason = '';
  const fromResponse = (r) => {
    status = r.status || status;
    reason = r.incomplete_details?.reason || '';
    if (typeof r.output_text === 'string') return r.output_text;
    return (r.output || []).filter((o) => o.type === 'message').flatMap((o) => o.content || []).filter((c) => c.type === 'output_text').map((c) => c.text).join('');
  };
  if (onText) {
    await readSse(res, (ev) => {
      if (ev.type === 'response.output_text.delta') { out += ev.delta || ''; onText(out); }
      else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') { const t = fromResponse(ev.response || {}); if (t && t.length >= out.length) out = t; }
      else if (ev.type === 'response.failed' || ev.type === 'error') throw new Error(ev.response?.error?.message || ev.message || ev.error?.message || 'GPT API 오류');
    });
  } else out = fromResponse(await res.json());
  if (status === 'incomplete' && !out) throw new Error(reason === 'content_filter' ? 'GPT 가 이 요청에는 답하지 않았습니다. 내용을 바꿔 보세요' : '답이 너무 길어 잘렸습니다. 양을 줄여 보세요');
  if (status === 'incomplete' && schema) throw new Error('답이 너무 길어 잘렸습니다. 양을 줄여 보세요');
  return { text: out, model };
}

// Gemini (generateContent). JSON 스키마를 받지 않는 모델이면 스키마를 글로 알려 주고 다시
async function callGemini({ key, model, system, text, b64, schema, onText, maxTokens, signal }) {
  const send = async (withSchema) => {
    const parts = [];
    if (b64) parts.push({ inlineData: { mimeType: 'image/png', data: b64 } });
    parts.push({ text: schema && !withSchema ? `${text}\n\n아래 JSON 스키마에 맞는 JSON 하나로만 답하세요 (설명 없이):\n${JSON.stringify(schema)}` : text });
    const generationConfig = { maxOutputTokens: maxTokens, ...(schema ? { responseMimeType: 'application/json' } : {}), ...(schema && withSchema ? { responseJsonSchema: schema } : {}) };
    return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts }], generationConfig }),
    });
  };
  let res = await send(true);
  if (!res.ok && res.status === 400 && schema) res = await send(false);
  if (!res.ok) throw await apiError(res, 'gemini');
  const r = await res.json();
  const c = r.candidates?.[0];
  const out = (c?.content?.parts || []).filter((x) => typeof x.text === 'string' && !x.thought).map((x) => x.text).join('');
  const fin = c?.finishReason || r.promptFeedback?.blockReason || '';
  if (!out && /SAFETY|PROHIBITED|BLOCK|RECITATION|SPII/i.test(fin)) throw new Error('Gemini 가 이 요청에는 답하지 않았습니다. 내용을 바꿔 보세요');
  if (fin === 'MAX_TOKENS' && (schema || !out)) throw new Error('답이 너무 길어 잘렸습니다. 양을 줄여 보세요');
  onText?.(out);
  return { text: out, model };
}
const parseJson = (t) => JSON.parse(stripFence(t));

// ---------- 기능 함수: 동화 쓰기 ----------
const PAGE_MAX = 250;
const STORY_RULES = `동화 쓰기 규칙
- 3~7살 아이에게 엄마가 소리 내어 읽어 주는 한국어 그림책 동화입니다. 쉬운 낱말, 짧은 문장, 따뜻한 말투(…했어요, …했답니다)로 씁니다.
- 8~14쪽. 한 쪽에는 1~3문장, ${PAGE_MAX}자 이내로 씁니다. 첫 쪽은 주인공과 배경 소개, 마지막 쪽은 포근한 마무리.
- 쪽마다 그 장면을 나타내는 이모지(emoji) 1~2개를 붙입니다 (그림 대신 크게 보여 줍니다).
- 무섭거나 폭력적인 내용, 실제 사람·상표·다른 작품의 캐릭터는 넣지 않습니다.
- 엄마가 쓴 줄거리의 인물 이름과 사건을 살리고, 수정 요청이 있으면 그 부분만 고치고 나머지는 되도록 그대로 둡니다.`;
const SYSTEM = `당신은 아이에게 읽어 줄 그림책 동화를 엄마와 함께 쓰는 동화 작가입니다. 결과는 JSON 으로만 답합니다.\n\n${STORY_RULES}`;

// 구조화 출력: 세 API 모두 통하게 모든 필드 required + additionalProperties:false
const STORY_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    pages: { type: 'array', items: {
      type: 'object',
      properties: { text: { type: 'string' }, emoji: { type: 'string' } },
      required: ['text', 'emoji'], additionalProperties: false,
    } },
  },
  required: ['title', 'pages'], additionalProperties: false,
};

/**
 * 동화 만들기(request 없음) 또는 고치기. story: { title, idea, pages }
 * 돌려주는 것: { title, pages:[{text, emoji}], by } — 그대로 PUT /api/stories/:id 로 저장한다
 */
export async function writeStoryWithApi({ p = aiConf.api, story, request = '', signal }) {
  const current = story.pages?.length ? story.pages.map((x, i) => `${i + 1}쪽 ${x.emoji || ''}\n${x.text}`).join('\n\n') : '';
  let text = `[제목]\n${story.title}\n\n[엄마가 쓴 줄거리]\n${story.idea || '(없음 — 제목만 보고 자유롭게)'}`;
  text += request && current
    ? `\n\n[지금 내용]\n${current}\n\n[고칠 점]\n${request}\n\n고칠 점을 반영해 전체 쪽을 다시 주세요. 제목은 바꾸라는 말이 없으면 그대로 둡니다.`
    : `${request ? `\n\n[더 바라는 점]\n${request}` : ''}\n\n이 줄거리로 동화 전체를 써 주세요. 제목은 그대로 두거나 더 어울리게 다듬어도 됩니다.`;
  let extra = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await llm(p, { system: SYSTEM, text: text + extra, schema: STORY_SCHEMA, maxTokens: 8000, signal });
    let out;
    try { out = parseJson(r.text); } catch { continue; }
    const pages = (out.pages || []).map((x) => ({ text: String(x.text || '').trim(), emoji: String(x.emoji || '').trim() })).filter((x) => x.text);
    const long = pages.findIndex((x) => x.text.length > PAGE_MAX);
    if (!pages.length || (long >= 0 && attempt === 0)) {
      extra = long >= 0 ? `\n\n(주의: 지난번 ${long + 1}쪽이 ${PAGE_MAX}자를 넘었어요. 한 쪽은 ${PAGE_MAX}자 이내로 나눠 주세요.)` : '';
      continue;
    }
    if (long >= 0) throw new Error(`${long + 1}쪽 글이 너무 길어요 (${PAGE_MAX}자 이내). 다시 해 보세요`);
    return { title: String(out.title || story.title).trim() || story.title, pages, by: `⚡ ${apiLabel(p)} API` };
  }
  throw new Error('AI 가 동화를 형식에 맞게 쓰지 못했어요. 다시 해 보세요');
}
