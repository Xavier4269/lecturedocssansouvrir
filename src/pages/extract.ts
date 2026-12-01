import { gunzipSync } from 'node:zlib';
import { Budget, PagesError } from './errors.ts';
import { iwaStorages, KIND, type StorageText } from './iwa.ts';
import { iwaUncompress } from './snappy.ts';
import { normalizeText, textStats, truncateText, type TextStats } from './text.ts';
import { extractXml } from './xml09.ts';
import { applyFormatting, resolver, type StyleProps } from './format.ts';
import { isZip, ZipReader } from './zip.ts';

/**
 * Extraction du contenu d'un document Apple Pages, sans Pages ni macOS.
 *
 * Variantes prises en charge :
 *   - Pages 5 → 14 (2013 →), fichier unique : archive ZIP contenant Index/*.iwa ;
 *   - Pages 5.0 – 5.2, paquet : dossier contenant Index.zip (à téléverser compressé en .zip) ;
 *   - Pages '08 / '09 : index.xml ou index.xml.gz ;
 *   - un .zip contenant l'un des formats ci-dessus (ex. téléchargement depuis iCloud).
 * Le résultat contient le texte (corps, zones de texte, notes) et l'aperçu de la première page
 * enregistré par Pages (preview.jpg ou QuickLook/Thumbnail.jpg), quand il existe.
 *
 * Incrémentez PARSER_VERSION à chaque amélioration de l'extraction : les documents analysés
 * avec une version antérieure sont signalés et peuvent être réanalysés.
 */
export const PARSER_VERSION = 2; // 2 : gras et italique

export interface PagesLimits {
  maxEntries: number;
  maxEntrySize: number;
  maxUncompressed: number;
  maxTextChars: number;
  maxPreviewBytes: number;
}

export const DEFAULT_LIMITS: PagesLimits = {
  maxEntries: 20_000,
  maxEntrySize: 256 * 1024 * 1024,
  maxUncompressed: 768 * 1024 * 1024,
  maxTextChars: 1_400_000, // réponse < 4,5 Mo (limite des fonctions Vercel), même en écriture non latine
  maxPreviewBytes: 4 * 1024 * 1024,
};

export interface PagesPreview {
  data: Buffer;
  mime: 'image/jpeg' | 'image/png';
}

export interface PagesContent {
  format: 'iwa' | 'xml';
  text: string;
  truncated: boolean;
  stats: TextStats;
  preview: PagesPreview | null;
  warnings: string[];
}

type RootKind = 'iwa' | 'indexzip' | 'xml';
interface Root {
  kind: RootKind;
  prefix: string;
}

const ROOT_PATTERNS: [RootKind, RegExp][] = [
  ['iwa', /^(.*?)Index\/Document\.iwa$/],
  ['indexzip', /^(.*?)Index\.zip$/],
  ['xml', /^(.*?)index\.xml(?:\.gz)?$/],
];

const ignored = (name: string) => name.startsWith('__MACOSX/') || /(^|\/)\._/.test(name);

/** Racine du document dans l'archive : '' ou « Dossier.pages/ » (profondeur limitée). */
function findRoot(names: string[]): Root | null {
  let best: Root | null = null;
  for (const name of names) {
    if (ignored(name)) continue;
    for (const [kind, re] of ROOT_PATTERNS) {
      const m = re.exec(name);
      if (!m) continue;
      const prefix = m[1];
      if (prefix && !prefix.endsWith('/')) continue;
      if (prefix.split('/').length > 4) continue;
      const rank = (r: Root) => r.prefix.length * 10 + ROOT_PATTERNS.findIndex(([k]) => k === r.kind);
      const candidate = { kind, prefix };
      if (!best || rank(candidate) < rank(best)) best = candidate;
    }
  }
  return best;
}

const PREVIEWS = ['preview.jpg', 'preview-web.jpg', 'QuickLook/Thumbnail.jpg', 'QuickLook/Thumbnail.png', 'preview-micro.jpg'];

function previewMime(data: Buffer): PagesPreview['mime'] | null {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length > 8 && data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  return null;
}

function readPreview(zip: ZipReader, prefix: string, limits: PagesLimits, budget: Budget, warnings: string[]): PagesPreview | null {
  for (const name of PREVIEWS) {
    const full = prefix + name;
    const entry = zip.entries.get(full);
    if (!entry) continue;
    if (entry.size > limits.maxPreviewBytes) {
      warnings.push(`Aperçu ${name} ignoré (trop volumineux).`);
      continue;
    }
    try {
      const data = zip.read(full, { onSize: (n) => budget.consume(n) });
      const mime = previewMime(data);
      if (mime) return { data: Buffer.from(data), mime };
      warnings.push(`Aperçu ${name} ignoré (image non reconnue).`);
    } catch (err) {
      if (err instanceof PagesError && err.code === 'too_large') throw err;
      warnings.push(`Aperçu ${name} illisible.`);
    }
  }
  return null;
}

/** Ordre de lecture des .iwa : Document.iwa d'abord, puis les autres par ordre alphabétique. */
function sortIwa(names: string[]): string[] {
  return names.sort((a, b) => {
    const da = /(^|\/)Document\.iwa$/.test(a) ? 0 : 1;
    const db = /(^|\/)Document\.iwa$/.test(b) ? 0 : 1;
    return da - db || (a < b ? -1 : a > b ? 1 : 0);
  });
}

function storagesFrom(zip: ZipReader, names: string[], budget: Budget, warnings: string[], heuristic: boolean, styles: Map<number, StyleProps>): (StorageText & { file: string })[] {
  const out: (StorageText & { file: string })[] = [];
  for (const name of sortIwa(names)) {
    const isMain = /(^|\/)Document\.iwa$/.test(name);
    try {
      const raw = zip.read(name, { onSize: (n) => budget.consume(n) });
      const data = iwaUncompress(raw, budget);
      for (const s of iwaStorages(data, { heuristic, styles })) out.push({ ...s, file: name });
    } catch (err) {
      if (err instanceof PagesError && (err.code === 'too_large' || err.code === 'encrypted' || isMain)) throw err;
      warnings.push(`Partie ${name.split('/').pop()} ignorée (illisible).`);
    }
  }
  return out;
}

/** Assemble le texte : corps, puis zones de texte, puis notes de bas de page. */
function assemble(storages: (StorageText & { file: string })[], styles: Map<number, StyleProps>): string {
  const resolve = resolver(styles);
  const clean = (s: StorageText) => normalizeText(applyFormatting(s.text, s.paraStyles, s.charStyles, resolve));
  const body = storages.filter((s) => s.kind === KIND.BODY).map(clean).filter(Boolean);
  const boxes = storages
    .filter((s) => s.kind === KIND.TEXTBOX && !/Stylesheet/i.test(s.file))
    .map(clean)
    .filter(Boolean);
  const notes = storages.filter((s) => s.kind === KIND.FOOTNOTE).map(clean).filter(Boolean);
  const parts: string[] = [];
  if (body.length) parts.push(body.join('\f'));
  if (boxes.length) parts.push(boxes.join('\n\n'));
  if (notes.length) parts.push(['Notes', ...notes.map((n, i) => `${i + 1}. ${n.replace(/\n/g, '\u2028')}`)].join('\n'));
  return parts.join('\f');
}

function extractIwa(zip: ZipReader, iwaNames: string[], budget: Budget, warnings: string[]): string {
  if (!iwaNames.length) throw new PagesError('not_pages', 'aucun fichier .iwa');
  const styles = new Map<number, StyleProps>();
  let storages = storagesFrom(zip, iwaNames, budget, warnings, false, styles);
  if (!storages.length) {
    // Registre iWork inattendu : reconnaissance du texte par la structure des messages
    storages = storagesFrom(zip, iwaNames, budget, warnings, true, styles);
    if (storages.length) warnings.push('Texte reconnu par analyse structurelle (version de Pages inhabituelle).');
  }
  return assemble(storages, styles);
}

function extractFromZip(zip: ZipReader, limits: PagesLimits, budget: Budget, depth: number): PagesContent {
  const names = [...zip.entries.keys()].filter((n) => !ignored(n));
  const warnings: string[] = [];

  if (names.some((n) => /(^|\/)\.iwpv2$|(^|\/)\.iwph$|(^|\/)\.iwpv$/.test(n))) {
    throw new PagesError('encrypted', 'document protégé par mot de passe');
  }
  const root = findRoot(names);
  if (!root) throw new PagesError('not_pages', 'structure Pages introuvable');
  const under = (n: string) => n.startsWith(root.prefix);

  let text: string;
  let format: PagesContent['format'];
  if (root.kind === 'iwa') {
    format = 'iwa';
    const iwa = names.filter((n) => under(n) && n.slice(root.prefix.length).startsWith('Index/') && n.endsWith('.iwa'));
    text = extractIwa(zip, iwa, budget, warnings);
  } else if (root.kind === 'indexzip') {
    if (depth > 1) throw new PagesError('unsupported', 'archives imbriquées trop profondément');
    format = 'iwa';
    const inner = new ZipReader(zip.read(`${root.prefix}Index.zip`, { onSize: (n) => budget.consume(n) }), limits);
    const iwa = [...inner.entries.keys()].filter((n) => !ignored(n) && n.endsWith('.iwa'));
    text = extractIwa(inner, iwa, budget, warnings);
  } else {
    format = 'xml';
    const name = zip.has(`${root.prefix}index.xml`) ? `${root.prefix}index.xml` : `${root.prefix}index.xml.gz`;
    let data = zip.read(name, { onSize: (n) => budget.consume(n) });
    if (name.endsWith('.gz')) {
      try {
        data = gunzipSync(data, { maxOutputLength: Math.min(limits.maxEntrySize, budget.remaining) || 1 });
      } catch (err) {
        if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw new PagesError('too_large', 'index.xml.gz');
        throw new PagesError('corrupt', `index.xml.gz : ${(err as Error).message}`);
      }
      budget.consume(data.length);
    }
    const xml = extractXml(data.toString('utf8'));
    text = [normalizeText(xml.body), ...xml.textboxes.map(normalizeText)].filter(Boolean).join('\f');
  }

  const preview = readPreview(zip, root.prefix, limits, budget, warnings);
  const cut = truncateText(text, limits.maxTextChars);
  if (cut.truncated) warnings.push(`Texte tronqué à ${limits.maxTextChars.toLocaleString('fr-FR')} caractères.`);
  if (!cut.text) warnings.push('Aucun texte trouvé dans ce document (il peut ne contenir que des images, des formes ou des tableaux).');
  return { format, text: cut.text, truncated: cut.truncated, stats: textStats(cut.text), preview, warnings };
}

/** Point d'entrée : contenu d'un fichier .pages (ou .zip contenant un document Pages). */
export function extractPages(file: Buffer, limits: PagesLimits = DEFAULT_LIMITS): PagesContent {
  if (!isZip(file)) throw new PagesError('not_zip', 'signature ZIP absente');
  const budget = new Budget(limits.maxUncompressed);
  try {
    return extractFromZip(new ZipReader(file, limits), limits, budget, 1);
  } catch (err) {
    if (err instanceof PagesError) throw err;
    // Toute autre exception (RangeError…) est traitée comme un fichier endommagé
    throw new PagesError('corrupt', (err as Error).message);
  }
}
