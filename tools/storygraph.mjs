#!/usr/bin/env node
/**
 * StoryGraph export → Markdown files with front matter, one per book.
 *
 *     node tools/storygraph.mjs <StoryGraphExport.csv> <out-dir> [--limit N] [--no-covers]
 *
 * Each book becomes <out-dir>/<title-slug>-<isbn>.md: front matter (title, authors, isbn,
 * status, dates, rating, tags, cover, …) and the review, if any, as the body. The library reads
 * `title` and `cover` (see README, "Front matter"); everything else is indexed and shown.
 *
 * Run it again after a new export: a book's file is found again by the ISBN (or StoryGraph's UID)
 * in its front matter, even if its title changed, and only rewritten if its content changed. Files
 * are never deleted, and edits made to them by hand are overwritten, so keep your own notes in
 * other files.
 *
 * Covers come from Open Library: the book's record (looked up once per ISBN, cached in
 * <out-dir>/.covers.json) names its cover ID, and the cover is linked by ID, which unlike lookups
 * by ISBN isn't rate-limited. `?default=false` makes a missing cover fail, so the card shows the
 * excerpt instead. --no-covers skips the lookups.
 *
 * No dependencies: Node 20+ (for fetch).
 */
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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

/** Open Library's cover ID for an ISBN, or null. Cached, including misses. */
async function coverId(isbn) {
	if (isbn in coverCache) return coverCache[isbn];
	let id = null;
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
	await new Promise((r) => setTimeout(r, 300)); // be gentle with Open Library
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
	return { key: isbn || `${row.Title} / ${row.Authors}`, name: `${slug(row.Title)}${isbn ? `-${isbn}` : ''}.md`, text: lines.join('\n') };
}

// ---- Run ----

await mkdir(outDir, { recursive: true });
coverCache = JSON.parse(await readFile(coverCachePath, 'utf8').catch(() => '{}'));

// Existing files by key (ISBN/UID, or title / authors), so a book is updated where it already is.
const existing = new Map();
for (const f of (await readdir(outDir)).filter((f) => f.endsWith('.md'))) {
	const text = await readFile(join(outDir, f), 'utf8');
	const m = text.match(/^(?:isbn|storygraph_uid): "?([^"\n]+)"?$/m);
	if (m) existing.set(m[1], f);
}

const rows = parseCsv(await readFile(csvPath, 'utf8')).slice(0, limit);
const counts = { new: 0, updated: 0, unchanged: 0 };
/** File names used in this run: StoryGraph can list a book twice (with no ISBN to tell them apart). */
const used = new Set();
for (const row of rows) {
	const book = await bookFile(row);
	let name = existing.get(book.key) ?? book.name;
	for (let n = 2; used.has(name); n++) name = book.name.replace(/\.md$/, `-${n}.md`);
	used.add(name);
	const path = join(outDir, name);
	const before = await readFile(path, 'utf8').catch(() => null);
	if (before === book.text) {
		counts.unchanged++;
		continue;
	}
	// Written whole, then renamed into place: the library never sees half a file. (The temporary
	// name is hidden, which the default index rules exclude.)
	const tmp = join(outDir, `.${name}.tmp`);
	await writeFile(tmp, book.text);
	await rename(tmp, path);
	counts[before === null ? 'new' : 'updated']++;
	console.log(`${before === null ? 'new    ' : 'updated'} ${name}`);
}
if (covers) await writeFile(coverCachePath, JSON.stringify(coverCache, null, '\t') + '\n');
console.log(`${rows.length} books: ${counts.new} new, ${counts.updated} updated, ${counts.unchanged} unchanged`);
