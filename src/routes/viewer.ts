import { Router, type Request } from 'express';
import { config, storageRemote } from '../config.ts';
import { all, get } from '../db/index.ts';
import { can, requirePerm } from '../lib/auth.ts';
import { fmtDate, fmtSize, num, readingTime } from '../lib/format.ts';
import { escapeHtml, html, join, raw, type SafeHtml } from '../lib/html.ts';
import { idParam, qs } from '../lib/validate.ts';
import { PARSER_VERSION } from '../pages/extract.ts';
import { segments, stripMarks } from '../pages/format.ts';
import { viewerShell } from '../views/layout.ts';
import { badge, csrf, empty, icon } from '../views/ui.ts';

/**
 * Visionneuse : liste des documents à gauche (1/4), aperçu en grand à droite (3/4).
 * Le survol d'un document l'affiche immédiatement (viewer.js) ; sans JavaScript,
 * un clic ouvre le même aperçu, rendu par le serveur.
 */
const r = Router();

const SORTS = {
  recent: { label: 'Plus récents', sql: 'd.created_at DESC, d.id DESC' },
  titre: { label: 'Titre (A → Z)', sql: 'lower(d.title) ASC, d.id ASC' },
  longueur: { label: 'Plus longs', sql: 'd.word_count DESC, d.id DESC' },
  nonlus: { label: 'Non lus d’abord', sql: 'is_read ASC, d.created_at DESC, d.id DESC' },
} as const;
type Sort = keyof typeof SORTS;

const LIST_LIMIT = 1000;
const INLINE_TEXT_MAX = 300_000;

interface ListRow {
  id: number;
  title: string;
  original_name: string;
  size: number;
  status: 'pending' | 'processing' | 'ready' | 'error';
  error_message: string | null;
  warnings: string | null;
  word_count: number;
  char_count: number;
  text_truncated: number;
  has_preview: boolean;
  source_format: string | null;
  parser_version: number;
  created_at: string;
  is_read: boolean;
  category_id: number | null;
  category_name: string | null;
  snippet?: string | null;
}

const COLS = `d.id, d.title, d.original_name, d.size, d.status, d.error_message, d.warnings, d.word_count, d.char_count,
  d.text_truncated, (d.preview_name IS NOT NULL) AS has_preview, d.source_format, d.parser_version, d.created_at,
  d.category_id, (SELECT c.name FROM lectio.categories c WHERE c.id = d.category_id) AS category_name,
  EXISTS (SELECT 1 FROM lectio.document_reads r WHERE r.document_id = d.id AND r.user_id = ?) AS is_read`;

/** Filtre de catégorie : toutes, une catégorie, ou « sans catégorie ». */
export type CatFilter = { key: string; sql: string; params: number[] };
export function catFilter(v: unknown): CatFilter {
  if (v === 'aucune') return { key: 'aucune', sql: ' AND d.category_id IS NULL', params: [] };
  const id = idParam(v);
  return id ? { key: String(id), sql: ' AND d.category_id = ?', params: [id] } : { key: '', sql: '', params: [] };
}

async function listDocuments(q: string, sort: Sort, userId: number, cat: CatFilter): Promise<ListRow[]> {
  if (!q) return all<ListRow>(`SELECT ${COLS} FROM lectio.documents d WHERE TRUE${cat.sql} ORDER BY ${SORTS[sort].sql} LIMIT ${LIST_LIMIT}`, userId, ...cat.params);
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  return all<ListRow>(
    `WITH q AS (SELECT websearch_to_tsquery('french', ?) AS query),
     hits AS (
       SELECT d.id, ts_rank(d.search_vector, q.query) AS rank
       FROM lectio.documents d, q
       WHERE (d.search_vector @@ q.query OR d.title ILIKE ? ESCAPE '\\' OR d.original_name ILIKE ? ESCAPE '\\')${cat.sql}
       ORDER BY rank DESC, d.created_at DESC
       LIMIT 200
     )
     SELECT ${COLS},
       CASE WHEN d.content_text IS NOT NULL AND d.search_vector @@ q.query
         THEN ts_headline('french', left(d.content_text, 60000), q.query, 'MaxWords=24, MinWords=10, MaxFragments=1, StartSel=[[[, StopSel=]]]')
       END AS snippet
     FROM hits h JOIN lectio.documents d ON d.id = h.id, q
     ORDER BY ${sort === 'recent' ? 'h.rank DESC, d.created_at DESC' : SORTS[sort].sql}`,
    q, like, like, ...cat.params, userId,
  );
}

const STATUS: Record<ListRow['status'], [string, 'amber' | 'blue' | 'red' | 'green']> = {
  pending: ['Envoi…', 'amber'],
  processing: ['Analyse…', 'blue'],
  ready: ['Prêt', 'green'],
  error: ['Erreur', 'red'],
};

function metaLine(d: ListRow): string {
  if (d.status !== 'ready') return `${fmtSize(d.size)} · importé le ${fmtDate(d.created_at)}`;
  return [
    `${num(d.word_count)} mot${d.word_count > 1 ? 's' : ''}`,
    d.word_count ? `lecture ≈ ${readingTime(d.word_count)}` : '',
    fmtSize(d.size),
    d.source_format === 'xml' ? "format Pages '09" : '',
    d.category_name ? `catégorie « ${d.category_name} »` : '',
    `importé le ${fmtDate(d.created_at)}`,
  ].filter(Boolean).join(' · ');
}

function snippetHtml(s: string): SafeHtml {
  return raw(escapeHtml(stripMarks(s).replace(/[\n\f\u2028\t]+/g, ' ')).replace(/\[\[\[/g, '<mark>').replace(/\]\]\]/g, '</mark>'));
}

function docItem(d: ListRow, active: boolean, link: (id: number) => string): SafeHtml {
  const [label, tone] = STATUS[d.status];
  return html`<li role="presentation"><a class="doc-item ${active ? 'active' : ''} ${d.is_read ? 'is-read' : 'unread'}" href="${link(d.id)}" role="option" aria-selected="${active ? 'true' : 'false'}"
      data-id="${d.id}" data-title="${d.title}" data-status="${d.status}" data-meta="${metaLine(d)}" data-preview="${d.has_preview ? '1' : '0'}"
      data-error="${d.error_message ?? ''}" data-warnings="${d.warnings ?? ''}" data-truncated="${d.text_truncated ? '1' : '0'}"
      data-read="${d.is_read ? '1' : '0'}" data-category="${d.category_id ?? ''}" data-outdated="${d.status === 'ready' && d.parser_version < PARSER_VERSION ? '1' : '0'}">
    <span class="doc-icon">${icon('doc')}<i class="unread-dot" title="Non lu"></i></span>
    <span class="doc-text">
      <strong>${d.title}</strong>
      <small>${d.category_name ? html`<span class="doc-cat">${d.category_name}</span> · ` : ''}${d.status === 'ready' ? `${num(d.word_count)} mots · ${fmtDate(d.created_at)}` : fmtDate(d.created_at)}</small>
      ${d.snippet ? html`<span class="doc-snippet">${snippetHtml(d.snippet)}</span>` : ''}
    </span>
    ${d.status !== 'ready' ? html`<span class="doc-status">${badge(label, tone)}</span>` : ''}
  </a></li>`;
}

function listItems(rows: ListRow[], selected: number | null, link: (id: number) => string, q: string): SafeHtml {
  if (!rows.length) {
    return html`<li class="doc-empty">${q ? html`Aucun document ne correspond à « ${q} ».` : 'Aucun document pour le moment.'}</li>`;
  }
  return join(rows.map((d) => docItem(d, d.id === selected, link)));
}

/** Premier paragraphe court, sans ponctuation finale : affiché comme titre (même règle que viewer.js). */
export const looksLikeTitle = (marked: string): boolean => {
  const p = stripMarks(marked);
  return p.length > 0 && p.length <= 100 && !/[.;:,]$/.test(p);
};

const LINE_SEP = String.fromCharCode(0x2028);

/** Paragraphe marqué -> HTML échappé, avec <strong> / <em> (même rendu que viewer.js). */
function inlineHtml(p: string): SafeHtml {
  return join(segments(p.split(LINE_SEP).join(String.fromCharCode(10))).map((s) => {
    let h = html`${s.text}`;
    if (s.italic) h = html`<em>${h}</em>`;
    if (s.bold) h = html`<strong>${h}</strong>`;
    return h;
  }));
}

/** Texte normalisé -> HTML échappé (même rendu que viewer.js). */
function renderText(text: string): SafeHtml {
  return join(text.split('\f').map((page, i) => html`${i ? raw('<hr class="page-break">') : ''}${page.split('\n').map((p, j) =>
    html`<p ${i === 0 && j === 0 && looksLikeTitle(p) ? raw('class="title"') : ''}>${inlineHtml(p)}</p>`)}`));
}

r.get('/', requirePerm('docs:read'), async (req: Request, res) => {
  const q = qs(req.query.q).slice(0, 100);
  const sort: Sort = Object.hasOwn(SORTS, qs(req.query.tri)) ? (qs(req.query.tri) as Sort) : 'recent';
  const view = req.query.vue === 'image' ? 'image' : 'text';
  const cat = catFilter(req.query.cat);
  const rows = await listDocuments(q, sort, req.user!.id, cat);
  const params = (extra: Record<string, string>) => {
    const u = new URLSearchParams();
    if (q) u.set('q', q);
    if (cat.key) u.set('cat', cat.key);
    if (sort !== 'recent') u.set('tri', sort);
    for (const [k, v] of Object.entries(extra)) u.set(k, v);
    return `/?${u.toString()}`;
  };
  const link = (id: number) => params({ doc: String(id) });

  const wanted = idParam(req.query.doc);
  let selected: ListRow | undefined = wanted ? rows.find((d) => d.id === wanted) : rows[0];
  if (wanted && !selected) selected = await get<ListRow>(`SELECT ${COLS} FROM lectio.documents d WHERE d.id = ?`, req.user!.id, wanted);

  // Recherche instantanée : seule la liste est renvoyée
  if (req.query.fragment === 'liste') {
    res.setHeader('X-Doc-Count', String(rows.length));
    return void res.send(listItems(rows, selected?.id ?? null, link, q).value);
  }

  const canWrite = can(req.user, 'docs:write');
  const total = rows.length;
  const categories = await all<{ id: number; name: string; n: number }>(
    'SELECT c.id, c.name, COUNT(d.id) AS n FROM lectio.categories c LEFT JOIN lectio.documents d ON d.category_id = c.id GROUP BY c.id, c.name ORDER BY lower(c.name)');
  const uncategorized = Number(await get<{ n: number }>('SELECT COUNT(*) AS n FROM lectio.documents WHERE category_id IS NULL').then((x) => x?.n ?? 0));
  const allCount = categories.reduce((s, c) => s + Number(c.n), 0) + uncategorized;
  const catLink = (key: string) => {
    const u = new URLSearchParams();
    if (q) u.set('q', q);
    if (sort !== 'recent') u.set('tri', sort);
    if (key) u.set('cat', key);
    return `/?${u.toString()}`;
  };
  const chip = (key: string, label: string, n: number) =>
    html`<a class="cat-chip ${cat.key === key ? 'on' : ''}" href="${catLink(key)}" data-cat-key="${key}" ${cat.key === key ? raw('aria-current="true"') : ''}>${label}<b>${num(n)}</b></a>`;
  const catBar = categories.length || canWrite ? html`<nav class="cat-bar" aria-label="Catégories">
      ${chip('', 'Toutes', allCount)}
      ${categories.map((c) => chip(String(c.id), c.name, Number(c.n)))}
      ${categories.length ? chip('aucune', 'Sans catégorie', uncategorized) : ''}
      ${canWrite ? html`<a class="cat-chip cat-manage" href="/categories" title="Créer, renommer ou supprimer des catégories">${icon('sliders')}<span>${categories.length ? 'Gérer' : 'Créer une catégorie'}</span></a>` : ''}
    </nav>` : html``;
  const list = html`
    <form class="doc-search" id="search-form" action="/" method="get" role="search">
      ${icon('search')}
      <input type="search" name="q" id="q" value="${q}" placeholder="Rechercher (titre, texte)…" title="Recherche dans les titres et dans le texte intégral des documents" maxlength="100" autocomplete="off" aria-label="Rechercher">
      <kbd class="kbd" aria-hidden="true">/</kbd>
      ${cat.key ? html`<input type="hidden" name="cat" value="${cat.key}">` : ''}
    </form>
    ${catBar}
    <div class="list-tools">
      <select name="tri" form="search-form" data-autosubmit aria-label="Trier les documents">
        ${(Object.keys(SORTS) as Sort[]).map((k) => html`<option value="${k}" ${k === sort ? raw('selected') : ''}>${SORTS[k].label}</option>`)}
      </select>
      <button class="icon-btn" type="button" id="wheel-toggle" hidden title="Molette sur la liste : faire défiler le texte de l'aperçu" aria-pressed="true">${icon('mouse')}</button>
      ${canWrite ? html`<label class="btn btn-primary btn-sm upload-btn" id="upload-btn" hidden>${icon('upload')}Importer
        <input type="file" id="file-input" multiple accept=".pages,.zip,application/vnd.apple.pages,application/zip" class="sr-only"></label>` : ''}
    </div>
    <div class="upload-queue" id="upload-queue" hidden aria-live="polite"></div>
    <span class="nav-title list-count" id="list-count">${num(total)}${total >= LIST_LIMIT ? '+' : ''} document${total > 1 ? 's' : ''}${q ? ` trouvé${total > 1 ? 's' : ''}` : ''} · <span id="unread-count">${num(rows.filter((d) => !d.is_read).length)}</span> non lu${rows.filter((d) => !d.is_read).length > 1 ? 's' : ''}</span>
    <div class="doc-list-wrap" id="doc-list-wrap">
      <ul class="doc-list" id="doc-list" role="listbox" aria-label="Documents">${listItems(rows, selected?.id ?? null, link, q)}</ul>
      ${canWrite ? html`<div class="drop-hint" aria-hidden="true">${icon('upload')}<span>Déposez vos fichiers .pages ici</span></div>` : ''}
    </div>
    <p class="list-hint" id="list-hint" hidden>Survolez un document pour l'afficher · molette : défiler le texte · Maj + molette : défiler la liste</p>`;

  let sheet: SafeHtml = html``;
  let notice: SafeHtml = html``;
  if (selected?.status === 'ready' && view === 'text') {
    if (selected.char_count <= INLINE_TEXT_MAX) {
      const t = await get<{ content_text: string | null }>('SELECT content_text FROM lectio.documents WHERE id = ?', selected.id);
      sheet = t?.content_text ? renderText(t.content_text) : html`<p class="sheet-empty">Ce document ne contient pas de texte (images, formes ou tableaux uniquement). Consultez l'onglet « Première page ».</p>`;
    } else {
      sheet = html`<p class="sheet-empty">Chargement du texte…</p>`;
    }
  } else if (selected && selected.status !== 'ready') {
    notice = selected.status === 'error'
      ? html`<div class="flash flash-error">${icon('alert')}<span>${selected.error_message ?? 'Analyse impossible.'}</span></div>`
      : html`<div class="flash flash-info">${icon('clock')}<span>Analyse en cours… Rechargez la page dans quelques secondes.</span></div>`;
  }

  const id = selected?.id ?? 0;
  const preview = selected
    ? html`<main class="preview" id="preview" data-doc="${id}" data-view="${view}">
    <header class="preview-head">
      <div class="preview-title">
        <h1 id="pv-title">${selected.title}</h1>
        <p class="preview-meta" id="pv-meta">${metaLine(selected)}</p>
      </div>
      <div class="preview-tools">
        <nav class="seg" aria-label="Mode d'affichage">
          <a href="${params({ doc: String(id) })}" data-view-btn="text" class="${view === 'text' ? 'on' : ''}">${icon('text')}Texte</a>
          <a href="${params({ doc: String(id), vue: 'image' })}" data-view-btn="image" class="${view === 'image' ? 'on' : ''}" id="pv-image-tab">${icon('image')}Première page</a>
        </nav>
        <div class="seg" id="font-tools" hidden>
          <button type="button" data-font="-1" title="Réduire le texte" aria-label="Réduire le texte">A−</button>
          <button type="button" data-font="1" title="Agrandir le texte" aria-label="Agrandir le texte">A+</button>
        </div>
        <form method="post" action="/documents/${id}/lu" id="read-form" class="inline">${csrf(req)}
          <input type="hidden" name="lu" value="${selected.is_read ? '0' : '1'}">
          <button class="btn btn-secondary btn-sm ${selected.is_read ? 'is-on' : ''}" type="submit" id="read-btn" aria-pressed="${selected.is_read ? 'true' : 'false'}"
            title="Statut de lecture (touche L)">${icon('check')}<span>${selected.is_read ? 'Lu' : 'Marquer comme lu'}</span></button>
        </form>
        <button class="icon-btn toggle-icon" type="button" id="lock-btn" hidden aria-pressed="false" title="Figer l'aperçu : le survol de la liste ne change plus de document">${icon('unlock', 'icon when-off')}${icon('lock', 'icon when-on')}</button>
        <a class="btn btn-secondary btn-sm" id="pv-download" href="/documents/${id}/telecharger" title="Télécharger le fichier original">${icon('download')}<span>Original</span></a>
        ${canWrite ? html`<details class="menu" id="pv-menu">
          <summary class="btn btn-ghost btn-sm" title="Autres actions">${icon('more')}</summary>
          <div class="menu-body stack">
            <form method="post" action="/documents/${id}/renommer" data-doc-action="renommer" class="stack">${csrf(req)}
              <label class="field"><span class="field-label">Titre</span><input name="title" id="pv-rename" value="${selected.title}" maxlength="200" required></label>
              <button class="btn btn-secondary btn-sm" type="submit">${icon('edit')}Renommer</button>
            </form>
            <form method="post" action="/documents/${id}/categorie" data-doc-action="categorie" class="stack">${csrf(req)}
              <label class="field"><span class="field-label">Catégorie</span>
                <select name="category_id" id="pv-category" data-autosubmit>
                  <option value="">Sans catégorie</option>
                  ${categories.map((c) => html`<option value="${c.id}" ${selected.category_id === c.id ? raw('selected') : ''}>${c.name}</option>`)}
                </select></label>
              <noscript><button class="btn btn-secondary btn-sm" type="submit">Classer</button></noscript>
              ${categories.length ? '' : html`<a class="small" href="/categories">Créer une catégorie…</a>`}
            </form>
            <form method="post" action="/documents/${id}/analyser" data-doc-action="analyser">${csrf(req)}
              <button class="btn btn-ghost btn-sm btn-block" type="submit">${icon('refresh')}Relancer l'analyse</button>
            </form>
            <form method="post" action="/documents/${id}/supprimer" data-doc-action="supprimer" data-confirm="Supprimer définitivement ce document ? Le fichier original sera effacé.">${csrf(req)}
              <button class="btn btn-danger btn-sm btn-block" type="submit">${icon('trash')}Supprimer</button>
            </form>
          </div>
        </details>` : ''}
      </div>
    </header>
    <div class="preview-notice" id="pv-notice">${notice}</div>
    <div class="preview-scroll" id="pv-scroll" tabindex="0" aria-label="Contenu du document">
      <article class="sheet" id="pv-sheet" data-rendered="${view === 'text' && selected.status === 'ready' && selected.char_count <= INLINE_TEXT_MAX ? id : ''}" ${view === 'image' || selected.status !== 'ready' ? raw('hidden') : ''}>${sheet}</article>
      <figure class="sheet-image" id="pv-image" ${view === 'image' ? '' : raw('hidden')}>
        ${view === 'image' ? (selected.has_preview
          ? html`<img id="pv-img" src="/documents/${id}/apercu" alt="Aperçu de la première page">`
          : html`<p class="sheet-empty">Aucun aperçu enregistré dans ce fichier.</p>`) : html`<img id="pv-img" alt="Aperçu de la première page" hidden>`}
      </figure>
    </div>
    <footer class="preview-foot">
      <span class="progress" aria-hidden="true"><i id="pv-bar"></i></span>
      <span id="pv-pos" class="nowrap">0 %</span>
      <span id="pv-hits" class="muted nowrap"></span>
      <span class="muted small preview-keys">↑ ↓ document précédent / suivant · Pg↑ Pg↓ défiler · L lu / non lu · / rechercher</span>
    </footer>
  </main>`
    : html`<main class="preview" id="preview" data-doc="0">
    <div class="preview-scroll">${empty(
      q ? 'Aucun résultat' : 'Aucun document',
      q ? 'Modifiez votre recherche pour retrouver un document.' : canWrite ? 'Importez vos fichiers .pages (bouton « Importer » ou glisser-déposer dans la liste) : leur texte s’affichera ici en grand, au simple survol.' : 'Aucun document n’a encore été importé.',
    )}</div>
  </main>`;

  res.send(viewerShell(req, res, selected ? selected.title : 'Documents', list, preview, {
    'can-write': canWrite ? '1' : '0',
    'max-upload': String(config.maxUploadBytes),
    'upload-direct': storageRemote() ? '1' : '0',
    csrf: req.csrfToken,
    cat: cat.key,
  }));
});

export default r;
