// AI 커넥터 계정 (대리): 다른 사람(예: 아빠·할머니)의 AI 를 함께 쓸 때.
// 내가 설정에서 그 사람의 아이디를 적으면(쉼표로 여러 개) 그 사람 계정으로 연결된 AI 커넥터가
// 도구에 user:"내 아이디" 를 넣어 나 대신 처리하고, 결과는 내 동화로 저장된다 (claude-connector-mcp 스킬 delegation, 풀고 방식).
// 권한은 맡기는 사람 쪽에서만 준다. 매 호출마다 DB 를 본다 (지정을 풀면 바로 막힘).
import { db } from './db.js';
import { httpError } from './auth.js';

db.exec(`
CREATE TABLE IF NOT EXISTS user_connectors (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,       -- 맡기는 사람 (결과를 받는 사람)
  connector_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- 그 사람의 AI 커넥터 계정
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, connector_id)
);
CREATE INDEX IF NOT EXISTS user_connectors_by ON user_connectors(connector_id);
`);

const q = {
  // 아이디는 Begent 아이디(username). 아이디가 없는 계정은 이메일로도 찾는다
  byName: db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE OR (username IS NULL AND email = ? COLLATE NOCASE)'),
  connectorsOf: db.prepare('SELECT u.* FROM user_connectors x JOIN users u ON u.id = x.connector_id WHERE x.user_id = ? ORDER BY x.created_at'),
  managedBy: db.prepare('SELECT u.* FROM user_connectors x JOIN users u ON u.id = x.user_id WHERE x.connector_id = ? ORDER BY u.username'),
  clear: db.prepare('DELETE FROM user_connectors WHERE user_id = ?'),
  add: db.prepare('INSERT OR IGNORE INTO user_connectors (user_id, connector_id, created_at) VALUES (?, ?, ?)'),
  drop: db.prepare('DELETE FROM user_connectors WHERE user_id = ? AND connector_id = ?'),
  allowed: db.prepare('SELECT 1 FROM user_connectors WHERE user_id = ? AND connector_id = ?'),
};

export const userId$ = (u) => u.username || u.email || `user${u.id}`; // 사람에게 보여 주는 아이디
const out = (u) => ({ id: u.id, username: userId$(u), name: u.name || '' });

export const findUser = (name) => q.byName.get(name, name);
export const connectorsOf = (userId) => q.connectorsOf.all(userId).map(out);
export const managedBy = (userId) => q.managedBy.all(userId).map(out);
export const isAllowed = (userId, connectorId) => !!q.allowed.get(userId, connectorId);

/** "아빠아이디, 할머니아이디" 처럼 쉼표(또는 띄어쓰기)로. 비우면 내 계정으로만 */
export function setConnectors(me, raw) {
  const names = [...new Set(String(Array.isArray(raw) ? raw.join(',') : raw ?? '').split(/[,\s]+/)
    .map((x) => x.trim().replace(/^@/, '')).filter(Boolean))].slice(0, 10);
  const users = names.map((name) => {
    const u = findUser(name);
    if (!u) throw httpError(404, `"${name}" 계정이 없어요. 그 사람의 Begent 아이디를 확인해 주세요 (각자 AI 연결 화면의 "내 아이디" 에 보여요).`);
    return u;
  }).filter((u) => u.id !== me.id); // 내 계정은 적지 않아도 된다
  q.clear.run(me.id);
  users.forEach((u, i) => q.add.run(me.id, u.id, Date.now() + i));
  return connectorsOf(me.id);
}

/** 커넥터 계정 쪽에서: 나를 커넥터 계정으로 적은 사람을 뺀다 */
export function dropManaged(me, userId) {
  if (!q.drop.run(Number(userId) || 0, me.id).changes) throw httpError(404, '내 커넥터를 함께 쓰는 사람이 아니에요.');
}
