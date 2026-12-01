/**
 * Gabarits HTML sûrs par défaut : toute valeur interpolée est échappée,
 * sauf si elle est explicitement marquée comme SafeHtml (via html`` ou raw()).
 */
export class SafeHtml {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
  toString(): string {
    return this.value;
  }
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' };

export function escapeHtml(value: unknown): string {
  return String(value).replace(/[&<>"'`]/g, (c) => ESC[c]);
}

function render(value: unknown): string {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof SafeHtml) return value.value;
  if (Array.isArray(value)) return value.map(render).join('');
  return escapeHtml(value);
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): SafeHtml {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new SafeHtml(out);
}

/** À n'utiliser que pour du contenu de confiance (SVG générés, etc.). */
export const raw = (value: string): SafeHtml => new SafeHtml(value);

export const join = (items: unknown[], sep = ''): SafeHtml => new SafeHtml(items.map(render).join(render(sep)));

/** Texte multi-ligne -> paragraphes échappés. */
export function nl2br(text: string | null | undefined): SafeHtml {
  if (!text) return new SafeHtml('');
  return new SafeHtml(escapeHtml(text).replace(/\r?\n/g, '<br>'));
}

/** Couleur sûre pour un attribut style (#rrggbb uniquement). */
export function safeColor(value: string | null | undefined, fallback = '#64748b'): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}
