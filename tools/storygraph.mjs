#!/usr/bin/env node
/**
 * StoryGraph export → Markdown files with front matter, one per book.
 *
 *     node tools/storygraph.mjs <StoryGraphExport.csv> <out-dir> [--limit N] [--no-covers]
 *
 * Each book becomes <out-dir>/<folder>/<title-slug>-<isbn>.md: front matter (title, authors, isbn,
 * status, dates, rating, tags, cover, …) and the review, if any, as the body. The library reads
 * `title` and `cover` (see README, "Front matter"); everything else is indexed and shown.
 *
 * Folders are by status and month: read/<year>/<month> by the most recent reading (read/undated/…
 * by date added when there is none), did-not-finish and currently-reading by the latest reading
 * date too, to-read by date added.
 *
 * Run it again after a new export: a book's file is found again by the ISBN (or StoryGraph's UID)
 * in its front matter, even if its title changed, and only rewritten if its content changed. A book
 * whose folder changed is moved, before it is rewritten, so the library follows it (by its hash)
 * and keeps its places on spaces. Files are never deleted.
 *
 * Files edited by hand (a better cover, notes) are left as they are: the tool records a hash of
 * each file it writes (<out-dir>/.written.json) and doesn't rewrite a file that no longer matches
 * it, though it still moves it. Such a file doesn't get later changes from StoryGraph either; the
 * run lists it, and deleting it makes the next run write it afresh.
 *
 * Covers come from Open Library: the book's record (looked up once per ISBN, at most one a second,
 * cached in <out-dir>/.covers.json) names its cover ID, and the cover is linked by ID, which unlike
 * lookups by ISBN isn't rate-limited. `?default=false` makes a missing cover fail, so the card
 * shows the excerpt instead. --no-covers skips the lookups.
 *
 * No dependencies: Node 20+ (for fetch).
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

// ---- Arguments ----

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i < 0 ? null : args.splice(i, name.startsWith('--no-') ? 1 : 2).slice(1)[0] ?? true;
};
const limit = Number(flag('--limit') ?? Infinity);
const covers = !flag('--no-covers');
const [csvPath, outDir] = args;
if (!csvPath || !outDir) {
	console.error('Usage: node tools/storygraph.mjs <StoryGraphExport.csv> <out-dir> [--limit N] [--no-covers]');
	process.exit(2);
}

// ---- CSV (RFC 4180: quoted fields, doubled quotes, newlines inside quotes) ----

function parseCsv(text) {
	const rows = [];
	let row = [];
	let field = '';
	let quoted = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quoted) {
			if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
			else if (c === '"') quoted = false;
			else field += c;
		} else if (c === '"') quoted = true;
		else if (c === ',') row.push(field), (field = '');
		else if (c === '\n' || c === '\r') {
			if (c === '\r' && text[i + 1] === '\n') i++;
			row.push(field), rows.push(row), (row = []), (field = '');
		} else field += c;
	}
	if (field || row.length) row.push(field), rows.push(row);
	const [header, ...body] = rows.filter((r) => r.some((f) => f !== ''));
	return body.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

// ---- Values ----

const list = (s) => (s ? s.split(/,\s*/).map((v) => v.trim()).filter(Boolean) : []);
const date = (s) => s.replaceAll('/', '-');
/**
 * "2023/03/13-2023/03/20, 2024/01/02, 2024/08/29-" →
 * ["2023-03-13 to 2023-03-20", "2024-01-02", "from 2024-08-29"] (the last not finished)
 */
const readDates = (s) =>
	list(s).map((r) => {
		const [from, to] = r.split('-').map((d) => date(d.trim()));
		if (to === '') return `from ${from}`;
		return to && to !== from ? `${from} to ${to}` : from;
	});

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** StoryGraph reviews are HTML (mostly <br>s): as Markdown-ish plain text. */
const reviewText = (html) =>
	html
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
		.replace(/<\/?(b|strong)>/gi, '**')
		.replace(/<\/?(i|em)>/gi, '*')
		.replace(/<[^>]+>/g, '')
		.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) =>
			e[0] === '#' ? String.fromCodePoint(Number(e[1] === 'x' ? '0' + e.slice(1) : e.slice(1))) : (ENTITIES[e] ?? m)
		)
		.replace(/\n{3,}/g, '\n\n')
		.trim();

/** A YAML scalar, quoted when plain would be misread. */
function yaml(v) {
	const s = String(v);
	if (/^[\s"'[\]{}#&*!|>%@`-]|: |\s#|^$|\s$/.test(s) || /^(true|false|yes|no|null|~|[\d.+-]+)$/i.test(s) && typeof v !== 'number')
		return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
	return s;
}

const slug = (s) =>
	s
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 60)
		.replace(/-+$/, '') || 'book';

// ---- Covers ----

const coverCachePath = join(outDir, '.covers.json');
let coverCache = {};
/** When the last lookup started: lookups are at least a second apart, to be gentle with Open Library. */
let lastLookup = 0;

/** Open Library's cover ID for an ISBN, or null. Cached, including misses. */
async function coverId(isbn) {
	if (isbn in coverCache) return coverCache[isbn];
	let id = null;
	await new Promise((r) => setTimeout(r, lastLookup + 1000 - Date.now()));
	lastLookup = Date.now();
	try {
		const res = await fetch(`https://openlibrary.org/isbn/${isbn}.json`, {
			headers: { 'user-agent': 'library-spaces storygraph import' },
			signal: AbortSignal.timeout(20000)
		});
		if (res.ok) id = ((await res.json()).covers ?? []).find((c) => c > 0) ?? null;
		else if (res.status !== 404) throw new Error(`${res.status} ${res.statusText}`);
	} catch (e) {
		console.warn(`  cover lookup for ${isbn} failed (${e.message}); will try again next run`);
		return null; // not cached: a transient failure
	}
	coverCache[isbn] = id;
	return id;
}

// ---- One book ----

const FIELDS = [
	// [front matter key, CSV column, how]
	['format', 'Format'],
	['status', 'Read Status'],
	['added', 'Date Added', date],
	['last_read', 'Last Date Read', date],
	['dates_read', 'Dates Read', readDates],
	['read_count', 'Read Count', (s) => (s === '0' ? '' : s)],
	['rating', 'Star Rating'],
	['moods', 'Moods', list],
	['pace', 'Pace'],
	['character_or_plot', 'Character- or Plot-Driven?'],
	['character_development', 'Strong Character Development?'],
	['loveable_characters', 'Loveable Characters?'],
	['diverse_characters', 'Diverse Characters?'],
	['flawed_characters', 'Flawed Characters?'],
	['content_warnings', 'Content Warnings', list],
	['tags', 'Tags', list],
	['owned', 'Owned?', (s) => (s === 'Yes' ? 'yes' : '')]
];

const ymd = (s) => (s ?? '').match(/\d{4}\/\d{2}\/\d{2}/g) ?? [];
const month = (d) => `${d.slice(0, 4)}/${d.slice(5, 7)}`;

/** The book's folder: its status, then the year and month that matter for it (see the top). */
function folderFor(row) {
	const status = row['Read Status'] || 'no-status';
	const latest = [...ymd(row['Last Date Read']), ...ymd(row['Dates Read'])].sort().at(-1);
	const added = ymd(row['Date Added'])[0];
	if (status === 'to-read') return added ? `to-read/${month(added)}` : 'to-read/undated';
	if (latest) return `${status}/${month(latest)}`;
	return added ? `${status}/undated/${month(added)}` : status;
}

async function bookFile(row) {
	const isbn = row['ISBN/UID'];
	const isIsbn = /^(97[89])?\d{9}[\dX]$/i.test(isbn);
	const fm = [['title', row.Title], ['authors', list(row.Authors)]];
	if (row.Contributors) fm.push(['contributors', list(row.Contributors)]);
	if (isbn) fm.push([isIsbn ? 'isbn' : 'storygraph_uid', isbn]);
	for (const [key, col, how] of FIELDS) {
		const v = how ? how(row[col] ?? '') : (row[col] ?? '');
		if (Array.isArray(v) ? v.length : v) fm.push([key, v]);
	}
	if (isIsbn) {
		// StoryGraph has no stable book URLs in its export; a search by ISBN finds the book.
		fm.push(['storygraph', `https://app.thestorygraph.com/browse?search_term=${isbn}`]);
		fm.push(['openlibrary', `https://openlibrary.org/isbn/${isbn}`]);
		const id = covers ? await coverId(isbn) : null;
		if (id) fm.push(['cover', `https://covers.openlibrary.org/b/id/${id}-M.jpg?default=false`]);
	}
	fm.push(['source', 'StoryGraph export']);

	const lines = ['---'];
	for (const [k, v] of fm) {
		if (Array.isArray(v)) lines.push(`${k}:`, ...v.map((x) => `  - ${yaml(x)}`));
		else lines.push(`${k}: ${yaml(v)}`);
	}
	lines.push('---', '');
	const review = reviewText(row.Review ?? '');
	if (review) lines.push('## Review', '', review, '');
	if (row['Content Warning Description']) lines.push('## Content warnings', '', reviewText(row['Content Warning Description']), '');
	return { key: isbn, folder: folderFor(row), name: `${slug(row.Title)}${isbn ? `-${isbn}` : ''}.md`, text: lines.join('\n') };
}

// ---- Run ----

await mkdir(outDir, { recursive: true });
coverCache = JSON.parse(await readFile(coverCachePath, 'utf8').catch(() => '{}'));

/** Hashes of the files as the tool last wrote them, by file name (which a move keeps). */
const writtenPath = join(outDir, '.written.json');
const written = JSON.parse(await readFile(writtenPath, 'utf8').catch(() => '{}'));
const sha = (text) => createHash('sha256').update(text).digest('hex');

/** Atomically: written whole, then renamed into place, so the library never sees half a file. */
async function put(rel, text) {
	const path = join(outDir, rel);
	await mkdir(dirname(path), { recursive: true });
	// The temporary name is hidden, which the default index rules exclude.
	const tmp = join(dirname(path), `.${basename(path)}.tmp`);
	await writeFile(tmp, text);
	await rename(tmp, path);
}

// Existing files anywhere below out-dir, by ISBN/UID and by file name (books without one), so a
// book is updated, or moved, where it already is.
const byKey = new Map();
const byName = new Map();
for (const rel of await readdir(outDir, { recursive: true })) {
	if (!rel.endsWith('.md') || rel.split('/').some((p) => p.startsWith('.'))) continue;
	const text = await readFile(join(outDir, rel), 'utf8');
	const m = text.match(/^(?:isbn|storygraph_uid): "?([^"\n]+)"?$/m);
	if (m) byKey.set(m[1], rel);
	byName.set(basename(rel), rel);
}

const rows = parseCsv(await readFile(csvPath, 'utf8')).slice(0, limit);
const counts = { new: 0, moved: 0, updated: 0, unchanged: 0, edited: 0 };
/** File names used in this run: StoryGraph can list a book twice (with no ISBN to tell them apart). */
const used = new Set();
const writes = [];
for (const row of rows) {
	const book = await bookFile(row);
	// A book with an ISBN/UID keeps its file's name (its title may have changed); one without is
	// known only by its name, numbered when the export lists it twice.
	const keyed = book.key ? byKey.get(book.key) : undefined;
	let name = keyed ? basename(keyed) : book.name;
	for (let n = 2; used.has(name); n++) name = book.name.replace(/\.md$/, `-${n}.md`);
	used.add(name);
	const found = book.key ? keyed : byName.get(name);
	const rel = `${book.folder}/${name}`;
	if (found && found !== rel) {
		// Moved as it is: the library follows a moved file by its hash, which a rewrite would change.
		await mkdir(dirname(join(outDir, rel)), { recursive: true });
		await rename(join(outDir, found), join(outDir, rel));
		counts.moved++;
	}
	const before = await readFile(join(outDir, rel), 'utf8').catch(() => null);
	if (before === book.text) {
		written[name] = sha(book.text);
		counts.unchanged++;
	} else if (before !== null && written[name] !== sha(before)) {
		// Not as the tool left it (or written before the tool kept hashes): edited by hand.
		counts.edited++;
		console.log(`edited  ${rel} (left as it is)`);
	} else writes.push({ rel, name, text: book.text, isNew: before === null });
}
// Give the library a moment to follow the moves before their files change.
if (counts.moved && writes.length) await new Promise((r) => setTimeout(r, 10000));
for (const w of writes) {
	await put(w.rel, w.text);
	written[w.name] = sha(w.text);
	counts[w.isNew ? 'new' : 'updated']++;
	console.log(`${w.isNew ? 'new    ' : 'updated'} ${w.rel}`);
}

// Folders the moves emptied (they were the tool's own).
async function pruneEmpty(dir) {
	for (const e of await readdir(dir, { withFileTypes: true }))
		if (e.isDirectory() && !e.name.startsWith('.')) await pruneEmpty(join(dir, e.name));
	if (dir !== outDir && !(await readdir(dir)).length) await rmdir(dir);
}
await pruneEmpty(outDir);

await writeFile(writtenPath, JSON.stringify(written, null, '\t') + '\n');
if (covers) await writeFile(coverCachePath, JSON.stringify(coverCache, null, '\t') + '\n');
console.log(
	`${rows.length} books: ${counts.new} new, ${counts.moved} moved, ${counts.updated} updated, ${counts.unchanged} unchanged, ${counts.edited} edited by hand`
);
