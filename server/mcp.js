// 원격 MCP 서버 (Streamable HTTP, JSON 응답). Claude·ChatGPT·Gemini 가 커넥터로 붙어 동화를 읽고 쓰고 ebook 으로 올린다.
// claude-connector-mcp 스킬 템플릿(privateebook 운영 검증)을 momreads 에 맞춘 것. 대리(커넥터 계정) 기능은 쓰지 않는다.
import { listStories, getStory, createStory, saveStory, publishStory, STORY_RULES, LIMITS } from './stories.js';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const VERSION = '1.0.0';
const SERVER = { name: 'momreads', title: '엄마가 읽어줄게' };
const BY = (auth) => `${auth.clientName || 'AI'} (커넥터)`;
const INSTRUCTIONS = `"엄마가 읽어줄게" 는 엄마 목소리로 동화를 읽어 주는 앱입니다. 이 커넥터로 엄마(사용자)와 함께 아이에게 읽어 줄 동화를 만듭니다.
- 사용자가 "동화 #12 만들어 줘/고쳐 줘" 처럼 번호를 말하면 get_story(story_id) 로 제목·줄거리·지금 내용·수정 요청을 먼저 봅니다.
- 번호를 모르면 list_stories 로 찾습니다. 앱에 없는 새 동화를 대화에서 만들자고 하면 create_story 를 씁니다.
- 다 쓰거나 고친 내용은 save_story 로 전체 쪽을 한 번에 저장합니다. 저장하면 앱 화면에 바로 나타납니다.
- publish_story(ebook 으로 만들어 서재에 올리기)는 사용자가 "확정/서재에 올려 줘" 라고 분명히 부탁할 때만 씁니다.
- 쓰기 도구(create_story, save_story, publish_story)는 사용자가 부탁할 때만 씁니다.

${STORY_RULES}`;

const int = (v, d) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : d);

const PAGES_SCHEMA = {
  type: 'array',
  description: `쪽 목록 (8~14쪽 권장, 최대 ${LIMITS.pages}쪽). 한 쪽 글은 ${LIMITS.pageText}자 이내.`,
  items: {
    type: 'object',
    properties: {
      text: { type: 'string', description: '이 쪽에 들어갈 글 (1~3문장)' },
      emoji: { type: 'string', description: '이 장면을 나타내는 이모지 1~2개' },
    },
    required: ['text', 'emoji'],
  },
};

function storyText(s) {
  const head = [
    `동화 #${s.id} 「${s.title}」${s.author ? ` — 지은이 ${s.author}` : ''}`,
    `상태: ${s.bookId ? `서재에 올림 (${s.publishedVersion}번째 버전${s.publishedVersion !== s.version ? ', 그 뒤로 고침 — 다시 올리려면 publish_story' : ''})` : '초안'} · ${s.version}번째 버전${s.lastBy ? ` (마지막: ${s.lastBy})` : ''}`,
    '',
    '[엄마가 쓴 줄거리]',
    s.idea || '(없음 — 제목만 보고 자유롭게)',
  ];
  if (s.pending) {
    head.push('', `[지금 부탁받은 일: ${s.pending.kind === 'revise' ? '고치기' : '처음 만들기'}]`, s.pending.request || '(따로 적은 요청 없음)');
  }
  head.push('', s.pages.length ? `[지금 내용 — ${s.pages.length}쪽]` : '[지금 내용] 아직 없음');
  s.pages.forEach((p, i) => head.push(`${i + 1}쪽 ${p.emoji || ''}\n${p.text}`));
  head.push('', `— 다 쓰거나 고친 뒤: save_story(story_id=${s.id}, pages=[{text, emoji}, …]) 로 전체 쪽을 저장하세요.`);
  return head.join('\n');
}

export function mcpRoutes({ json, oauth }) {
  class ToolError extends Error {}
  const err = (m) => { throw new ToolError(m); };
  // 서버 함수의 httpError(4xx)는 AI 가 고칠 수 있는 잘못이므로 도구 오류로 돌려준다
  const guard = async (fn) => {
    try { return await fn(); } catch (e) {
      if (e.status && e.status < 500) err(`${e.message}${e.status === 404 ? ' list_stories 로 번호를 확인하세요.' : ''}`);
      throw e;
    }
  };

  const tools = {
    list_stories: {
      description: '내가 만드는 동화 목록 (최근에 고친 순서). 번호(#)를 다른 도구에 story_id 로 넣는다.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { title: '동화 목록', readOnlyHint: true },
      run(auth) {
        const list = listStories(auth.user.id);
        if (!list.length) return '아직 만든 동화가 없습니다. 사용자가 원하면 create_story 로 새로 만들 수 있습니다.';
        return `동화 ${list.length}편:\n${list.map(s => `#${s.id} 「${s.title}」 — ${s.pages.length ? `${s.pages.length}쪽` : '내용 없음'}${s.bookId ? ' · 서재에 올림' : ' · 초안'}${s.pending ? ` · 🙋 부탁받은 일 있음(${s.pending.kind === 'revise' ? '고치기' : '만들기'})` : ''} (고친 때 ${s.updatedAt})`).join('\n')}\n\n— 자세히: get_story(story_id=번호)`;
      },
    },
    get_story: {
      description: '동화 하나의 제목, 엄마가 쓴 줄거리, 지금 쪽별 내용, 사용자가 앱에서 남긴 수정 요청, 쓰기 규칙을 본다. 동화를 만들거나 고치기 전에 먼저 부른다.',
      inputSchema: { type: 'object', properties: { story_id: { type: 'integer', description: '동화 번호 (#)' } }, required: ['story_id'] },
      annotations: { title: '동화 보기', readOnlyHint: true },
      run: (auth, a) => guard(() => `${storyText(getStory(auth.user.id, int(a.story_id, -1)))}\n\n${STORY_RULES}`),
    },
    save_story: {
      description: '동화 내용을 저장한다 (전체 쪽을 한 번에 바꿈, 이전 내용은 버전으로 남아 앱에서 되돌릴 수 있음). 사용자가 만들거나 고쳐 달라고 부탁했을 때만 쓴다.',
      inputSchema: {
        type: 'object',
        properties: {
          story_id: { type: 'integer', description: '동화 번호 (#)' },
          title: { type: 'string', description: '제목을 바꿀 때만 (선택)' },
          pages: PAGES_SCHEMA,
          note: { type: 'string', description: '무엇을 고쳤는지 한 줄 (선택, 앱의 버전 기록에 보임)' },
        },
        required: ['story_id', 'pages'],
      },
      annotations: { title: '동화 저장', readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      run: (auth, a) => guard(() => {
        const id = int(a.story_id, -1);
        const before = getStory(auth.user.id, id);
        const s = saveStory(auth.user.id, id, {
          title: a.title ? a.title : undefined, pages: a.pages, by: `🤖 ${BY(auth)}`,
          request: a.note || before.pending?.request || '',
        });
        return `저장했습니다: 동화 #${s.id} 「${s.title}」 ${s.pages.length}쪽, ${s.version}번째 버전. 엄마가 앱에서 바로 볼 수 있습니다.\n사용자가 확정하면 publish_story(story_id=${s.id}) 로 서재에 올릴 수 있습니다 (앱의 "서재에 올리기" 버튼으로도 됩니다).`;
      }),
    },
    create_story: {
      description: '새 동화를 만든다. 앱에 없는 동화를 대화에서 새로 쓰자고 할 때만 쓴다 (앱에서 만든 동화는 save_story).',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: `제목 (${LIMITS.title}자 이내)` },
          idea: { type: 'string', description: '엄마가 말한 줄거리 요약' },
          author: { type: 'string', description: '지은이 (선택, 예: 엄마, 아이 이름)' },
          pages: PAGES_SCHEMA,
        },
        required: ['title', 'idea', 'pages'],
      },
      annotations: { title: '새 동화', readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      run: (auth, a) => guard(() => {
        const s = createStory(auth.user.id, { title: a.title, idea: a.idea, author: a.author, pages: a.pages, by: `🤖 ${BY(auth)}` });
        return `새 동화를 만들었습니다: #${s.id} 「${s.title}」 ${s.pages.length}쪽. 앱의 "동화 만들기" 에서 볼 수 있습니다.`;
      }),
    },
    publish_story: {
      description: '동화를 확정해 ebook(EPUB)으로 만들어 사용자의 서재에 올린다. 이미 올린 동화면 그 책을 새 내용으로 바꾼다. 사용자가 확정해 달라고 분명히 부탁할 때만 쓴다.',
      inputSchema: { type: 'object', properties: { story_id: { type: 'integer', description: '동화 번호 (#)' } }, required: ['story_id'] },
      annotations: { title: '서재에 올리기', readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      run: (auth, a) => guard(async () => {
        const r = await publishStory(auth.user.id, int(a.story_id, -1));
        return `${r.replaced ? '서재의 책을 새 내용으로 바꿨습니다' : 'ebook 으로 만들어 서재에 올렸습니다'}: 「${r.story.title}」 (${r.story.pages.length}쪽). 앱의 서재에서 책을 열어 읽을 수 있고, 엄마 목소리가 준비되어 있으면 "엄마 목소리로 준비하기" 를 누르면 됩니다.`;
      }),
    },
  };

  const toolList = Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }));

  async function rpc(auth, msg) {
    const { id, method, params = {} } = msg || {};
    const reply = (result) => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof method !== 'string') return error(-32600, 'Invalid Request');
    if (id === undefined) return null; // 알림 (notifications/initialized 등)
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...SERVER, version: VERSION },
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: toolList });
      case 'tools/call': {
        const t = tools[params.name];
        if (!t) return error(-32602, `없는 도구입니다: ${params.name}`);
        try {
          const text = await t.run(auth, params.arguments || {});
          return reply({ content: [{ type: 'text', text }] });
        } catch (e) {
          if (!(e instanceof ToolError)) console.error(new Date().toISOString(), 'mcp', params.name, e);
          return reply({ content: [{ type: 'text', text: e instanceof ToolError ? e.message : `서버 오류가 났습니다: ${e.message}` }], isError: true });
        }
      }
      case 'resources/list': return reply({ resources: [] });
      case 'prompts/list': return reply({ prompts: [] });
      default:
        return error(-32601, `Method not found: ${method}`);
    }
  }

  async function handle(req, res) {
    oauth.cors(res);
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST, OPTIONS', 'content-type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: 'POST 로 보내세요' }));
    }
    const auth = oauth.mcpAuth(req);
    if (!auth) return oauth.unauthorized(req, res);
    const chunks = [];
    let n = 0;
    for await (const c of req) {
      n += c.length;
      if (n > 1024 * 1024) return json(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: '요청이 너무 큽니다' } });
      chunks.push(c);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
      return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => rpc(auth, m)))).filter(Boolean);
      if (!out.length) { res.writeHead(202); return res.end(); }
      return json(res, 200, out);
    }
    const out = await rpc(auth, body);
    if (!out) { res.writeHead(202); return res.end(); }
    json(res, 200, out);
  }

  return { handle };
}
