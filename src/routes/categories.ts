import { Router, type Request, type Response } from 'express';
import { all, get, run } from '../db/index.ts';
import { audit, flash, NotFoundError, requirePerm } from '../lib/auth.ts';
import { num } from '../lib/format.ts';
import { html } from '../lib/html.ts';
import { Form, idParam } from '../lib/validate.ts';
import { appPage } from '../views/layout.ts';
import { card, csrf, empty, icon, postBtn } from '../views/ui.ts';

/** Catégories : créer, renommer, supprimer (les documents d'une catégorie supprimée sont conservés). */
const r = Router();

const MAX_NAME = 60;

/** Nom de catégorie nettoyé, ou message d'erreur. */
function readName(body: unknown): { name: string } | { error: string } {
  const name = (new Form(body).text('name', { max: 500 }) ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'Indiquez un nom de catégorie.' };
  if (name.length > MAX_NAME) return { error: `${MAX_NAME} caractères maximum.` };
  return { name };
}

const nameTaken = async (name: string, exceptId = 0) =>
  Boolean(await get('SELECT 1 FROM lectio.categories WHERE lower(btrim(name)) = lower(?) AND id <> ?', name, exceptId));

async function loadCategory(req: Request) {
  const id = idParam(req.params.id);
  const c = id ? await get<{ id: number; name: string }>('SELECT id, name FROM lectio.categories WHERE id = ?', id) : undefined;
  if (!c) throw new NotFoundError('Catégorie');
  return c;
}

function page(req: Request, res: Response, rows: { id: number; name: string; n: number }[], uncategorized: number): string {
  return appPage(req, res, 'Catégories', html`
    <div class="page-head"><div>
      <nav class="crumbs"><a href="/">Documents</a><span>/</span></nav>
      <h1>Catégories</h1>
      <p class="muted">Classez vos documents : chaque document peut appartenir à une catégorie, choisie dans l’aperçu (menu « … »).
        Supprimer une catégorie ne supprime aucun document.</p>
    </div></div>
    <div class="grid-2-1">
      ${card('', rows.length ? html`<table class="table"><thead><tr><th>Nom</th><th class="right">Documents</th><th></th></tr></thead><tbody>
        ${rows.map((c) => html`<tr>
          <td><form method="post" action="/categories/${c.id}/renommer" class="row-form cat-rename">${csrf(req)}
            <input name="name" value="${c.name}" maxlength="${MAX_NAME}" required aria-label="Nom de la catégorie">
            <button class="btn btn-secondary btn-sm" type="submit">${icon('edit')}Renommer</button></form></td>
          <td class="right"><a href="/?cat=${c.id}">${num(c.n)}</a></td>
          <td class="right">${postBtn(req, `/categories/${c.id}/supprimer`, 'Supprimer', {
            tone: 'danger', icon: 'trash',
            confirm: c.n ? `Supprimer la catégorie « ${c.name} » ? Ses ${c.n} document(s) seront conservés, sans catégorie.` : `Supprimer la catégorie « ${c.name} » ?`,
          })}</td></tr>`)}
        <tr><td class="muted">Sans catégorie</td><td class="right"><a href="/?cat=aucune">${num(uncategorized)}</a></td><td></td></tr>
      </tbody></table>` : empty('Aucune catégorie', 'Créez votre première catégorie à droite.'), { flush: true })}
      ${card('Nouvelle catégorie', html`<form method="post" action="/categories" class="stack">${csrf(req)}
        <label class="field"><span class="field-label">Nom<em aria-hidden="true">*</em></span>
          <input name="name" maxlength="${MAX_NAME}" required placeholder="ex. Comptes rendus" autofocus></label>
        <button class="btn btn-primary" type="submit">${icon('plus')}Créer la catégorie</button>
      </form>`)}
    </div>`);
}

r.get('/categories', requirePerm('docs:write'), async (req, res) => {
  const rows = await all<{ id: number; name: string; n: number }>(
    'SELECT c.id, c.name, COUNT(d.id) AS n FROM lectio.categories c LEFT JOIN lectio.documents d ON d.category_id = c.id GROUP BY c.id, c.name ORDER BY lower(c.name)');
  const none = await get<{ n: number }>('SELECT COUNT(*) AS n FROM lectio.documents WHERE category_id IS NULL');
  res.send(page(req, res, rows.map((x) => ({ ...x, n: Number(x.n) })), Number(none?.n ?? 0)));
});

r.post('/categories', requirePerm('docs:write'), async (req, res) => {
  const v = readName(req.body);
  if ('error' in v) flash(res, 'error', v.error);
  else if (await nameTaken(v.name)) flash(res, 'error', `La catégorie « ${v.name} » existe déjà.`);
  else {
    const id = (await run('INSERT INTO lectio.categories (name) VALUES (?)', v.name)).id;
    await audit(req, 'category.created', 'category', id, { name: v.name });
    flash(res, 'success', `Catégorie « ${v.name} » créée.`);
  }
  res.redirect('/categories');
});

r.post('/categories/:id/renommer', requirePerm('docs:write'), async (req, res) => {
  const c = await loadCategory(req);
  const v = readName(req.body);
  if ('error' in v) flash(res, 'error', v.error);
  else if (v.name !== c.name && await nameTaken(v.name, c.id)) flash(res, 'error', `La catégorie « ${v.name} » existe déjà.`);
  else if (v.name !== c.name) {
    await run('UPDATE lectio.categories SET name = ? WHERE id = ?', v.name, c.id);
    await audit(req, 'category.renamed', 'category', c.id, { from: c.name, to: v.name });
    flash(res, 'success', `Catégorie renommée en « ${v.name} ».`);
  }
  res.redirect('/categories');
});

r.post('/categories/:id/supprimer', requirePerm('docs:write'), async (req, res) => {
  const c = await loadCategory(req);
  await run('DELETE FROM lectio.categories WHERE id = ?', c.id);
  await audit(req, 'category.deleted', 'category', c.id, { name: c.name });
  flash(res, 'success', `Catégorie « ${c.name} » supprimée. Ses documents sont conservés, sans catégorie.`);
  res.redirect('/categories');
});

export default r;
