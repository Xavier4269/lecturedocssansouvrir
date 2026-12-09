/**
 * Tri automatique des documents :
 *   - lettres : ordre alphabétique français (sans tenir compte de la casse ni des accents) ;
 *   - années (1900 à 2099) : de la plus récente à la plus ancienne (« Rapport 2026 » avant « Rapport 2025 ») ;
 *     les nombres qui suivent une année (mois, jour : « 2025-11-03 ») suivent aussi l'ordre chronologique inverse ;
 *   - autres nombres : ordre naturel croissant (« Chapitre 2 » avant « Chapitre 10 »).
 */
const collator = new Intl.Collator('fr', { sensitivity: 'base', ignorePunctuation: false });
const YEAR = /^(19|20)\d{2}$/;
const chunks = (s: string): string[] => s.normalize('NFC').match(/\d+|\D+/g) ?? [];

export function compareTitles(a: string, b: string): number {
  const ta = chunks(a);
  const tb = chunks(b);
  let afterYear = false;
  for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
    const x = ta[i];
    const y = tb[i];
    const dx = /^\d/.test(x);
    const dy = /^\d/.test(y);
    if (dx && dy) {
      const isYear = YEAR.test(x) && YEAR.test(y);
      const nx = Number(x);
      const ny = Number(y);
      if (nx !== ny) return isYear || afterYear ? ny - nx : nx - ny;
      if (isYear) afterYear = true;
    } else if (dx !== dy) {
      return dx ? -1 : 1; // un nombre avant des lettres, comme dans un index
    } else {
      const c = collator.compare(x.trim(), y.trim());
      if (c) return c;
      if (/[^\s\-_./]/.test(x)) afterYear = false; // un mot rompt la suite d'une date
    }
  }
  return ta.length - tb.length || collator.compare(a, b);
}
