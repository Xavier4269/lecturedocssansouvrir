import type { Request } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { all, get, run } from '../db/index.ts';
import { audit } from '../lib/auth.ts';
import { safeFilename, sqlNow, titleFromFilename } from '../lib/format.ts';
import { deleteFiles, getFile, putFile, uploadTarget, type UploadTarget } from '../lib/storage.ts';
import { PagesError } from '../pages/errors.ts';
import { extractPages, PARSER_VERSION } from '../pages/extract.ts';

export interface DocRow {
  id: number;
  title: string;
  original_name: string;
  stored_name: string;
  size: number;
  sha256: string | null;
  status: 'pending' | 'processing' | 'ready' | 'error';
  source_format: 'iwa' | 'xml' | null;
  error_message: string | null;
  warnings: string | null;
  text_truncated: number;
  char_count: number;
  word_count: number;
  paragraph_count: number;
  preview_name: string | null;
  preview_mime: 'image/jpeg' | 'image/png' | null;
  parser_version: number;
  uploaded_by: number | null;
  created_at: string;
  updated_at: string;
  processed_at: string | null;
}

/** Colonnes légères (sans le texte intégral). */
export const DOC_COLS = `id, title, original_name, stored_name, size, sha256, status, source_format, error_message, warnings,
  text_truncated, char_count, word_count, paragraph_count, preview_name, preview_mime, parser_version, uploaded_by,
  created_at, updated_at, processed_at`;

export const ACCEPTED_EXT = /\.(pages|zip)$/i;

export const getDoc = (id: number) => get<DocRow>(`SELECT ${DOC_COLS} FROM lectio.documents WHERE id = ?`, id);

// ---------------------------------------------------------------------------
// Téléversement
// ---------------------------------------------------------------------------
export class UploadError extends Error {
  status = 400;
}

export async function createUpload(req: Request, name: string, size: number, categoryId: number | null = null): Promise<{ id: number; target: UploadTarget }> {
  const clean = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(-255);
  if (!clean || !ACCEPTED_EXT.test(clean)) throw new UploadError('Seuls les fichiers .pages (ou .zip contenant un document Pages) sont acceptés.');
  if (!Number.isSafeInteger(size) || size < 22) throw new UploadError('Fichier vide ou invalide.');
  if (size > config.maxUploadBytes) {
    throw new UploadError(`Fichier trop volumineux (maximum ${Math.round(config.maxUploadBytes / 1024 / 1024)} Mo).`);
  }
  const stored = randomUUID();
  // Import depuis une catégorie affichée : le document y est classé (catégorie ignorée si elle n'existe plus)
  const category = categoryId ? (await get<{ id: number }>('SELECT id FROM lectio.categories WHERE id = ?', categoryId))?.id ?? null : null;
  const id = (await run(
    'INSERT INTO lectio.documents (title, original_name, stored_name, size, status, uploaded_by, category_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
    titleFromFilename(clean), safeFilename(clean), stored, size, 'pending', req.user!.id, category,
  )).id;
  try {
    return { id, target: await uploadTarget(stored, id) };
  } catch (err) {
    await run('DELETE FROM lectio.documents WHERE id = ?', id);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Analyse (extraction du texte et de l'aperçu)
// ---------------------------------------------------------------------------
export type AnalyzeResult =
  | { status: 'ready'; doc: DocRow; warnings: string[] }
  | { status: 'error'; message: string; doc?: DocRow }
  | { status: 'duplicate'; message: string; duplicateOf: number }
  | { status: 'busy' | 'missing'; message: string };

const STALE_MS = 5 * 60_000;

export async function analyzeDocument(id: number, req: Request | null): Promise<AnalyzeResult> {
  // Prise de l'analyse : une seule à la fois par document (sauf si une analyse précédente a été interrompue)
  const doc = await get<DocRow>(
    `UPDATE lectio.documents SET status = 'processing', updated_at = ?
     WHERE id = ? AND (status <> 'processing' OR updated_at < ?) RETURNING ${DOC_COLS}`,
    sqlNow(), id, sqlNow(-STALE_MS),
  );
  if (!doc) {
    return (await getDoc(id)) ? { status: 'busy', message: 'Analyse déjà en cours, patientez quelques secondes.' } : { status: 'missing', message: 'Document introuvable.' };
  }

  const fail = async (message: string, detail?: string): Promise<AnalyzeResult> => {
    await run("UPDATE lectio.documents SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?", message, sqlNow(), id);
    await audit(req, 'document.analysis_failed', 'document', id, { message, detail: detail?.slice(0, 300) });
    return { status: 'error', message, doc: (await getDoc(id))! };
  };

  try {
    const file = await getFile(doc.stored_name, config.maxUploadBytes);
    if (!file) return await fail('Fichier introuvable dans le stockage : le téléversement a probablement été interrompu. Supprimez ce document et importez-le de nouveau.');

    const sha = createHash('sha256').update(file).digest('hex');
    const dup = await get<{ id: number; title: string }>(
      "SELECT id, title FROM lectio.documents WHERE sha256 = ? AND id <> ? AND status = 'ready'", sha, id);
    if (dup) {
      await removeDocument(doc, req, 'duplicate');
      return { status: 'duplicate', duplicateOf: dup.id, message: `Ce document est déjà présent : « ${dup.title} ».` };
    }

    let content;
    try {
      content = extractPages(file);
    } catch (err) {
      if (err instanceof PagesError) return await fail(err.message, err.detail);
      throw err;
    }

    const warnings = [...content.warnings];
    let previewName: string | null = null;
    if (content.preview) {
      try {
        previewName = randomUUID();
        await putFile(previewName, content.preview.data, content.preview.mime);
      } catch (err) {
        previewName = null;
        warnings.push("L'aperçu de la première page n'a pas pu être enregistré.");
        console.error(`Aperçu du document ${id} :`, (err as Error).message);
      }
    }

    const now = sqlNow();
    await run(
      `UPDATE lectio.documents SET status = 'ready', size = ?, sha256 = ?, source_format = ?, error_message = NULL, warnings = ?,
         content_text = ?, text_truncated = ?, char_count = ?, word_count = ?, paragraph_count = ?,
         preview_name = ?, preview_mime = ?, parser_version = ?, processed_at = ?, updated_at = ?
       WHERE id = ?`,
      file.length, sha, content.format, warnings.length ? warnings.join('\n') : null,
      content.text, content.truncated ? 1 : 0, content.stats.chars, content.stats.words, content.stats.paragraphs,
      previewName, previewName ? content.preview!.mime : null, PARSER_VERSION, now, now, id,
    );
    if (doc.preview_name && doc.preview_name !== previewName) {
      await deleteFiles([doc.preview_name]).catch((e) => console.error('Suppression de l’ancien aperçu', e));
    }
    await audit(req, 'document.analyzed', 'document', id, { format: content.format, words: content.stats.words, warnings: warnings.length });
    return { status: 'ready', doc: (await getDoc(id))!, warnings };
  } catch (err) {
    // Erreur technique (stockage ou base indisponible) : le document reste réanalysable
    console.error(`Analyse du document ${id} :`, err);
    await run("UPDATE lectio.documents SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?",
      'Analyse interrompue par une erreur technique. Relancez l’analyse.', sqlNow(), id).catch(() => {});
    throw err;
  }
}

/** Supprime un document : ligne en base d'abord (source de vérité), puis fichiers. */
export async function removeDocument(doc: DocRow, req: Request | null, reason = 'deleted'): Promise<void> {
  await run('DELETE FROM lectio.documents WHERE id = ?', doc.id);
  const files = [doc.stored_name, doc.preview_name].filter((x): x is string => !!x);
  try {
    await deleteFiles(files);
  } catch (err) {
    console.error('Suppression des fichiers', err);
    await audit(req, 'storage.orphan_files', 'document', doc.id, { files });
  }
  const action = reason === 'duplicate' ? 'document.duplicate_removed' : reason === 'abandoned' ? 'document.abandoned_removed' : 'document.deleted';
  await audit(req, action, 'document', doc.id, { title: doc.title });
}

/** Tâche planifiée : relance l'analyse des téléversements restés en attente. */
export async function processStaleUploads(): Promise<number> {
  const stale = await all<{ id: number; status: string }>(
    `SELECT id, status FROM lectio.documents WHERE (status = 'pending' AND created_at < ?) OR (status = 'processing' AND updated_at < ?) ORDER BY id LIMIT 20`,
    sqlNow(-60 * 60_000), sqlNow(-STALE_MS),
  );
  let n = 0;
  for (const s of stale) {
    try {
      const result = await analyzeDocument(s.id, null);
      // Téléversement abandonné (onglet fermé pendant l'envoi) : la fiche vide est retirée
      if (s.status === 'pending' && result.status === 'error' && result.doc && /introuvable/.test(result.message)) {
        await removeDocument(result.doc, null, 'abandoned');
      }
      n++;
    } catch (err) {
      console.error(`Relance de l'analyse ${s.id}`, err);
    }
  }
  return n;
}

/**
 * Réanalyse les documents extraits par une version antérieure du lecteur (ex. sans gras ni italique).
 * Bornée dans le temps (fonctions Vercel limitées à 60 s) : retourne le nombre traité et le reste.
 */
export async function reanalyzeOutdated(req: Request | null, budgetMs = 40_000): Promise<{ done: number; remaining: number }> {
  const start = Date.now();
  let done = 0;
  const seen = new Set<number>();
  while (Date.now() - start < budgetMs) {
    const next = await get<{ id: number }>(
      "SELECT id FROM lectio.documents WHERE status = 'ready' AND parser_version < ? ORDER BY id LIMIT 1", PARSER_VERSION);
    if (!next || seen.has(next.id)) break;
    seen.add(next.id);
    try {
      await analyzeDocument(next.id, req);
      done++;
    } catch (err) {
      console.error(`Réanalyse ${next.id}`, err);
    }
  }
  const remaining = Number((await get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM lectio.documents WHERE status = 'ready' AND parser_version < ?", PARSER_VERSION))?.n ?? 0);
  return { done, remaining };
}
