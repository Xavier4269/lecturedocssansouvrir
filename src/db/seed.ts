/**
 * Données de démonstration (développement local uniquement) :
 * un administrateur, un lecteur et quelques documents .pages synthétiques déjà analysés.
 *
 *   npm run seed
 */
import { randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { get, run, setSetting, sql } from './index.ts';
import { migrate } from './migrate.ts';
import { hashPassword } from '../lib/security.ts';
import { putFile } from '../lib/storage.ts';
import { analyzeDocument } from '../services/documents.ts';
import { modernPages, pagePng, pages09 } from '../../scripts/sample-pages.ts';

/** Mot de passe des comptes de démonstration (à ne jamais réutiliser en production). */
export const DEMO_PASSWORD = 'Lectio-Demo-2026!';

if (config.isProd) {
  console.error('Refusé : les données de démonstration ne doivent pas être chargées en production.');
  process.exit(1);
}

await migrate(() => {});

const users: [string, string, string][] = [
  ['demo@lectio.test', 'Camille Martin', 'admin'],
  ['lecteur@lectio.test', 'Léa Dubois', 'lecteur'],
];
const hash = await hashPassword(DEMO_PASSWORD);
let adminId = 0;
for (const [email, name, role] of users) {
  const u = await get<{ id: number }>('SELECT id FROM lectio.users WHERE email = ?', email);
  const id = u?.id ?? (await run('INSERT INTO lectio.users (email, name, role, password_hash, password_changed_at) VALUES (?, ?, ?, ?, lectio.now_text())', email, name, role, hash)).id;
  if (role === 'admin') adminId = id;
}
// Démonstration : 2FA facultative (à réactiver dans Paramètres pour un usage réel)
await setSetting('enforce_2fa', '0');

const para = (n: number, seed: string) =>
  Array.from({ length: n }, (_, i) =>
    `${seed} ${i + 1}. Ce paragraphe illustre l'affichage du texte : il est extrait directement du fichier, sans ouvrir Pages. ` +
    'La lecture est confortable, la police est ajustable et le défilement suit la molette lorsque le curseur survole le document dans la liste.',
  ).join('\u2029');

const samples: [string, Buffer][] = [
  ['Rapport d’activité 2026.pages', modernPages({
    body: `Rapport d’activité 2026\u2029Synthèse\u2029${para(8, 'Point')}\u000cAnnexes\u2029${para(6, 'Annexe')}`,
    footnotes: ['Chiffres arrêtés au 30 novembre 2026.'],
    preview: pagePng(420, 594, 3),
  })],
  ['Procès-verbal de l’assemblée générale.pages', modernPages({
    body: `Procès-verbal de l’assemblée générale\u2029Ordre du jour\u2029• Approbation des comptes\u2028• Budget\u2028• Élection du conseil\u2029${para(12, 'Délibération')}`,
    preview: pagePng(420, 594, 7),
  })],
  ['Affiche concert.pages', modernPages({ textboxes: ['Concert de printemps', 'Samedi 18 avril · 20 h', 'Entrée libre'], preview: pagePng(420, 594, 11, false) })],
  ['Lettre de bienvenue (Pages 09).pages', pages09(['Lettre de bienvenue', 'Chère adhérente, cher adhérent,', para(3, 'Information').replace(/\u2029/g, '\n\n'), 'Bien cordialement,\nLe secrétariat'])],
];

for (const [name, data] of samples) {
  if (await get('SELECT 1 FROM lectio.documents WHERE original_name = ?', name)) continue;
  const stored = randomUUID();
  await putFile(stored, data, 'application/vnd.apple.pages');
  const id = (await run(
    'INSERT INTO lectio.documents (title, original_name, stored_name, size, status, uploaded_by) VALUES (?, ?, ?, ?, ?, ?)',
    name.replace(/\.pages$/, ''), name, stored, data.length, 'pending', adminId,
  )).id;
  const result = await analyzeDocument(id, null);
  console.log(`  ${name} : ${result.status}`);
}

console.log('\nComptes de démonstration : demo@lectio.test (administrateur), lecteur@lectio.test (lecture seule).');
console.log('Mot de passe : voir DEMO_PASSWORD dans src/db/seed.ts.\n');
await sql.end();
process.exit(0);
