/** Erreurs de lecture d'un document Pages, avec un message destiné à l'utilisateur. */
export type PagesErrorCode = 'not_zip' | 'not_pages' | 'encrypted' | 'corrupt' | 'too_large' | 'unsupported';

const MESSAGES: Record<PagesErrorCode, string> = {
  not_zip: "Ce fichier n'est pas un document Pages valide (format non reconnu).",
  not_pages: "Ce fichier ne contient pas de document Pages.",
  encrypted: 'Ce document est protégé par un mot de passe : son contenu ne peut pas être affiché.',
  corrupt: 'Ce document est endommagé ou incomplet.',
  too_large: 'Ce document dépasse les limites de taille autorisées.',
  unsupported: "Ce document utilise une variante du format Pages qui n'est pas prise en charge.",
};

export class PagesError extends Error {
  readonly code: PagesErrorCode;
  /** Détail technique (journaux uniquement, jamais affiché tel quel). */
  readonly detail: string;

  constructor(code: PagesErrorCode, detail = '') {
    super(MESSAGES[code]);
    this.name = 'PagesError';
    this.code = code;
    this.detail = detail;
  }
}

/** Budget global de décompression : protège contre les « bombes » de décompression. */
export class Budget {
  private used = 0;
  readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  consume(bytes: number): void {
    this.used += bytes;
    if (this.used > this.max) throw new PagesError('too_large', `budget de décompression dépassé (${this.max} octets)`);
  }

  get remaining(): number {
    return Math.max(0, this.max - this.used);
  }
}
