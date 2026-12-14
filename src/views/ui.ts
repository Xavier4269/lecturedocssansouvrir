import type { Request } from 'express';
import { html, raw, type SafeHtml } from '../lib/html.ts';
import { num } from '../lib/format.ts';

// ---------------------------------------------------------------------------
// Icônes (traits 24x24, identiques à Socius)
// ---------------------------------------------------------------------------
const ICONS: Record<string, string> = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3c2.1.7 3.5 2.8 3.5 5.7"/>',
  sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
  shield: '<path d="M12 3 4.5 6v5.5c0 4.5 3.2 8.2 7.5 9.5 4.3-1.3 7.5-5 7.5-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M4 20h16"/>',
  upload: '<path d="M12 16V5M7 10l5-5 5 5M4 20h16"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  alert: '<path d="M12 3 2 20h20z"/><path d="M12 10v4M12 17v.5"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16M20 20v-4h-4"/>',
  lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  unlock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.5-2"/>',
  inbox: '<path d="M3 13h5l1.5 3h5L16 13h5"/><path d="M5.5 5h13L21 13v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6z"/>',
  file: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/>',
  doc: '<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M8.5 12.5h7M8.5 16h7M8.5 9h2.5"/>',
  copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/>',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.8"/><path d="m21 16-5-5-8 9"/>',
  text: '<path d="M4 6h16M4 10h16M4 14h10M4 18h13"/>',
  mouse: '<rect x="6" y="3" width="12" height="18" rx="6"/><path d="M12 7v3"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  book: '<path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z"/><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20v-3"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
  back: '<path d="M19 12H5M11 18l-6-6 6-6"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
};

export const icon = (name: string, cls = 'icon'): SafeHtml =>
  raw(`<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ''}</svg>`);

// ---------------------------------------------------------------------------
// Briques de mise en page
// ---------------------------------------------------------------------------
export function pageHeader(title: string, opts: { subtitle?: unknown; actions?: unknown; crumbs?: [string, string][] } = {}): SafeHtml {
  return html`<div class="page-head">
    <div>
      ${opts.crumbs ? html`<nav class="crumbs">${opts.crumbs.map(([label, href]) => html`<a href="${href}">${label}</a><span>/</span>`)}</nav>` : ''}
      <h1>${title}</h1>
      ${opts.subtitle ? html`<p class="muted">${opts.subtitle}</p>` : ''}
    </div>
    ${opts.actions ? html`<div class="actions">${opts.actions}</div>` : ''}
  </div>`;
}

export function card(title: unknown, body: unknown, opts: { actions?: unknown; flush?: boolean; cls?: string } = {}): SafeHtml {
  return html`<section class="card ${opts.cls ?? ''}">
    ${title ? html`<header class="card-head"><h2>${title}</h2>${opts.actions ? html`<div class="actions">${opts.actions}</div>` : ''}</header>` : ''}
    <div class="${opts.flush ? 'card-flush' : 'card-body'}">${body}</div>
  </section>`;
}

export type Tone = 'green' | 'blue' | 'amber' | 'red' | 'gray' | 'violet';
export const badge = (text: string, tone: Tone = 'gray'): SafeHtml => html`<span class="badge badge-${tone}">${text}</span>`;

export function empty(title: string, text: string, action?: unknown): SafeHtml {
  return html`<div class="empty">${icon('inbox', 'empty-icon')}<h3>${title}</h3><p>${text}</p>${action ?? ''}</div>`;
}

export function btn(label: string, href: string, opts: { tone?: 'primary' | 'secondary' | 'ghost' | 'danger'; icon?: string } = {}): SafeHtml {
  return html`<a class="btn btn-${opts.tone ?? 'secondary'}" href="${href}">${opts.icon ? icon(opts.icon) : ''}${label}</a>`;
}

/** Bouton qui soumet un petit formulaire POST protégé par CSRF. */
export function postBtn(req: Request, action: string, label: string, opts: { tone?: 'primary' | 'secondary' | 'ghost' | 'danger'; icon?: string; confirm?: string; fields?: Record<string, string | number> } = {}): SafeHtml {
  return html`<form method="post" action="${action}" class="inline" ${opts.confirm ? html`data-confirm="${opts.confirm}"` : ''}>
    ${csrf(req)}
    ${Object.entries(opts.fields ?? {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}
    <button class="btn btn-${opts.tone ?? 'secondary'}" type="submit">${opts.icon ? icon(opts.icon) : ''}${label}</button>
  </form>`;
}

export const csrf = (req: Request): SafeHtml => html`<input type="hidden" name="_csrf" value="${req.csrfToken}">`;

// ---------------------------------------------------------------------------
// Champs de formulaire
// ---------------------------------------------------------------------------
type FieldOpts = { hint?: unknown; error?: string; required?: boolean; cls?: string };

export function field(label: string, control: unknown, opts: FieldOpts = {}): SafeHtml {
  return html`<label class="field ${opts.cls ?? ''} ${opts.error ? 'has-error' : ''}">
    <span class="field-label">${label}${opts.required ? html`<em aria-hidden="true">*</em>` : ''}</span>
    ${control}
    ${opts.error ? html`<span class="field-error">${opts.error}</span>` : opts.hint ? html`<span class="field-hint">${opts.hint}</span>` : ''}
  </label>`;
}

type InputAttrs = { type?: string; placeholder?: string; required?: boolean; autocomplete?: string; maxlength?: number; pattern?: string; inputmode?: string; autofocus?: boolean };

export function input(name: string, value: unknown, a: InputAttrs = {}): SafeHtml {
  return html`<input name="${name}" id="f-${name}" type="${a.type ?? 'text'}" value="${value ?? ''}"
    ${a.placeholder ? html`placeholder="${a.placeholder}"` : ''} ${a.required ? raw('required') : ''}
    ${a.autocomplete ? html`autocomplete="${a.autocomplete}"` : ''}
    ${html`maxlength="${a.maxlength ?? 200}"`} ${a.pattern ? html`pattern="${a.pattern}"` : ''}
    ${a.inputmode ? html`inputmode="${a.inputmode}"` : ''} ${a.autofocus ? raw('autofocus') : ''}>`;
}

export function select(name: string, options: [string | number, string][], selected: unknown, opts: { autosubmit?: boolean } = {}): SafeHtml {
  return html`<select name="${name}" id="f-${name}" ${opts.autosubmit ? raw('data-autosubmit') : ''}>
    ${options.map(([v, l]) => html`<option value="${v}" ${String(v) === String(selected ?? '') ? raw('selected') : ''}>${l}</option>`)}
  </select>`;
}

export const checkbox = (name: string, checked: unknown, label: unknown, hint?: unknown): SafeHtml =>
  html`<label class="check"><input type="checkbox" name="${name}" value="1" ${checked ? raw('checked') : ''}><span><span>${label}</span>${hint ? html`<small>${hint}</small>` : ''}</span></label>`;

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------
export function pagination(req: Request, page: number, total: number, perPage: number): SafeHtml {
  const pages = Math.max(1, Math.ceil(total / perPage));
  if (pages <= 1) return html`<div class="pager"><span class="muted">${num(total)} résultat${total > 1 ? 's' : ''}</span></div>`;
  const link = (p: number) => {
    const u = new URLSearchParams(req.query as Record<string, string>);
    u.set('page', String(p));
    return `?${u.toString()}`;
  };
  return html`<div class="pager">
    <span class="muted">${num(total)} résultats · page ${page} / ${pages}</span>
    <span class="pager-links">
      ${page > 1 ? html`<a class="btn btn-secondary btn-sm" href="${link(page - 1)}">Précédent</a>` : ''}
      ${page < pages ? html`<a class="btn btn-secondary btn-sm" href="${link(page + 1)}">Suivant</a>` : ''}
    </span>
  </div>`;
}

export const pageParam = (req: Request): number => Math.max(1, Math.min(10_000, Number(req.query.page) || 1));
