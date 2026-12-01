/**
 * Base Postgres locale pour le développement, sans rien installer (PGlite = Postgres en WebAssembly).
 *   npm run db:local
 * puis dans .env : DATABASE_URL=postgres://postgres@127.0.0.1:5433/postgres et DATABASE_POOL_MAX=1
 * En production, utilisez la base Supabase.
 */
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { mkdirSync } from 'node:fs';

const dir = process.argv[2] || './data/pglite';
mkdirSync(dir, { recursive: true });
const db = await PGlite.create(dir);
const port = Number(process.env.PGLITE_PORT || 5433);
// Plusieurs connexions : une connexion d'un processus arrêté brutalement ne bloque pas le redémarrage.
// (Développement uniquement : les requêtes sont exécutées l'une après l'autre par PGlite.)
const server = new PGLiteSocketServer({ db, port, host: '127.0.0.1', maxConnections: 4 });
await server.start();
console.log(`Postgres local (PGlite) prêt : postgres://postgres@127.0.0.1:${port}/postgres  (données : ${dir})`);
process.on('SIGINT', async () => {
  await server.stop();
  await db.close();
  process.exit(0);
});
