/**
 * Ancien format Pages '08 / '09 : index.xml (souvent compressé en index.xml.gz).
 * Le corps du texte est dans <sf:text-body> du stockage de type « body » ;
 * les paragraphes sont des <sf:p>, les sauts des éléments vides (<sf:br/>, <sf:pgbr/>…).
 */
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z]{2,8});/g, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\ufffd';
    }
    return ENTITIES[e] ?? m;
  });
}

/** Convertit le contenu d'un <sf:text-body> en texte normalisable. */
export function textBodyToText(fragment: string): string {
  const s = fragment
    .replace(/>\s*\n\s*</g, '><')                                   // indentation éventuelle
    .replace(/<sf:footnote\b[\s\S]*?<\/sf:footnote>/g, '')           // notes insérées dans le flux
    .replace(/<sf:(?:br|lnbr)\b[^>]*\/>/g, '\u2028')
    .replace(/<sf:crbr\b[^>]*\/>/g, '\n')
    .replace(/<sf:(?:pgbr|sectbr|layoutbr|contbr)\b[^>]*\/>/g, '\f')
    .replace(/<sf:tab\b[^>]*\/>/g, '\t')
    .replace(/<sf:p\b[^>]*\/>/g, '\n')
    .replace(/<\/sf:p>/g, '\n')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, c: string) => c.replace(/&/g, '&amp;').replace(/</g, '&lt;'))
    .replace(/<[^>]*>/g, '');
  return decodeEntities(s);
}

function bodyAt(xml: string, from: number): string | null {
  const start = xml.indexOf('<sf:text-body', from);
  if (start < 0) return null;
  const open = xml.indexOf('>', start);
  if (open < 0) return null;
  if (xml[open - 1] === '/') return '';
  const end = xml.indexOf('</sf:text-body>', open);
  return end < 0 ? null : xml.slice(open + 1, end);
}

export interface XmlText {
  body: string;
  textboxes: string[];
}

export function extractXml(xml: string): XmlText {
  if (!/<sl:document\b|<sf:text-body\b/.test(xml)) return { body: '', textboxes: [] };
  const bodyOpen = /<sf:text(?:-storage)?\b[^>]*\bsf:kind="body"[^>]*>/.exec(xml);
  if (bodyOpen) {
    const frag = bodyAt(xml, bodyOpen.index);
    if (frag !== null) return { body: textBodyToText(frag), textboxes: [] };
  }
  // Mise en page libre : pas de corps, le texte est réparti dans des zones de texte
  const textboxes: string[] = [];
  for (let from = 0, n = 0; n < 5000; n++) {
    const start = xml.indexOf('<sf:text-body', from);
    if (start < 0) break;
    const frag = bodyAt(xml, start);
    if (frag === null) break;
    textboxes.push(textBodyToText(frag));
    from = start + 13;
  }
  return { body: '', textboxes };
}
