// 사용자 비밀 값(RunPod API 키, 허깅페이스 토큰)을 DB 에 암호화해 저장한다. AES-256-GCM, 키는 APP_SECRET 에서 파생.
import crypto from 'node:crypto';
import { SECRET } from './config.js';

const KEY = crypto.createHash('sha256').update('momreads-user-secrets:' + SECRET).digest();

export function encrypt(plain) {
  if (!plain) return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

export function decrypt(blob) {
  if (!blob) return null;
  const [v, iv, tag, data] = String(blob).split('.');
  if (v !== 'v1') throw new Error('알 수 없는 암호화 형식');
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
}

/** 화면에 보여 줄 때: 끝 4자리만 */
export const mask = s => (s ? `••••${String(s).slice(-4)}` : '');
