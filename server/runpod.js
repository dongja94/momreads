// RunPod REST API v2 클라이언트 (https://api.runpod.io/v2). v1(rest.runpod.io)과 GraphQL 은 쓰지 않는다.
// 각 사용자가 등록한 자신의 API 키로 호출한다.
import { RUNPOD_API_BASE } from './config.js';

export class RunPodError extends Error {
  constructor(status, detail) {
    super(`RunPod ${status}: ${detail}`);
    this.status = status;
    this.detail = detail;
  }
}

async function call(apiKey, method, path, body) {
  const res = await fetch(`${RUNPOD_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'momreads/1.0', // User-Agent 가 없으면 Cloudflare 가 막는다
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 본문이 JSON 이 아님 */ }
  if (!res.ok) {
    const detail = json ? [json.detail || json.title, ...(json.errors || [])].filter(Boolean).join(' / ') : text.slice(0, 300);
    throw new RunPodError(res.status, detail || res.statusText);
  }
  return json;
}

/** 키 확인 + GPU 목록 (USD/시간) */
export async function listGpus(apiKey) {
  const r = await call(apiKey, 'GET', '/v2/catalog/gpus');
  return (r.gpus || []).filter(g => g.manufacturer === 'NVIDIA');
}

export const getPod = (apiKey, id) => call(apiKey, 'GET', `/v2/pods/${encodeURIComponent(id)}`);

export async function listPods(apiKey) {
  const pods = [];
  let cursor = '';
  for (let i = 0; i < 20; i++) {
    const r = await call(apiKey, 'GET', `/v2/pods?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    pods.push(...(r.pods || []));
    cursor = r.pagination?.nextCursor;
    if (!cursor) break;
  }
  return pods;
}

/** Pod 영구 삭제. 이미 없으면(404) 성공으로 본다 */
export async function deletePod(apiKey, id) {
  try {
    await call(apiKey, 'DELETE', `/v2/pods/${encodeURIComponent(id)}`);
    return true;
  } catch (e) {
    if (e.status === 404) return true;
    throw e;
  }
}

/**
 * GPU 후보를 차례로 시도해 Pod 를 만든다.
 * 컨테이너의 메인 프로세스(=우리 스크립트)가 끝나면 RunPod 이 Pod 를 자동 삭제하도록
 * entrypoint 를 직접 지정하고 restarts.policy=NEVER, terminateOnExit=true 를 준다.
 */
export async function createPod(apiKey, { name, image, gpuIds, cloud = 'SECURE', disk = 60, script, env }) {
  const errors = [];
  for (const gpuId of gpuIds) {
    try {
      const pod = await call(apiKey, 'POST', '/v2/pods', {
        name,
        image,
        gpu: { id: gpuId, count: 1 },
        cloud,
        disk,
        entrypoint: ['bash', '-c', script],
        env,
        restarts: { policy: 'NEVER', terminateOnExit: true },
      });
      return { pod, gpuId };
    } catch (e) {
      // 키 문제는 다른 GPU 를 시도해도 같으므로 바로 멈춘다
      if (e.status === 401 || e.status === 403) throw new RunPodError(e.status, 'API 키가 올바르지 않거나 pods 쓰기 권한이 없어요.');
      if (e.status === 413) throw e;
      errors.push(`${gpuId}: ${e.detail || e.message}`);
    }
  }
  throw new RunPodError(503, `사용 가능한 GPU 가 없어요 (${errors.join(' | ').slice(0, 800)})`);
}
