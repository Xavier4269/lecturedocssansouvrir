import { Pb } from './protobuf.ts';

/**
 * Mise en forme (gras, italique) des textes Pages.
 *
 * Dans un TSWP.StorageArchive, deux tables d'attributs donnent les styles appliqués :
 *   5 : table_para_style  (style de paragraphe à partir d'un index de caractère)
 *   8 : table_char_style  (style de caractère à partir d'un index de caractère)
 * chacune : ObjectAttributeTable { 1: entries { 1: character_index, 2: TSP.Reference { 1: identifier } } }.
 * Les styles référencés sont des objets du document :
 *   2021 TSWP.CharacterStyleArchive / 2022 TSWP.ParagraphStyleArchive
 *     1: TSS.StyleArchive { 3: parent (TSP.Reference) }   — héritage
 *     11: CharacterStylePropertiesArchive { 1: bold, 2: italic }
 * Le style de caractère l'emporte sur celui du paragraphe ; une propriété absente est héritée du parent.
 *
 * Dans le texte extrait, la mise en forme est portée par des caractères à usage privé (jamais présents
 * dans un document) : ils sont interprétés à l'affichage et retirés pour la recherche.
 */
export const BOLD_ON = String.fromCharCode(0xe000);
export const BOLD_OFF = String.fromCharCode(0xe001);
export const ITALIC_ON = String.fromCharCode(0xe002);
export const ITALIC_OFF = String.fromCharCode(0xe003);
export const MARKS_RE = /[-]/g;

export const stripMarks = (s: string): string => s.replace(MARKS_RE, '');

export const STYLE_TYPES = new Set([2021, 2022]);

export interface AttrEntry {
  index: number;
  ref: number | null;
}

export interface StyleProps {
  parent: number | null;
  bold?: boolean;
  italic?: boolean;
}

/** Lit une ObjectAttributeTable (entrées triées par index de caractère). */
export function readAttributeTable(buf: Uint8Array): AttrEntry[] {
  const out: AttrEntry[] = [];
  const r = new Pb(buf);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f !== 1 || w !== 2) {
      r.skip(w);
      continue;
    }
    const e = new Pb(r.bytes());
    let index = 0;
    let ref: number | null = null;
    while (!e.done) {
      const [g, x] = e.tag();
      if (g === 1 && x === 0) index = e.varint();
      else if (g === 2 && x === 2) ref = readReference(e.bytes());
      else e.skip(x);
    }
    out.push({ index, ref });
  }
  return out.sort((a, b) => a.index - b.index);
}

function readReference(buf: Uint8Array): number | null {
  const r = new Pb(buf);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === 0) return r.varint();
    r.skip(w);
  }
  return null;
}

/** Lit un CharacterStyleArchive / ParagraphStyleArchive : parent et propriétés gras / italique. */
export function readStyle(payload: Uint8Array): StyleProps {
  const style: StyleProps = { parent: null };
  const r = new Pb(payload);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === 2) {
      const s = new Pb(r.bytes());
      while (!s.done) {
        const [g, x] = s.tag();
        if (g === 3 && x === 2) style.parent = readReference(s.bytes());
        else s.skip(x);
      }
    } else if (f === 11 && w === 2) {
      const p = new Pb(r.bytes());
      while (!p.done) {
        const [g, x] = p.tag();
        if (g === 1 && x === 0) style.bold = p.varint() !== 0;
        else if (g === 2 && x === 0) style.italic = p.varint() !== 0;
        else p.skip(x);
      }
    } else {
      r.skip(w);
    }
  }
  return style;
}

type Effective = { bold?: boolean; italic?: boolean };

/** Propriétés effectives d'un style, en remontant la chaîne d'héritage (protégée contre les cycles). */
export function resolver(styles: Map<number, StyleProps>): (id: number | null) => Effective {
  const memo = new Map<number, Effective>();
  const resolve = (id: number | null): Effective => {
    if (id === null) return {};
    const cached = memo.get(id);
    if (cached) return cached;
    const out: Effective = {};
    const seen = new Set<number>();
    for (let cur: number | null = id; cur !== null && !seen.has(cur) && seen.size < 50; ) {
      seen.add(cur);
      const s = styles.get(cur);
      if (!s) break;
      if (out.bold === undefined && s.bold !== undefined) out.bold = s.bold;
      if (out.italic === undefined && s.italic !== undefined) out.italic = s.italic;
      cur = s.parent;
    }
    memo.set(id, out);
    return out;
  };
  return resolve;
}

/** Entrée de table active à un index donné (dernière entrée dont l'index est <= i). */
function cursor(table: AttrEntry[]) {
  let k = -1;
  return (i: number): number | null => {
    while (k + 1 < table.length && table[k + 1].index <= i) k++;
    return k >= 0 ? table[k].ref : null;
  };
}

const BREAKS = /[\n\r\u2028\u2029\u000b\u000c\u0004\u000e]/;

/**
 * Insère les marqueurs de gras / italique dans le texte brut d'un stockage.
 * Les sauts de ligne, de paragraphe et de page ferment toujours la mise en forme en cours
 * (elle est rouverte après si nécessaire) : chaque paragraphe se rend indépendamment.
 */
export function applyFormatting(text: string, paraStyles: AttrEntry[], charStyles: AttrEntry[], resolve: (id: number | null) => Effective): string {
  if (!paraStyles.length && !charStyles.length) return text;
  const para = cursor(paraStyles);
  const chr = cursor(charStyles);
  let out = '';
  let bold = false;
  let italic = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    let b = false;
    let it = false;
    if (!BREAKS.test(ch)) {
      const c = resolve(chr(i));
      const p = resolve(para(i));
      b = c.bold ?? p.bold ?? false;
      it = c.italic ?? p.italic ?? false;
    }
    if (italic && !it) { out += ITALIC_OFF; italic = false; }
    if (bold && !b) {
      if (italic) out += ITALIC_OFF;
      out += BOLD_OFF;
      bold = false;
      if (italic) out += ITALIC_ON;
    }
    if (b && !bold) {
      if (italic) out += ITALIC_OFF;
      out += BOLD_ON;
      bold = true;
      if (italic) out += ITALIC_ON;
    }
    if (it && !italic) { out += ITALIC_ON; italic = true; }
    out += ch;
  }
  if (italic) out += ITALIC_OFF;
  if (bold) out += BOLD_OFF;
  return out;
}

export interface Segment {
  text: string;
  bold: boolean;
  italic: boolean;
}

/** Découpe un paragraphe marqué en segments (rendu HTML). Tolère des marqueurs déséquilibrés. */
export function segments(p: string): Segment[] {
  const out: Segment[] = [];
  let bold = false;
  let italic = false;
  let buf = '';
  const flush = () => {
    if (buf) out.push({ text: buf, bold, italic });
    buf = '';
  };
  for (const ch of p) {
    if (ch === BOLD_ON || ch === BOLD_OFF || ch === ITALIC_ON || ch === ITALIC_OFF) {
      flush();
      if (ch === BOLD_ON) bold = true;
      else if (ch === BOLD_OFF) bold = false;
      else if (ch === ITALIC_ON) italic = true;
      else italic = false;
    } else {
      buf += ch;
    }
  }
  flush();
  return out;
}
