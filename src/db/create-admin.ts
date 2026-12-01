/**
 * Crée un compte administrateur et affiche un lien d'activation (valable 7 jours)
 * pour choisir le mot de passe. Aucun mot de passe ne transite en clair.
 *
 *   npm run create-admin -- vous@exemple.fr "Prénom Nom"
 */
import { get, run, sql } from './index.ts';
import { migrate } from './migrate.ts';
import { EMAIL_RE } from '../lib/validate.ts';
import { issueUserToken } from '../routes/auth.ts';

const [email, ...nameParts] = process.argv.slice(2);
const name = nameParts.join(' ').trim() || 'Administrateur';

if (!email || !EMAIL_RE.test(email)) {
  console.error('Usage : npm run create-admin -- adresse@email.fr "Prénom Nom"');
  process.exit(1);
}

await migrate(() => {});
const existing = await get<{ id: number }>('SELECT id FROM lectio.users WHERE email = ?', email.toLowerCase());
let id: number;
if (existing) {
  await run("UPDATE lectio.users SET role = 'admin', active = 1 WHERE id = ?", existing.id);
  id = existing.id;
  console.log(`Compte existant promu administrateur : ${email}`);
} else {
  id = (await run("INSERT INTO lectio.users (email, name, role) VALUES (?, ?, 'admin')", email.toLowerCase(), name)).id;
  console.log(`Administrateur créé : ${email}`);
}
console.log(`\nOuvrez ce lien pour choisir le mot de passe (valable 7 jours) :\n${await issueUserToken(id, 'invite')}\n`);
await sql.end();
process.exit(0);
