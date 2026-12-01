import { createReadStream, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { config, storageRemote } from '../config.ts';
import { HttpError } from './auth.ts';

/**
 * Stockage des fichiers : bucket privé Supabase Storage (production / Vercel) ou disque local
 * (développement). La clé service_role ne quitte jamais le serveur ; le navigateur ne reçoit
 * que des URL signées, limitées à un objet et dans le temps.
 */
const NAME_RE = /^[0-9a-f-]{36}$/;
const checkName = (name: string) => {
  if (!NAME_RE.test(name)) throw new Error('Nom de fichier de stockage invalide');
  return name;
};

const api = (p: string) => `${config.supabase.url}/storage/v1${p}`;
const objectPath = (name: string) => `${encodeURIComponent(config.supabase.bucket)}/${checkName(name)}`;
const headers = () => ({ Authorization: `Bearer ${config.supabase.serviceKey}`, apikey: config.supabase.serviceKey });
const localPath = (name: string) => path.join(config.filesDir, checkName(name));

async function storageError(what: string, res: Response): Promise<never> {
  const body = (await res.text().catch(() => '')).slice(0, 300);
  throw new Error(`Stockage : ${what} (${res.status} ${body})`);
}

export async function putFile(name: string, data: Buffer, mime: string): Promise<void> {
  if (!storageRemote()) {
    mkdirSync(config.filesDir, { recursive: true });
    writeFileSync(localPath(name), data, { mode: 0o600 });
    return;
  }
  const res = await fetch(api(`/object/${objectPath(name)}`), {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': mime, 'x-upsert': 'true' },
    body: new Uint8Array(data),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) await storageError("échec de l'envoi", res);
}

/** Lit un fichier entier (null s'il n'existe pas). Refuse au-delà de maxBytes. */
export async function getFile(name: string, maxBytes = config.maxUploadBytes): Promise<Buffer | null> {
  if (!storageRemote()) {
    try {
      if (statSync(localPath(name)).size > maxBytes) throw new HttpError(413, 'Fichier trop volumineux.');
      return readFileSync(localPath(name));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      return null;
    }
  }
  const res = await fetch(api(`/object/${objectPath(name)}`), { headers: headers(), signal: AbortSignal.timeout(120_000) });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) await storageError('échec du téléchargement', res);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    await res.body?.cancel();
    throw new HttpError(413, 'Fichier trop volumineux.');
  }
  // Lecture bornée (la longueur annoncée peut être absente)
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, 'Fichier trop volumineux.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function deleteFiles(names: string[]): Promise<void> {
  const list = names.filter(Boolean).map(checkName);
  if (!list.length) return;
  if (!storageRemote()) {
    for (const n of list) rmSync(localPath(n), { force: true });
    return;
  }
  const res = await fetch(api(`/object/${encodeURIComponent(config.supabase.bucket)}`), {
    method: 'DELETE',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ prefixes: list }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) await storageError('échec de la suppression', res);
}

export const PAGES_MIME = 'application/vnd.apple.pages';

export interface UploadTarget {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  direct: boolean;
}

/**
 * Destination de téléversement pour le navigateur.
 * Supabase : URL signée (2 h, un seul objet, sans écrasement) — le fichier ne transite pas par
 * Vercel, dont les fonctions limitent le corps des requêtes à 4,5 Mo.
 * Local : envoi au serveur de développement.
 */
export async function uploadTarget(name: string, docId: number): Promise<UploadTarget> {
  if (!storageRemote()) {
    return { url: `/documents/${docId}/fichier`, method: 'PUT', headers: { 'Content-Type': PAGES_MIME }, direct: false };
  }
  const res = await fetch(api(`/object/upload/sign/${objectPath(name)}`), {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) await storageError("impossible de préparer l'envoi", res);
  const data = (await res.json()) as { url?: string };
  if (!data.url || !data.url.startsWith('/object/upload/sign/')) throw new Error('Stockage : réponse inattendue pour l’URL signée');
  return {
    url: api(data.url),
    method: 'PUT',
    headers: { 'Content-Type': PAGES_MIME, 'x-upsert': 'false' },
    direct: true,
  };
}

/** URL de téléchargement signée, valable quelques secondes (Supabase uniquement). */
export async function signedDownloadUrl(name: string, filename: string, expiresIn = 60): Promise<string> {
  const res = await fetch(api(`/object/sign/${objectPath(name)}`), {
    method: 'POST',
    headers: { ...headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ expiresIn }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) await storageError('impossible de signer le téléchargement', res);
  const data = (await res.json()) as { signedURL?: string; signedUrl?: string };
  const signed = data.signedURL ?? data.signedUrl;
  if (!signed || !signed.startsWith('/object/sign/')) throw new Error('Stockage : réponse inattendue pour l’URL signée');
  return `${api(signed)}&download=${encodeURIComponent(filename)}`;
}

/** Flux de lecture d'un fichier local (mode développement). */
export function localStream(name: string): { stream: Readable; size: number } | null {
  try {
    const size = statSync(localPath(name)).size;
    return { stream: createReadStream(localPath(name)), size };
  } catch {
    return null;
  }
}
