import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

// Configuration isolée : ces tests n'utilisent pas la base (jamais connectée)
process.env.DATA_DIR = `./data-test-${process.pid}`;
process.env.DATABASE_URL ??= 'postgres://test@localhost:5432/test';

const { escapeHtml, html, raw } = await import('../src/lib/html.ts');
const sec = await import('../src/lib/security.ts');
const { titleFromFilename, safeFilename, downloadFilename, contentDisposition, fmtSize, readingTime } = await import('../src/lib/format.ts');
const { idParam, Form } = await import('../src/lib/validate.ts');
const { looksLikeTitle } = await import('../src/routes/viewer.ts');

test('html échappe toutes les interpolations', () => {
  const evil = '<script>alert("x")</script>';
  assert.equal(html`<p>${evil}</p>`.value, '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;</p>');
  assert.equal(html`<a title="${"' onmouseover='x"}">`.value, '<a title="&#39; onmouseover=&#39;x">');
  assert.equal(html`${raw('<b>ok</b>')}`.value, '<b>ok</b>');
  assert.equal(escapeHtml('`'), '&#96;');
});

test('mots de passe : scrypt et politique', async () => {
  const h = await sec.hashPassword('Une phrase de passe solide 2026');
  assert.ok(h.startsWith('scrypt$'));
  assert.ok(await sec.verifyPassword('Une phrase de passe solide 2026', h));
  assert.ok(!(await sec.verifyPassword('mauvais', h)));
  assert.ok(!(await sec.verifyPassword('x', null)));
  assert.ok(sec.passwordPolicyError('court'));
  assert.ok(sec.passwordPolicyError('motdepasse123'));
  assert.ok(sec.passwordPolicyError('camille.martin2026', ['camille']));
  assert.equal(sec.passwordPolicyError('Correct-Horse-Battery-9'), null);
});

test('chiffrement AES-256-GCM authentifié', () => {
  const c = sec.encrypt('JBSWY3DPEHPK3PXP')!;
  assert.ok(c.startsWith('v1:'));
  assert.equal(sec.decrypt(c), 'JBSWY3DPEHPK3PXP');
  const tampered = c.slice(0, -2) + (c.endsWith('A') ? 'B' : 'A') + c.slice(-1);
  assert.throws(() => sec.decrypt(tampered));
});

test('TOTP RFC 6238 et anti-rejeu', () => {
  // Vecteur RFC 6238 (SHA-1) : secret "12345678901234567890", T = 59 s -> 94287082 (8 chiffres) -> 287082
  const secret = sec.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(sec.totpAt(secret, 1), '287082');
  const now = 1_700_000_000_000;
  const step = Math.floor(now / 30_000);
  const code = sec.totpAt(secret, step);
  assert.equal(sec.verifyTotp(secret, code, 0, now), step);
  assert.equal(sec.verifyTotp(secret, code, step, now), null);
  assert.equal(sec.verifyTotp(secret, '12345', 0, now), null);
  const hmacCheck = createHmac('sha1', Buffer.from('12345678901234567890')).update(Buffer.alloc(8)).digest();
  assert.equal(hmacCheck.length, 20);
});

test('noms de fichiers et formats', () => {
  assert.equal(titleFromFilename('Rapport 2026.pages'), 'Rapport 2026');
  assert.equal(titleFromFilename('Compte rendu.pages.zip'), 'Compte rendu');
  assert.equal(titleFromFilename('.pages'), 'Document sans titre');
  assert.equal(titleFromFilename('Re\u0301union.pages'), 'Réunion');
  assert.equal(safeFilename('../../etc/passwd'), '-..-etc-passwd');
  assert.equal(safeFilename('L’été "2026".pages'), 'L’été "2026".pages');
  // Accents décomposés (macOS) recomposés, ponctuation conservée
  assert.equal(safeFilename('Re\u0301union d’e\u0301quipe – « budget » & suivi, n° 3 (v2) !.pages'), 'Réunion d’équipe – « budget » & suivi, n° 3 (v2) !.pages');
  assert.equal(safeFilename('facture\u202Esegap.exe\u0000.pages'), 'facturesegap.exe.pages');
  const long = safeFilename(`${'é'.repeat(250)}.pages`);
  assert.equal(long.length, 200);
  assert.ok(long.endsWith('é.pages'));
  assert.equal(safeFilename('...'), 'document.pages');
  assert.equal(downloadFilename('Compte rendu 12/03', 'Compte rendu.pages'), 'Compte rendu 12-03.pages');
  assert.equal(downloadFilename('Été', 'ete.PAGES.zip'), 'Été.pages.zip');
  assert.equal(downloadFilename('Archive', 'archive.zip'), 'Archive.zip');
  assert.equal(
    contentDisposition('Été « 2026 » (v2)’s.pages'),
    `attachment; filename="Ete _ 2026 _ (v2)_s.pages"; filename*=UTF-8''%C3%89t%C3%A9%20%C2%AB%202026%20%C2%BB%20%28v2%29%E2%80%99s.pages`,
  );
  assert.equal(fmtSize(2_400_000), '2,3 Mo');
  assert.equal(readingTime(46), '1 min');
  assert.equal(readingTime(23_000), '1 h 40');
});

test('validation des identifiants et formulaires', () => {
  assert.equal(idParam('42'), 42);
  for (const bad of ['0', '-1', '1e3', '01', 'abc', '9999999999999999', undefined]) assert.equal(idParam(bad), null);
  const f = new Form({ title: '  Bonjour\u0000  ', role: 'admin' });
  assert.equal(f.text('title'), 'Bonjour');
  assert.equal(f.oneOf('role', ['lecteur'] as const), null);
  assert.ok(!f.ok);
});

test('titre détecté en tête de document', () => {
  assert.ok(looksLikeTitle('Rapport annuel'));
  assert.ok(!looksLikeTitle('Une phrase qui se termine par un point.'));
  assert.ok(!looksLikeTitle(''));
  assert.ok(!looksLikeTitle('x'.repeat(101)));
});

test('tri automatique : alphabétique, années les plus récentes d’abord', async () => {
  const { compareTitles } = await import('../src/lib/sort.ts');
  const titles = ['Rapport 2025', 'rapport 2026', 'Élection', 'Budget', 'AG 2024-03-12', 'AG 2024-11-05', 'Chapitre 10', 'Chapitre 2', 'Rapport annuel', 'AG 2025'];
  assert.deepEqual([...titles].sort(compareTitles), [
    'AG 2025', 'AG 2024-11-05', 'AG 2024-03-12', 'Budget', 'Chapitre 2', 'Chapitre 10', 'Élection', 'rapport 2026', 'Rapport 2025', 'Rapport annuel',
  ]);
});
