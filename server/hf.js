// 허깅페이스 Hub: 사용자의 토큰 확인, 비공개 저장소 준비.
// 학습한 엄마 목소리 모델과 GPU 실행 환경 묶음은 사용자 자신의 비공개 저장소에 둔다.
// HF_ENDPOINT 는 허깅페이스 도구들이 쓰는 표준 환경변수 (테스트 때만 바꾼다)
const HF = (process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/$/, '');

async function call(token, method, path, body) {
  const res = await fetch(`${HF}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'momreads/1.0' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* JSON 아님 */ }
  if (!res.ok) {
    const e = new Error(`HuggingFace ${res.status}: ${json?.error || text.slice(0, 200)}`);
    e.status = res.status;
    throw e;
  }
  return json;
}

export const whoami = token => call(token, 'GET', '/api/whoami-v2');

/**
 * 저장소가 있는지 보고 없으면 비공개로 만든다. 공개 저장소면 거부한다 (엄마 목소리 모델이 담기므로).
 * 토큰에 그 저장소 쓰기 권한이 있어야 한다.
 */
export async function ensurePrivateRepo(token, repoId) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoId)) throw new Error('저장소 이름은 "계정/저장소" 형식이어야 해요.');
  const me = await whoami(token);
  try {
    const info = await call(token, 'GET', `/api/models/${repoId}`);
    if (!info.private) throw new Error('저장소가 공개되어 있어요. 엄마 목소리가 담기므로 비공개(private) 저장소만 쓸 수 있어요.');
    return { user: me.name, created: false };
  } catch (e) {
    if (e.status !== 404 && e.status !== 401) throw e;
  }
  const [owner, name] = repoId.split('/');
  await call(token, 'POST', '/api/repos/create', {
    type: 'model', name, private: true, ...(owner !== me.name ? { organization: owner } : {}),
  });
  return { user: me.name, created: true };
}
