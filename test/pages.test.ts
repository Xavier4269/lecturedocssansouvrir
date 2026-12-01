import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { Budget, PagesError } from '../src/pages/errors.ts';
import { snappyUncompress, iwaUncompress } from '../src/pages/snappy.ts';
import { iwaStorages, looksLikeStorage, readStorage } from '../src/pages/iwa.ts';
import { normalizeText, textStats, truncateText } from '../src/pages/text.ts';
import { decodeEntities, extractXml } from '../src/pages/xml09.ts';
import { ZipReader } from '../src/pages/zip.ts';
import { DEFAULT_LIMITS, extractPages } from '../src/pages/extract.ts';
import { iwaArchive, iwaFrame, modernPages, pagePng, pages09, snappyCompress, storagePayload, zip } from '../scripts/sample-pages.ts';

const big = 1 << 30;

const rejects = (fn: () => unknown, code: PagesError['code']) =>
  assert.throws(fn, (e: unknown) => e instanceof PagesError && e.code === code);

// ---------------------------------------------------------------------------
// Snappy
// ---------------------------------------------------------------------------
test('snappy : vecteur de référence avec copie chevauchante', () => {
  // "abc" puis copie de 9 octets à distance 3 → "abcabcabcabc"
  const out = snappyUncompress(Uint8Array.from([0x0c, 0x08, 0x61, 0x62, 0x63, 0x15, 0x03]), big);
  assert.equal(Buffer.from(out).toString(), 'abcabcabcabc');
});

test('snappy : aller-retour sur données variées', () => {
  const samples = [
    Buffer.alloc(0),
    Buffer.from('a'),
    Buffer.from('Le texte français répété. '.repeat(500)),
    randomBytes(70_000),
    Buffer.concat([randomBytes(300), Buffer.alloc(5000, 7), randomBytes(300)]),
  ];
  for (const s of samples) assert.deepEqual(Buffer.from(snappyUncompress(snappyCompress(s), big)), s);
});

test('snappy : données malformées refusées sans dépassement', () => {
  rejects(() => snappyUncompress(Uint8Array.from([0x05, 0x10, 0x61]), big), 'corrupt');            // littéral tronqué
  rejects(() => snappyUncompress(Uint8Array.from([0x04, 0x01, 0x05]), big), 'corrupt');            // copie avant toute donnée
  rejects(() => snappyUncompress(Uint8Array.from([0x03, 0x08, 0x61, 0x62, 0x63, 0x15, 0x03]), big), 'corrupt'); // longueur dépassée
  rejects(() => snappyUncompress(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0x7f]), big), 'too_large');
  rejects(() => snappyUncompress(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff, 0x01]), big), 'corrupt');
});

test('framing iWork : plusieurs blocs, budget de décompression', () => {
  const data = Buffer.from('x'.repeat(200_000));
  const framed = iwaFrame(data);
  assert.deepEqual(Buffer.from(iwaUncompress(framed, new Budget(big))), data);
  rejects(() => iwaUncompress(framed, new Budget(100_000)), 'too_large');
  rejects(() => iwaUncompress(framed.subarray(0, framed.length - 3), new Budget(big)), 'corrupt');
  rejects(() => iwaUncompress(Buffer.from([0x05, 0, 0, 0]), new Budget(big)), 'corrupt');
});

// ---------------------------------------------------------------------------
// IWA / Protobuf
// ---------------------------------------------------------------------------
test('IWA : lecture des StorageArchive et des natures de texte', () => {
  const data = iwaUncompress(iwaArchive([
    { id: 1, type: 10000, payload: Buffer.from([0x08, 0x01]) },
    { id: 2, type: 2001, payload: storagePayload(0, ['Bonjour ', 'le monde']) },
    { id: 3, type: 2005, payload: storagePayload(null, 'Zone') },
  ]), new Budget(big));
  const s = iwaStorages(data).map(({ kind, text }) => ({ kind, text }));
  assert.deepEqual(s, [{ kind: 0, text: 'Bonjour le monde' }, { kind: 3, text: 'Zone' }]);
  assert.deepEqual((({ kind, text }) => ({ kind, text }))(readStorage(storagePayload(2, 'Note'))), { kind: 2, text: 'Note' });
});

test('IWA : reconnaissance structurelle en repli', () => {
  assert.deepEqual(looksLikeStorage(storagePayload(0, 'Texte')), { kind: 0, text: 'Texte', paraStyles: [], charStyles: [] });
  assert.equal(looksLikeStorage(Buffer.from([0x0a, 0x03, 0x61, 0x62, 0x63])), null);
  assert.equal(looksLikeStorage(Buffer.from([0xff, 0xff])), null);
});

// ---------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------
test('ZIP : entrées stockées et compressées, CRC vérifié', () => {
  const z = zip([{ name: 'a.txt', data: Buffer.from('alpha') }, { name: 'b/c.txt', data: Buffer.from('bêta'.repeat(100)), deflate: true }]);
  const r = new ZipReader(z, DEFAULT_LIMITS);
  assert.equal(r.read('a.txt').toString(), 'alpha');
  assert.equal(r.read('b/c.txt').toString(), 'bêta'.repeat(100));
  const bad = Buffer.from(z);
  bad[30 + 5] ^= 0xff; // altère le contenu de a.txt
  rejects(() => new ZipReader(bad, DEFAULT_LIMITS).read('a.txt'), 'corrupt');
});

test('ZIP : bombe de décompression bloquée par la taille annoncée et réelle', () => {
  const z = zip([{ name: 'bomb', data: Buffer.alloc(50 * 1024 * 1024), deflate: true }]);
  rejects(() => new ZipReader(z, { ...DEFAULT_LIMITS, maxEntrySize: 1024 * 1024 }).read('bomb'), 'too_large');
  // Taille annoncée falsifiée (10 octets pour 5 Mo réels) : la décompression s'arrête à la taille annoncée
  const forged = Buffer.from(zip([{ name: 'x', data: Buffer.alloc(5 * 1024 * 1024), deflate: true }]));
  const cd = forged.readUInt32LE(forged.length - 22 + 16);
  forged.writeUInt32LE(10, cd + 24);
  forged.writeUInt32LE(10, 22);
  rejects(() => new ZipReader(forged, DEFAULT_LIMITS).read('x'), 'corrupt');
  assert.ok(deflateRawSync(Buffer.alloc(1)).length > 0);
});

test('ZIP : fichiers non ZIP refusés', () => {
  rejects(() => extractPages(Buffer.from('%PDF-1.7 ...')), 'not_zip');
  rejects(() => extractPages(Buffer.from('PK\x03\x04 tronqué')), 'not_zip');
  rejects(() => extractPages(zip([{ name: 'readme.txt', data: Buffer.from('hello') }])), 'not_pages');
});

// ---------------------------------------------------------------------------
// Texte
// ---------------------------------------------------------------------------
test('normalisation du texte', () => {
  assert.equal(normalizeText('A\u2029B\r\nC\u000bD\u000cE\ufffcF\u0000'), 'A\nB\nC\u2028D\fEF');
  assert.equal(normalizeText('\n\n  Titre  \n\n\n\n\n\nSuite\n\n\f\n\nPage 2\n'), 'Titre\n\n\nSuite\fPage 2');
  assert.deepEqual(textStats("L'été, c'est 2026 !\nDeux"), { chars: 24, words: 4, paragraphs: 2 });
  const t = truncateText('mot '.repeat(100), 50);
  assert.ok(t.truncated && t.text.length <= 50 && !t.text.endsWith('mo'));
  assert.equal(truncateText('😀😀', 3).text, '😀');
});

test('XML Pages 09 : entités et sauts', () => {
  assert.equal(decodeEntities('&lt;a&gt; &amp; &#233;&#x20AC; &bogus; &#xD800;'), '<a> & é€ &bogus; \ufffd');
  const x = extractXml('<sl:document><sf:text-storage sf:kind="body"><sf:text-body><sf:p>Un<sf:br/>deux</sf:p><sf:p>T<sf:tab/>3<sf:pgbr/></sf:p><sf:p/></sf:text-body></sf:text-storage></sl:document>');
  assert.equal(normalizeText(x.body), 'Un\u2028deux\nT\t3');
});

// ---------------------------------------------------------------------------
// Documents complets
// ---------------------------------------------------------------------------
test('Pages moderne : corps, zones de texte, notes, aperçu', () => {
  const png = pagePng(60, 80);
  const doc = modernPages({
    body: 'Rapport annuel\u2029Premier paragraphe avec une image\ufffc.\u2028Ligne suivante.\u000cSeconde page.',
    headers: ['En-tête répété'],
    textboxes: ['Encadré'],
    footnotes: ['Source : INSEE.'],
    preview: png,
  });
  const c = extractPages(doc);
  assert.equal(c.format, 'iwa');
  assert.equal(c.text, 'Rapport annuel\nPremier paragraphe avec une image.\u2028Ligne suivante.\fSeconde page.\fEncadré\fNotes\n1. Source : INSEE.');
  assert.ok(!c.text.includes('En-tête') && !c.text.includes('modèle'));
  assert.equal(c.preview?.mime, 'image/png');
  assert.deepEqual(c.preview?.data, png);
  assert.equal(c.truncated, false);
  assert.equal(c.stats.paragraphs, 6);
});

test('Pages moderne : variantes (paquet Index.zip, deflate, type 2005, sans aperçu)', () => {
  const a = extractPages(modernPages({ body: 'Texte du paquet', bundle: 'Mon rapport.pages' }));
  assert.equal(a.text, 'Texte du paquet');
  const b = extractPages(modernPages({ body: 'Compressé '.repeat(1000).trim(), deflate: true, storageType: 2005 }));
  assert.equal(b.stats.words, 1000);
  assert.equal(b.preview, null);
});

test('Pages moderne : mise en page libre (zones de texte uniquement)', () => {
  const c = extractPages(modernPages({ textboxes: ['Affiche', 'Concert le 12 juin'] }));
  assert.equal(c.text, 'Affiche\n\nConcert le 12 juin');
});

test('Pages moderne : document vide et document volumineux tronqué', () => {
  const e = extractPages(modernPages({ body: '' }));
  assert.equal(e.text, '');
  assert.ok(e.warnings.some((w) => w.includes('Aucun texte')));
  const long = extractPages(modernPages({ body: 'abc '.repeat(50_000) }), { ...DEFAULT_LIMITS, maxTextChars: 10_000 });
  assert.ok(long.truncated && long.text.length <= 10_000);
});

test('Pages : document protégé par mot de passe', () => {
  const z = zip([{ name: '.iwpv2', data: Buffer.from('x') }, { name: 'Index/Document.iwa', data: randomBytes(200) }]);
  rejects(() => extractPages(z), 'encrypted');
});

test('Pages : Document.iwa endommagé', () => {
  const z = zip([{ name: 'Index/Document.iwa', data: randomBytes(500) }]);
  assert.throws(() => extractPages(z), (e: unknown) => e instanceof PagesError && ['corrupt', 'too_large'].includes(e.code));
});

test("Pages '09 : index.xml.gz et index.xml", () => {
  const a = extractPages(pages09(['Compte rendu', 'Ligne 1\nLigne 2', 'Fin & suite <ok>'], { preview: pagePng(30, 40) }));
  assert.equal(a.format, 'xml');
  assert.equal(a.text, 'Compte rendu\nLigne 1\u2028Ligne 2\nFin & suite <ok>');
  assert.equal(a.preview?.mime, 'image/png');
  const b = extractPages(pages09(['Sans gzip'], { gzip: false }));
  assert.equal(b.text, 'Sans gzip');
});

// ---------------------------------------------------------------------------
// Mise en forme : gras / italique
// ---------------------------------------------------------------------------
const { PbWriter } = await import('../scripts/sample-pages.ts');
const { BOLD_ON: B, BOLD_OFF: b, ITALIC_ON: I, ITALIC_OFF: i, segments, stripMarks } = await import('../src/pages/format.ts');

const ref = (id: number) => new PbWriter().uint(1, id).finish();
const table = (entries: [number, number | null][]) => {
  const w = new PbWriter();
  for (const [index, id] of entries) {
    const e = new PbWriter().uint(1, index);
    if (id !== null) e.bytes(2, ref(id));
    w.bytes(1, e.finish());
  }
  return w.finish();
};
const style = (opts: { parent?: number; bold?: boolean; italic?: boolean }) => {
  const sup = new PbWriter().string(1, 'style');
  if (opts.parent) sup.bytes(3, ref(opts.parent));
  const w = new PbWriter().bytes(1, sup.finish());
  const props = new PbWriter();
  if (opts.bold !== undefined) props.uint(1, opts.bold ? 1 : 0);
  if (opts.italic !== undefined) props.uint(2, opts.italic ? 1 : 0);
  return w.bytes(11, props.finish()).finish();
};

test('gras et italique : styles de paragraphe hérités et styles de caractère', () => {
  // "Titre" (paragraphe « Titre 1 » hérité de « Gras de base »), puis "Un mot gras, italique et normal."
  const text = 'Titre\u2029Un mot gras, italique et normal.';
  const t2 = text.indexOf('Un');
  const g = text.indexOf('gras');
  const it = text.indexOf('italique');
  const n = text.indexOf('normal');
  const storage = new PbWriter().uint(1, 0).string(3, text)
    .bytes(5, table([[0, 101], [t2, 102]]))
    .bytes(8, table([[0, null], [g, 201], [g + 4, null], [it, 202], [it + 8, null], [n, 203]]))
    .finish();
  const doc = zip([
    { name: 'Index/Document.iwa', data: iwaArchive([{ id: 10, type: 2001, payload: storage }]) },
    { name: 'Index/DocumentStylesheet.iwa', data: iwaArchive([
      { id: 100, type: 2022, payload: style({ bold: true }) },
      { id: 101, type: 2022, payload: style({ parent: 100 }) },           // hérite du gras
      { id: 102, type: 2022, payload: style({ bold: false }) },
      { id: 201, type: 2021, payload: style({ bold: true }) },
      { id: 202, type: 2021, payload: style({ italic: true }) },
      { id: 203, type: 2021, payload: style({ parent: 203 }) },           // cycle : sans effet
    ]) },
  ]);
  const c = extractPages(doc);
  assert.equal(c.text, `${B}Titre${b}\nUn mot ${B}gras${b}, ${I}italique${i} et normal.`);
  assert.equal(stripMarks(c.text), 'Titre\nUn mot gras, italique et normal.');
  assert.equal(c.stats.words, 7);
  assert.deepEqual(segments(`a${B}b${I}c${b}d${i}`), [
    { text: 'a', bold: false, italic: false },
    { text: 'b', bold: true, italic: false },
    { text: 'c', bold: true, italic: true },
    { text: 'd', bold: false, italic: true },
  ]);
});

test('gras : table de styles endommagée sans effet sur le texte', () => {
  const storage = new PbWriter().uint(1, 0).string(3, 'Texte intact').bytes(8, Buffer.from([0x0a, 0x05, 0x08])).finish();
  const c = extractPages(zip([{ name: 'Index/Document.iwa', data: iwaArchive([{ id: 1, type: 2001, payload: storage }]) }]));
  assert.equal(c.text, 'Texte intact');
});
