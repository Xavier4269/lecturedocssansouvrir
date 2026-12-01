import { Budget, PagesError } from './errors.ts';

/**
 * Décompression Snappy (format brut) et lecture du « framing » propre à iWork.
 *
 * Les fichiers .iwa sont une suite de blocs : 1 octet de type (0 = bloc Snappy),
 * 3 octets de longueur (petit-boutiste), puis les données — sans identifiant de flux
 * ni CRC, contrairement au format de framing Snappy standard.
 * Toutes les lectures sont bornées : une donnée malformée lève une erreur, jamais de dépassement.
 */
const corrupt = (detail: string): never => {
  throw new PagesError('corrupt', `snappy: ${detail}`);
};

export function snappyUncompress(src: Uint8Array, maxLength: number): Uint8Array {
  let pos = 0;
  // Préambule : longueur décompressée (varint, 32 bits maximum)
  let length = 0;
  for (let shift = 0; ; shift += 7) {
    if (pos >= src.length || shift > 28) corrupt('préambule invalide');
    const b = src[pos++];
    length += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) break;
  }
  if (length > maxLength) throw new PagesError('too_large', `bloc snappy de ${length} octets`);

  const out = new Uint8Array(length);
  let op = 0;
  while (pos < src.length) {
    const tag = src[pos++];
    const type = tag & 0x03;
    if (type === 0) {
      // Littéral
      let n = tag >>> 2;
      if (n >= 60) {
        const bytes = n - 59;
        if (pos + bytes > src.length) corrupt('longueur de littéral tronquée');
        n = 0;
        for (let i = 0; i < bytes; i++) n += src[pos + i] * 2 ** (8 * i);
        pos += bytes;
      }
      n += 1;
      if (pos + n > src.length || op + n > length) corrupt('littéral hors limites');
      out.set(src.subarray(pos, pos + n), op);
      pos += n;
      op += n;
      continue;
    }
    // Copie d'une séquence déjà décompressée (les chevauchements sont autorisés)
    let n: number;
    let offset: number;
    if (type === 1) {
      if (pos + 1 > src.length) corrupt('copie tronquée');
      n = ((tag >>> 2) & 0x07) + 4;
      offset = ((tag >>> 5) << 8) | src[pos++];
    } else if (type === 2) {
      if (pos + 2 > src.length) corrupt('copie tronquée');
      n = (tag >>> 2) + 1;
      offset = src[pos] | (src[pos + 1] << 8);
      pos += 2;
    } else {
      if (pos + 4 > src.length) corrupt('copie tronquée');
      n = (tag >>> 2) + 1;
      offset = src[pos] + src[pos + 1] * 0x100 + src[pos + 2] * 0x10000 + src[pos + 3] * 0x1000000;
      pos += 4;
    }
    if (offset === 0 || offset > op || op + n > length) corrupt('copie hors limites');
    if (offset >= n) {
      out.copyWithin(op, op - offset, op - offset + n);
    } else {
      for (let i = 0; i < n; i++) out[op + i] = out[op - offset + i];
    }
    op += n;
  }
  if (op !== length) corrupt('longueur décompressée incohérente');
  return out;
}

/** Décompresse un fichier .iwa complet (suite de blocs iWork). */
export function iwaUncompress(buf: Uint8Array, budget: Budget): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  let pos = 0;
  while (pos < buf.length) {
    if (pos + 4 > buf.length) corrupt('en-tête de bloc tronqué');
    const type = buf[pos];
    const len = buf[pos + 1] | (buf[pos + 2] << 8) | (buf[pos + 3] << 16);
    pos += 4;
    if (pos + len > buf.length) corrupt('bloc tronqué');
    const chunk = buf.subarray(pos, pos + len);
    pos += len;
    if (type === 0x00) {
      const out = snappyUncompress(chunk, budget.remaining);
      budget.consume(out.length);
      parts.push(out);
      total += out.length;
    } else if (type === 0x01) {
      // Bloc non compressé (format standard : précédé d'un CRC-32C de 4 octets)
      if (chunk.length < 4) corrupt('bloc non compressé invalide');
      const data = chunk.subarray(4);
      budget.consume(data.length);
      parts.push(data);
      total += data.length;
    } else if (type >= 0x80) {
      // Blocs ignorables (identifiant de flux, bourrage)
    } else {
      corrupt(`type de bloc inconnu ${type}`);
    }
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
