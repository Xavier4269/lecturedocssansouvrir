import { PagesError } from './errors.ts';
import { Pb } from './protobuf.ts';
import { readAttributeTable, readStyle, STYLE_TYPES, type AttrEntry, type StyleProps } from './format.ts';

/**
 * Format iWork « IWA » (Pages 5 et suivants, 2013 →).
 *
 * Une fois décompressé, un .iwa est une suite d'objets :
 *   varint(longueur) · ArchiveInfo { 1: identifiant, 2: MessageInfo[] }
 *   puis, pour chaque MessageInfo { 1: type, 3: longueur }, la charge utile du message.
 * Le texte se trouve dans les messages TSWP.StorageArchive (types 2001 et 2005 du registre iWork) :
 *   1: kind (0 corps, 1 en-tête, 2 note de bas de page, 3 zone de texte, 4 commentaire, 5 cellule…)
 *   3: text (chaîne(s) UTF-8)
 */
export const STORAGE_TYPES = new Set([2001, 2005]);

export const KIND = { BODY: 0, HEADER: 1, FOOTNOTE: 2, TEXTBOX: 3, NOTE: 4, CELL: 5, UNCLASSIFIED: 6, TOC: 7 } as const;

export interface StorageText {
  kind: number;
  text: string;
  /** Styles de paragraphe et de caractère par index (vides si absents). */
  paraStyles: AttrEntry[];
  charStyles: AttrEntry[];
}

const utf8 = new TextDecoder('utf-8');
const utf8Strict = new TextDecoder('utf-8', { fatal: true });

export interface IwaObject {
  id: number;
  type: number;
  payload: Uint8Array;
}

/** Parcourt les objets d'un flux IWA décompressé. */
export function* iwaObjects(data: Uint8Array): Generator<IwaObject> {
  const r = new Pb(data);
  while (!r.done) {
    const info = new Pb(r.bytes());
    const messages: { type: number; length: number }[] = [];
    let id = 0;
    while (!info.done) {
      const [field, wire] = info.tag();
      if (field === 1 && wire === 0) {
        id = info.varint();
      } else if (field === 2 && wire === 2) {
        const mi = new Pb(info.bytes());
        let type = -1;
        let length = -1;
        while (!mi.done) {
          const [f, w] = mi.tag();
          if (f === 1 && w === 0) type = mi.varint();
          else if (f === 3 && w === 0) length = mi.varint();
          else mi.skip(w);
        }
        if (type < 0 || length < 0) throw new PagesError('corrupt', 'iwa: MessageInfo incomplet');
        messages.push({ type, length });
      } else {
        info.skip(wire);
      }
    }
    for (const m of messages) yield { id, type: m.type, payload: r.take(m.length) };
  }
}

/** Lit un TSWP.StorageArchive : nature du texte et contenu. */
export function readStorage(payload: Uint8Array): StorageText {
  const r = new Pb(payload);
  let kind: number = KIND.TEXTBOX; // valeur par défaut du schéma
  const parts: string[] = [];
  let paraStyles: AttrEntry[] = [];
  let charStyles: AttrEntry[] = [];
  while (!r.done) {
    const [field, wire] = r.tag();
    if (field === 1 && wire === 0) kind = r.varint();
    else if (field === 3 && wire === 2) parts.push(utf8.decode(r.bytes()));
    else if (field === 5 && wire === 2) paraStyles = safeTable(r.bytes());
    else if (field === 8 && wire === 2) charStyles = safeTable(r.bytes());
    else r.skip(wire);
  }
  return { kind, text: parts.join(''), paraStyles, charStyles };
}

/** Une table de styles illisible n'empêche jamais l'affichage du texte. */
function safeTable(buf: Uint8Array): AttrEntry[] {
  try {
    return readAttributeTable(buf);
  } catch {
    return [];
  }
}

/**
 * Repli (si aucun type connu n'est trouvé, par exemple après une évolution du registre iWork) :
 * reconnaît un StorageArchive à sa forme — champ 1 petit entier, champ 3 texte UTF-8 valide,
 * et au moins une table d'attributs (champs 5 à 9).
 */
export function looksLikeStorage(payload: Uint8Array): StorageText | null {
  try {
    const r = new Pb(payload);
    let kind: number = KIND.TEXTBOX;
    let tables = 0;
    const parts: string[] = [];
    while (!r.done) {
      const [field, wire] = r.tag();
      if (field === 1) {
        if (wire !== 0) return null;
        kind = r.varint();
        if (kind > 7) return null;
      } else if (field === 3) {
        if (wire !== 2) return null;
        parts.push(utf8Strict.decode(r.bytes()));
      } else if (field >= 5 && field <= 9 && wire === 2) {
        r.bytes();
        tables++;
      } else {
        r.skip(wire);
      }
    }
    return parts.length && tables ? { kind, text: parts.join(''), paraStyles: [], charStyles: [] } : null;
  } catch {
    return null;
  }
}

/** Extrait tous les textes d'un flux IWA décompressé (et, si `styles` est fourni, les styles gras / italique). */
export function iwaStorages(data: Uint8Array, opts: { heuristic?: boolean; styles?: Map<number, StyleProps> } = {}): StorageText[] {
  const out: StorageText[] = [];
  for (const obj of iwaObjects(data)) {
    if (STORAGE_TYPES.has(obj.type)) out.push(readStorage(obj.payload));
    else if (opts.styles && STYLE_TYPES.has(obj.type)) {
      try {
        opts.styles.set(obj.id, readStyle(obj.payload));
      } catch {
        /* style illisible : ignoré */
      }
    } else if (opts.heuristic) {
      const s = looksLikeStorage(obj.payload);
      if (s) out.push(s);
    }
  }
  return out;
}
