import { test } from 'node:test';
import assert from 'node:assert/strict';

// Base isolée pour les tests (jamais connectée : ces tests n'utilisent pas la base)
process.env.DATA_DIR = `./data-test-${process.pid}`;
process.env.DATABASE_URL ??= 'postgres://test@localhost:5432/test';

const { html } = await import('../src/lib/html.ts');
const { profileMenu, spaceBanner } = await import('../src/views/spaces.ts');
type Spaces = Parameters<typeof spaceBanner>[1];

const req = { csrfToken: 'jeton-csrf' } as Parameters<typeof spaceBanner>[0];
const spaces: Spaces = [
  { key: 'perso', label: 'Mon espace', hint: 'Vue membre', href: '/espace', icon: 'user' },
  { key: 'gestion', label: 'Espace gestion', hint: 'Travail quotidien', href: '/changer-espace', post: { name: 'vers', value: 'gestion' }, icon: 'layers' },
  { key: 'admin', label: 'Administration', hint: 'Paramètres', href: '/parametres', icon: 'shield', count: 3 },
];
const menu = (current: 'perso' | 'gestion' | 'admin', list = spaces) => profileMenu(req, {
  name: '<Ana>', role: 'Administrateur', avatar: html`<span class="avatar">A</span>`, spaces: list, current,
  links: [{ label: 'Mon compte', href: '/compte', icon: 'lock' }], placement: 'up',
}).value;

test('sélecteur d’espace : chaque espace, l’espace courant marqué, le nom échappé', () => {
  const out = menu('perso');
  assert.match(out, /<a class="space-item current" href="\/espace" aria-current="page">/);
  assert.match(out, /<a class="space-item" href="\/parametres">/);
  assert.ok(out.includes('&lt;Ana&gt;') && !out.includes('<Ana>'));
  assert.ok(out.includes('<small>Mon espace</small>'), 'le résumé indique l’espace courant');
  assert.match(out, /<form method="post" action="\/deconnexion"><input type="hidden" name="_csrf" value="jeton-csrf">/);
});

test('sélecteur d’espace : changement par formulaire (POST + CSRF) et éléments en attente', () => {
  const out = menu('perso');
  assert.match(out, /<form method="post" action="\/changer-espace"><input type="hidden" name="_csrf" value="jeton-csrf"><input type="hidden" name="vers" value="gestion"><button type="submit" class="space-item">/);
  assert.match(out, /<b class="nav-count">3<\/b>/);
  assert.ok(out.includes('space-waiting'), 'pastille : un autre espace attend');
  assert.ok(!menu('admin').includes('space-waiting'), 'pas de pastille pour l’espace courant');
  assert.ok(!menu('perso', spaces.slice(0, 1)).includes('space-pop-title'), 'un seul espace : pas de choix');
});

test('bandeau : seulement hors de l’espace habituel, avec le retour en un clic', () => {
  assert.equal(spaceBanner(req, spaces, 'gestion', 'gestion').value, '');
  const b = spaceBanner(req, spaces, 'admin', 'perso').value;
  assert.ok(b.includes('<strong>Administration</strong>'));
  assert.match(b, /<a class="space-back" href="\/espace">/);
  assert.match(spaceBanner(req, spaces, 'perso', 'gestion').value, /action="\/changer-espace".*name="vers" value="gestion"/s);
  assert.equal(spaceBanner(req, spaces.slice(1), 'perso', 'gestion').value, '', 'espace inconnu : pas de bandeau');
});
