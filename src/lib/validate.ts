export const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-zA-Z]{2,}$/;

type Opts = { required?: boolean; max?: number };

/** Lecture et validation des champs d'un formulaire (req.body). */
export class Form {
  readonly body: Record<string, unknown>;
  readonly errors: Record<string, string> = {};

  constructor(body: unknown) {
    this.body = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  }

  get ok(): boolean {
    return Object.keys(this.errors).length === 0;
  }

  raw(key: string): string {
    const v = this.body[key];
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : '';
    return typeof v === 'string' ? v : '';
  }

  error(key: string, message: string): void {
    this.errors[key] ??= message;
  }

  text(key: string, opts: Opts = {}): string | null {
    const v = this.raw(key).replace(/\u0000/g, '').trim();
    const max = opts.max ?? 200;
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    if (v.length > max) this.error(key, `${max} caractères maximum.`);
    return v.slice(0, max);
  }

  email(key: string, opts: Opts = {}): string | null {
    const v = this.text(key, { ...opts, max: 254 });
    if (v && !EMAIL_RE.test(v)) this.error(key, 'Adresse e-mail invalide.');
    return v ? v.toLowerCase() : null;
  }

  int(key: string, opts: Opts & { min?: number; max?: number } = {}): number | null {
    const v = this.raw(key).trim();
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    const n = Number(v);
    if (!Number.isInteger(n)) {
      this.error(key, 'Nombre entier attendu.');
      return null;
    }
    if (opts.min !== undefined && n < opts.min) this.error(key, `Minimum ${opts.min}.`);
    if (opts.max !== undefined && n > opts.max) this.error(key, `Maximum ${opts.max}.`);
    return n;
  }

  bool(key: string): boolean {
    const v = this.raw(key);
    return v === '1' || v === 'on' || v === 'true';
  }

  oneOf<T extends string>(key: string, values: readonly T[], opts: Opts = {}): T | null {
    const v = this.raw(key).trim();
    if (!v) {
      if (opts.required) this.error(key, 'Champ obligatoire.');
      return null;
    }
    if (!(values as readonly string[]).includes(v)) {
      this.error(key, 'Valeur invalide.');
      return null;
    }
    return v as T;
  }

  color(key: string, fallback = '#4f46e5'): string {
    const v = this.raw(key).trim();
    return /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : fallback;
  }
}

export const qs = (v: unknown): string => (typeof v === 'string' ? v.replace(/\u0000/g, '').trim().slice(0, 200) : '');

/** Identifiant numérique de route (entier positif raisonnable) ou null. */
export function idParam(v: unknown): number | null {
  const s = typeof v === 'string' ? v : '';
  if (!/^[1-9]\d{0,14}$/.test(s)) return null;
  return Number(s);
}
