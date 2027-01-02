// 실시간 알림 (Server-Sent Events). AI 가 커넥터로 동화를 고치면 열려 있는 화면이 바로 다시 그린다.
const clients = new Map(); // userId -> Set<res>

export function subscribe(req, res) {
  const userId = req.user.id;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no', // nginx 가 모아 두지 않게
  });
  res.write('retry: 3000\n\n');
  let set = clients.get(userId);
  if (!set) clients.set(userId, (set = new Set()));
  set.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(ping);
    set.delete(res);
    if (!set.size) clients.delete(userId);
  });
}

/** 그 사용자의 열린 화면 모두에 이벤트를 보낸다 */
export function toUser(userId, type, data = {}) {
  const set = clients.get(userId);
  if (!set) return;
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) res.write(msg);
}
