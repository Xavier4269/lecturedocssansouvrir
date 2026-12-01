import { crc32, inflateRawSync } from 'node:zlib';
import { PagesError } from './errors.ts';

/**
 * Lecteur ZIP minimal et défensif (lecture seule, en mémoire).
 * Un document .pages « fichier unique » est une archive ZIP. On lit le répertoire central
 * (tailles fiables), on gère ZIP64, et chaque entrée est vérifiée (taille annoncée et CRC-32).
 */
export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

export interface ZipLimits {
  maxEntries: number;
  maxEntrySize: number;
}

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;

export const isZip = (buf: Uint8Array): boolean =>
  buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

export class ZipReader {
  readonly entries = new Map<string, ZipEntry>();
  private readonly buf: Buffer;
  private readonly limits: ZipLimits;

  constructor(buf: Buffer, limits: ZipLimits) {
    this.buf = buf;
    this.limits = limits;
    this.readDirectory();
  }

  private corrupt(detail: string): never {
    throw new PagesError('corrupt', `zip: ${detail}`);
  }

  private u16(off: number): number {
    if (off < 0 || off + 2 > this.buf.length) this.corrupt('lecture hors limites');
    return this.buf.readUInt16LE(off);
  }

  private u32(off: number): number {
    if (off < 0 || off + 4 > this.buf.length) this.corrupt('lecture hors limites');
    return this.buf.readUInt32LE(off);
  }

  private u64(off: number): number {
    if (off < 0 || off + 8 > this.buf.length) this.corrupt('lecture hors limites');
    const v = this.buf.readBigUInt64LE(off);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) this.corrupt('valeur 64 bits trop grande');
    return Number(v);
  }

  private readDirectory(): void {
    const b = this.buf;
    if (b.length < 22) throw new PagesError('not_zip', 'fichier trop court');
    // Fin du répertoire central : cherchée depuis la fin (commentaire de 64 Ko maximum)
    let eocd = -1;
    for (let i = b.length - 22, min = Math.max(0, b.length - 22 - 0xffff); i >= min; i--) {
      if (b[i] === 0x50 && b[i + 1] === 0x4b && b.readUInt32LE(i) === SIG_EOCD) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new PagesError('not_zip', 'fin de répertoire central introuvable');

    let count = this.u16(eocd + 10);
    let cdSize = this.u32(eocd + 12);
    let cdOffset = this.u32(eocd + 16);
    if (count === 0xffff || cdSize === MAX32 || cdOffset === MAX32) {
      const loc = eocd - 20;
      if (loc >= 0 && this.u32(loc) === SIG_LOC64) {
        const z = this.u64(loc + 8);
        if (this.u32(z) !== SIG_EOCD64) this.corrupt('enregistrement ZIP64 invalide');
        count = this.u64(z + 32);
        cdSize = this.u64(z + 40);
        cdOffset = this.u64(z + 48);
      }
    }
    if (count > this.limits.maxEntries) throw new PagesError('too_large', `${count} entrées`);
    if (cdOffset + cdSize > b.length) this.corrupt('répertoire central hors du fichier');

    const end = cdOffset + cdSize;
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      if (p + 46 > end || this.u32(p) !== SIG_CENTRAL) this.corrupt('entrée du répertoire central invalide');
      const flags = this.u16(p + 8);
      const method = this.u16(p + 10);
      const crc = this.u32(p + 16);
      let compressedSize = this.u32(p + 20);
      let size = this.u32(p + 24);
      const nameLen = this.u16(p + 28);
      const extraLen = this.u16(p + 30);
      const commentLen = this.u16(p + 32);
      let localOffset = this.u32(p + 42);
      const nameStart = p + 46;
      const next = nameStart + nameLen + extraLen + commentLen;
      if (next > end) this.corrupt('entrée tronquée');
      const name = b.toString('utf8', nameStart, nameStart + nameLen);

      if (size === MAX32 || compressedSize === MAX32 || localOffset === MAX32) {
        // Champ supplémentaire ZIP64 (identifiant 0x0001) : seules les valeurs saturées y figurent, dans cet ordre
        for (let x = nameStart + nameLen, xEnd = x + extraLen; x + 4 <= xEnd; ) {
          const id = this.u16(x);
          const len = this.u16(x + 2);
          if (id === 0x0001) {
            let q = x + 4;
            if (size === MAX32) { size = this.u64(q); q += 8; }
            if (compressedSize === MAX32) { compressedSize = this.u64(q); q += 8; }
            if (localOffset === MAX32) { localOffset = this.u64(q); q += 8; }
            break;
          }
          x += 4 + len;
        }
      }
      if (!name.endsWith('/')) this.entries.set(name, { name, flags, method, crc, compressedSize, size, localOffset });
      p = next;
    }
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Lit et vérifie une entrée. `onSize` est appelé avant décompression (budget global). */
  read(name: string, opts: { max?: number; onSize?: (bytes: number) => void } = {}): Buffer {
    const e = this.entries.get(name);
    if (!e) this.corrupt(`entrée absente : ${name}`);
    if (e.flags & 0x1) throw new PagesError('encrypted', `entrée chiffrée : ${name}`);
    const max = Math.min(opts.max ?? this.limits.maxEntrySize, this.limits.maxEntrySize);
    if (e.size > max) throw new PagesError('too_large', `${name} : ${e.size} octets`);
    opts.onSize?.(e.size);

    const p = e.localOffset;
    if (this.u32(p) !== SIG_LOCAL) this.corrupt(`en-tête local invalide : ${name}`);
    const start = p + 30 + this.u16(p + 26) + this.u16(p + 28);
    if (start + e.compressedSize > this.buf.length) this.corrupt(`données tronquées : ${name}`);
    const raw = this.buf.subarray(start, start + e.compressedSize);

    let out: Buffer;
    if (e.method === 0) {
      out = raw;
    } else if (e.method === 8) {
      try {
        out = inflateRawSync(raw, { maxOutputLength: Math.max(1, e.size) });
      } catch (err) {
        this.corrupt(`décompression impossible : ${name} (${(err as Error).message})`);
      }
    } else {
      throw new PagesError('unsupported', `méthode de compression ${e.method} : ${name}`);
    }
    if (out.length !== e.size) this.corrupt(`taille inattendue : ${name}`);
    if (crc32(out) !== e.crc) this.corrupt(`somme de contrôle CRC-32 invalide : ${name}`);
    return out;
  }
}
