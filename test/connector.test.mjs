// 커넥터 e2e 테스트: claude.ai 가 하는 순서대로 OAuth 연결 → MCP 도구(동화 만들기·고치기·서재에 올리기) → 실시간 이벤트 → 끊기.
// claude-connector-mcp 스킬의 test-connector.mjs 를 momreads 에 맞춘 것 (AI 커넥터 계정 = 대리 포함).
// 실행: DEV_LOGIN=1 MOCK_GPU=1 PORT=3123 PUBLIC_BASE_URL=http://localhost:3123 DATA_DIR=<임시> npm start
//       BASE=http://localhost:3123 node test/connector.test.mjs
import crypto from 'node:crypto';

const B = process.env.BASE || 'http://localhost:3123';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
let fails = 0;
const ok = (c, m) => { if (!c) fails++; console.log((c ? 'OK  ' : 'FAIL') + ' ' + m); };
const rel = (u) => u.replace(/^https?:\/\/[^/]+/, B);

// 개발용 로그인으로 세션 쿠키 두 개 (사용자1, 사용자2)
async function login(name) {
  const r = await fetch(`${B}/auth/dev-login?name=${encodeURIComponent(name)}`, { redirect: 'manual' });
  return r.headers.get('set-cookie').match(/momreads_session=[^;]+/)[0];
}
const C1 = await login('테스트엄마1');
const C2 = await login('테스트엄마2');
const C3 = await login('테스트엄마3');
const api = async (cookie, method, url, body) => {
  const r = await fetch(B + url, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};

// ---- 1) 메타데이터
let r = await fetch(B + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' });
const wa = r.headers.get('www-authenticate') || '';
ok(r.status === 401 && /resource_metadata="[^"]+"/.test(wa), '401 + WWW-Authenticate resource_metadata');
const prm = await (await fetch(rel(wa.match(/resource_metadata="([^"]+)"/)[1]))).json();
ok(prm.resource?.endsWith('/mcp') && prm.authorization_servers?.length === 1, 'protected resource metadata');
const asm = await (await fetch(B + '/.well-known/oauth-authorization-server')).json();
ok(asm.code_challenge_methods_supported?.includes('S256') && asm.registration_endpoint, 'authorization server metadata');
ok((await fetch(B + '/mcp')).status === 405, 'GET /mcp → 405');

// ---- 2) 동적 등록
r = await fetch(rel(asm.registration_endpoint), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) });
const client = await r.json();
ok(r.status === 201 && client.client_id?.startsWith('mrc_'), 'register client');
r = await fetch(rel(asm.registration_endpoint), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://evil.example/cb'] }) });
ok(r.status === 400, 'reject non-https redirect');

// ---- 3) 인가 + 토큰
async function connect(cookie) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const au = new URL(rel(asm.authorization_endpoint));
  Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st1', resource: prm.resource })
    .forEach(([k, v]) => au.searchParams.set(k, v));
  const html = await (await fetch(au, { headers: { cookie } })).text();
  const rid = html.match(/name="rid" value="([^"]+)"/)?.[1];
  const res = await fetch(B + '/oauth/authorize', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie }, body: new URLSearchParams({ rid, action: 'allow' }) });
  const page = await res.text();
  const to = page.match(/http-equiv="refresh" content="0;url=([^"]+)"/)?.[1]?.replace(/&amp;/g, '&');
  const loc = new URL(to);
  const code = loc.searchParams.get('code');
  const tok = await (await fetch(rel(asm.token_endpoint), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT }) })).json();
  return { html, res, loc, code, verifier, tok };
}
{
  const au = new URL(rel(asm.authorization_endpoint));
  Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256' }).forEach(([k, v]) => au.searchParams.set(k, v));
  const html = await (await fetch(au)).text();
  ok(html.includes('return=') && !html.includes('name="rid"'), 'not logged in → login link back to /oauth/authorize');
}
const c1 = await connect(C1);
ok(c1.html.includes('동화') && c1.html.includes('허용'), 'consent page lists story permissions');
ok(c1.res.status === 200 && c1.loc.searchParams.get('state') === 'st1' && c1.code, 'allow → meta refresh back with code+state');
ok(c1.tok.access_token?.startsWith('mro_') && c1.tok.refresh_token, 'token exchange (PKCE)');
r = await fetch(rel(asm.token_endpoint), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: c1.code, code_verifier: c1.verifier }) });
ok(r.status === 400, 'code reuse rejected');
const ref = await (await fetch(rel(asm.token_endpoint), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: c1.tok.refresh_token, client_id: client.client_id }) })).json();
ok(ref.access_token && ref.refresh_token !== c1.tok.refresh_token, 'refresh rotates token');
const AT = ref.access_token;

// ---- 4) MCP
let id = 1;
const mcp = async (tok, method, params) => (await (await fetch(B + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) })).json()).result;
const tool = async (tok, name, args) => { const x = await mcp(tok, 'tools/call', { name, arguments: args }); return { err: !!x.isError, text: x.content[0].text }; };
const init = await mcp(AT, 'initialize', { protocolVersion: '2025-06-18' });
ok(init.serverInfo?.name === 'momreads' && init.instructions.includes('save_story'), 'initialize');
const list = await mcp(AT, 'tools/list', {});
ok(['list_stories', 'get_story', 'save_story', 'create_story', 'publish_story', 'list_my_users'].every((n) => list.tools.some((t) => t.name === n)) && list.tools.length === 6, 'tools/list (6 tools)');
r = await fetch(B + '/api/stories', { headers: { authorization: 'Bearer ' + AT } });
ok(r.status === 401, 'OAuth token does not work on /api');

// 앱에서 만든 초안 → 커넥터에 부탁 → AI 가 get_story → save_story
const { story } = await api(C1, 'POST', '/api/stories', { title: '달님을 만나러 간 토리', idea: '잠이 안 오는 토끼 토리가 달님을 만나러 언덕에 올라가요.', author: '엄마' });
ok(story?.id && story.pages.length === 0, 'app: create draft');
await api(C1, 'POST', `/api/stories/${story.id}/pending`, { kind: 'generate', request: '', ai: 'Claude' });

// 실시간 이벤트를 듣는다
const events = [];
const ac = new AbortController();
const sse = fetch(B + '/api/events', { headers: { cookie: C1 }, signal: ac.signal }).then(async (res) => {
  const rd = res.body.getReader(); const dec = new TextDecoder();
  for (;;) { const { value, done } = await rd.read(); if (done) break; for (const m of dec.decode(value).matchAll(/event: (\S+)\ndata: (.*)\n/g)) events.push([m[1], JSON.parse(m[2])]); }
}).catch(() => {});
await new Promise((ok2) => setTimeout(ok2, 300));

let t = await tool(AT, 'list_stories', {});
ok(!t.err && t.text.includes(`#${story.id}`) && t.text.includes('부탁받은 일'), 'list_stories shows draft + pending');
t = await tool(AT, 'get_story', { story_id: story.id });
ok(!t.err && t.text.includes('잠이 안 오는 토끼') && t.text.includes('동화 쓰기 규칙') && t.text.includes('처음 만들기'), 'get_story (idea, rules, pending)');
const pages = Array.from({ length: 8 }, (_, i) => ({ text: `${i + 1}쪽 이야기예요. 토리가 깡총깡총 뛰어요.`, emoji: '🐰🌙' }));
t = await tool(AT, 'save_story', { story_id: story.id, pages });
ok(!t.err && t.text.includes('8쪽'), 'save_story');
let s = (await api(C1, 'GET', `/api/stories/${story.id}`)).story;
ok(s.pages.length === 8 && s.version === 1 && s.pending === null && s.lastBy.includes('Claude'), 'app sees AI content, pending cleared, by Claude');
t = await tool(AT, 'save_story', { story_id: story.id, pages: [{ text: 'x'.repeat(300), emoji: '' }] });
ok(t.err && t.text.includes('250자'), 'save_story rejects too-long page with a fixable message');
t = await tool(AT, 'get_story', { story_id: 99999 });
ok(t.err && t.text.includes('list_stories'), 'unknown story → hint');

// 다른 사용자의 동화는 못 본다
const other = (await api(C2, 'POST', '/api/stories', { title: '다른 엄마 동화', idea: '비밀' })).story;
t = await tool(AT, 'get_story', { story_id: other.id });
ok(t.err, "cannot read another user's story");

// 고치기 → 버전 기록 → 되돌리기
await api(C1, 'POST', `/api/stories/${story.id}/pending`, { kind: 'revise', request: '부엉이를 넣어 줘', ai: 'Claude' });
t = await tool(AT, 'get_story', { story_id: story.id });
ok(t.text.includes('부엉이를 넣어 줘'), 'get_story shows revise request');
pages[3] = { text: '부엉이 부부가 "안녕, 토리야!" 하고 인사했어요.', emoji: '🦉' };
await tool(AT, 'save_story', { story_id: story.id, pages, note: '부엉이 장면 추가' });
s = (await api(C1, 'GET', `/api/stories/${story.id}`)).story;
ok(s.version === 2 && s.versions.length === 2 && s.versions[0].request === '부엉이 장면 추가', 'revision recorded as version 2');
s = (await api(C1, 'POST', `/api/stories/${story.id}/restore`, { version: 1 })).story;
ok(s.version === 3 && !s.pages[3].text.includes('부엉이'), 'restore version 1 (as version 3)');

// 확정 → 서재
t = await tool(AT, 'publish_story', { story_id: story.id });
ok(!t.err && t.text.includes('서재'), 'publish_story');
s = (await api(C1, 'GET', `/api/stories/${story.id}`)).story;
const book = (await api(C1, 'GET', `/api/books/${s.bookId}`));
ok(book.book?.title === '달님을 만나러 간 토리' && book.pages.length === 9 && book.pages[0].image && book.pages[1].image, 'book in library: cover + 8 pages with images');
ok(book.pages[1].text.includes('1쪽 이야기'), 'page text imported');
const img = await fetch(B + book.pages[1].image, { headers: { cookie: C1 } });
ok(img.status === 200 && (img.headers.get('content-type') || '').includes('svg'), 'page image served as svg');
// 앱에서 직접 고친 뒤 다시 올리면 같은 책이 바뀐다
s.pages[0].text = '옛날 옛적에 토끼 토리가 살았어요.';
s = (await api(C1, 'PUT', `/api/stories/${story.id}`, { pages: s.pages })).story;
ok(s.lastBy.includes('직접'), 'manual edit saved as new version');
const rep = await api(C1, 'POST', `/api/stories/${story.id}/publish`);
ok(rep.replaced && rep.bookId !== s.bookId && (await api(C1, 'GET', `/api/books/${s.bookId}`)).status === 404, 'republish replaces old book');
ok((await api(C1, 'GET', `/api/books/${rep.bookId}`)).pages[1].text.includes('옛날 옛적에'), 'new book has edited text');

// create_story (대화에서 새로)
t = await tool(AT, 'create_story', { title: '구름 빵', idea: '구름으로 빵을 구워요', pages: pages.slice(0, 4) });
ok(!t.err && t.text.includes('구름 빵'), 'create_story');

await new Promise((ok2) => setTimeout(ok2, 300));
ac.abort();
ok(events.filter(([e, d]) => e === 'story-updated' && d.storyId === story.id).length >= 4, `live events received (${events.length})`);

// ---- 4b) AI 커넥터 계정 (대리): 엄마2 가 엄마1 의 AI 를 빌려 쓴다
t = await tool(AT, 'list_stories', { user: '테스트엄마2' });
ok(t.err && t.text.includes('AI 커넥터 계정'), 'not delegated → refused');
const tNo = await tool(AT, 'list_stories', { user: '없는사람' });
ok(tNo.err && tNo.text.replace('없는사람', 'X') === t.text.replace('테스트엄마2', 'X'), 'missing id → same message as undelegated');
let cs = await api(C2, 'PUT', '/api/me/connector', { usernames: '없는사람' });
ok(cs.status === 404 && cs.error.includes('없는사람'), 'PUT connector: unknown id → 404');
cs = await api(C2, 'PUT', '/api/me/connector', { usernames: '테스트엄마1, 테스트엄마2,테스트엄마3' });
ok(cs.myId === '테스트엄마2' && cs.accounts.map((u) => u.username).join() === '테스트엄마1,테스트엄마3', 'PUT connector: comma list, self dropped');
ok((await api(C1, 'GET', '/api/me/connector')).managed.some((u) => u.username === '테스트엄마2'), 'connector side sees managed user');
ok((await api(C2, 'GET', '/api/me')).user.connectors.length === 2, '/api/me shows connectors');
ok((await mcp(AT, 'initialize', {})).instructions.includes('user="테스트엄마2"'), 'instructions list delegating users');
t = await tool(AT, 'list_my_users', {});
ok(t.text.includes('user="테스트엄마2"'), 'list_my_users');
t = await tool(AT, 'list_stories', { user: '테스트엄마2' });
ok(!t.err && t.text.startsWith('[테스트엄마2 (테스트엄마2) 님으로 처리]') && t.text.includes(`#${other.id}`), 'delegated list_stories (prefixed, target stories)');
t = await tool(AT, 'get_story', { user: '테스트엄마2', story_id: other.id });
ok(!t.err && t.text.includes('비밀') && t.text.includes('user="테스트엄마2"'), 'delegated get_story (next-call hint has user)');
t = await tool(AT, 'get_story', { user: '테스트엄마2', story_id: story.id });
ok(t.err, "delegation can't reach the connector's own story via target");
t = await tool(AT, 'save_story', { user: '테스트엄마2', story_id: other.id, pages: pages.slice(0, 3) });
let o = (await api(C2, 'GET', `/api/stories/${other.id}`)).story;
ok(!t.err && o.pages.length === 3 && o.lastBy.includes('테스트엄마1'), 'delegated save_story → saved for user2, by notes connector account');
t = await tool(AT, 'create_story', { user: '테스트엄마2', title: '빌린 AI 동화', idea: '가족 AI', pages: pages.slice(0, 2) });
ok(!t.err && (await api(C2, 'GET', '/api/stories')).stories.some((x) => x.title === '빌린 AI 동화'), 'delegated create_story lands in user2 list');
ok(!(await api(C1, 'GET', '/api/stories')).stories.some((x) => x.title === '빌린 AI 동화'), 'not in connector list');
ok((await api(C2, 'GET', '/api/ai/grants')).connected.includes('claude'), "user2 grants.connected includes connector account's Claude");
t = await tool(AT, 'list_stories', { user: '테스트엄마3' });
ok(t.err, 'user3 did not delegate to user1 → refused');
// 커넥터 쪽에서 빼기 → 바로 막힘
await api(C1, 'DELETE', `/api/me/connector/managed/${cs.accounts.length && (await api(C1, 'GET', '/api/me/connector')).managed.find((u) => u.username === '테스트엄마2').id}`);
t = await tool(AT, 'list_stories', { user: '테스트엄마2' });
ok(t.err && (await api(C2, 'GET', '/api/me/connector')).accounts.map((u) => u.username).join() === '테스트엄마3', 'managed removed → refused immediately');
cs = await api(C2, 'PUT', '/api/me/connector', { usernames: '' });
ok(cs.accounts.length === 0, 'clear connectors');

// ---- 5) 연결 목록·끊기
const g = await api(C1, 'GET', '/api/ai/grants');
ok(g.connected.includes('claude') && g.grants.length === 1 && g.mcpUrl.endsWith('/mcp'), 'grants: connected claude');
for (const c of g.grants) await api(C1, 'DELETE', `/api/ai/grants/${c.id}`);
r = await fetch(B + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + AT, 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":9,"method":"ping"}' });
ok(r.status === 401, 'disconnected → 401');

console.log(fails ? `${fails} FAIL` : 'ALL OK');
process.exit(fails ? 1 : 0);
