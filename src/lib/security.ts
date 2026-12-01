import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto';
import { config } from '../config.ts';

// ---------------------------------------------------------------------------
// Clés dérivées (HKDF) à partir de la clé maîtresse
// ---------------------------------------------------------------------------
function derive(info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', config.secretKey, Buffer.alloc(0), info, 32));
}
const ENC_KEY = derive('lectio/encryption/v1');
const MAC_KEY = derive('lectio/hmac/v1');

// ---------------------------------------------------------------------------
// Jetons et empreintes
// ---------------------------------------------------------------------------
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');
export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
export const hmac = (value: string): string => createHmac('sha256', MAC_KEY).update(value).digest('base64url');

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Mots de passe : scrypt (mémoire-dur), sel aléatoire, comparaison à temps constant
// ---------------------------------------------------------------------------
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keylen: 64 };

function scrypt(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize('NFKC'), salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const { N, r, p, keylen } = SCRYPT;
  const key = await scrypt(password, salt, keylen, { N, r, p, maxmem: 128 * N * r * 2 });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

// Empreinte factice pour garder un temps de réponse constant quand l'utilisateur n'existe pas
let dummyHash: string | null = null;

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  if (!stored) {
    dummyHash ??= await hashPassword('dummy-password-for-timing');
    await verifyPassword(password, dummyHash);
    return false;
  }
  const [alg, n, r, p, saltB64, keyB64] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const N = Number(n), R = Number(r), P = Number(p);
  const expected = Buffer.from(keyB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, { N, r: R, p: P, maxmem: 128 * N * R * 2 });
  return timingSafeEqual(key, expected);
}

const COMMON_PASSWORDS = new Set([
  'motdepasse', 'motdepasse123', 'password', 'password123', 'azerty', 'azertyuiop', 'azerty123456',
  '123456789012', 'qwertyuiop', 'administrateur', 'bienvenue123', 'soleil123456', 'documents', 'lectio123456',
]);

/** Retourne un message d'erreur ou null si le mot de passe est acceptable. */
export function passwordPolicyError(password: string, context: string[] = []): string | null {
  if (password.length < 12) return 'Le mot de passe doit contenir au moins 12 caractères.';
  if (password.length > 200) return 'Le mot de passe est trop long.';
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return 'Ce mot de passe est trop courant.';
  if (new Set(password).size < 6) return 'Le mot de passe est trop répétitif.';
  for (const c of context) {
    if (c && c.length >= 4 && lower.includes(c.toLowerCase())) return 'Le mot de passe ne doit pas contenir votre nom ou votre e-mail.';
  }
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].filter((re) => re.test(password)).length;
  if (classes < 3 && password.length < 16) {
    return 'Utilisez au moins 3 types de caractères (minuscules, majuscules, chiffres, symboles) ou une phrase de passe de 16 caractères.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chiffrement des données sensibles au repos (AES-256-GCM)
// ---------------------------------------------------------------------------
export function encrypt(plain: string | null | undefined): string | null {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
}

export function decrypt(value: string | null | undefined): string {
  if (!value) return '';
  if (!value.startsWith('v1:')) return '';
  const raw = Buffer.from(value.slice(3), 'base64');
  const decipher = createDecipheriv('aes-256-gcm', ENC_KEY, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

/** Masque une valeur sensible pour l'affichage : BE68 •••• •••• 0414 */
export function mask(value: string, visible = 4): string {
  if (!value) return '';
  const v = value.replace(/\s+/g, '');
  if (v.length <= visible * 2) return '•'.repeat(v.length);
  return `${v.slice(0, visible)} •••• ${v.slice(-visible)}`;
}

// ---------------------------------------------------------------------------
// TOTP (RFC 6238) — double authentification
// ---------------------------------------------------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str: string): Buffer {
  const clean = str.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export const newTotpSecret = (): string => base32Encode(randomBytes(20));

export function totpAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, '0');
}

/** Vérifie un code TOTP (fenêtre ±1 pas de 30 s). Retourne le pas validé (anti-rejeu) ou null. */
export function verifyTotp(secret: string, code: string, lastStep = 0, now = Date.now()): number | null {
  const clean = (code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  const current = Math.floor(now / 30_000);
  for (const delta of [0, -1, 1]) {
    const step = current + delta;
    if (step <= lastStep) continue;
    if (safeEqual(totpAt(secret, step), clean)) return step;
  }
  return null;
}

export function totpUri(secret: string, account: string, issuer: string): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
