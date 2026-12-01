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

/** Titre par défaut d'un document : nom de fichier sans extension(s) .pages / .zip. */
export function titleFromFilename(name: string): string {
  const base = name.replace(/\.zip$/i, '').replace(/\.pages$/i, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (base || 'Document sans titre').slice(0, 200);
}

/** Nom de fichier sûr (affichage et en-tête Content-Disposition). */
export function safeFilename(name: string): string {
  return name.replace(/[^\p{L}\p{N} ._()'-]/gu, '_').replace(/^\.+/, '').slice(0, 200) || 'document.pages';
}
