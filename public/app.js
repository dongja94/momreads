// 엄마가 읽어줄게 - 프론트엔드 (빌드 도구 없는 단일 파일)
const $app = document.getElementById('app');
let me = null;
let devLogin = false;
let cleanup = null; // 화면을 떠날 때 정리할 함수

// ───────────────────────── 공용 ─────────────────────────
async function api(url, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {} };
  if (opts.body instanceof FormData) init.body = opts.body;
  else if (opts.body !== undefined) { init.body = JSON.stringify(opts.body); init.headers['Content-Type'] = 'application/json'; }
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/api/auth')) { me = null; location.hash = '#/login'; }
    throw new Error(data.error || `요청 실패 (${res.status})`);
  }
  return data;
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let toastTimer;
function toast(msg, isError = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), 3200);
}

function fmtMin(sec) {
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return m ? `${m}분 ${s}초` : `${s}초`;
}

const VOICE_LABEL = {
  recording: ['녹음 중', 'idle'],
  submitted: ['학습 예약됨', 'warn'],
  training: ['학습 중', 'warn'],
  ready: ['준비 완료', 'ok'],
  failed: ['학습 실패', 'bad'],
};
const badge = status => { const [t, c] = VOICE_LABEL[status] || [status, 'idle']; return `<span class="badge ${c}">${t}</span>`; };

// ───────────────────────── 라우터 ─────────────────────────
const routes = [
  [/^#\/login$/, viewLogin, false],
  [/^#\/?$/, viewLibrary, true],
  [/^#\/voice$/, viewVoice, true],
  [/^#\/read\/(\d+)$/, viewReader, true],
  [/^#\/admin$/, viewAdmin, true],
  [/^#\/gpu$/, viewGpu, true],
  [/^#\/guide$/, viewGuide, true],
];

async function route() {
  if (cleanup) { try { cleanup(); } catch {} cleanup = null; }
  document.body.classList.remove('reading');
  const hash = location.hash || '#/';
  const [, view, needAuth] = routes.find(([re]) => re.test(hash)) || routes[1];
  if (needAuth && !me) { location.hash = '#/login'; return; }
  if (!needAuth && me) { location.hash = '#/'; return; }
  document.getElementById('topbar').hidden = !me;
  document.getElementById('nav-admin').hidden = !me?.isAdmin;
  const navKey = hash.startsWith('#/voice') ? 'voice' : hash.startsWith('#/admin') ? 'admin' : hash.startsWith('#/gpu') ? 'gpu' : hash.startsWith('#/guide') ? 'guide' : 'library';
  document.querySelectorAll('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === navKey));
  const m = hash.match(routes.find(([re]) => re.test(hash))?.[0] || /$^/);
  try {
    await view(...(m ? m.slice(1) : []));
  } catch (e) {
    $app.innerHTML = `<div class="empty"><div class="emoji">😢</div><p>${esc(e.message)}</p><a class="btn btn-ghost" href="#/">서재로</a></div>`;
  }
}

document.getElementById('logout').onclick = async () => {
  const r = await api('/api/auth/logout', { method: 'POST' }).catch(() => ({}));
  me = null;
  // 앱 세션을 지운 뒤 SSO 로그아웃으로 이동 (돌아오면 로그인 화면)
  if (r.redirect && r.redirect !== '/') location.href = r.redirect;
  else location.hash = '#/login';
};

// ───────────────────────── 로그인 (Begent SSO) ─────────────────────────
function viewLogin() {
  $app.innerHTML = `
    <div class="auth">
      <img src="/icon.svg" class="logo" alt="">
      <h1>엄마가 읽어줄게</h1>
      <p class="sub">엄마 목소리로 읽어주는 동화책</p>
      <div class="card" style="text-align:center">
        <p style="margin:0 0 18px;line-height:1.7">엄마 목소리를 녹음해 두면<br>어떤 동화든 엄마 목소리로 읽어 줘요.</p>
        <a class="btn" style="width:100%" href="/auth/sso/start?return=/">Begent 계정으로 로그인</a>
        <p class="hint" style="margin:14px 0 0">계정이 없으면 로그인 화면에서 바로 가입할 수 있어요.</p>
        ${devLogin ? '<p style="margin:14px 0 0"><a href="/auth/dev-login?name=개발엄마">개발용 로그인</a></p>' : ''}
      </div>
    </div>`;
}

// ───────────────────────── 서재 ─────────────────────────
async function viewLibrary() {
  const [{ books }, voice] = await Promise.all([api('/api/books'), api('/api/voice')]);
  const notReady = books.filter(b => !b.momVoiceReady && !b.preparing).length;
  const preparingCount = books.filter(b => b.preparing).length;
  const voiceMsg = {
    recording: ['🎙️', '엄마 목소리를 녹음해 주세요', `지금까지 ${fmtMin(voice.recordedSeconds)} 녹음했어요. ${voice.minMinutes}분 이상 녹음하면 엄마 목소리를 만들 수 있어요.`, '녹음하러 가기'],
    submitted: ['⏰', '엄마 목소리 학습이 예약되었어요', `매일 ${voice.trainingTime}에 학습을 시작해요. 다 만들어지면 동화를 엄마 목소리로 읽어 줄게요.`, '상태 보기'],
    training: ['✨', '엄마 목소리를 만들고 있어요', voice.job?.progress || '잠시만 기다려 주세요.', '상태 보기'],
    ready: ['💛', '엄마 목소리가 준비되었어요', '책을 고르면 엄마 목소리로 읽어 줄게요.', '목소리 관리'],
    failed: ['😢', '엄마 목소리 학습에 실패했어요', voice.error || '다시 제출해 주세요.', '다시 시도'],
  }[voice.status];
  $app.innerHTML = `
    <div class="card voice-banner">
      <div class="emoji">${voiceMsg[0]}</div>
      <div class="txt"><strong>${voiceMsg[1]}</strong><span class="hint">${esc(voiceMsg[2])}</span></div>
      <a class="btn ${voice.status === 'ready' ? 'btn-ghost' : ''}" href="#/voice">${voiceMsg[3]}</a>
    </div>
    ${voice.status === 'ready' && (notReady || preparingCount) ? `<div class="card row">
      <div class="txt" style="flex:1">${preparingCount ? `✨ 책 ${preparingCount}권을 엄마 목소리로 준비하고 있어요.` : ''}
        ${notReady ? `<span class="hint">아직 엄마 목소리가 없는 책이 ${notReady}권 있어요. 한꺼번에 준비하면 더 빨라요.</span>` : ''}</div>
      ${notReady ? `<button id="synth-all">모든 책 엄마 목소리로 준비하기</button>` : ''}
    </div>` : ''}
    <div class="row" style="margin:28px 0 16px">
      <div class="row"><h1 style="margin:0">${me.childName ? esc(me.childName) + '의 서재' : '우리 서재'}</h1>
        <button class="btn-plain btn-sm" id="child">${me.childName ? '이름 바꾸기' : '아이 이름 정하기'}</button></div>
      <div class="spacer"></div>
      ${me.isAdmin ? '<label class="switch" style="margin:0"><input type="checkbox" id="pub"> 모두에게 공개</label>' : ''}
      <a class="btn btn-plain" href="#/guide">📷 ebook 만드는 법</a>
      <label class="btn"><input type="file" id="epub" accept=".epub,application/epub+zip" hidden>＋ 동화책 올리기 (EPUB)</label>
    </div>
    ${books.length ? `<div class="books">${books.map(b => `
      <a class="book" href="#/read/${b.id}">
        <div class="cover">${b.cover ? `<img src="${b.cover}" alt="" loading="lazy">` : '<span>📖</span>'}</div>
        <div class="meta">
          <div class="title">${esc(b.title)}</div>
          <div class="info">${b.author ? esc(b.author) + ' · ' : ''}${b.pageCount}쪽
            ${b.momVoiceReady ? '<span class="badge ok">엄마 목소리</span>' : b.preparing ? '<span class="badge warn">준비 중</span>' : ''}
            ${b.isPublic && !b.mine ? '<span class="badge idle">공용</span>' : ''}</div>
        </div>
      </a>`).join('')}</div>`
    : `<div class="card empty"><div class="emoji">📚</div><p>아직 동화책이 없어요.<br>EPUB 파일로 된 동화책을 올려 주세요.</p>
      <p class="hint">집에 있는 종이 동화책은 휴대폰으로 찍어서 ebook 으로 만들 수 있어요.</p>
      <a class="btn btn-ghost" href="#/guide">📷 ebook 만드는 법 보기</a></div>`}`;

  $app.querySelector('#synth-all')?.addEventListener('click', async () => {
    try {
      const r = await api('/api/books/synthesize-all', { method: 'POST' });
      toast(`책 ${r.jobIds.length}권을 엄마 목소리로 준비할게요!`);
      viewLibrary();
    } catch (e) { toast(e.message, true); }
  });
  // 준비 중인 책이 있으면 잠시 뒤 새로 고침
  if (preparingCount) {
    const t = setTimeout(() => { if (location.hash === '' || location.hash === '#/') viewLibrary(); }, 8000);
    cleanup = () => clearTimeout(t);
  }
  $app.querySelector('#child').onclick = async () => {
    const name = prompt('아이 이름을 알려 주세요', me.childName || '');
    if (name === null) return;
    me = (await api('/api/me', { method: 'PATCH', body: { childName: name } })).user;
    viewLibrary();
  };
  $app.querySelector('#epub').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('epub', file);
    if ($app.querySelector('#pub')?.checked) {
      if (!confirm('모두에게 공개하면 모든 사용자가 이 책을 볼 수 있어요.\n\n구매한 책을 찍어 만든 ebook 을 공개하면 저작권법 위반이 돼요. 저작권자에게 허락을 받았거나 직접 만든 책만 공개해 주세요.\n\n공개로 올릴까요?')) { e.target.value = ''; return; }
      fd.append('isPublic', '1');
    }
    toast('책을 가져오는 중이에요…');
    try {
      const r = await api('/api/books', { method: 'POST', body: fd });
      toast(`「${r.book.title}」을(를) 서재에 꽂았어요!`);
      viewLibrary();
    } catch (err) { toast(err.message, true); }
  };
}

// ───────────────────────── ebook 만드는 법 ─────────────────────────
const EBOOK_PROMPT = `동영상 파일 위치: (여기에 동영상 파일 경로를 붙여 넣으세요. 예: C:\\Users\\내이름\\Videos\\토끼책.mp4)

위 동영상은 종이 동화책을 표지부터 한 쪽씩 넘기며 찍은 거야. 이 동영상으로 EPUB 3 전자책 파일을 만들어 줘.

- 책의 쪽(또는 펼친 두 쪽)마다 XHTML 파일을 하나씩 만들고, 책 순서대로 spine 에 넣어 줘.
- 각 XHTML 에는 그 쪽의 그림(동영상에서 가장 선명한 장면을 골라 책 부분만 잘라 바르게 펴고 밝기를 맞춘 이미지) 1장과, 그 쪽에 인쇄된 글을 그대로 넣어 줘.
- 글은 한 글자도 바꾸거나 요약하지 말고 책에 적힌 대로 옮겨 줘. 그림 속 글씨도 본문이면 포함해 줘. 손가락이나 그림자는 지워 줘.
- 표지 이미지는 manifest 에 properties="cover-image" 로 표시해 줘.
- 제목과 지은이는 표지에서 읽어서 메타데이터(dc:title, dc:creator)에 넣고, 언어는 ko 로 해 줘.
- 글자를 읽기 어려운 쪽이 있으면 짐작해서 채우지 말고 몇 쪽인지 알려 줘.
- 다 만들면 동영상과 같은 폴더에 "책 제목.epub" 으로 저장하고, 저장한 위치를 알려 줘.`;

function viewGuide() {
  $app.innerHTML = `
    <h1>📷 종이 동화책을 ebook 으로 만들기</h1>
    <p class="hint">집에 있는 동화책을 휴대폰으로 동영상으로 찍고, <strong>Claude 데스크톱 앱</strong>이나 <strong>Antigravity(Gemini)</strong> 에 그 동영상의 위치를 알려 주며 EPUB 으로 만들어 달라고 하면 돼요. 만든 파일을 서재에 올리면 엄마 목소리로 읽어 줄 수 있어요.</p>

    <div class="card warn-card">
      <h2>⚠️ 먼저 꼭 읽어 주세요 — 저작권</h2>
      <ul class="guide-list">
        <li><strong>내가 구매한 책</strong>을 <strong>우리 가족이 집에서 보려고</strong> ebook 으로 만드는 것은 괜찮아요. 저작권법 제30조의 '사적 이용을 위한 복제'에 해당해요.</li>
        <li>하지만 이렇게 만든 ebook 을 <strong>다른 사람에게 주거나, 인터넷·단톡방·카페에 올리거나, 판매하면 저작권법 위반</strong>이에요. 친한 친구나 다른 가족에게 파일을 보내는 것도 마찬가지예요.</li>
        <li>저작권 침해는 5년 이하의 징역 또는 5천만 원 이하의 벌금에 처해질 수 있어요 (저작권법 제136조).</li>
        <li>어린이집·유치원·학원 등에서 여러 아이에게 들려주는 것은 '가정 안의 사적 이용'을 넘어설 수 있으니 조심해 주세요.</li>
        <li>이 앱에 올린 책은 <strong>나만 볼 수 있어요.</strong> 다른 사용자에게 보이지 않아요.</li>
      </ul>
      <p class="hint">이 안내는 일반적인 내용이며 법률 자문이 아니에요. 궁금한 점은 한국저작권위원회(국번 없이 1800-5455)에 문의할 수 있어요.</p>
    </div>

    <div class="card">
      <h2>1. 동영상 찍기</h2>
      <ul class="guide-list">
        <li>밝은 곳에서, 책을 책상 위에 평평하게 펴 주세요. 형광등 빛이 종이에 반사되지 않는 방향이 좋아요.</li>
        <li>휴대폰은 책 바로 위에서 내려다보게 들어 주세요. 거치대가 있으면 훨씬 깔끔해요.</li>
        <li><strong>표지부터 시작해서 한 쪽씩 넘기며</strong> 찍어 주세요. 쪽마다 <strong>2~3초씩 멈춰서</strong> 글자가 또렷하게 보이게 해 주세요.</li>
        <li>펼친 두 쪽이 화면에 다 들어오게 하고, 손가락이 글자를 가리지 않게 해 주세요.</li>
        <li>마지막 쪽과 뒤표지까지 찍으면 끝이에요. 그림책 한 권이면 보통 1~3분이면 돼요.</li>
      </ul>
    </div>

    <div class="card">
      <h2>2. 동영상을 PC 로 옮기기</h2>
      <ul class="guide-list">
        <li>찍은 동영상을 <strong>Claude 데스크톱 앱이나 Antigravity 가 설치된 PC</strong>로 옮겨 주세요. USB 케이블, 카카오톡 PC 버전의 '나에게 보내기', 구글 드라이브 같은 클라우드 중 편한 방법을 쓰면 돼요.</li>
        <li>알아보기 쉬운 폴더(예: <code>문서\\동화책</code>)에 저장해 두세요.</li>
        <li>파일 탐색기에서 동영상을 <strong>마우스 오른쪽 버튼으로 누르고 '경로로 복사'</strong>를 고르면 파일 위치가 복사돼요. (단축키 <code>Ctrl + Shift + C</code>) Mac 에서는 Finder 에서 <code>Option</code> 키를 누른 채 오른쪽 버튼 → '경로 이름 복사'를 골라요.</li>
      </ul>
    </div>

    <div class="card">
      <h2>3. AI 에게 만들어 달라고 하기</h2>
      <p>동영상은 채팅창에 첨부하는 게 아니라, <strong>AI 에게 동영상 파일의 위치(경로)를 알려 줘야</strong> 만들어 줘요. 아래 둘 중 편한 것을 쓰세요.</p>
      <ul class="guide-list">
        <li><strong>Claude 데스크톱 앱</strong> (<a href="https://claude.ai/download" target="_blank" rel="noopener">claude.ai/download</a>) — 요청 문장을 붙여 넣고 보내요.</li>
        <li><strong>Antigravity (Gemini)</strong> (<a href="https://antigravity.google" target="_blank" rel="noopener">antigravity.google</a>) — 동영상이 있는 폴더를 열고, 에이전트 채팅에 요청 문장을 붙여 넣고 보내요.</li>
      </ul>
      <ul class="guide-list">
        <li>아래 요청 문장을 복사해서 붙여 넣고, 첫 줄의 괄호 부분을 지우고 방금 복사한 동영상 경로를 넣어 주세요.</li>
        <li>AI 가 파일을 읽거나 저장하거나 명령을 실행해도 되는지 물으면 허용해 주세요. 책 한 권에 몇 분쯤 걸려요.</li>
      </ul>
      <pre class="prompt-box" id="prompt">${esc(EBOOK_PROMPT)}</pre>
      <button id="copy-prompt">📋 요청 문장 복사하기</button>
    </div>

    <div class="card">
      <h2>4. 확인하고 서재에 올리기</h2>
      <ul class="guide-list">
        <li>AI 가 알려 준 위치에서 .epub 파일을 찾아요. (보통 동영상과 같은 폴더)</li>
        <li>서재에서 <strong>＋ 동화책 올리기 (EPUB)</strong> 를 눌러 올려요.</li>
        <li>책을 열어 쪽마다 그림과 글이 맞는지 확인해 주세요. AI 가 글자를 잘못 읽을 수 있어요. 틀린 곳이 있으면 같은 대화에서 AI 에게 몇 쪽이 어떻게 틀렸는지 알려 주고 고쳐 달라고 한 뒤 다시 올려 주세요.</li>
        <li>엄마 목소리가 준비되어 있으면 <strong>엄마 목소리로 준비하기</strong> 를 눌러요.</li>
      </ul>
      <a class="btn" href="#/">서재로 가기</a>
    </div>`;
  $app.querySelector('#copy-prompt').onclick = async () => {
    try { await navigator.clipboard.writeText(EBOOK_PROMPT); toast('요청 문장을 복사했어요!'); }
    catch {
      const r = document.createRange(); r.selectNodeContents($app.querySelector('#prompt'));
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      toast('문장을 선택해 두었어요. 복사해서 쓰세요.');
    }
  };
}

// ───────────────────────── 엄마 목소리 녹음 ─────────────────────────
async function viewVoice() {
  let data = await api('/api/voice');
  const sentences = data.script.flatMap(p => p.sentences.map(s => ({ ...s, part: p.title })));
  let cur = (sentences.find(s => !data.recorded[s.id]) || sentences[0]).id;
  let stream = null, recorder = null, chunks = [], startedAt = 0, audioCtx = null, meterRaf = 0, player = null;

  const locked = () => ['submitted', 'training'].includes(data.status);

  function render() {
    const s = sentences.find(x => x.id === cur);
    const doneCount = Object.keys(data.recorded).length;
    const minSec = data.minMinutes * 60;
    const pct = Math.min(100, data.recordedSeconds / minSec * 100);
    const stepIdx = { recording: 0, failed: 0, submitted: 1, training: 2, ready: 3 }[data.status];
    $app.innerHTML = `
      <h1>엄마 목소리 만들기</h1>
      <p class="sub">아래 문장들을 아이에게 동화를 읽어 주듯 편하게 읽어 주세요. 녹음한 목소리로 엄마만의 AI 목소리를 만들어요.</p>

      <div class="card">
        <div class="row"><h2 style="margin:0">진행 상황</h2><div class="spacer"></div>${badge(data.status)}</div>
        <div class="steps">
          ${['① 녹음하기', `② 학습 예약 (매일 ${data.trainingTime})`, '③ GPU로 학습', '④ 엄마 목소리 완성'].map((t, i) =>
            `<div class="step ${i < stepIdx ? 'done' : i === stepIdx ? 'on' : ''}">${t}</div>`).join('')}
        </div>
        ${data.status === 'training' && data.job?.progress ? `<p class="hint" style="margin:12px 0 0">지금: ${esc(data.job.progress)}</p>` : ''}
        ${data.status === 'failed' && data.error ? `<p class="err-text" style="margin:12px 0 0">${esc(data.error)}</p>` : ''}
        ${data.status === 'ready' ? `<p class="hint" style="margin:12px 0 0">${esc(data.trainedAt || '')}에 완성된 목소리(버전 ${data.modelVersion})를 쓰고 있어요. 녹음을 더 하거나 바꾼 뒤 다시 제출하면 새로 학습해요.</p>` : ''}
        ${!data.gpuConfigured ? `<div class="card" style="background:var(--warn-soft);box-shadow:none;margin:16px 0 0;padding:14px 16px">
          ⚙️ 엄마 목소리를 만들려면 <strong>내 RunPod(GPU)와 허깅페이스 계정</strong>을 먼저 등록해야 해요.
          <a href="#/gpu">GPU 설정하러 가기</a></div>` : ''}
        <div style="margin:18px 0 8px" class="row">
          <strong>녹음 ${fmtMin(data.recordedSeconds)}</strong><span class="hint">/ 최소 ${data.minMinutes}분 · ${doneCount}/${sentences.length}문장</span>
        </div>
        <div class="progress"><div style="width:${pct}%"></div></div>
        <div class="row" style="margin-top:16px">
          ${data.status === 'submitted' ? '<button class="btn-plain" id="unsubmit">예약 취소하고 녹음 더 하기</button>'
            : locked() ? '' : `<button id="submit" ${data.recordedSeconds < minSec || !data.gpuConfigured ? 'disabled' : ''}>${data.status === 'ready' ? '새 녹음으로 다시 학습하기' : '이 녹음으로 엄마 목소리 만들기'}</button>`}
          ${!locked() && data.recordedSeconds < minSec ? `<span class="hint">${fmtMin(minSec - data.recordedSeconds)} 더 녹음하면 제출할 수 있어요.</span>` : ''}
        </div>
      </div>

      <div class="card studio">
        <div class="part">${esc(s.part)} · ${s.id}번째 문장</div>
        <div class="sentence">${esc(s.text)}</div>
        <div class="row" style="justify-content:center;gap:18px">
          <button class="btn-plain nav" id="prev" ${cur <= 1 ? 'disabled' : ''}>◀ 이전</button>
          <button class="rec-btn" id="rec" ${locked() ? 'disabled' : ''}>● 녹음</button>
          <button class="btn-plain nav" id="next" ${cur >= sentences.length ? 'disabled' : ''}>다음 ▶</button>
        </div>
        <div class="meter"><div id="lvl"></div></div>
        <div class="row" style="justify-content:center;margin-top:14px;min-height:40px">
          ${data.recorded[cur] ? `<span class="badge ok">녹음됨 · ${data.recorded[cur].toFixed(1)}초</span>
            <button class="btn-ghost btn-sm" id="play">▶ 들어보기</button>
            ${locked() ? '' : '<button class="btn-danger btn-sm" id="del">지우기</button>'}` : '<span class="hint">스페이스바로 녹음 시작·정지를 할 수 있어요.</span>'}
        </div>
      </div>

      <div class="card">
        <h2>녹음 잘하는 방법</h2>
        <ul class="tips">
          <li>조용한 방에서, 마이크(휴대폰)와 입 사이를 한 뼘쯤 두고 녹음해 주세요.</li>
          <li>TV, 음악, 선풍기 소리가 없을수록 목소리가 깨끗하게 만들어져요.</li>
          <li>평소 아이에게 읽어 주는 말투 그대로, 대사는 실감 나게 읽어 주세요.</li>
          <li>틀리게 읽었으면 다시 녹음하면 돼요. 여러 날에 나눠서 녹음해도 괜찮아요.</li>
        </ul>
      </div>

      <div class="card">
        <h2>전체 문장</h2>
        ${data.script.map(p => `
          <p class="hint" style="margin:14px 0 8px;font-weight:700">${esc(p.title)}</p>
          <div class="grid-sents">${p.sentences.map(x =>
            `<button data-sid="${x.id}" class="${data.recorded[x.id] ? 'done' : ''} ${x.id === cur ? 'current' : ''}" title="${esc(x.text)}">${x.id}</button>`).join('')}</div>`).join('')}
      </div>`;

    $app.querySelector('#rec').onclick = toggleRec;
    $app.querySelector('#prev').onclick = () => go(cur - 1);
    $app.querySelector('#next').onclick = () => go(cur + 1);
    $app.querySelector('#play')?.addEventListener('click', play);
    $app.querySelector('#del')?.addEventListener('click', async () => {
      data = { ...data, ...(await api(`/api/voice/recordings/${cur}`, { method: 'DELETE' })) };
      render();
    });
    $app.querySelector('#submit')?.addEventListener('click', async () => {
      if (!confirm(`지금까지 녹음한 목소리로 학습을 예약할까요?\n매일 ${data.trainingTime}에 학습이 시작되고, 학습 중에는 녹음을 바꿀 수 없어요.`)) return;
      try { data = { ...data, ...(await api('/api/voice/submit', { method: 'POST' })) }; toast('학습이 예약되었어요!'); render(); }
      catch (e) { toast(e.message, true); }
    });
    $app.querySelector('#unsubmit')?.addEventListener('click', async () => {
      data = { ...data, ...(await api('/api/voice/unsubmit', { method: 'POST' })) };
      render();
    });
    $app.querySelectorAll('[data-sid]').forEach(b => b.onclick = () => go(Number(b.dataset.sid)));
  }

  function go(id) {
    if (recorder?.state === 'recording') return;
    if (id < 1 || id > sentences.length) return;
    cur = id;
    render();
    $app.querySelector('.studio').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function play() {
    player?.pause();
    player = new Audio(`/api/voice/recordings/${cur}/audio?t=${Date.now()}`);
    player.play();
  }

  async function ensureStream() {
    if (stream) return stream;
    // AI 학습에는 가공되지 않은 원음이 좋으므로 잡음 제거·자동 음량을 끈다
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    audioCtx = new AudioContext();
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    const loop = () => {
      analyser.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      const el = document.getElementById('lvl');
      if (el) {
        el.style.width = `${Math.min(100, peak / 128 * 160)}%`;
        el.style.background = peak > 120 ? 'var(--bad)' : 'var(--ok)';
      }
      meterRaf = requestAnimationFrame(loop);
    };
    loop();
    return stream;
  }

  async function toggleRec() {
    if (locked()) return;
    if (recorder?.state === 'recording') { recorder.stop(); return; }
    try { await ensureStream(); }
    catch { toast('마이크를 쓸 수 있게 허용해 주세요.', true); return; }
    const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find(t => MediaRecorder.isTypeSupported(t)) || '';
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 128000 } : undefined);
    chunks = [];
    recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
    recorder.onstop = async () => {
      const duration = (performance.now() - startedAt) / 1000;
      const btn = $app.querySelector('#rec');
      btn.classList.remove('recording');
      btn.textContent = '저장 중';
      btn.disabled = true;
      if (duration < 1) { toast('너무 짧아요. 문장을 끝까지 읽어 주세요.', true); render(); return; }
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      const fd = new FormData();
      fd.append('duration', duration.toFixed(2));
      fd.append('audio', blob, `s${cur}`);
      try {
        data = { ...data, ...(await api(`/api/voice/recordings/${cur}`, { method: 'PUT', body: fd })) };
        // 다음 녹음 안 된 문장으로 이동
        const next = sentences.find(x => x.id > cur && !data.recorded[x.id]) || sentences.find(x => !data.recorded[x.id]);
        if (next) cur = next.id;
        toast('저장했어요 👍');
      } catch (e) { toast(e.message, true); }
      render();
    };
    recorder.start();
    startedAt = performance.now();
    const btn = $app.querySelector('#rec');
    btn.classList.add('recording');
    btn.textContent = '■ 멈춤';
  }

  const onKey = e => {
    if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'BUTTON'].includes(document.activeElement?.tagName)) { e.preventDefault(); toggleRec(); }
    else if (e.code === 'Space' && document.activeElement?.tagName === 'BUTTON') { e.preventDefault(); document.activeElement.blur(); toggleRec(); }
  };
  document.addEventListener('keydown', onKey);

  // 학습 중이면 상태를 주기적으로 새로 고침
  const poll = setInterval(async () => {
    if (!['submitted', 'training'].includes(data.status) || recorder?.state === 'recording') return;
    const fresh = await api('/api/voice').catch(() => null);
    if (fresh && (fresh.status !== data.status || fresh.job?.progress !== data.job?.progress)) { data = fresh; render(); }
  }, 10000);

  cleanup = () => {
    document.removeEventListener('keydown', onKey);
    clearInterval(poll);
    cancelAnimationFrame(meterRaf);
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(t => t.stop());
    audioCtx?.close();
    player?.pause();
  };
  render();
}

// ───────────────────────── 동화 읽기 ─────────────────────────
async function viewReader(bookId) {
  document.body.classList.add('reading');
  let data = await api(`/api/books/${bookId}`);
  let idx = 0;
  let playing = false;
  let audio = new Audio();
  let pollTimer = null;
  const synthVoice = () => speechSynthesis.getVoices().find(v => v.lang?.startsWith('ko'));

  function render() {
    const p = data.pages[idx];
    const total = data.pages.length;
    const missing = data.pages.filter(x => x.text.trim() && !x.audio).length;
    const job = data.synthJob;
    const preparing = job && ['queued', 'running'].includes(job.status);
    let note = '';
    if (data.voiceStatus === 'ready') {
      if (preparing) note = job.status === 'queued'
        ? `다른 책과 함께 엄마 목소리로 준비하려고 잠깐 기다리는 중이에요. 그동안은 기본 목소리로 읽어요.`
        : `엄마 목소리로 준비하고 있어요… (${esc(job.progress || '')}) 그동안은 기본 목소리로 읽어요.`;
      else if (missing) note = `<button class="btn-ghost btn-sm" id="synth">✨ 이 책을 엄마 목소리로 준비하기</button>`;
      else note = `💛 엄마 목소리로 읽어요${data.mock ? ' (모의 모드: 실제 목소리 대신 신호음)' : ''}`;
      if (job?.status === 'failed' && missing && !preparing) note += `<div class="err-text" style="margin:6px auto 0">지난번 준비에 실패했어요. 다시 눌러 주세요.</div>`;
    } else {
      note = '엄마 목소리가 아직 없어서 기본 목소리로 읽어요. <a href="#/voice">엄마 목소리 만들기</a>';
    }
    $app.innerHTML = `
      <div class="reader">
        <div class="reader-top">
          <a class="btn btn-plain btn-sm" href="#/">← 서재</a>
          <div class="title">${esc(data.book.title)}</div>
          ${data.book.mine || me.isAdmin ? '<button class="btn-plain btn-sm" id="delbook">책 지우기</button>' : ''}
        </div>
        <div class="reader-page">
          ${p.image ? `<img src="${p.image}" alt="">` : ''}
          ${p.text ? `<div class="reader-text ${playing ? 'speaking' : ''}">${esc(p.text)}</div>` : ''}
        </div>
        <div class="voice-note">${note}</div>
        <div class="reader-bar">
          <button class="btn-plain nav" id="prev" ${idx === 0 ? 'disabled' : ''} aria-label="이전 쪽">◀</button>
          <span class="pageno">${idx + 1} / ${total}</span>
          <button class="play" id="play">${playing ? '⏸ 잠깐 멈춤' : idx === 0 ? '▶ 읽어 주세요' : '▶ 계속 읽기'}</button>
          <span class="pageno"></span>
          <button class="btn-plain nav" id="next" ${idx >= total - 1 ? 'disabled' : ''} aria-label="다음 쪽">▶</button>
        </div>
      </div>`;
    $app.querySelector('#prev').onclick = () => turn(idx - 1);
    $app.querySelector('#next').onclick = () => turn(idx + 1);
    $app.querySelector('#play').onclick = () => (playing ? stop() : start());
    $app.querySelector('#synth')?.addEventListener('click', prepare);
    $app.querySelector('#delbook')?.addEventListener('click', async () => {
      if (!confirm(`「${data.book.title}」을(를) 서재에서 지울까요?`)) return;
      await api(`/api/books/${bookId}`, { method: 'DELETE' });
      location.hash = '#/';
    });
  }

  function stopSound() {
    audio.onended = null;
    audio.pause();
    speechSynthesis.cancel();
  }

  function speakPage() {
    const p = data.pages[idx];
    const done = () => {
      if (!playing) return;
      if (idx < data.pages.length - 1) setTimeout(() => { if (playing) { idx++; render(); speakPage(); } }, 900);
      else { playing = false; render(); }
    };
    if (!p.text.trim()) { setTimeout(done, 2500); return; }
    if (p.audio) {
      audio.src = p.audio;
      audio.onended = done;
      audio.play().catch(() => { playing = false; render(); });
    } else {
      const u = new SpeechSynthesisUtterance(p.text);
      u.lang = 'ko-KR';
      u.rate = 0.9;
      const v = synthVoice();
      if (v) u.voice = v;
      u.onend = done;
      speechSynthesis.speak(u);
    }
  }

  function start() { playing = true; render(); speakPage(); }
  function stop() { playing = false; stopSound(); render(); }
  function turn(i) {
    if (i < 0 || i >= data.pages.length) return;
    stopSound();
    idx = i;
    render();
    if (playing) speakPage();
  }

  async function refresh() {
    data = await api(`/api/books/${bookId}`);
    render();
    const j = data.synthJob;
    if (j && ['queued', 'running'].includes(j.status)) pollTimer = setTimeout(refresh, 3000);
  }

  async function prepare() {
    try {
      await api(`/api/books/${bookId}/synthesize`, { method: 'POST' });
      toast('엄마 목소리로 준비를 시작했어요!');
      refresh();
    } catch (e) { toast(e.message, true); }
  }

  const onKey = e => {
    if (e.key === 'ArrowRight') turn(idx + 1);
    else if (e.key === 'ArrowLeft') turn(idx - 1);
    else if (e.code === 'Space') { e.preventDefault(); playing ? stop() : start(); }
  };
  document.addEventListener('keydown', onKey);
  // 휴대폰에서 좌우로 밀어 책장 넘기기
  let touchX = null;
  const onTouchStart = e => (touchX = e.touches[0].clientX);
  const onTouchEnd = e => {
    if (touchX === null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    if (Math.abs(dx) > 60) turn(idx + (dx < 0 ? 1 : -1));
    touchX = null;
  };
  $app.addEventListener('touchstart', onTouchStart, { passive: true });
  $app.addEventListener('touchend', onTouchEnd);

  cleanup = () => {
    playing = false;
    stopSound();
    clearTimeout(pollTimer);
    document.removeEventListener('keydown', onKey);
    $app.removeEventListener('touchstart', onTouchStart);
    $app.removeEventListener('touchend', onTouchEnd);
  };
  render();
  if (data.synthJob && ['queued', 'running'].includes(data.synthJob.status)) pollTimer = setTimeout(refresh, 3000);
}

// ───────────────────────── 내 GPU 설정 ─────────────────────────
async function viewGpu() {
  let g = await api('/api/gpu');
  let catalog = null;
  const usd = n => '$' + Number(n).toFixed(2);

  function render() {
    const status = g.mock ? '<span class="badge warn">모의 모드 (서버 설정)</span>'
      : g.verifiedAt ? '<span class="badge ok">확인됨</span>'
      : g.configured ? '<span class="badge bad">확인 실패</span>' : '<span class="badge idle">미등록</span>';
    $app.innerHTML = `
      <h1>GPU 설정</h1>
      <p class="sub">엄마 목소리 학습과 동화 음성 만들기는 <strong>내 RunPod 계정의 GPU</strong>로 하고, 만든 모델은 <strong>내 허깅페이스 비공개 저장소</strong>에 보관해요.
        GPU 는 작업할 때만 켜지고, 작업이 끝나면 Pod 가 바로 삭제되어 추가 요금이 나가지 않아요.</p>

      <div class="card">
        <div class="row"><h2 style="margin:0">내 계정 연결</h2><div class="spacer"></div>${status}</div>
        ${g.verifyError ? `<p class="err-text" style="max-width:none">${esc(g.verifyError)}</p>` : ''}
        <form id="f" style="margin-top:14px" autocomplete="off">
          <label class="field">RunPod API 키 ${g.runpodKey ? `<span class="hint">(등록됨 ${esc(g.runpodKey)} · 바꿀 때만 입력)</span>` : ''}
            <input type="password" name="runpodKey" placeholder="rpa_…" autocomplete="new-password"></label>
          <label class="field">허깅페이스 토큰 (쓰기 권한) ${g.hfToken ? `<span class="hint">(등록됨 ${esc(g.hfToken)} · 바꿀 때만 입력)</span>` : ''}
            <input type="password" name="hfToken" placeholder="hf_…" autocomplete="new-password"></label>
          <label class="field">허깅페이스 비공개 저장소
            <input type="text" name="hfRepo" placeholder="내계정/momreads-voice" value="${esc(g.hfRepo)}"></label>
          <label class="switch"><input type="checkbox" name="community" ${g.cloud === 'COMMUNITY' ? 'checked' : ''}> 커뮤니티 클라우드도 사용 (더 싸지만 안정성은 낮음)</label>
          <div class="row"><button>저장하고 확인</button>
            ${g.configured ? '<button type="button" class="btn-ghost" id="sweep">남은 Pod 정리</button><button type="button" class="btn-danger" id="del">연결 해제</button>' : ''}</div>
        </form>
      </div>

      <div class="card">
        <div class="row"><h2 style="margin:0">사용할 GPU (위에서부터 시도)</h2><div class="spacer"></div>
          ${g.configured ? '<button class="btn-ghost btn-sm" id="load-cat">내 계정의 GPU·가격 불러오기</button>' : ''}</div>
        <ol id="gpu-list" style="line-height:2;margin:12px 0">${g.gpuIds.map(id => `<li>${esc(id)}</li>`).join('')}</ol>
        <div id="cat"></div>
      </div>

      <div class="card">
        <h2>처음 한 번 준비하기</h2>
        <ol class="tips" style="color:var(--ink)">
          <li><a href="https://www.runpod.io/" target="_blank" rel="noopener">RunPod</a> 가입 → Billing 에서 크레딧 충전 ($10 이면 충분해요)</li>
          <li>RunPod → Settings → API Keys → <strong>Create API Key</strong>. 권한은 <strong>Pods 읽기·쓰기</strong>와 <strong>Catalog 읽기</strong></li>
          <li><a href="https://huggingface.co/new" target="_blank" rel="noopener">허깅페이스</a>에서 <strong>비공개(Private)</strong> 모델 저장소 만들기 (예: momreads-voice). 없으면 여기서 저장할 때 자동으로 만들어요</li>
          <li>허깅페이스 → Settings → Access Tokens → <strong>Fine-grained</strong> 토큰, 위 저장소에만 <strong>Write</strong> 권한</li>
        </ol>
        <p class="hint">키와 토큰은 서버에 암호화해서 보관하고, 화면에는 끝 4자리만 보여 줘요. 첫 학습 때 GPU 실행 환경을 설치해 내 저장소에 저장해 두므로(15~25분), 두 번째부터는 몇 분 만에 시작해요.</p>
      </div>

      ${g.recentPods.length ? `<div class="card"><h2>최근 GPU 사용</h2><div class="table-wrap"><table>
        <tr><th>작업</th><th>GPU</th><th>시간</th><th>예상 비용</th><th>Pod</th></tr>
        ${g.recentPods.map(j => {
          const mins = podMinutes(j);
          return `<tr>
          <td>${j.type === 'train' ? '목소리 학습' : '동화 음성'} <span class="hint">#${j.id} ${esc(j.status)}</span></td>
          <td>${esc(j.gpu || '')}</td><td>${mins != null ? mins + '분' : ''}</td>
          <td>${j.cost_per_hr && mins != null ? usd(j.cost_per_hr * mins / 60) : ''}</td>
          <td>${j.pod_deleted_at ? '<span class="badge ok">삭제됨</span>' : ['queued', 'running'].includes(j.status) ? '<span class="badge warn">실행 중</span>' : '<span class="badge bad">삭제 대기</span>'}</td>
        </tr>`;
        }).join('')}</table></div></div>` : ''}`;

    $app.querySelector('#f').onsubmit = async e => {
      e.preventDefault();
      const f = new FormData(e.target);
      const body = { runpodKey: f.get('runpodKey'), hfToken: f.get('hfToken'), hfRepo: f.get('hfRepo'), cloud: f.has('community') ? 'COMMUNITY' : 'SECURE' };
      toast('확인하는 중…');
      try {
        g = await api('/api/gpu', { method: 'PUT', body });
        toast(g.repoCreated ? '확인했어요! 비공개 저장소도 만들었어요.' : g.verifiedAt ? '확인했어요!' : '저장했어요. 나머지 항목도 입력해 주세요.');
      } catch (err) { toast(err.message, true); g = await api('/api/gpu'); }
      render();
    };
    $app.querySelector('#sweep')?.addEventListener('click', async () => {
      try {
        const r = await api('/api/gpu/sweep', { method: 'POST' });
        toast(r.deleted ? `남아 있던 Pod ${r.deleted}개를 지웠어요.` : '남아 있는 Pod 가 없어요.');
      } catch (err) { toast(err.message, true); }
    });
    $app.querySelector('#del')?.addEventListener('click', async () => {
      if (!confirm('RunPod·허깅페이스 연결을 해제할까요? 진행 중인 GPU 작업은 취소되고 Pod 는 삭제돼요. (허깅페이스의 모델은 그대로 남아요)')) return;
      g = await api('/api/gpu', { method: 'DELETE' });
      render();
    });
    $app.querySelector('#load-cat')?.addEventListener('click', loadCatalog);
    if (catalog) renderCatalog();
  }

  async function loadCatalog() {
    try { catalog = (await api('/api/gpu/catalog')).gpus; renderCatalog(); }
    catch (err) { toast(err.message, true); }
  }

  function renderCatalog() {
    const selected = new Set(g.gpuIds);
    const price = c => {
      const p = g.cloud === 'COMMUNITY' ? (c.price?.community || c.price?.secure) : c.price?.secure;
      return p ? usd(p) + '/시간' : '-';
    };
    $app.querySelector('#cat').innerHTML = `<p class="hint">쓸 GPU 를 고르세요 (VRAM 16GB 이상, 24GB 권장). 고른 순서대로 시도해요.</p>
      <div class="table-wrap"><table><tr><th></th><th>GPU</th><th>VRAM</th><th>가격</th></tr>
      ${catalog.map(c => `<tr><td><input type="checkbox" data-gpu="${esc(c.id)}" ${selected.has(c.id) ? 'checked' : ''}></td>
        <td>${esc(c.name || c.id)}</td><td>${c.memory}GB</td><td>${price(c)}</td></tr>`).join('')}</table></div>
      <button style="margin-top:12px" id="save-gpus">이 GPU 들로 저장</button>`;
    const order = [...g.gpuIds];
    $app.querySelectorAll('[data-gpu]').forEach(cb => cb.onchange = () => {
      const id = cb.dataset.gpu;
      const i = order.indexOf(id);
      if (cb.checked && i < 0) order.push(id);
      if (!cb.checked && i >= 0) order.splice(i, 1);
      $app.querySelector('#gpu-list').innerHTML = order.map(x => `<li>${esc(x)}</li>`).join('');
    });
    $app.querySelector('#save-gpus').onclick = async () => {
      if (!order.length) return toast('GPU 를 하나 이상 골라 주세요.', true);
      g = await api('/api/gpu', { method: 'PUT', body: { gpuIds: order } });
      toast('저장했어요.');
      render();
    };
  }

  render();
}

function podMinutes(j) {
  if (!j.started_at) return null;
  const end = j.pod_deleted_at || j.finished_at;
  const t = s => Date.parse(s.replace(' ', 'T') + 'Z');
  return end ? Math.max(1, Math.round((t(end) - t(j.started_at)) / 60000)) : null;
}

// ───────────────────────── 관리자 ─────────────────────────
async function viewAdmin() {
  if (!me.isAdmin) { location.hash = '#/'; return; }
  const d = await api('/api/admin/overview');
  const s = d.settings;
  const jobStatus = { queued: ['대기', 'idle'], running: ['진행 중', 'warn'], done: ['완료', 'ok'], failed: ['실패', 'bad'] };
  $app.innerHTML = `
    <h1>관리</h1>
    <p class="sub">서버 시각: ${esc(d.serverTime)} · GPU: ${d.mock ? '<span class="badge warn">모의 모드</span>' : '<span class="badge ok">사용자별 RunPod Pod</span>'}</p>

    <div class="card">
      <h2>GPU 작업 설정 (모든 사용자 공통)</h2>
      <form id="settings">
        <label class="switch"><input type="checkbox" name="training_enabled" ${s.training_enabled === '1' ? 'checked' : ''}> 매일 정해진 시각에 자동 학습</label>
        <div class="settings-grid">
          <label class="field">학습 시작 시각<input type="time" name="training_time" value="${esc(s.training_time)}"></label>
          <label class="field">한 번에 학습할 최대 인원<input type="number" name="training_max_per_run" min="1" value="${esc(s.training_max_per_run)}"></label>
          <label class="field">제출 최소 녹음(분)<input type="number" name="min_recorded_minutes" min="0" value="${esc(s.min_recorded_minutes)}"></label>
          <label class="field">SoVITS 학습 epoch<input type="number" name="sovits_epochs" min="1" value="${esc(s.sovits_epochs)}"></label>
          <label class="field">GPT 학습 epoch<input type="number" name="gpt_epochs" min="1" value="${esc(s.gpt_epochs)}"></label>
          <label class="field">합성 묶음 대기(초)<input type="number" name="synth_batch_wait_sec" min="0" value="${esc(s.synth_batch_wait_sec)}"></label>
          <label class="field">합성 Pod 하나의 최대 쪽수<input type="number" name="synth_batch_max_pages" min="1" value="${esc(s.synth_batch_max_pages)}"></label>
          <label class="field">학습 Pod 최대 시간(시간)<input type="number" name="train_max_hours" min="1" value="${esc(s.train_max_hours)}"></label>
          <label class="field">합성 Pod 기본 최대(분)<input type="number" name="synth_max_minutes_base" min="5" value="${esc(s.synth_max_minutes_base)}"></label>
          <label class="field">합성 쪽당 추가 시간(초)<input type="number" name="synth_max_seconds_per_page" min="1" value="${esc(s.synth_max_seconds_per_page)}"></label>
        </div>
        <div class="row">
          <button>저장</button>
          <button type="button" class="btn-ghost" id="train-now">예약된 학습 지금 실행</button>
          <button type="button" class="btn-ghost" id="synth-now">대기 중인 합성 지금 보내기</button>
          <button type="button" class="btn-ghost" id="sweep-all">모든 사용자의 남은 Pod 정리</button>
          <span class="hint">마지막 자동 실행일: ${esc(s.training_last_run || '없음')}</span>
        </div>
      </form>
    </div>

    <div class="card">
      <h2>사용자 (${d.users.length})</h2>
      <div class="table-wrap"><table>
        <tr><th>Begent 계정</th><th>이름</th><th>녹음</th><th>목소리</th><th>GPU 설정</th><th>책</th><th></th></tr>
        ${d.users.map(u => `<tr>
          <td>${esc(u.username || '')}<div class="hint">${esc(u.email || '')}</div>${u.is_admin ? '<span class="badge idle">관리자</span>' : ''}</td>
          <td>${esc(u.name)}${u.child_name ? ` <span class="hint">(${esc(u.child_name)})</span>` : ''}</td>
          <td>${fmtMin(u.recorded_seconds)}</td>
          <td>${badge(u.voice_status)}${u.model_version ? ` <span class="hint">v${u.model_version}</span>` : ''}</td>
          <td>${u.gpu_verified_at ? '<span class="badge ok">확인됨</span>' : u.gpu_configured ? '<span class="badge bad">확인 실패</span>' : '<span class="badge idle">없음</span>'}</td>
          <td>${u.book_count}</td>
          <td>${['failed', 'training', 'submitted'].includes(u.voice_status) ? `<button class="btn-plain btn-sm" data-reset="${u.id}">상태 초기화</button>` : ''}</td>
        </tr>`).join('')}
      </table></div>
    </div>

    <div class="card">
      <h2>GPU 작업 (최근 50개)</h2>
      <div class="table-wrap"><table>
        <tr><th>#</th><th>종류</th><th>사용자</th><th>상태</th><th>진행</th><th>GPU / Pod</th><th>시작 / 종료</th><th></th></tr>
        ${d.jobs.map(j => { const [t, c] = jobStatus[j.status] || [j.status, 'idle']; return `<tr>
          <td>${j.id}${j.runpod_id && j.type === 'synth' ? `<div class="hint" title="같은 RunPod 작업">묶음 ${esc(j.runpod_id.slice(0, 6))}</div>` : ''}</td>
          <td>${j.type === 'train' ? '목소리 학습' : '동화 음성 합성'}${j.book_title ? `<div class="hint">${esc(j.book_title)}</div>` : ''}</td>
          <td>${esc(j.email)}</td>
          <td><span class="badge ${c}">${t}</span>${j.error ? `<div class="err-text">${esc(j.error)}</div>` : ''}</td>
          <td>${esc(j.progress || '')}</td>
          <td>${esc(j.gpu || '')}${j.cost_per_hr ? ` <span class="hint">${'$' + j.cost_per_hr}/h</span>` : ''}<div class="hint">${j.pod_id ? esc(j.pod_id) + (j.pod_deleted_at ? ' · 삭제됨' : ' · 살아 있음') : ''}</div></td>
          <td class="hint">${esc(j.started_at || j.created_at)}<br>${esc(j.finished_at || '')}</td>
          <td>${['queued', 'running'].includes(j.status) ? `<button class="btn-danger btn-sm" data-cancel="${j.id}">취소</button>` : ''}</td>
        </tr>`; }).join('') || '<tr><td colspan="8" class="hint">아직 작업이 없어요.</td></tr>'}
      </table></div>
    </div>

    <div class="card">
      <h2>동화책 (${d.books.length})</h2>
      <div class="table-wrap"><table>
        <tr><th>제목</th><th>올린 사람</th><th>쪽수</th><th>모두에게 공개</th></tr>
        ${d.books.map(b => `<tr>
          <td><a href="#/read/${b.id}">${esc(b.title)}</a></td><td>${esc(b.owner)}</td><td>${b.page_count}</td>
          <td><input type="checkbox" data-pub="${b.id}" ${b.is_public ? 'checked' : ''}></td>
        </tr>`).join('')}
      </table></div>
    </div>`;

  $app.querySelector('#settings').onsubmit = async e => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = Object.fromEntries(f);
    body.training_enabled = f.has('training_enabled');
    try { await api('/api/admin/settings', { method: 'PUT', body }); toast('저장했어요.'); viewAdmin(); }
    catch (err) { toast(err.message, true); }
  };
  $app.querySelector('#train-now').onclick = async () => {
    const r = await api('/api/admin/train-now', { method: 'POST' });
    toast(r.started.length ? `${r.started.length}명의 학습을 시작했어요.` : '예약된 학습이 없어요.');
    viewAdmin();
  };
  $app.querySelector('#sweep-all').onclick = async () => {
    const r = await api('/api/admin/sweep-pods', { method: 'POST' });
    toast(r.deleted ? `남아 있던 Pod ${r.deleted}개를 지웠어요.` : '남아 있는 Pod 가 없어요.');
  };
  $app.querySelector('#synth-now').onclick = async () => {
    await api('/api/admin/synth-now', { method: 'POST' });
    toast('대기 중인 합성을 보냈어요.');
    viewAdmin();
  };
  $app.querySelectorAll('[data-cancel]').forEach(b => b.onclick = async () => {
    if (!confirm('이 작업을 취소할까요? 같은 묶음으로 보낸 다른 책도 함께 취소돼요.')) return;
    await api(`/api/admin/jobs/${b.dataset.cancel}/cancel`, { method: 'POST' });
    viewAdmin();
  });
  $app.querySelectorAll('[data-reset]').forEach(b => b.onclick = async () => {
    await api(`/api/admin/users/${b.dataset.reset}/reset-voice`, { method: 'POST' });
    viewAdmin();
  });
  $app.querySelectorAll('[data-pub]').forEach(c => c.onchange = async () => {
    if (c.checked && !confirm('이 책을 모든 사용자에게 공개할까요?\n\n구매한 책을 찍어 만든 ebook 을 공개하면 저작권법 위반이 돼요. 저작권자에게 허락을 받았거나 직접 만든 책만 공개해 주세요.')) { c.checked = false; return; }
    await api(`/api/books/${c.dataset.pub}`, { method: 'PATCH', body: { isPublic: c.checked } });
    toast(c.checked ? '모두에게 공개했어요.' : '공개를 해제했어요.');
  });
}

// ───────────────────────── 시작 ─────────────────────────
window.addEventListener('hashchange', route);
api('/api/me').then(r => {
  me = r.user;
  devLogin = r.devLogin;
  if (r.ssoAccountUrl) document.getElementById('nav-account').href = r.ssoAccountUrl;
  route();
}).catch(() => route());
