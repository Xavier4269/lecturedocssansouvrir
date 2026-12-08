import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const envFile = path.join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const env = process.env;
const onVercel = Boolean(env.VERCEL);
const isProd = env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production';

// Sur Vercel le disque est éphémère et en lecture seule (sauf /tmp) : rien n'y est stocké durablement.
const dataDir = onVercel ? '/tmp/lectio' : path.resolve(root, env.DATA_DIR || './data');
mkdirSync(path.join(dataDir, 'files'), { recursive: true });

/**
 * Cherche une variable par son nom exact, puis par suffixe : l'intégration Supabase de Vercel
 * peut préfixer les noms (ex. STORAGE_POSTGRES_URL, SUPABASE_POSTGRES_URL).
 */
function pickEnv(exact: string[], suffixes: string[], avoid: RegExp = /$^/): string {
  for (const k of exact) if (env[k]) return env[k]!;
  for (const s of suffixes) {
    const key = Object.keys(env).find((k) => k.endsWith(s) && !avoid.test(k) && env[k]);
    if (key) return env[key]!;
  }
  return '';
}

const databaseUrl = pickEnv(['DATABASE_URL', 'POSTGRES_URL'], ['_DATABASE_URL', '_POSTGRES_URL'], /NON_POOLING|PRISMA/).trim();
if (!databaseUrl) {
  // Diagnostic sans jamais afficher de valeur : uniquement les noms de variables présentes
  const seen = Object.keys(env).filter((k) => /POSTGRES|DATABASE|SUPABASE|SECRET_KEY|CRON/.test(k)).sort();
  throw new Error(
    'DATABASE_URL est introuvable (chaîne de connexion Postgres Supabase, voir .env.example).\n' +
      `Variables liées détectées : ${seen.length ? seen.join(', ') : 'aucune'}.\n` +
      (onVercel ? `Environnement Vercel : ${env.VERCEL_ENV}. Vérifiez que la variable est cochée pour cet environnement puis redéployez.` : ''),
  );
}
if (/\s/.test(databaseUrl)) {
  throw new Error("DATABASE_URL contient un retour à la ligne ou un espace : collez la chaîne de connexion sur une seule ligne, sans rien d'autre.");
}
if (!/^postgres(ql)?:\/\/\S+$/.test(databaseUrl)) {
  throw new Error('DATABASE_URL doit commencer par postgresql:// (chaîne « Transaction pooler » de Supabase, port 6543).');
}

function loadSecret(): Buffer {
  const fromEnv = (env.SECRET_KEY || '').trim();
  if (fromEnv) {
    if (!/^[0-9a-fA-F]{64}$/.test(fromEnv)) throw new Error('SECRET_KEY doit contenir exactement 64 caractères hexadécimaux.');
    return Buffer.from(fromEnv, 'hex');
  }
  if (isProd || onVercel) throw new Error('SECRET_KEY est obligatoire en production et sur Vercel (voir .env.example).');
  const file = path.join(dataDir, '.secret');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  return Buffer.from(readFileSync(file, 'utf8').trim(), 'hex');
}

const port = Number(env.PORT || 3000);
const baseUrl = (env.BASE_URL || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : `http://localhost:${port}`)).replace(/\/+$/, '');
if (isProd && !baseUrl.startsWith('https://')) throw new Error('En production, BASE_URL doit être en https://');

const supabaseUrl = pickEnv(['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL'], ['_SUPABASE_URL']).trim().replace(/\/+$/, '');
const supabaseServiceKey = pickEnv(['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_SECRET_KEY'], ['_SUPABASE_SERVICE_ROLE_KEY', '_SUPABASE_SECRET_KEY']).trim();
if (supabaseUrl && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(supabaseUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(supabaseUrl)) {
  throw new Error('SUPABASE_URL doit être de la forme https://xxxxxxxx.supabase.co');
}
if (onVercel && (!supabaseUrl || !supabaseServiceKey)) {
  throw new Error(
    'Sur Vercel, SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY sont obligatoires : les documents sont stockés dans Supabase Storage ' +
      '(le disque de Vercel est éphémère).',
  );
}

const maxUploadMb = Math.min(5000, Math.max(1, Number(env.MAX_UPLOAD_MB) || 50));

export const config = {
  root,
  isProd,
  port,
  baseUrl,
  baseOrigin: new URL(baseUrl).origin,
  secureCookies: baseUrl.startsWith('https://'),
  onVercel,
  dataDir,
  filesDir: path.join(dataDir, 'files'),
  databaseUrl,
  supabase: {
    url: supabaseUrl,
    origin: supabaseUrl ? new URL(supabaseUrl).origin : '',
    serviceKey: supabaseServiceKey,
    bucket: (env.SUPABASE_BUCKET || 'pages').trim(),
  },
  // Connexion unique via le portail (facultatif) : projet Supabase du portail, clé PUBLIQUE uniquement
  portal: {
    url: (env.PORTAL_URL || '').replace(/\/+$/, ''),
    supabaseUrl: (env.PORTAL_SUPABASE_URL || '').replace(/\/+$/, ''),
    supabaseKey: env.PORTAL_SUPABASE_KEY || '',
    appCode: env.PORTAL_APP_CODE || 'transcriptions',
  },
  cronSecret: env.CRON_SECRET || '',
  secretKey: loadSecret(),
  sessionIdleMinutes: Math.max(5, Number(env.SESSION_IDLE_MINUTES) || 30),
  sessionAbsoluteHours: 12,
  trustProxy: env.TRUST_PROXY === '1' || onVercel,
  smtp: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT || 587),
    secure: env.SMTP_SECURE === '1',
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
  },
  mailFrom: env.MAIL_FROM || 'Lectio <noreply@localhost>',
  maxUploadBytes: maxUploadMb * 1024 * 1024,
};

export const smtpEnabled = () => Boolean(config.smtp.host);
export const storageRemote = () => Boolean(config.supabase.url && config.supabase.serviceKey);
