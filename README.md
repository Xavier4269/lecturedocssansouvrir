# Lectio — lire les documents Pages sans les ouvrir

Application web sécurisée pour consulter des documents Apple Pages (`.pages`) sans Pages ni Mac :
la liste des documents occupe le quart gauche de l'écran, et **le simple survol d'un document affiche son texte en grand sur les trois quarts restants**.
La molette, curseur posé sur le document, fait défiler son texte. Même charte graphique que Socius (gestion d'association), même pile technique : Supabase + Vercel + migrations automatiques.

## Utilisation

| Geste | Effet |
|---|---|
| Survoler un document de la liste | Son texte s'affiche en grand à droite (léger délai de 0,1 s pour traverser la liste sans clignotement) |
| Molette sur le document survolé | Fait défiler le texte affiché |
| Maj+molette | Fait défiler la liste ; bouton « Déverrouiller la liste » : la molette fait alors défiler la liste (« Verrouiller la liste » pour revenir) |
| Ordre de la liste | Automatique : alphabétique, et pour un même nom les années les plus récentes d’abord (« Rapport 2026 » avant « Rapport 2025 ») |
| ↑ / ↓ | Document précédent / suivant |
| Page préc. / Page suiv. / Espace / Début / Fin | Défiler le texte |
| `/` | Rechercher (titres et texte intégral, résultats surlignés) |
| Cadenas | Figer l'aperçu : le survol ne change plus de document |
| A− / A+ | Taille du texte (mémorisée) |
| Catégories (en haut de la liste) | Filtrer par catégorie ; « Gérer » pour créer, renommer ou supprimer (les documents d’une catégorie supprimée sont conservés) ; pastilles « Toutes », « Sans catégorie » et « Gérer » masquables dans Paramètres ; classer un document : menu « … » de l’aperçu ; un import fait depuis une catégorie y est classé |
| « Marquer comme lu » ou touche `L` | Statut lu / non lu, propre à chaque utilisateur (point bleu et compteur des non lus, tri « Non lus d’abord ») |
| Importer, ou glisser-déposer sur la liste | Ajout de fichiers `.pages` (plusieurs à la fois) |

La position de lecture de chaque document est conservée pendant la session. Sans JavaScript, un clic ouvre le même aperçu, rendu par le serveur.

**Sur téléphone** (écran de 900 px ou moins), la liste s’affiche en plein écran ; toucher un document l’ouvre en plein écran, et « ← Documents » ou le bouton retour du téléphone ramène à la liste, à l’endroit où elle était. Le menu « … » s’ouvre en bas de l’écran ; les pastilles de catégories défilent sur une ligne ; les commandes propres à la souris (verrouillage de la liste, cadenas) sont masquées sur les écrans tactiles.

## Formats pris en charge

- **Pages 5 à 14** (2013 →), fichier unique : archive ZIP contenant `Index/*.iwa` (compression Snappy, messages Protobuf). Le texte vient des stockages `TSWP.StorageArchive` : corps du document, zones de texte, notes de bas de page. Les en-têtes et pieds de page répétés, commentaires et textes de modèle sont ignorés.
- **Pages 5.0 – 5.2** au format paquet (dossier contenant `Index.zip`) : compressez le dossier en `.zip`, puis importez le `.zip`.
- **Pages '08 / '09** : `index.xml` ou `index.xml.gz`.
- Un `.zip` contenant l'un de ces formats (téléchargement iCloud, par exemple).

Les sauts de ligne, de paragraphe et de page sont conservés, ainsi que le **gras** et l’*italique* (styles de caractère et de paragraphe, avec leur héritage). Les documents importés avant cette version sont réanalysés automatiquement (tâche nocturne, au démarrage du serveur, ou Paramètres › Réanalyser maintenant). Les images, tableaux et formes ne font pas partie du texte (l'original reste téléchargeable). Un document protégé par mot de passe est signalé clairement (son contenu est chiffré). L'extraction est écrite sans dépendance externe ; elle est bornée (taille par entrée, budget total de décompression, vérification CRC-32) pour résister aux fichiers piégés.

## Déploiement : Vercel + Supabase

1. **Supabase** : créez un projet (région Europe, par exemple Francfort), **ou réutilisez celui de Socius** : toutes les tables de Lectio sont dans un schéma séparé `lectio`, sans aucune collision.
   Les tables sont créées automatiquement au premier déploiement. Pour les créer vous-même : Supabase › SQL Editor › New query, collez le contenu de [supabase/migrations/0001_init.sql](supabase/migrations/0001_init.sql), puis Run (script ré-exécutable sans risque). Il crée aussi le bucket privé `pages`.
2. **GitHub** : publiez ce dossier dans un dépôt privé.
3. **Vercel** : importez le dépôt, puis renseignez les variables d'environnement décrites dans [.env.example](.env.example) :
   - `DATABASE_URL` : chaîne « Transaction pooler » (port 6543) ;
   - `SUPABASE_URL` et `SUPABASE_SERVICE_ROLE_KEY` : stockage des fichiers (obligatoires sur Vercel) ;
   - `SECRET_KEY` et `CRON_SECRET` : à générer (commandes dans `.env.example`) ;
   - `MAX_UPLOAD_MB` (50 par défaut, limite du plan gratuit Supabase) ; SMTP : facultatif.
4. **Déployez.** Le build exécute `npm run migrate` (migrations automatiques), puis compile l'application.
5. **Créez le premier administrateur** depuis votre PC, avec la même `DATABASE_URL` dans `.env` :
   ```powershell
   npm run create-admin -- vous@exemple.fr "Prénom Nom"
   ```
   La commande affiche un lien d'activation pour choisir le mot de passe. La double authentification est obligatoire par défaut (Paramètres › Sécurité).

**Migrations automatiques.** Toute évolution du schéma s'ajoute dans un nouveau fichier `supabase/migrations/0002_….sql`, sans jamais modifier un fichier déjà appliqué. Les migrations sont appliquées dans l'ordre, une seule fois, chacune dans une transaction, et suivies dans `lectio.schema_migrations` (distincte de celle de Socius). Un verrou empêche deux déploiements simultanés de migrer en même temps.

**Téléversement direct.** Les fonctions Vercel limitent le corps d'une requête à 4,5 Mo : le navigateur envoie donc le fichier directement au bucket privé Supabase, avec une URL signée valable pour ce seul fichier, puis le serveur l'analyse. Le texte renvoyé au navigateur est limité à 1,4 million de caractères (environ 700 pages) ; au-delà, l'original reste téléchargeable.

**Tâche planifiée.** Vercel Cron appelle `/taches/quotidiennes` chaque matin : nettoyage des sessions et jetons, relance des analyses interrompues, retrait des envois abandonnés.

## Sécurité

- **Authentification** : mots de passe hachés avec scrypt (12 caractères minimum, refus des mots de passe courants ou contenant le nom), verrouillage après 5 échecs, limitation de débit partagée entre instances, double authentification TOTP (obligatoire par défaut), anti-rejeu des codes.
- **Sessions** : jeton aléatoire opaque dont seule l'empreinte est stockée ; cookie `HttpOnly`, `SameSite=Lax`, `Secure` et préfixe `__Host-` en HTTPS ; expiration après inactivité et au bout de 12 h ; liste et révocation des sessions.
- **Rôles** vérifiés côté serveur sur chaque route : administrateur, éditeur (import, renommage, suppression), lecture seule.
- **CSRF** : jeton par session (champ ou en-tête `X-CSRF-Token`) et contrôle de l'en-tête `Origin` sur chaque écriture.
- **XSS** : gabarits échappés par défaut ; le texte des documents n'est jamais interprété comme HTML (insertion par `textContent`) ; Content-Security-Policy stricte, aucun script en ligne ; seule origine externe autorisée : votre stockage Supabase.
- **En-têtes** : HSTS, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy, COOP/CORP ; aucune page authentifiée mise en cache (`no-store`).
- **Fichiers** : bucket privé (types et taille limités), noms de stockage aléatoires, téléchargement par URL signée de 60 s, contrôle du contenu (signature ZIP, structure Pages), détection des doublons par empreinte SHA-256.
- **Base** : schéma non exposé par l'API Supabase, RLS activée sans politique, droits retirés aux rôles `anon` et `authenticated`.
- **Traçabilité** : journal d'audit (connexions, consultations, téléchargements, imports, suppressions) et historique automatique des modifications par déclencheur Postgres (`data_history`), tous deux en ajout seul : la base refuse modification et suppression.
- **Secrets** de double authentification chiffrés (AES-256-GCM) avec la clé `SECRET_KEY`. Sauvegardez-la séparément.

## Développement local

Prérequis : **Node.js 24 ou plus récent**. Une base Postgres locale est fournie (PGlite, rien à installer).

```powershell
npm install
```

```powershell
npm run db:local  # terminal 1 : Postgres local sur le port 5433
```

Dans un second terminal, avec `.env` contenant `DATABASE_URL=postgres://postgres@127.0.0.1:5433/postgres` et `DATABASE_POOL_MAX=1` :

```powershell
npm run seed      # comptes et documents de démonstration (facultatif)
```

```powershell
npm start         # http://localhost:3000
```

Comptes de démonstration créés par `npm run seed` : `demo@lectio.test` (administrateur) et `lecteur@lectio.test` (lecture seule). Le mot de passe est défini dans [src/db/seed.ts](src/db/seed.ts) (`DEMO_PASSWORD`). Sans Supabase, les fichiers sont enregistrés dans `./data/files`.

```powershell
npm test          # 37 tests : lecteur .pages, sécurité, parcours complet sur une vraie base
```

```powershell
npm run typecheck
```

Architecture : Node.js (TypeScript exécuté nativement), Express 5 et PostgreSQL (Supabase) via `postgres`. Rendu côté serveur, sans framework front-end. Sur Vercel, l'application compilée (`dist/`) est servie par une seule fonction (`api/index.js`).

```
src/
  pages/             lecture des fichiers .pages : zip, snappy, protobuf, iwa, xml09, extract
  services/          import, analyse, suppression des documents
  routes/            visionneuse, documents, connexion, administration
  views/             mise en page et composants (charte Socius)
  lib/               sécurité, authentification, stockage, validation
  db/                accès base, migrations, création d'administrateur, démonstration
public/              CSS, JavaScript (app.js, viewer.js)
supabase/migrations/ schéma SQL (appliqué automatiquement)
scripts/             base locale, fabrique de documents .pages de test
test/                tests unitaires et de bout en bout
```
