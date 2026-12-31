// 시험용 동화 EPUB 생성: node samples/make-sample-epub.mjs
import JSZip from 'jszip';
import fs from 'node:fs';
const pages = [
  ['🐰', '아기 토끼의 첫 소풍'],
  ['🌸', '따뜻한 봄날, 아기 토끼 토토는 엄마와 함께 소풍을 가기로 했어요.'],
  ['🧺', '바구니에는 당근 샌드위치와 딸기 주스가 가득 들어 있었지요.'],
  ['🦋', '"엄마, 저기 나비 좀 보세요!" 토토가 신이 나서 깡충깡충 뛰었어요.'],
  ['🌳', '커다란 나무 아래에 돗자리를 펴고 둘은 맛있게 점심을 먹었어요.'],
  ['🌙', '해가 지자 토토는 엄마 품에 안겨 새근새근 잠이 들었답니다. 끝.'],
];
const colors = ['#ffd5c2', '#ffe9b8', '#d7f0d0', '#d6e6ff', '#f3d9ff', '#cfd8ff'];
const svg = (e, c) => `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="560"><rect width="800" height="560" rx="40" fill="${c}"/><text x="400" y="340" font-size="220" text-anchor="middle">${e}</text></svg>`;
const zip = new JSZip();
zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
zip.file('META-INF/container.xml', `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
let manifest = '', spine = '';
pages.forEach(([e, t], i) => {
  zip.file(`OEBPS/images/p${i}.svg`, svg(e, colors[i]));
  zip.file(`OEBPS/p${i}.xhtml`, `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>${i}</title></head><body><img src="images/p${i}.svg" alt=""/><p>${t}</p></body></html>`);
  manifest += `<item id="p${i}" href="p${i}.xhtml" media-type="application/xhtml+xml"/><item id="img${i}" href="images/p${i}.svg" media-type="image/svg+xml"${i === 0 ? ' properties="cover-image"' : ''}/>`;
  spine += `<itemref idref="p${i}"/>`;
});
zip.file('OEBPS/content.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">sample-1</dc:identifier><dc:title>아기 토끼의 첫 소풍</dc:title><dc:creator>엄마가 읽어줄게</dc:creator><dc:language>ko</dc:language></metadata><manifest>${manifest}</manifest><spine>${spine}</spine></package>`);
fs.writeFileSync(new URL('./sample-tokki.epub', import.meta.url), await zip.generateAsync({ type: 'nodebuffer' }));
console.log('samples/sample-tokki.epub 생성');
