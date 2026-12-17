import express, { Router, type Request, type Response } from 'express';
import { config, storageRemote } from '../config.ts';
import { get, run } from '../db/index.ts';
import { audit, flash, HttpError, NotFoundError, rateLimited, requirePerm, wantsJson } from '../lib/auth.ts';
import { contentDisposition, downloadFilename, sqlNow } from '../lib/format.ts';
import { getFile, localStream, putFile, signedDownloadUrl } from '../lib/storage.ts';
import { Form, idParam } from '../lib/validate.ts';
import { analyzeDocument, createUpload, getDoc, removeDocument, UploadError, type DocRow } from '../services/documents.ts';

/** Documents : téléversement, analyse, lecture du texte et de l'aperçu, téléchargement, gestion. */
const r = Router();

async function loadDoc(req: Request): Promise<DocRow> {
  const id = idParam(req.params.id);
  const doc = id ? await getDoc(id) : undefined;
  if (!doc) throw new NotFoundError('Document');
  return doc;
}

const back = (id?: number) => (id ? `/?doc=${id}` : '/');

// ---------------------------------------------------------------------------
// Téléversement en deux temps : 1) préparation (URL signée) 2) envoi direct 3) analyse
// ---------------------------------------------------------------------------
r.post('/documents/televersement', requirePerm('docs:write'), async (req, res) => {
  if (await rateLimited(`upload:${req.user!.id}`, 300, 3600_000)) {
    return void res.status(429).json({ error: 'Trop de fichiers importés en peu de temps. Réessayez dans une heure.' });
  }
  const body = (req.body ?? {}) as { name?: unknown; size?: unknown; category?: unknown };
  try {
    const catId = idParam(body.category === undefined || body.category === null ? '' : String(body.category));
    const { id, target } = await createUpload(req, typeof body.name === 'string' ? body.name : '', Number(body.size), catId);
    await audit(req, 'document.upload_started', 'document', id, { name: body.name, size: body.size });
    res.json({ id, upload: target });
  } catch (err) {
    if (err instanceof UploadError) return void res.status(400).json({ error: err.message });
    throw err;
  }
});

// Développement sans Supabase Storage : le navigateur envoie le fichier au serveur
r.put(
  '/documents/:id/fichier',
  requirePerm('docs:write'),
  (req, _res, next) => (storageRemote() ? next(new NotFoundError()) : next()),
  express.raw({ type: () => true, limit: config.maxUploadBytes }),
  async (req, res) => {
    const doc = await loadDoc(req);
    if (doc.status !== 'pending' || doc.uploaded_by !== req.user!.id) throw new HttpError(409, 'Ce document n’attend pas de fichier.');
    const data = req.body as Buffer;
    if (!Buffer.isBuffer(data) || data.length === 0) throw new HttpError(400, 'Fichier vide.');
    await putFile(doc.stored_name, data, 'application/vnd.apple.pages');
    res.status(204).end();
  },
);

r.post('/documents/:id/analyser', requirePerm('docs:write'), async (req, res) => {
  const doc = await loadDoc(req);
  const result = await analyzeDocument(doc.id, req);
  if (wantsJson(req)) {
    if (result.status === 'ready') return void res.json({ status: 'ready', id: doc.id, warnings: result.warnings });
    if (result.status === 'duplicate') return void res.status(409).json({ status: 'duplicate', error: result.message, duplicateOf: result.duplicateOf });
    if (result.status === 'error') return void res.status(422).json({ status: 'error', error: result.message, id: doc.id });
    return void res.status(result.status === 'busy' ? 409 : 404).json({ status: result.status, error: result.message });
  }
  if (result.status === 'ready') flash(res, 'success', 'Analyse terminée.');
  else flash(res, result.status === 'busy' ? 'info' : 'error', result.message);
  res.redirect(back(result.status === 'duplicate' ? result.duplicateOf : doc.id));
});

// ---------------------------------------------------------------------------
// Lecture
// ---------------------------------------------------------------------------
/** Texte brut normalisé (\n paragraphe, \u2028 saut de ligne, \f saut de page). */
r.get('/documents/:id/texte', requirePerm('docs:read'), async (req, res) => {
  const id = idParam(req.params.id);
  const doc = id ? await get<{ id: number; status: string; error_message: string | null; content_text: string | null }>(
    'SELECT id, status, error_message, content_text FROM lectio.documents WHERE id = ?', id) : undefined;
  if (!doc) throw new NotFoundError('Document');
  if (doc.status !== 'ready') return void res.status(409).json({ status: doc.status, error: doc.error_message });
  // Une consultation journalisée par utilisateur et par document toutes les 30 minutes (le survol en déclenche beaucoup)
  if (!(await rateLimited(`view:${req.user!.id}:${doc.id}`, 1, 30 * 60_000))) await audit(req, 'document.viewed', 'document', doc.id);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.send(doc.content_text ?? '');
});

/** Aperçu de la première page enregistré par Pages. */
r.get('/documents/:id/apercu', requirePerm('docs:read'), async (req, res) => {
  const doc = await loadDoc(req);
  if (!doc.preview_name || !doc.preview_mime) throw new NotFoundError('Aperçu');
  const data = await getFile(doc.preview_name, 8 * 1024 * 1024);
  if (!data) throw new NotFoundError('Aperçu');
  res.setHeader('Content-Type', doc.preview_mime);
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(data);
});

/** Fichier original : URL signée de 60 s (Supabase) ou envoi direct (développement). */
r.get('/documents/:id/telecharger', requirePerm('docs:read'), async (req, res) => {
  const doc = await loadDoc(req);
  if (doc.status === 'pending') throw new HttpError(409, 'Le fichier est encore en cours d’envoi.');
  await audit(req, 'document.downloaded', 'document', doc.id);
  // Nom tiré du titre : accents intacts, y compris pour les documents importés avant cette correction
  const filename = downloadFilename(doc.title, doc.original_name);
  if (storageRemote()) return void res.redirect(303, await signedDownloadUrl(doc.stored_name, filename));
  const file = localStream(doc.stored_name);
  if (!file) throw new NotFoundError('Fichier');
  res.setHeader('Content-Type', 'application/vnd.apple.pages');
  res.setHeader('Content-Length', String(file.size));
  res.setHeader('Content-Disposition', contentDisposition(filename));
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  file.stream.pipe(res);
});

// ---------------------------------------------------------------------------
// Catégorie
// ---------------------------------------------------------------------------
r.post('/documents/:id/categorie', requirePerm('docs:write'), async (req, res) => {
  const doc = await loadDoc(req);
  const raw = new Form(req.body).raw('category_id');
  const catId = raw === '' ? null : idParam(raw);
  if (raw !== '' && (!catId || !(await get('SELECT 1 FROM lectio.categories WHERE id = ?', catId)))) {
    throw new HttpError(400, 'Catégorie inconnue (elle a peut-être été supprimée).');
  }
  await run('UPDATE lectio.documents SET category_id = ?, updated_at = ? WHERE id = ?', catId, sqlNow(), doc.id);
  await audit(req, 'document.categorized', 'document', doc.id, { category: catId });
  if (wantsJson(req)) return void res.json({ id: doc.id, category: catId });
  flash(res, 'success', catId ? 'Document classé.' : 'Document retiré de sa catégorie.');
  res.redirect(back(doc.id));
});

// ---------------------------------------------------------------------------
// Statut de lecture (propre à chaque utilisateur)
// ---------------------------------------------------------------------------
r.post('/documents/:id/lu', requirePerm('docs:read'), async (req, res) => {
  const doc = await loadDoc(req);
  const read = new Form(req.body).raw('lu') !== '0';
  if (read) {
    await run('INSERT INTO lectio.document_reads (user_id, document_id) VALUES (?, ?) ON CONFLICT (user_id, document_id) DO NOTHING', req.user!.id, doc.id);
  } else {
    await run('DELETE FROM lectio.document_reads WHERE user_id = ? AND document_id = ?', req.user!.id, doc.id);
  }
  await audit(req, read ? 'document.marked_read' : 'document.marked_unread', 'document', doc.id);
  if (wantsJson(req)) return void res.json({ id: doc.id, read });
  res.redirect(back(doc.id));
});

// ---------------------------------------------------------------------------
// Gestion
// ---------------------------------------------------------------------------
r.post('/documents/:id/renommer', requirePerm('docs:write'), async (req, res) => {
  const doc = await loadDoc(req);
  const f = new Form(req.body);
  const title = f.text('title', { required: true, max: 200 });
  if (!f.ok || !title) {
    flash(res, 'error', Object.values(f.errors)[0] ?? 'Titre invalide.');
    return void res.redirect(back(doc.id));
  }
  if (title !== doc.title) {
    await run('UPDATE lectio.documents SET title = ?, updated_at = ? WHERE id = ?', title, sqlNow(), doc.id);
    await audit(req, 'document.renamed', 'document', doc.id, { from: doc.title, to: title });
  }
  flash(res, 'success', 'Document renommé.');
  res.redirect(back(doc.id));
});

r.post('/documents/:id/supprimer', requirePerm('docs:write'), async (req, res) => {
  const doc = await loadDoc(req);
  await removeDocument(doc, req);
  if (wantsJson(req)) return void res.json({ ok: true });
  flash(res, 'success', `« ${doc.title} » a été supprimé.`);
  res.redirect('/');
});

export default r;
