const numFmt = new Intl.NumberFormat('fr-BE');

export const num = (n: number | null | undefined): string => numFmt.format(n ?? 0);

/** Horodatage UTC au format 'AAAA-MM-JJ HH:MM:SS' (convention de la base). */
export function sqlNow(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString().slice(0, 19).replace('T', ' ');
}

export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Horodatage UTC -> date/heure locale Europe/Brussels. */
export function fmtDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString('fr-BE', { timeZone: 'Europe/Brussels', dateStyle: 'short', timeStyle: 'short' });
}

export function fmtDate(value: string | null | undefined): string {
  if (!value) return '—';
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('fr-BE', { timeZone: 'Europe/Brussels', day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`;
  return `${Math.max(1, Math.ceil(bytes / 1024))} Ko`;
}

/** Durée de lecture estimée (230 mots par minute). */
export function readingTime(words: number): string {
  const min = Math.max(1, Math.round(words / 230));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')}`;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}

/** Coupe une chaîne à `max` caractères sans couper un caractère hors BMP (émoji…). */
const cut = (s: string, max: number) => Array.from(s).slice(0, max).join('');

/** Titre par défaut d'un document : nom de fichier sans extension(s) .pages / .zip. */
export function titleFromFilename(name: string): string {
  // NFC : macOS transmet souvent les accents décomposés (« e » + accent combinant)
  const base = name.normalize('NFC').replace(/\.zip$/i, '').replace(/\.pages$/i, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cut(base || 'Document sans titre', 200);
}

/** Caractères invisibles retirés des noms de fichiers : contrôles et marques de direction (usurpation d'extension). */
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Nom de fichier sûr (enregistrement, affichage, téléchargement) : accents et ponctuation conservés.
 * Seuls disparaissent les caractères invisibles et les séparateurs de dossier ; le navigateur adapte
 * lui-même le nom au système de l'utilisateur (« ? » ou « : » sous Windows, par exemple).
 */
export function safeFilename(name: string): string {
  const clean = name.normalize('NFC').replace(INVISIBLE, '').replace(/[/\\]/g, '-').replace(/^[\s.]+/, '').trim();
  const ext = /\.[\p{L}\p{N}]{1,10}$/u.exec(clean)?.[0] ?? '';
  const base = clean.slice(0, clean.length - ext.length);
  return (Array.from(clean).length <= 200 ? clean : cut(base, 200 - ext.length).trimEnd() + ext) || 'document.pages';
}

/** Nom du fichier téléchargé : titre du document (renommage compris) suivi de l'extension d'origine. */
export function downloadFilename(title: string, originalName: string): string {
  const ext = (/(?:\.pages)?\.zip$|\.pages$/i.exec(originalName)?.[0] ?? '.pages').toLowerCase();
  return safeFilename(titleFromFilename(title) + ext);
}

/** En-tête Content-Disposition (RFC 6266) : nom UTF-8 complet, avec repli ASCII pour les très anciens clients. */
export function contentDisposition(filename: string): string {
  const ascii = filename.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]|["\\]/g, '_');
  const utf8 = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}
