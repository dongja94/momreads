// 화면 도우미 (AI 연동 계층과 동화 만들기 화면에서 쓴다)
export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// 모달 대화상자. buttons: [{ label, kind, onClick(close) → false 면 닫지 않음 }]
export function modal(title, content, buttons = [{ label: '닫기' }], { onClose } = {}) {
  const back = h('div', { class: 'modal-back' });
  const close = () => { back.remove(); onClose?.(); };
  const box = h('div', { class: 'modal' },
    h('div', { class: 'modal-head' }, h('h2', { text: title }), h('button', { class: 'icon-btn', text: '✕', title: '닫기', onclick: close })),
    h('div', { class: 'modal-body' }, content),
    buttons.length ? h('div', { class: 'modal-foot' }, buttons.map((b) => h('button', {
      class: b.kind === 'primary' ? '' : 'btn-plain', text: b.label,
      onclick: async () => { if ((await b.onClick?.(close)) !== false) close(); },
    }))) : null);
  back.append(box);
  back.addEventListener('pointerdown', (e) => { if (e.target === back) close(); });
  document.body.append(back);
  return { close, box };
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = h('textarea', { value: text, style: 'position:fixed;opacity:0' });
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

// 앱 셸(Android WebView 등)이 넣어 주는 다리. 지금은 웹만 있다
export const native = window.MomreadsNative || null;

export function openExternal(url) {
  if (native?.openUrl) native.openUrl(url);
  else window.open(url, '_blank', 'noopener');
}
