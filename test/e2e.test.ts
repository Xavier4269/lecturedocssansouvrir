/**
 * Test de bout en bout : vraie base PostgreSQL (PGlite), migrations, serveur HTTP,
 * connexion, import d'un .pages, analyse, lecture, recherche, droits, CSRF, journal d'audit.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { modernPages, pagePng, zip } from '../scripts/sample-pages.ts';

const port = 56000 + (process.pid % 1000);
const dataDir = `./data-test-e2e-${process.pid}`;
process.env.DATABASE_URL = `postgres://postgres@127.0.0.1:${port}/postgres`;
process.env.DATABASE_POOL_MAX = '1';
process.env.DATA_DIR = dataDir;
process.env.BASE_URL = 'http://127.0.0.1';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

const db = await PGlite.create();
const pgServer = new PGLiteSocketServer({ db, port, host: '127.0.0.1' });
await pgServer.start();

const { migrate } = await import('../src/db/migrate.ts');
const { run, sql, all } = await import('../src/db/index.ts');
const { hashPassword } = await import('../src/lib/security.ts');
const { default: app } = await import('../src/app.ts');

const PASSWORD = 'Test-Bout-En-Bout-2026';
let server: Server;
let base = '';

before(async () => {
  await migrate(() => {});
  await migrate(() => {}); // idempotent
  const hash = await hashPassword(PASSWORD);
  await run("INSERT INTO lectio.users (email, name, role, password_hash) VALUES ('admin@lectio.test', 'Alice Admin', 'admin', ?)", hash);
  await run("INSERT INTO lectio.users (email, name, role, password_hash) VALUES ('lecteur@lectio.test', 'Luc Lecteur', 'lecteur', ?)", hash);
  await run("UPDATE lectio.settings SET value = '0' WHERE key = 'enforce_2fa'");
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.close();
  await sql.end({ timeout: 2 });
  await pgServer.stop();
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Petit client HTTP avec cookies. */
class Client {
  cookies = new Map<string, string>();
  csrf = '';

  async req(path: string, init: RequestInit & { json?: unknown; form?: Record<string, string> } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('Cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    let body = init.body;
    if (init.json !== undefined) {
      headers.set('Content-Type', 'application/json');
      headers.set('Accept', 'application/json');
      headers.set('X-CSRF-Token', this.csrf);
      body = JSON.stringify(init.json);
    }
    if (init.form) {
      headers.set('Content-Type', 'application/x-www-form-urlencoded');
      body = new URLSearchParams({ _csrf: this.csrf, ...init.form }).toString();
    }
    const res = await fetch(base + path, { ...init, headers, body, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      const v = pair.slice(i + 1);
      if (v) this.cookies.set(pair.slice(0, i), v);
      else this.cookies.delete(pair.slice(0, i));
    }
    return res;
  }

  async page(path: string): Promise<string> {
    const res = await this.req(path);
    const text = await res.text();
    const m = /name="_csrf" value="([^"]+)"/.exec(text) ?? /data-csrf="([^"]+)"/.exec(text);
    if (m) this.csrf = m[1];
    return text;
  }

  async login(email: string): Promise<void> {
    await this.page('/connexion');
    const res = await this.req('/connexion', { method: 'POST', form: { email, password: PASSWORD, next: '' } });
    assert.equal(res.status, 302, 'connexion');
    await this.page('/');
  }

  async upload(name: string, data: Buffer): Promise<{ id: number; analysis: Response }> {
    const init = await this.req('/documents/televersement', { method: 'POST', json: { name, size: data.length } });
    assert.equal(init.status, 200, 'préparation du téléversement');
    const { id, upload } = (await init.json()) as { id: number; upload: { url: string; headers: Record<string, string>; direct: boolean } };
    assert.equal(upload.direct, false);
    const put = await this.req(upload.url, { method: 'PUT', body: new Uint8Array(data), headers: { ...upload.headers, 'X-CSRF-Token': this.csrf } });
    assert.equal(put.status, 204, 'envoi du fichier');
    const analysis = await this.req(`/documents/${id}/analyser`, { method: 'POST', json: {} });
    return { id, analysis };
  }
}

const BODY = 'Compte rendu du conseil\u2029Le conseil a validé le budget prévisionnel.\u2028Unanimité.\u000cAnnexe : calendrier des réunions.';
const DOC = modernPages({ body: BODY, preview: pagePng(80, 110) });

test('accès anonyme refusé, en-têtes de sécurité présents', async () => {
  const c = new Client();
  const res = await c.req('/');
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location') ?? '', /^\/connexion/);
  assert.match(res.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const api = await c.req('/documents/1/texte', { headers: { Accept: 'application/json' } });
  assert.equal(api.status, 401);
  const health = await c.req('/sante');
  assert.deepEqual(await health.json(), { ok: true });
});

test('connexion : mauvais mot de passe refusé', async () => {
  const c = new Client();
  await c.page('/connexion');
  const res = await c.req('/connexion', { method: 'POST', form: { email: 'admin@lectio.test', password: 'faux-mot-de-passe' } });
  assert.equal(res.status, 401);
});

test('parcours complet : import, analyse, lecture, recherche, aperçu, téléchargement', async () => {
  const c = new Client();
  await c.login('admin@lectio.test');
  assert.match(await c.page('/'), /Aucun document/);

  const { id, analysis } = await c.upload('Compte rendu.pages', DOC);
  assert.equal(analysis.status, 200);
  assert.equal(((await analysis.json()) as { status: string }).status, 'ready');

  const text = await c.req(`/documents/${id}/texte`);
  assert.equal(text.status, 200);
  assert.equal(text.headers.get('cache-control'), 'no-store');
  assert.equal(await text.text(), 'Compte rendu du conseil\nLe conseil a validé le budget prévisionnel.\u2028Unanimité.\fAnnexe : calendrier des réunions.');

  const pageHtml = await c.page(`/?doc=${id}`);
  assert.match(pageHtml, /<p class="title">Compte rendu du conseil<\/p>/);
  assert.match(pageHtml, /data-id="\d+" data-title="Compte rendu"/);

  const found = await c.req('/?q=budget&fragment=liste');
  assert.equal(found.headers.get('x-doc-count'), '1');
  assert.match(await found.text(), /<mark>budget<\/mark>/);
  const none = await c.req('/?q=inexistant&fragment=liste');
  assert.equal(none.headers.get('x-doc-count'), '0');
  const byTitle = await c.req('/?q=Compte%20rendu&fragment=liste');
  assert.equal(byTitle.headers.get('x-doc-count'), '1');

  const img = await c.req(`/documents/${id}/apercu`);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await img.arrayBuffer()).subarray(1, 4).toString(), 'PNG');

  const dl = await c.req(`/documents/${id}/telecharger`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition') ?? '', /attachment/);
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), DOC);

  // Doublon : refusé et retiré
  const dup = await c.upload('Copie.pages', DOC);
  assert.equal(dup.analysis.status, 409);
  assert.equal(((await dup.analysis.json()) as { duplicateOf: number }).duplicateOf, id);

  // Fichier invalide : erreur explicite
  const bad = await c.upload('Faux.pages', zip([{ name: 'readme.txt', data: Buffer.from('pas un document Pages') }]));
  assert.equal(bad.analysis.status, 422);
  assert.match(((await bad.analysis.json()) as { error: string }).error, /ne contient pas de document Pages/);

  // Extension refusée dès la préparation
  const pdf = await c.req('/documents/televersement', { method: 'POST', json: { name: 'x.pdf', size: 1000 } });
  assert.equal(pdf.status, 400);

  // Renommage puis suppression
  const ren = await c.req(`/documents/${id}/renommer`, { method: 'POST', form: { title: 'Conseil de novembre' } });
  assert.equal(ren.status, 302);
  assert.match(await c.page('/'), /Conseil de novembre/);
  const renamedDl = await c.req(`/documents/${id}/telecharger`);
  assert.match(renamedDl.headers.get('content-disposition') ?? '', /filename\*=UTF-8''Conseil%20de%20novembre\.pages$/);
  await renamedDl.arrayBuffer();
  const del = await c.req(`/documents/${bad.id}/supprimer`, { method: 'POST', form: {} });
  assert.equal(del.status, 302);

  // Journal d'audit alimenté, et en ajout seul
  const actions = (await all<{ action: string }>('SELECT action FROM lectio.audit_log')).map((a) => a.action);
  for (const a of ['auth.login', 'document.analyzed', 'document.viewed', 'document.downloaded', 'document.renamed', 'document.deleted', 'document.duplicate_removed']) {
    assert.ok(actions.includes(a), `audit ${a}`);
  }
  await assert.rejects(run('DELETE FROM lectio.audit_log'), /ajout seul/);
  const hist = await all<{ operation: string; new_data: Record<string, unknown> | null }>("SELECT operation, new_data FROM lectio.data_history WHERE table_name = 'documents'");
  assert.ok(hist.length >= 3);
  assert.ok(hist.every((h) => !h.new_data || !('content_text' in h.new_data)), 'le texte intégral n’est pas copié dans l’historique');
});

test('CSRF et droits : jeton obligatoire, lecteur sans écriture', async () => {
  const admin = new Client();
  await admin.login('admin@lectio.test');
  const noToken = await admin.req('/documents/televersement', {
    method: 'POST', body: JSON.stringify({ name: 'a.pages', size: 100 }), headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  });
  assert.equal(noToken.status, 403);
  const foreign = await admin.req('/documents/televersement', {
    method: 'POST', json: { name: 'a.pages', size: 100 }, headers: { Origin: 'https://attaquant.example' },
  });
  assert.equal(foreign.status, 403);

  const reader = new Client();
  await reader.login('lecteur@lectio.test');
  const up = await reader.req('/documents/televersement', { method: 'POST', json: { name: 'a.pages', size: 100 } });
  assert.equal(up.status, 403);
  const users = await reader.req('/utilisateurs');
  assert.equal(users.status, 403);
  const list = await reader.page('/');
  assert.doesNotMatch(list, /id="upload-btn"/);
  assert.match(list, /Conseil de novembre/);
});

test('administration : invitation et lien d’activation', async () => {
  const admin = new Client();
  await admin.login('admin@lectio.test');
  await admin.page('/utilisateurs');
  const res = await admin.req('/utilisateurs', { method: 'POST', form: { name: 'Nina Nouvelle', email: 'nina@lectio.test', role: 'editeur' } });
  assert.equal(res.status, 200);
  const page = await res.text();
  const link = /(http:\/\/127\.0\.0\.1\/mot-de-passe\/[A-Za-z0-9_-]+)/.exec(page)?.[1];
  assert.ok(link, 'lien d’invitation affiché');
  const nina = new Client();
  const path = new URL(link!).pathname;
  await nina.page(path);
  const set = await nina.req(path, { method: 'POST', form: { password: 'Choix-Personnel-Solide-2026', confirm: 'Choix-Personnel-Solide-2026' } });
  assert.equal(set.status, 302);
  const again = await nina.req(path);
  assert.equal(again.status, 302, 'lien à usage unique');
});

/** Statut de lecture affiché pour chaque document de la liste : id -> '1' (lu) ou '0'. */
const readStates = (page: string) => new Map([...page.matchAll(/data-id="([0-9]+)"[^>]*?data-read="([01])"/g)].map((m) => [Number(m[1]), m[2]]));

test('téléchargement : accents et ponctuation conservés dans le nom du fichier', async () => {
  const admin = new Client();
  await admin.login('admin@lectio.test');
  // Nom tel que le transmet souvent macOS : accents décomposés
  const { id } = await admin.upload('Re\u0301union d’e\u0301quipe – « budget » & suivi.pages', modernPages({ body: 'Réunion d’équipe sur le budget' }));
  const [row] = await all<{ title: string; original_name: string }>('SELECT title, original_name FROM lectio.documents WHERE id = ?', id);
  assert.equal(row!.title, 'Réunion d’équipe – « budget » & suivi');
  assert.equal(row!.original_name, 'Réunion d’équipe – « budget » & suivi.pages');
  const dl = await admin.req(`/documents/${id}/telecharger`);
  assert.equal(dl.status, 200);
  const header = dl.headers.get('content-disposition') ?? '';
  assert.equal(decodeURIComponent(/filename\*=UTF-8''(.+)$/.exec(header)?.[1] ?? ''), 'Réunion d’équipe – « budget » & suivi.pages');
  await dl.arrayBuffer();
});

test('marquer comme lu : statut propre à chaque utilisateur, réversible', async () => {
  const admin = new Client();
  await admin.login('admin@lectio.test');
  const { id } = await admin.upload('Note interne.pages', modernPages({ body: 'Note interne\u2029Texte à lire.' }));
  let page = await admin.page(`/?doc=${id}`);
  assert.equal(readStates(page).get(id), '0');
  assert.match(page, /Marquer comme lu/);

  const mark = await admin.req(`/documents/${id}/lu`, { method: 'POST', json: { lu: '1' } });
  assert.deepEqual(await mark.json(), { id, read: true });
  page = await admin.page(`/?doc=${id}`);
  assert.equal(readStates(page).get(id), '1');
  assert.ok(page.includes('<span>Lu</span>'));

  // Un autre utilisateur le voit toujours comme non lu
  const reader = new Client();
  await reader.login('lecteur@lectio.test');
  assert.equal(readStates(await reader.page(`/?doc=${id}`)).get(id), '0');


  // Formulaire classique (sans JavaScript) pour annuler
  const undo = await admin.req(`/documents/${id}/lu`, { method: 'POST', form: { lu: '0' } });
  assert.equal(undo.status, 302);
  assert.equal(readStates(await admin.page(`/?doc=${id}`)).get(id), '0');
});

test('gras affiché dans l’aperçu serveur et absent de la recherche', async () => {
  const { PbWriter, iwaArchive } = await import('../scripts/sample-pages.ts');
  const ref = new PbWriter().uint(1, 50).finish();
  const tbl = new PbWriter().bytes(1, new PbWriter().uint(1, 0).finish()).bytes(1, new PbWriter().uint(1, 7).bytes(2, ref).finish()).bytes(1, new PbWriter().uint(1, 15).finish()).finish();
  const storage = new PbWriter().uint(1, 0).string(3, 'Un mot vraiment important ici.').bytes(8, tbl).finish();
  const style = new PbWriter().bytes(11, new PbWriter().uint(1, 1).finish()).finish();
  const doc = zip([{ name: 'Index/Document.iwa', data: iwaArchive([{ id: 1, type: 2001, payload: storage }, { id: 50, type: 2021, payload: style }]) }]);
  const admin = new Client();
  await admin.login('admin@lectio.test');
  const { id, analysis } = await admin.upload('Gras.pages', doc);
  assert.equal(analysis.status, 200);
  assert.ok((await admin.page(`/?doc=${id}`)).includes('Un mot <strong>vraiment</strong> important ici.'));
  const found = await admin.req('/?q=vraiment&fragment=liste');
  assert.equal(found.headers.get('x-doc-count'), '1');
  assert.doesNotMatch(await found.text(), /[-]/);
});

test('catégories : créer, classer, filtrer, renommer, supprimer (documents conservés)', async () => {
  const admin = new Client();
  await admin.login('admin@lectio.test');
  await admin.page('/categories');

  const create = (name: string) => admin.req('/categories', { method: 'POST', form: { name } });
  assert.equal((await create('Comptes rendus')).status, 302);
  assert.equal((await create('Factures')).status, 302);
  await create('  comptes   RENDUS ');                     // doublon (casse et espaces ignorés)
  await create('');                                         // vide
  const cats = await all<{ id: number; name: string }>('SELECT id, name FROM lectio.categories ORDER BY id');
  assert.deepEqual(cats.map((c) => c.name), ['Comptes rendus', 'Factures']);
  const [cr, fa] = cats;

  // Import directement dans la catégorie affichée
  await admin.page(`/?cat=${cr.id}`);
  const init = await admin.req('/documents/televersement', { method: 'POST', json: { name: 'Réunion.pages', size: 500, category: cr.id } });
  const { id: up } = (await init.json()) as { id: number };
  assert.equal((await all<{ category_id: number }>('SELECT category_id FROM lectio.documents WHERE id = ?', up))[0].category_id, cr.id);
  await admin.req(`/documents/${up}/supprimer`, { method: 'POST', form: {} });

  // Classement d'un document existant
  const { id } = await admin.upload('Facture mars.pages', modernPages({ body: 'Facture de mars' }));
  const set = await admin.req(`/documents/${id}/categorie`, { method: 'POST', json: { category_id: String(fa.id) } });
  assert.deepEqual(await set.json(), { id, category: fa.id });
  const bad = await admin.req(`/documents/${id}/categorie`, { method: 'POST', json: { category_id: '999999' } });
  assert.equal(bad.status, 400);

  // Filtre : seule la catégorie choisie, avec son nom affiché ; la recherche respecte le filtre
  const list = async (query: string) => {
    const res = await admin.req(`/?${query}&fragment=liste`);
    return { n: Number(res.headers.get('x-doc-count')), html: await res.text() };
  };
  const inFa = await list(`cat=${fa.id}`);
  assert.equal(inFa.n, 1);
  assert.match(inFa.html, /<span class="doc-cat">Factures<\/span>/);
  assert.equal((await list(`cat=${cr.id}`)).n, 0);
  assert.equal((await list(`cat=${fa.id}&q=mars`)).n, 1);
  assert.equal((await list(`cat=${cr.id}&q=mars`)).n, 0);
  const all1 = (await list('')).n;
  const none = (await list('cat=aucune')).n;
  assert.equal(none, all1 - 1);
  const page = await admin.page(`/?cat=${fa.id}`);
  assert.match(page, /class="cat-chip on"[^>]*>Factures<b>1<\/b>/);
  assert.match(page, /<option value="\d+" selected>Factures<\/option>/);

  // Renommer (et refuser un nom déjà pris)
  await admin.req(`/categories/${fa.id}/renommer`, { method: 'POST', form: { name: 'Factures 2026' } });
  await admin.req(`/categories/${fa.id}/renommer`, { method: 'POST', form: { name: 'comptes rendus' } });
  assert.deepEqual((await all<{ name: string }>('SELECT name FROM lectio.categories ORDER BY id')).map((c) => c.name), ['Comptes rendus', 'Factures 2026']);

  // Supprimer : le document reste, sans catégorie
  await admin.req(`/categories/${fa.id}/supprimer`, { method: 'POST', form: {} });
  const doc = await all<{ category_id: number | null }>('SELECT category_id FROM lectio.documents WHERE id = ?', id);
  assert.equal(doc.length, 1);
  assert.equal(doc[0].category_id, null);
  assert.equal((await list(`cat=${fa.id}`)).n, 0);

  // Lecteur : voit et filtre, mais ne gère ni ne classe
  const reader = new Client();
  await reader.login('lecteur@lectio.test');
  assert.match(await reader.page('/'), /cat-chip/);
  assert.equal((await reader.req('/categories')).status, 403);
  assert.equal((await reader.req(`/documents/${id}/categorie`, { method: 'POST', json: { category_id: String(cr.id) } })).status, 403);
  const acts = (await all<{ action: string }>('SELECT action FROM lectio.audit_log')).map((a) => a.action);
  for (const a of ['category.created', 'category.renamed', 'category.deleted', 'document.categorized']) assert.ok(acts.includes(a), a);
});

test('liste : tri automatique, pastilles masquables, sans tri manuel ni « Première page »', async () => {
  const admin = new Client();
  await admin.login('admin@lectio.test');
  for (const name of ['Rapport 2025', 'assemblée générale 2026', 'Rapport 2026', 'Budget']) {
    const { analysis } = await admin.upload(`${name}.pages`, modernPages({ body: `Contenu ${name} ${Math.random()}` }));
    assert.equal(analysis.status, 200);
  }
  const page = await admin.page('/');
  const titles = [...page.matchAll(/data-title="([^"]+)"/g)].map((m) => m[1]);
  const pick = titles.filter((t) => ['Rapport 2025', 'assemblée générale 2026', 'Rapport 2026', 'Budget'].includes(t));
  assert.deepEqual(pick, ['assemblée générale 2026', 'Budget', 'Rapport 2026', 'Rapport 2025']);
  assert.doesNotMatch(page, /name="tri"/);
  assert.doesNotMatch(page, /Première page/);
  assert.match(page, />Déverrouiller la liste</);

  // Pastilles « Toutes », « Sans catégorie », « Gérer » masquables dans les paramètres
  await admin.page('/categories');
  await admin.req('/categories', { method: 'POST', form: { name: 'Divers' } });
  let list = await admin.page('/');
  assert.match(list, />Toutes<b>/);
  assert.match(list, />Sans catégorie<b>/);
  assert.match(list, /<span>Gérer<\/span>/);
  await admin.page('/parametres');
  await admin.req('/parametres', { method: 'POST', form: { org_name: 'Lectio', org_subtitle: 'Documents Pages', org_color: '#4f46e5', enforce_2fa: '' } });
  list = await admin.page('/');
  assert.doesNotMatch(list, />Toutes<b>/);
  assert.doesNotMatch(list, />Sans catégorie<b>/);
  assert.doesNotMatch(list, /<span>Gérer<\/span>/);
  assert.match(list, />Divers<b>/);
  // La pastille active ramène à tous les documents quand « Toutes » est masquée
  const cat = /href="(\/\?cat=\d+)"[^>]*>Divers/.exec(list)![1];
  assert.match(await admin.page(cat), /class="cat-chip on" href="\/\?"/);
  await admin.req('/parametres', { method: 'POST', form: { org_name: 'Lectio', org_subtitle: 'Documents Pages', org_color: '#4f46e5', cat_show_all: '1', cat_show_none: '1', cat_show_manage: '1' } });
  assert.match(await admin.page('/'), />Toutes<b>/);
});

test('mobile : liste ou document en plein écran selon l’adresse, bouton retour', async () => {
  const admin = new Client();
  await admin.login('admin@lectio.test');
  const list = await admin.page('/');
  assert.match(list, /<body class="app viewer"[^>]* data-pane="list"/);
  const id = Number(/data-id="(\d+)"/.exec(list)![1]);
  const doc = await admin.page(`/?doc=${id}`);
  assert.match(doc, /<body class="app viewer"[^>]* data-pane="doc"/);
  assert.match(doc, /id="pv-back" href="\/\?"/);
  assert.match(doc, /viewport-fit=cover/);
});
