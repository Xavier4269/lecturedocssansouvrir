/**
 * Normalisation du texte extrait. Représentation commune, utilisée partout dans l'application :
 *   \n       fin de paragraphe
 *   \u2028   saut de ligne à l'intérieur d'un paragraphe
 *   \f       saut de page ou de section
 *   \t       tabulation
 */
export function normalizeText(input: string): string {
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/\u2029/g, '\n')                       // séparateur de paragraphe
    .replace(/\u000b/g, '\u2028')                   // saut de ligne (tabulation verticale)
    .replace(/[\u0004\u000c]/g, '\f')               // saut de section / de page
    .replace(/\u000e/g, '\n')                       // saut de colonne
    // pièces jointes (images, tableaux, renvois de notes), caractères de contrôle et marques invisibles
    .replace(/[\u0000-\u0003\u0005-\u0008\u000f-\u001f\u007f\ufeff\ufff9-\ufffc]/g, '')
    .replace(/[ \t]+(?=\n|\f|$)/g, '')               // espaces en fin de paragraphe
    .replace(/\n{4,}/g, '\n\n\n')                   // au plus deux paragraphes vides consécutifs
    .replace(/\n*\f[\n\f]*/g, '\f')                  // un seul saut de page, sans lignes vides autour
    .replace(/^[\s\f]+|[\s\f]+$/g, '');
}

/** Coupe un texte trop long sur une limite de mot. */
export function truncateText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  let cut = text.slice(0, max);
  const lastBreak = Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '));
  if (lastBreak > max * 0.9) cut = cut.slice(0, lastBreak);
  // Ne jamais couper au milieu d'une paire de substitution UTF-16
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return { text: cut, truncated: true };
}

export interface TextStats {
  chars: number;
  words: number;
  paragraphs: number;
}

export function textStats(marked: string): TextStats {
  const text = marked.replace(/[-]/g, '');
  let words = 0;
  for (const _ of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’\-]*/gu)) words++;
  let paragraphs = 0;
  for (const p of text.split(/[\n\f]/)) if (p.trim()) paragraphs++;
  return { chars: marked.length, words, paragraphs };
}
