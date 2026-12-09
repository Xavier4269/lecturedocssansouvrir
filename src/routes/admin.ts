import { Router, type Request, type Response } from 'express';
import { smtpEnabled } from '../config.ts';
import { all, get, run, scalar, setSetting, settings } from '../db/index.ts';
import { audit, flash, NotFoundError, requirePerm, revokeUserSessions, ROLE_LABELS, ROLES, type Role } from '../lib/auth.ts';
import { fmtDateTime, num, sqlNow } from '../lib/format.ts';
import { html, type SafeHtml } from '../lib/html.ts';
import { sendMail } from '../lib/mailer.ts';
import { Form, qs } from '../lib/validate.ts';
import { reanalyzeOutdated } from '../services/documents.ts';
import { PARSER_VERSION } from '../pages/extract.ts';
import { appPage } from '../views/layout.ts';
import { badge, btn, card, checkbox, csrf, empty, field, icon, input, pageHeader, pageParam, pagination, postBtn, select } from '../views/ui.ts';
import { issueUserToken } from './auth.ts';

const r = Router();

// ---------------------------------------------------------------------------
// Utilisateurs
// ---------------------------------------------------------------------------
interface UserRow { id: number; email: string; name: string; role: Role; active: number; totp_enabled: number; last_login_at: string | null; password_hash: string | null; locked_until: string | null }

async function usersPage(req: Request, res: Response, linkBox?: SafeHtml): Promise<string> {
  const users = await all<UserRow>('SELECT * FROM lectio.users ORDER BY active DESC, name');
  return appPage(req, res, 'Utilisateurs', html`
    ${pageHeader('Utilisateurs', { subtitle: 'Comptes autorisés à consulter les documents. Les rôles sont vérifiés par le serveur à chaque requête.' })}
    ${linkBox ?? ''}
    <div class="grid-2-1">
      ${card('', html`<table class="table"><thead><tr><th>Utilisateur</th><th>Rôle</th><th>2FA</th><th>État / dernière connexion</th><th></th></tr></thead><tbody>
        ${users.map((u) => html`<tr><td><strong>${u.name}</strong><div class="muted small">${u.email}</div></td>
          <td>${u.id === req.user!.id ? ROLE_LABELS[u.role] : html`<form method="post" action="/utilisateurs/${u.id}/role" class="inline">${csrf(req)}${select('role', ROLES.map((x) => [x, ROLE_LABELS[x]]), u.role, { autosubmit: true })}</form>`}</td>
          <td>${u.totp_enabled ? badge('Activée', 'green') : badge('Non', 'amber')}</td>
          <td>${!u.active ? badge('Désactivé', 'gray') : !u.password_hash ? badge('Invitation en attente', 'blue') : u.locked_until && u.locked_until > sqlNow() ? badge('Verrouillé', 'red') : fmtDateTime(u.last_login_at)}</td>
          <td class="right nowrap">${u.id !== req.user!.id ? html`
            ${u.active ? postBtn(req, `/utilisateurs/${u.id}/lien`, u.password_hash ? 'Lien de réinitialisation' : 'Nouveau lien d’invitation', { tone: 'ghost' }) : ''}
            ${u.totp_enabled ? postBtn(req, `/utilisateurs/${u.id}/reset-2fa`, 'Réinit. 2FA', { tone: 'ghost', confirm: 'Réinitialiser la double authentification de cet utilisateur ?' }) : ''}
            ${postBtn(req, `/utilisateurs/${u.id}/actif`, u.active ? 'Désactiver' : 'Réactiver', { tone: 'ghost', confirm: u.active ? 'Désactiver ce compte ? Ses sessions seront fermées.' : undefined })}` : badge('Vous', 'violet')}</td></tr>`)}
      </tbody></table>`, { flush: true })}
      ${card('Inviter un utilisateur', html`<form method="post" action="/utilisateurs" class="stack">${csrf(req)}
        ${field('Nom', input('name', '', { required: true, maxlength: 100 }))}
        ${field('E-mail', input('email', '', { type: 'email', required: true }))}
        ${field('Rôle', select('role', ROLES.map((x) => [x, ROLE_LABELS[x]]), 'lecteur'))}
        <button class="btn btn-primary" type="submit">${icon('plus')}Créer l’invitation</button></form>
        <p class="muted small">${smtpEnabled() ? 'Le lien d’activation est envoyé par e-mail et affiché ici.' : 'SMTP non configuré : le lien d’activation s’affiche ici, à transmettre vous-même à la personne.'}</p>
        <dl class="kv small roles"><dt>Administrateur</dt><dd>Tout, y compris utilisateurs, paramètres et journal d’audit.</dd>
          <dt>Éditeur</dt><dd>Consultation, import, renommage et suppression de documents.</dd>
          <dt>Lecture seule</dt><dd>Consultation et téléchargement uniquement.</dd></dl>`)}
    </div>`);
}

function linkCard(title: string, link: string, emailed: boolean): SafeHtml {
  return html`<div class="flash flash-success link-box">${icon('check')}<span><strong>${title}</strong><br>
    ${emailed ? 'Un e-mail a été envoyé. ' : ''}Lien à usage unique, à transmettre à la personne concernée :
    <code class="secret">${link}</code></span>
    <button type="button" class="btn btn-secondary btn-sm" data-copy="${link}">${icon('copy')}Copier</button></div>`;
}

r.get('/utilisateurs', requirePerm('users'), async (req, res) => void res.send(await usersPage(req, res)));

r.post('/utilisateurs', requirePerm('users'), async (req, res) => {
  const f = new Form(req.body);
  const name = f.text('name', { required: true, max: 100 });
  const email = f.email('email', { required: true });
  const role = f.oneOf('role', ROLES) ?? 'lecteur';
  if (!f.ok) {
    flash(res, 'error', Object.values(f.errors)[0]);
    return void res.redirect('/utilisateurs');
  }
  if (await get('SELECT 1 FROM lectio.users WHERE email = ?', email)) {
    flash(res, 'error', 'Un compte existe déjà avec cette adresse.');
    return void res.redirect('/utilisateurs');
  }
  const id = (await run('INSERT INTO lectio.users (email, name, role) VALUES (?, ?, ?)', email, name, role)).id;
  const link = await issueUserToken(id, 'invite');
  const emailed = await sendMail(email!, `Invitation — ${settings().org_name}`,
    `Bonjour ${name},\n\nVous êtes invité(e) à consulter les documents de ${settings().org_name}.\nChoisissez votre mot de passe (lien valable 7 jours) :\n${link}\n\nLa double authentification pourra vous être demandée à la première connexion.`);
  await audit(req, 'user.invited', 'user', id, { role, emailed });
  res.send(await usersPage(req, res, linkCard(`Invitation créée pour ${name} (valable 7 jours).`, link, emailed)));
});

const loadOther = async (req: Request) => {
  const u = await get<UserRow>('SELECT * FROM lectio.users WHERE id = ?', Number(req.params.id));
  if (!u || u.id === req.user!.id) throw new NotFoundError('Utilisateur');
  return u;
};

const adminsLeft = async (exceptId: number) => await scalar("SELECT COUNT(*) FROM lectio.users WHERE role = 'admin' AND active = 1 AND id <> ?", exceptId);

r.post('/utilisateurs/:id/role', requirePerm('users'), async (req, res) => {
  const u = await loadOther(req);
  const role = new Form(req.body).oneOf('role', ROLES);
  if (role && role !== u.role) {
    if (u.role === 'admin' && !await adminsLeft(u.id)) flash(res, 'error', 'Il doit rester au moins un administrateur.');
    else {
      await run('UPDATE lectio.users SET role = ? WHERE id = ?', role, u.id);
      await revokeUserSessions(u.id);
      await audit(req, 'user.role_changed', 'user', u.id, { from: u.role, to: role });
      flash(res, 'success', 'Rôle modifié.');
    }
  }
  res.redirect('/utilisateurs');
});

r.post('/utilisateurs/:id/actif', requirePerm('users'), async (req, res) => {
  const u = await loadOther(req);
  if (u.active && u.role === 'admin' && !await adminsLeft(u.id)) {
    flash(res, 'error', 'Il doit rester au moins un administrateur actif.');
    return void res.redirect('/utilisateurs');
  }
  await run('UPDATE lectio.users SET active = ?, failed_logins = 0, locked_until = NULL WHERE id = ?', u.active ? 0 : 1, u.id);
  if (u.active) await revokeUserSessions(u.id);
  await audit(req, u.active ? 'user.deactivated' : 'user.reactivated', 'user', u.id);
  res.redirect('/utilisateurs');
});

r.post('/utilisateurs/:id/reset-2fa', requirePerm('users'), async (req, res) => {
  const u = await loadOther(req);
  await run('UPDATE lectio.users SET totp_enabled = 0, totp_secret_enc = NULL, totp_last_step = 0 WHERE id = ?', u.id);
  await revokeUserSessions(u.id);
  await audit(req, 'user.mfa_reset', 'user', u.id);
  flash(res, 'success', 'Double authentification réinitialisée.');
  res.redirect('/utilisateurs');
});

r.post('/utilisateurs/:id/lien', requirePerm('users'), async (req, res) => {
  const u = await loadOther(req);
  if (!u.active) throw new NotFoundError('Utilisateur');
  const purpose = u.password_hash ? 'reset' : 'invite';
  const link = await issueUserToken(u.id, purpose);
  const emailed = await sendMail(u.email, `${purpose === 'invite' ? 'Invitation' : 'Réinitialisation du mot de passe'} — ${settings().org_name}`,
    `Bonjour ${u.name},\n\nOuvrez ce lien pour choisir votre mot de passe (valable ${purpose === 'invite' ? '7 jours' : '1 heure'}) :\n${link}\n`);
  await audit(req, purpose === 'invite' ? 'user.reinvited' : 'user.reset_link', 'user', u.id, { emailed });
  res.send(await usersPage(req, res, linkCard(`${purpose === 'invite' ? 'Nouveau lien d’invitation' : 'Lien de réinitialisation'} pour ${u.name} (valable ${purpose === 'invite' ? '7 jours' : '1 heure'}).`, link, emailed)));
});

// ---------------------------------------------------------------------------
// Paramètres
// ---------------------------------------------------------------------------
r.get('/parametres', requirePerm('settings'), async (req, res) => {
  const s = settings();
  const docs = await get<{ n: number; size: number; words: number; outdated: number }>(
    "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS size, COALESCE(SUM(word_count), 0) AS words, COUNT(*) FILTER (WHERE status = 'ready' AND parser_version < ?) AS outdated FROM lectio.documents", PARSER_VERSION);
  res.send(appPage(req, res, 'Paramètres', html`
    ${pageHeader('Paramètres', { subtitle: 'Identité de l’espace et règles de sécurité.' })}
    <div class="grid-2-1">
      ${card('Identité et sécurité', html`<form method="post" action="/parametres" class="stack">${csrf(req)}
        ${field('Nom affiché', input('org_name', s.org_name, { required: true, maxlength: 80 }))}
        ${field('Sous-titre', input('org_subtitle', s.org_subtitle, { maxlength: 80 }))}
        ${field('Couleur principale', html`<input type="color" name="org_color" value="${s.org_color}">`)}
        ${checkbox('enforce_2fa', s.enforce_2fa === '1', 'Double authentification obligatoire pour tous les comptes', 'Recommandé. Les utilisateurs sans 2FA devront l’activer avant d’accéder aux documents.')}
        <fieldset class="form-section"><legend>Pastilles de catégories (liste des documents)</legend>
          ${checkbox('cat_show_all', s.cat_show_all !== '0', 'Afficher « Toutes »', 'Masquée : un nouveau clic sur la catégorie affichée revient à tous les documents.')}
          ${checkbox('cat_show_none', s.cat_show_none !== '0', 'Afficher « Sans catégorie »')}
          ${checkbox('cat_show_manage', s.cat_show_manage !== '0', 'Afficher « Gérer »', 'Masquée : la gestion reste accessible par le menu Catégories.')}
        </fieldset>
        <div><button class="btn btn-primary" type="submit">Enregistrer</button></div>
      </form>`)}
      ${card('Bibliothèque', html`<dl class="kv"><dt>Documents</dt><dd>${num(docs?.n ?? 0)}</dd><dt>Volume stocké</dt><dd>${num(Math.round((docs?.size ?? 0) / 1024 / 1024))} Mo</dd><dt>Mots indexés</dt><dd>${num(docs?.words ?? 0)}</dd><dt>À réanalyser</dt><dd>${num(docs?.outdated ?? 0)}</dd></dl>
        ${docs?.outdated ? html`<p class="muted small">Ces documents ont été lus par une version antérieure (sans gras ni italique, par exemple). Ils sont mis à jour automatiquement chaque nuit, ou tout de suite :</p>${postBtn(req, '/parametres/reanalyser', 'Réanalyser maintenant', { icon: 'refresh' })}` : ''}`)}
    </div>`));
});

r.post('/parametres', requirePerm('settings'), async (req, res) => {
  const f = new Form(req.body);
  const name = f.text('org_name', { required: true, max: 80 });
  if (!f.ok || !name) {
    flash(res, 'error', Object.values(f.errors)[0] ?? 'Nom invalide.');
    return void res.redirect('/parametres');
  }
  const values: Record<string, string> = {
    org_name: name,
    org_subtitle: f.text('org_subtitle', { max: 80 }) ?? '',
    org_color: f.color('org_color'),
    enforce_2fa: f.bool('enforce_2fa') ? '1' : '0',
    cat_show_all: f.bool('cat_show_all') ? '1' : '0',
    cat_show_none: f.bool('cat_show_none') ? '1' : '0',
    cat_show_manage: f.bool('cat_show_manage') ? '1' : '0',
  };
  const before = settings();
  for (const [k, v] of Object.entries(values)) if (before[k] !== v) await setSetting(k, v);
  await audit(req, 'settings.updated', 'settings', null, Object.fromEntries(Object.entries(values).filter(([k, v]) => before[k] !== v)));
  flash(res, 'success', 'Paramètres enregistrés.');
  res.redirect('/parametres');
});

r.post('/parametres/reanalyser', requirePerm('settings'), async (req, res) => {
  const { done, remaining } = await reanalyzeOutdated(req);
  await audit(req, 'documents.reanalyzed', 'document', null, { done, remaining });
  flash(res, 'success', remaining ? `${done} document(s) réanalysé(s). Il en reste ${remaining} : cliquez de nouveau.` : `${done} document(s) réanalysé(s). Tout est à jour.`);
  res.redirect('/parametres');
});

// ---------------------------------------------------------------------------
// Journal d'audit
// ---------------------------------------------------------------------------
r.get('/audit', requirePerm('audit'), async (req, res) => {
  const q = qs(req.query.q);
  const page = pageParam(req);
  const where = q ? 'WHERE action ILIKE ? OR user_label ILIKE ? OR ip ILIKE ? OR entity ILIKE ? OR details ILIKE ?' : "WHERE ? = ''";
  const params = q ? Array(5).fill(`%${q.replace(/[\\%_]/g, '\\$&')}%`) : [''];
  const total = await scalar(`SELECT COUNT(*) FROM lectio.audit_log ${where}`, ...params);
  const rows = await all<{ at: string; user_label: string; ip: string | null; action: string; entity: string | null; entity_id: number | null; details: string | null }>(
    `SELECT * FROM lectio.audit_log ${where} ORDER BY id DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const link = (entity: string | null, id: number | null) =>
    entity === 'document' && id ? html`<a href="/?doc=${id}">document #${id}</a>` : html`${entity ?? ''}${id ? ` #${id}` : ''}`;
  res.send(appPage(req, res, "Journal d'audit", html`
    ${pageHeader("Journal d'audit", { subtitle: 'Connexions, consultations, téléchargements, imports et suppressions. Le journal est en ajout seul : la base refuse toute modification.',
      actions: btn('Historique des données', '/audit/historique', { icon: 'refresh', tone: 'ghost' }) })}
    <form class="filters" method="get"><input type="search" name="q" value="${q}" placeholder="Action (ex. document.viewed), utilisateur, IP…" maxlength="100"><button class="btn btn-secondary">Filtrer</button></form>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Utilisateur</th><th>IP</th><th>Action</th><th>Objet</th><th>Détails</th></tr></thead><tbody>
      ${rows.map((a) => html`<tr><td class="nowrap muted">${fmtDateTime(a.at)}</td><td>${a.user_label}</td><td class="muted">${a.ip ?? ''}</td>
        <td><code class="${/failed|denied|locked|rejected|too_many|orphan/.test(a.action) ? 'neg' : ''}">${a.action}</code></td><td>${link(a.entity, a.entity_id)}</td><td class="muted small truncate">${a.details ?? ''}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucune entrée', ''), { flush: true })}`));
});

const HISTORY_TABLES = ['documents', 'categories', 'users', 'settings'];

r.get('/audit/historique', requirePerm('audit'), async (req, res) => {
  const table = HISTORY_TABLES.includes(qs(req.query.table)) ? qs(req.query.table) : '';
  const rowId = /^\d{1,12}$/.test(qs(req.query.id)) ? qs(req.query.id) : '';
  const page = pageParam(req);
  const where = "WHERE (? = '' OR table_name = ?) AND (? = '' OR row_id = ?)";
  const params = [table, table, rowId, rowId];
  const total = await scalar(`SELECT COUNT(*) FROM lectio.data_history ${where}`, ...params);
  const rows = await all<{ at: string; table_name: string; row_id: string | null; operation: string; app_user: string | null; old_data: Record<string, unknown> | null; new_data: Record<string, unknown> | null }>(
    `SELECT to_char(at at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS') AS at, table_name, row_id, operation, app_user, old_data, new_data FROM lectio.data_history ${where} ORDER BY id DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  const diff = (o: Record<string, unknown> | null, n: Record<string, unknown> | null) => {
    const keys = [...new Set([...Object.keys(o ?? {}), ...Object.keys(n ?? {})])].filter((k) => k !== 'updated_at' && JSON.stringify(o?.[k]) !== JSON.stringify(n?.[k]));
    const show = (v: unknown, k: string) => (v === null || v === undefined ? '∅' : /_enc$/.test(k) ? '•••• (chiffré)' : String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 80));
    return html`${keys.slice(0, 12).map((k) => html`<div class="small"><code>${k}</code> ${o ? html`<span class="neg">${show(o[k], k)}</span> → ` : ''}<span class="pos">${show(n?.[k], k)}</span></div>`)}${keys.length > 12 ? html`<div class="muted small">… ${keys.length - 12} autres champs</div>` : ''}`;
  };
  res.send(appPage(req, res, 'Historique des données', html`
    ${pageHeader('Historique des données', { crumbs: [["Journal d'audit", '/audit']], subtitle: 'Chaque création, modification et suppression est enregistrée automatiquement par la base de données, avec la valeur avant et après (hors texte intégral et secrets). Cet historique ne peut être ni modifié ni effacé.' })}
    <form class="filters" method="get">
      <select name="table" data-autosubmit><option value="">Toutes les tables</option>${HISTORY_TABLES.map((t) => html`<option value="${t}" ${t === table ? 'selected' : ''}>${t}</option>`)}</select>
      <input type="number" name="id" value="${rowId}" placeholder="Identifiant de la ligne" min="1">
      <button class="btn btn-secondary">Filtrer</button>
    </form>
    ${card('', rows.length ? html`<table class="table"><thead><tr><th>Date</th><th>Utilisateur</th><th>Table</th><th>Opération</th><th>Changements</th></tr></thead><tbody>
      ${rows.map((h) => html`<tr><td class="nowrap muted">${fmtDateTime(h.at)}</td><td class="small">${h.app_user ?? html`<span class="muted">système</span>`}</td>
        <td><a href="?table=${h.table_name}&id=${h.row_id ?? ''}">${h.table_name} #${h.row_id ?? ''}</a></td>
        <td>${badge({ INSERT: 'Création', UPDATE: 'Modification', DELETE: 'Suppression' }[h.operation] ?? h.operation, h.operation === 'DELETE' ? 'red' : h.operation === 'INSERT' ? 'green' : 'blue')}</td>
        <td>${diff(h.old_data, h.new_data)}</td></tr>`)}
    </tbody></table>${pagination(req, page, total, 50)}` : empty('Aucune modification', ''), { flush: true })}`));
});

export default r;
