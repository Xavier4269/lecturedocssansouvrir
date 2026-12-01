/**
 * Fabrique de documents .pages synthétiques, conformes à la structure lue par l'application
 * (ZIP · Index/*.iwa · Snappy iWork · Protobuf TSWP.StorageArchive), et à l'ancien format XML.
 * Utilisée par les tests automatisés et par les données de démonstration (npm run seed).
 */
import { crc32, deflateRawSync, deflateSync, gzipSync } from 'node:zlib';

// ---------------------------------------------------------------------------
// Protobuf
// ---------------------------------------------------------------------------
export class PbWriter {
  private chunks: number[] = [];

  varint(n: number): this {
    let v = n;
    while (v >= 0x80) {
      this.chunks.push((v % 128) | 0x80);
      v = Math.floor(v / 128);
    }
    this.chunks.push(v);
    return this;
  }

  tag(field: number, wire: number): this {
    return this.varint(field * 8 + wire);
  }

  uint(field: number, n: number): this {
    return this.tag(field, 0).varint(n);
  }

  bytes(field: number, data: Uint8Array): this {
    this.tag(field, 2).varint(data.length);
    for (const b of data) this.chunks.push(b);
    return this;
  }

  string(field: number, s: string): this {
    return this.bytes(field, Buffer.from(s, 'utf8'));
  }

  packed(field: number, values: number[]): this {
    const inner = new PbWriter();
    for (const v of values) inner.varint(v);
    return this.bytes(field, inner.finish());
  }

  finish(): Buffer {
    return Buffer.from(this.chunks);
  }
}

// ---------------------------------------------------------------------------
// Snappy (compresseur simple mais valide : littéraux + copies de répétitions)
// ---------------------------------------------------------------------------
function literal(out: number[], data: Uint8Array, start: number, end: number): void {
  let pos = start;
  while (pos < end) {
    const n = Math.min(end - pos, 65536);
    const len = n - 1;
    if (len < 60) out.push(len << 2);
    else if (len < 256) out.push(60 << 2, len);
    else out.push(61 << 2, len & 0xff, len >>> 8);
    for (let i = 0; i < n; i++) out.push(data[pos + i]);
    pos += n;
  }
}

export function snappyCompress(data: Uint8Array): Buffer {
  const out: number[] = [];
  let v = data.length;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  // Répétitions de 4 octets repérées par table de hachage (comme le compresseur de référence)
  const seen = new Map<number, number>();
  let litStart = 0;
  let i = 0;
  while (i + 4 <= data.length) {
    const key = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24);
    const cand = seen.get(key);
    seen.set(key, i);
    if (cand !== undefined && i - cand <= 65535) {
      let n = 0;
      while (i + n < data.length && n < 64 && data[i + n] === data[cand + n]) n++;
      if (n >= 4) {
        const off = i - cand;
        literal(out, data, litStart, i);
        if (n <= 11 && off < 2048) out.push(((off >>> 8) << 5) | ((n - 4) << 2) | 1, off & 0xff);
        else out.push(((n - 1) << 2) | 2, off & 0xff, off >>> 8);
        i += n;
        litStart = i;
        continue;
      }
    }
    i++;
  }
  literal(out, data, litStart, data.length);
  return Buffer.from(out);
}

/** Framing iWork : blocs [type 0][longueur 24 bits LE][snappy], 64 Ko décompressés au plus par bloc. */
export function iwaFrame(data: Uint8Array): Buffer {
  const parts: Buffer[] = [];
  for (let pos = 0; pos < data.length || pos === 0; pos += 65536) {
    const c = snappyCompress(data.subarray(pos, pos + 65536));
    const h = Buffer.alloc(4);
    h[0] = 0;
    h.writeUIntLE(c.length, 1, 3);
    parts.push(h, c);
    if (!data.length) break;
  }
  return Buffer.concat(parts);
}

export interface IwaObjectSpec {
  id: number;
  type: number;
  payload: Buffer;
}

export function iwaArchive(objects: IwaObjectSpec[]): Buffer {
  const parts: Buffer[] = [];
  for (const o of objects) {
    const info = new PbWriter().uint(1, o.id).bytes(2, new PbWriter().uint(1, o.type).packed(2, [1, 0, 5]).uint(3, o.payload.length).finish()).finish();
    parts.push(new PbWriter().varint(info.length).finish(), info, o.payload);
  }
  return iwaFrame(Buffer.concat(parts));
}

/** TSWP.StorageArchive : kind (1), feuille de style (2), texte (3), tables d'attributs (5, 8). */
export function storagePayload(kind: number | null, text: string | string[]): Buffer {
  const w = new PbWriter();
  if (kind !== null) w.uint(1, kind);
  w.bytes(2, new PbWriter().uint(1, 42).finish());
  for (const t of Array.isArray(text) ? text : [text]) w.string(3, t);
  w.bytes(5, new PbWriter().bytes(1, new PbWriter().uint(1, 0).finish()).finish());
  w.bytes(8, new PbWriter().bytes(1, new PbWriter().uint(1, 0).finish()).finish());
  return w.finish();
}

// ---------------------------------------------------------------------------
// ZIP
// ---------------------------------------------------------------------------
export interface ZipInput {
  name: string;
  data: Buffer;
  deflate?: boolean;
}

export function zip(files: ZipInput[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const body = f.deflate ? deflateRawSync(f.data) : f.data;
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(f.deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(f.deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

// ---------------------------------------------------------------------------
// Image d'aperçu (PNG « page » : marges et lignes de texte grisées)
// ---------------------------------------------------------------------------
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function pagePng(width = 420, height = 594, seed = 1, title = true): Buffer {
  const raw = Buffer.alloc((width + 1) * height, 255);
  let r = seed;
  const rnd = () => ((r = (r * 1103515245 + 12345) % 2147483648) / 2147483648);
  const margin = Math.round(width * 0.12);
  let y = Math.round(height * 0.1);
  const bar = (top: number, h: number, w: number, shade: number) => {
    for (let yy = top; yy < Math.min(height, top + h); yy++) for (let x = margin; x < margin + w; x++) raw[yy * (width + 1) + 1 + x] = shade;
  };
  if (title) {
    bar(y, 14, Math.round((width - 2 * margin) * 0.6), 60);
    y += 34;
  }
  while (y < height - margin) {
    const lines = 3 + Math.floor(rnd() * 5);
    for (let l = 0; l < lines && y < height - margin; l++) {
      const w = l === lines - 1 ? 0.3 + rnd() * 0.5 : 0.92 + rnd() * 0.08;
      bar(y, 5, Math.round((width - 2 * margin) * w), 190);
      y += 12;
    }
    y += 12;
  }
  for (let yy = 0; yy < height; yy++) raw[yy * (width + 1)] = 0; // filtre « aucun » par ligne
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8 bits
  ihdr[9] = 0; // niveaux de gris
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Documents complets
// ---------------------------------------------------------------------------
export interface ModernSpec {
  body?: string | string[];
  textboxes?: string[];
  footnotes?: string[];
  headers?: string[];
  preview?: Buffer;
  previewName?: string;
  /** Ancien paquet Pages 5.0 – 5.2 (Index.zip), compressé dans un .zip */
  bundle?: string;
  /** Types de messages des stockages (2001 par défaut) */
  storageType?: number;
  deflate?: boolean;
}

export function modernPages(spec: ModernSpec): Buffer {
  const type = spec.storageType ?? 2001;
  const objects: IwaObjectSpec[] = [
    { id: 1, type: 10000, payload: new PbWriter().uint(1, 7).string(4, 'TP.DocumentArchive').finish() },
    { id: 2, type: 2022, payload: new PbWriter().string(1, 'Style de paragraphe').finish() },
  ];
  let id = 10;
  if (spec.body !== undefined) objects.push({ id: id++, type, payload: storagePayload(0, spec.body) });
  for (const h of spec.headers ?? []) objects.push({ id: id++, type, payload: storagePayload(1, h) });
  for (const t of spec.textboxes ?? []) objects.push({ id: id++, type, payload: storagePayload(null, t) });
  for (const f of spec.footnotes ?? []) objects.push({ id: id++, type: 2005, payload: storagePayload(2, f) });

  const index: ZipInput[] = [
    { name: 'Index/Document.iwa', data: iwaArchive(objects), deflate: spec.deflate },
    { name: 'Index/Metadata.iwa', data: iwaArchive([{ id: 1, type: 11006, payload: new PbWriter().string(1, 'metadata').finish() }]) },
    // Une feuille de style contenant un texte d'exemple : il ne doit pas apparaître dans l'aperçu
    { name: 'Index/DocumentStylesheet.iwa', data: iwaArchive([{ id: 1, type, payload: storagePayload(3, 'Texte du modèle') }]) },
  ];
  const others: ZipInput[] = [
    { name: 'Metadata/Properties.plist', data: Buffer.from('bplist00') },
    { name: 'Metadata/DocumentIdentifier', data: Buffer.from('6F1D1B2E-0000-4000-8000-000000000000') },
  ];
  if (spec.preview) others.push({ name: spec.previewName ?? (spec.preview[0] === 0x89 ? 'QuickLook/Thumbnail.png' : 'preview.jpg'), data: spec.preview });

  if (spec.bundle) {
    const p = `${spec.bundle}/`;
    return zip([
      { name: `${p}Index.zip`, data: zip(index) },
      ...others.map((o) => ({ ...o, name: p + o.name })),
      { name: `__MACOSX/${p}._Index.zip`, data: Buffer.from('ignored') },
    ]);
  }
  return zip([...index, ...others]);
}

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Document Pages '09 : index.xml.gz avec un corps de texte. */
export function pages09(paragraphs: string[], opts: { gzip?: boolean; preview?: Buffer } = {}): Buffer {
  const body = paragraphs
    .map((p) => `<sf:p sf:style="SFWPParagraphStyle-1">${xmlEscape(p).replace(/\n/g, '<sf:br/>').replace(/\f/g, '<sf:pgbr/>')}</sf:p>`)
    .join('');
  const xml = `<?xml version="1.0"?>\n<sl:document xmlns:sl="http://developer.apple.com/namespaces/sl" xmlns:sf="http://developer.apple.com/namespaces/sf" xmlns:sfa="http://developer.apple.com/namespaces/sfa" sl:version="92008102400">
<sl:stylesheet><sf:text-storage sf:kind="textbox"><sf:text-body><sf:p>Modèle</sf:p></sf:text-body></sf:text-storage></sl:stylesheet>
<sf:text-storage sf:kind="body" sfa:ID="SFWPStorage-1"><sf:text-body><sf:section><sf:layout>${body}</sf:layout></sf:section></sf:text-body></sf:text-storage>
</sl:document>`;
  const files: ZipInput[] = opts.gzip === false
    ? [{ name: 'index.xml', data: Buffer.from(xml, 'utf8'), deflate: true }]
    : [{ name: 'index.xml.gz', data: gzipSync(Buffer.from(xml, 'utf8')) }];
  if (opts.preview) files.push({ name: 'QuickLook/Thumbnail.png', data: opts.preview });
  return zip(files);
}
