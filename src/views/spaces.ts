import type { Request } from 'express';
import { html, type SafeHtml } from '../lib/html.ts';
import { csrf, icon } from './ui.ts';

/**
 * Espaces d'une personne et sélecteur pour passer de l'un à l'autre.
 *
 * - Espace personnel : ce que voit un simple membre.
 * - Espace gestion : le travail quotidien de l'équipe.
 * - Administration : paramètres, utilisateurs, journaux.
 *
 * Le sélecteur se trouve dans le menu du profil et n'apparaît qu'aux comptes qui ont au moins deux espaces.
 * Hors de son espace habituel, un bandeau rappelle où l'on se trouve et ramène en un clic.
 */
export type SpaceKey = 'perso' | 'gestion' | 'admin';

export interface Space {
  key: SpaceKey;
  label: string;
  hint: string;
  href: string;
  icon: string;
  /** Éléments en attente dans cet espace (signalements, demandes…), rappelés dans le menu. */
  count?: number;
  /** Changement d'espace par formulaire (POST, avec jeton CSRF) au lieu d'un simple lien. */
  post?: { name: string; value: string };
}

export interface MenuLink {
  label: string;
  href: string;
  icon: string;
}

export interface ProfileMenu {
  name: string;
  role: string;
  avatar: SafeHtml;
  spaces: Space[];
  current: SpaceKey;
  links: MenuLink[];
  /** Ouverture vers le haut (bas de la barre latérale) ou vers le bas (en-tête). */
  placement: 'up' | 'down';
}

/** Lien (ou bouton de formulaire) qui ouvre un espace. */
function spaceAction(req: Request, s: Space, cls: string, content: SafeHtml, current = false): SafeHtml {
  const cur = current ? html` aria-current="page"` : '';
  if (s.post) {
    return html`<form method="post" action="${s.href}">${csrf(req)}<input type="hidden" name="${s.post.name}" value="${s.post.value}"><button type="submit" class="${cls}"${cur}>${content}</button></form>`;
  }
  return html`<a class="${cls}" href="${s.href}"${cur}>${content}</a>`;
}

/** Menu du profil : identité, changement d'espace, compte, déconnexion. */
export function profileMenu(req: Request, o: ProfileMenu): SafeHtml {
  const cur = o.spaces.find((s) => s.key === o.current);
  const waiting = o.spaces.some((s) => s.key !== o.current && s.count);
  return html`<details class="menu space-menu ${o.placement}">
  <summary class="me" title="Changer d'espace, mon compte">
    ${o.avatar}
    <span class="me-text"><strong>${o.name}</strong><small>${cur?.label ?? o.role}</small></span>
    ${waiting ? html`<i class="space-waiting" title="Éléments en attente dans un autre espace"></i>` : ''}
    <span class="space-caret" aria-hidden="true"></span>
  </summary>
  <div class="space-pop">
    <p class="space-pop-head"><strong>${o.name}</strong><small>${o.role}</small></p>
    ${o.spaces.length > 1 ? html`<p class="space-pop-title">Changer d'espace</p>
    ${o.spaces.map((s) => spaceAction(req, s, `space-item${s.key === o.current ? ' current' : ''}`,
      html`${icon(s.icon)}<span><strong>${s.label}</strong><small>${s.hint}</small></span>${s.count ? html`<b class="nav-count">${s.count > 99 ? '99+' : s.count}</b>` : ''}${s.key === o.current ? icon('check', 'icon space-check') : ''}`,
      s.key === o.current))}
    <hr>` : ''}
    ${o.links.map((l) => html`<a class="space-item" href="${l.href}">${icon(l.icon)}<span>${l.label}</span></a>`)}
    <form method="post" action="/deconnexion">${csrf(req)}<button type="submit" class="space-item">${icon('logout')}<span>Se déconnecter</span></button></form>
  </div>
</details>`;
}

/** Bandeau affiché hors de l'espace habituel (home) : rappelle où l'on se trouve et ramène en un clic. */
export function spaceBanner(req: Request, spaces: Space[], current: SpaceKey, home: SpaceKey): SafeHtml {
  if (current === home) return html``;
  const cur = spaces.find((s) => s.key === current);
  const back = spaces.find((s) => s.key === home);
  if (!cur || !back) return html``;
  return html`<div class="space-banner" role="status">${icon(cur.icon)}<span>Espace actuel : <strong>${cur.label}</strong></span>${spaceAction(req, back, 'space-back', html`${icon(back.icon)}Revenir à « ${back.label} »`)}</div>`;
}
