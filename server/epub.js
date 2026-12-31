import JSZip from 'jszip';
import { parse } from 'node-html-parser';
import path from 'node:path';
import fs from 'node:fs';

const MAX_PAGE_CHARS = 280; // 글만 있는 긴 장은 이 길이 정도로 나눠 한 페이지씩 읽는다

function decodeEntities(s) {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3]) : null;
}

function tags(xml, name) {
  return xml.match(new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>`, 'gi')) || [];
}

function tagText(xml, name) {
  const m = xml.match(new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'i'));
  return m ? decodeEntities(m[1].replace(/<[^>]+>/g, '')).trim() : null;
}

function resolve(base, href) {
  return path.posix.normalize(path.posix.join(path.posix.dirname(base), decodeURIComponent(href.split('#')[0])));
}

function splitText(text) {
  if (text.length <= MAX_PAGE_CHARS) return [text];
  const sentences = text.match(/[^.!?。…\n]+[.!?。…"”’]*\s*|\n+/g) || [text];
  const chunks = [];
  let cur = '';
  for (const s of sentences) {
    if (cur && (cur + s).length > MAX_PAGE_CHARS) { chunks.push(cur.trim()); cur = ''; }
    cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

/**
 * EPUB 버퍼를 읽어 { title, author, coverFile, pages: [{ text, image }] } 를 돌려준다.
 * 그림 파일은 outDir 에 저장한다.
 */
export async function importEpub(buffer, outDir) {
  const zip = await JSZip.loadAsync(buffer);
  const container = await zip.file('META-INF/container.xml')?.async('string');
  if (!container) throw new Error('올바른 EPUB 파일이 아니에요 (container.xml 없음).');
  const opfPath = attr(tags(container, 'rootfile')[0] || '', 'full-path');
  const opf = await zip.file(opfPath)?.async('string');
  if (!opf) throw new Error('EPUB 의 OPF 파일을 찾을 수 없어요.');

  const title = tagText(opf, 'title') || '제목 없는 동화';
  const author = tagText(opf, 'creator');

  const manifest = {};
  for (const t of tags(opf, 'item')) {
    manifest[attr(t, 'id')] = {
      href: resolve(opfPath, attr(t, 'href')),
      type: attr(t, 'media-type') || '',
      props: attr(t, 'properties') || '',
    };
  }
  const spine = tags(opf, 'itemref')
    .filter(t => attr(t, 'linear') !== 'no')
    .map(t => manifest[attr(t, 'idref')])
    .filter(it => it && /x?html/.test(it.type) && !it.props.includes('nav'));

  fs.mkdirSync(outDir, { recursive: true });
  const savedImages = new Map(); // zip 경로 -> 저장 파일명
  async function saveImage(zipPath) {
    if (savedImages.has(zipPath)) return savedImages.get(zipPath);
    const f = zip.file(zipPath);
    if (!f) return null;
    const ext = (path.extname(zipPath) || '.img').toLowerCase().replace(/[^.a-z0-9]/g, '');
    const name = `img${savedImages.size + 1}${ext}`;
    fs.writeFileSync(path.join(outDir, name), await f.async('nodebuffer'));
    savedImages.set(zipPath, name);
    return name;
  }

  // 표지
  let coverFile = null;
  const coverItem = Object.values(manifest).find(m => m.props.includes('cover-image'))
    || manifest[attr(tags(opf, 'meta').find(t => attr(t, 'name') === 'cover') || '', 'content')];
  if (coverItem && coverItem.type.startsWith('image/')) coverFile = await saveImage(coverItem.href);

  const pages = [];
  for (const item of spine) {
    const html = await zip.file(item.href)?.async('string');
    if (!html) continue;
    const root = parse(html, { comment: false });
    const body = root.querySelector('body') || root;
    body.querySelectorAll('script, style, head').forEach(n => n.remove());

    // 그림: <img src>, SVG <image xlink:href / href>
    let image = null;
    const imgTag = body.querySelector('img');
    const svgImg = html.match(/<image\b[^>]*>/i);
    const src = imgTag?.getAttribute('src') || (svgImg && (attr(svgImg[0], 'xlink:href') || attr(svgImg[0], 'href')));
    if (src && !/^(https?:|data:)/.test(src)) image = await saveImage(resolve(item.href, src));

    // 글: 블록 요소마다 줄바꿈을 넣어 문단을 유지
    const blockHtml = body.innerHTML
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|section|blockquote)>/gi, '\n');
    const text = decodeEntities(blockHtml.replace(/<[^>]+>/g, ''))
      .split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');

    if (!text && !image) continue;
    if (!text) { pages.push({ text: '', image }); continue; }
    splitText(text).forEach((chunk, i) => pages.push({ text: chunk, image: i === 0 ? image : null }));
  }

  if (!pages.length) throw new Error('EPUB 에서 읽을 수 있는 내용을 찾지 못했어요.');
  if (!coverFile) coverFile = pages.find(p => p.image)?.image || null;
  // 표지 그림만 있고 글이 없는 첫 페이지는 제목 페이지로 만든다
  if (pages[0] && !pages[0].text && pages[0].image === coverFile) pages[0].text = title;
  return { title, author, coverFile, pages };
}
