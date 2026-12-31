// 시험용 가짜 RunPod REST v2 + 허깅페이스 API (포트 3999)
//   node samples/fake-gpu-cloud.mjs
//   RUNPOD_API_BASE=http://localhost:3999 HF_ENDPOINT=http://localhost:3999/hf DEV_LOGIN=1 npm start
// Pod 를 만들면 실제 워커처럼 서버의 서명 URL 로 명세를 받고, 진행·결과·음성·완료를 알린다.
// 첫 번째 GPU 는 재고 없음(500)으로 응답해 다음 후보로 넘어가는지 본다. FAKE_HANG=1 이면 Pod 가 끝나지 않는다.
import http from 'node:http';

const pods = new Map();
let n = 0;
const created = [];
pods.set('orphan1', { id: 'orphan1', name: 'momreads-synth-u1-j999', status: 'RUNNING', createdAt: new Date(Date.now() - 3600_000).toISOString() });
pods.set('other1', { id: 'other1', name: 'my-own-pod', status: 'RUNNING', createdAt: new Date(Date.now() - 3600_000).toISOString() });

function wav() { const sr = 8000, len = sr, b = Buffer.alloc(44 + len * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + len * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(len * 2, 40); return b; }
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function runPod(pod) {
  const env = pod.env;
  await new Promise(r => setTimeout(r, 1500));
  pod.status = 'RUNNING';
  if (process.env.FAKE_HANG === '1') return;
  let code = 0, logText = '';
  try {
    const spec = await (await fetch(env.MOMREADS_SPEC_URL)).json();
    console.log(`  pod ${pod.id}: spec ${spec.mode} job ${spec.job_id}`);
    await post(spec.progress_url, { message: spec.mode === 'train' ? '3단계: 가짜 학습' : '가짜 합성' });
    if (spec.mode === 'train') {
      const ds = await fetch(spec.dataset_url); if (!ds.ok) throw new Error('dataset ' + ds.status);
      const r = await post(spec.result_url, { path: spec.model_path, revision: 'abc123def', ref_text: '참조 문장', clips: 3 });
      if (!r.ok) throw new Error('result ' + r.status);
    } else {
      if (!spec.model?.repo) throw new Error('no model ref');
      for (const it of spec.items) {
        await new Promise(r => setTimeout(r, 100));
        const up = await fetch(it.upload_url, { method: 'PUT', headers: { 'content-type': 'audio/wav' }, body: wav() });
        if (!up.ok) throw new Error(`upload ${up.status}`);
      }
    }
  } catch (e) { code = 1; logText = String(e); }
  await post(env.MOMREADS_DONE_URL, { code, log: logText });
  // terminateOnExit: 스크립트가 끝나면 Pod 가 사라진다
  pod.status = 'TERMINATED';
  setTimeout(() => pods.delete(pod.id), 500);
}

http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const send = (code, o) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  // ── 허깅페이스 ──
  if (p.startsWith('/hf/')) {
    if (req.headers.authorization !== 'Bearer hf_test_token') return send(401, { error: 'bad token' });
    if (p === '/hf/api/whoami-v2') return send(200, { name: 'tester' });
    if (p.startsWith('/hf/api/models/')) return send(404, { error: 'not found' });
    if (p === '/hf/api/repos/create') { console.log('HF repo create', body); return send(200, { url: 'x' }); }
    return send(404, {});
  }
  // ── RunPod v2 ──
  if (req.headers.authorization !== 'Bearer rpa_test_key') return send(401, { title: 'Unauthorized', status: 401, detail: 'bad key' });
  if (p === '/v2/catalog/gpus') return send(200, { gpus: [
    { id: 'NVIDIA GeForce RTX 4090', name: 'RTX 4090', manufacturer: 'NVIDIA', memory: 24, secure: true, community: true, price: { secure: 0.69, community: 0.34 } },
    { id: 'NVIDIA RTX A5000', name: 'RTX A5000', manufacturer: 'NVIDIA', memory: 24, secure: true, community: true, price: { secure: 0.27, community: 0.16 } },
  ] });
  if (p === '/v2/pods' && req.method === 'POST') {
    const b = JSON.parse(body);
    created.push(b);
    if (b.gpu.id === 'NVIDIA GeForce RTX 4090') return send(500, { title: 'Error', status: 500, detail: 'There are no instances currently available' });
    const id = `pod${++n}`;
    const pod = { id, name: b.name, status: 'PROVISIONING', cost: 0.27, createdAt: new Date().toISOString(), env: b.env, gpu: b.gpu };
    pods.set(id, pod);
    console.log(`POST /v2/pods ${b.name} gpu=${b.gpu.id} entrypoint=${JSON.stringify(b.entrypoint?.slice(0, 2))} restarts=${JSON.stringify(b.restarts)} image=${b.image}`);
    runPod(pod);
    return send(201, { id, name: b.name, status: pod.status, cost: pod.cost });
  }
  if (p === '/v2/pods' && req.method === 'GET') return send(200, { pods: [...pods.values()].map(({ env, ...x }) => x), pagination: {} });
  const m = p.match(/^\/v2\/pods\/([\w-]+)$/);
  if (m) {
    const pod = pods.get(m[1]);
    if (req.method === 'DELETE') { console.log(`DELETE /v2/pods/${m[1]} ${pod ? '(존재)' : '(이미 없음 → 404)'}`); if (!pod) return send(404, { title: 'Not Found', status: 404, detail: 'pod not found' }); pods.delete(m[1]); return send(204, {}); }
    if (!pod) return send(404, { title: 'Not Found', status: 404, detail: 'pod not found' });
    const { env, ...x } = pod;
    return send(200, x);
  }
  if (p === '/_state') return send(200, { pods: [...pods.keys()], created: created.length });
  send(404, {});
}).listen(3999, () => console.log('fake RunPod v2 + HF on :3999'));
