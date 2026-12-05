#!/usr/bin/env node
/**
 * StoryGraph export → Markdown files with front matter, one per book.
 *
 *     node tools/storygraph.mjs <StoryGraphExport.csv> <out-dir> [--limit N] [--no-covers]
 *
 * Each book becomes <out-dir>/<folder>/<title-slug>-<isbn>.md: front matter (title, authors, isbn,
 * status, dates, rating, tags, cover, …) and the review, if any, as the body. Every book is
 * tagged `storygraph` and `book`, besides the tags it has on StoryGraph. The library reads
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
 * A book whose edition you change on StoryGraph comes with a new ISBN (or its first). Its old file
 * is used for it when no book in the export claims that file any more and it's the only one by
 * the same authors with the same title or, among several such (or when no title is alike, as for
 * a translation), the same date added, then reading dates. It's moved to the new name and
 * rewritten, so the item keeps its places on spaces and its tags. A book that fits more than one old file is written as a new book,
 * and the run lists it. The run also says how many files weren't in the export (listing them when
 * there are few); they're left as they are.
 *
 * Files edited by hand (a better cover, notes) are left as they are: the tool records a hash of
 * each file it writes (<out-dir>/.written.json) and doesn't rewrite a file that no longer matches
 * it, though it still moves it. Such a file doesn't get later changes from StoryGraph either; the
 * run lists it, and deleting it makes the next run write it afresh.
 *
 * Covers come from Open Library: the book's record (looked up once per ISBN, at most one a second,
 * cached in <out-dir>/.covers.json) names its cover ID, or failing that its work's record (the
 * book in all its editions) names some edition's, and the cover is linked by ID, which unlike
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
/** Open Library requests made this run, for the progress lines. */
let lookups = 0;

/** An Open Library record (`/isbn/…`, `/works/…`), null if there's none; throws on other failures. */
async function openLibrary(path) {
	await new Promise((r) => setTimeout(r, Math.max(0, lastLookup + 1000 - Date.now())));
	lastLookup = Date.now();
	lookups++;
	const res = await fetch(`https://openlibrary.org${path}.json`, {
		headers: { 'user-agent': 'library-spaces storygraph import' },
		signal: AbortSignal.timeout(20000)
	});
	if (res.ok) return res.json();
	if (res.status === 404) return null;
	throw new Error(`${res.status} ${res.statusText}`);
}

const firstCover = (record) => (record?.covers ?? []).find((c) => c > 0) ?? null;

/**
 * Open Library's cover ID for an ISBN, or null. The edition's own cover if it has one, otherwise
 * the first cover of its work (some edition of the same book), if that image is there. Cached:
 * a miss after both is 0. (Misses cached before works were tried are null, and are tried again.)
 */
async function coverId(isbn) {
	const cached = coverCache[isbn];
	if (typeof cached === 'number') return cached || null;
	let id = null;
	try {
		const edition = await openLibrary(`/isbn/${isbn}`);
		id = firstCover(edition);
		const work = edition?.works?.[0]?.key;
		if (!id && work) {
			const fromWork = firstCover(await openLibrary(work));
			if (fromWork) {
				const res = await fetch(`https://covers.openlibrary.org/b/id/${fromWork}-M.jpg?default=false`, {
					method: 'HEAD',
					headers: { 'user-agent': 'library-spaces storygraph import' },
					signal: AbortSignal.timeout(20000)
				});
				if (res.ok) id = fromWork;
				else if (res.status === 404) console.warn(`  no cover for ${isbn}: ${work}'s first cover (${fromWork}) isn't there`);
				else throw new Error(`cover ${fromWork}: ${res.status} ${res.statusText}`);
			}
		}
	} catch (e) {
		console.warn(`  cover lookup for ${isbn} failed (${e.message}); will try again next run`);
		return null; // not cached: a transient failure
	}
	coverCache[isbn] = id ?? 0;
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
	['tags', 'Tags', (s) => withOurTags(list(s))],
	['owned', 'Owned?', (s) => (s === 'Yes' ? 'yes' : '')]
];

/** Every book is tagged `storygraph` and `book` as well as with its own tags. */
const OUR_TAGS = ['storygraph', 'book'];
function withOurTags(tags) {
	const have = new Set(tags.map((t) => t.toLowerCase()));
	return [...tags, ...OUR_TAGS.filter((t) => !have.has(t))];
}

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
	return {
		key: isbn,
		folder: folderFor(row),
		name: `${slug(row.Title)}${isbn ? `-${isbn}` : ''}.md`,
		text: lines.join('\n'),
		// For matching an edition change (see the run).
		title: row.Title,
		authors: list(row.Authors),
		added: date(row['Date Added']),
		readings: readDates(row['Dates Read'] ?? '').join('|')
	};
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

// ---- Matching books to files ----

/** Authors compared ignoring order, case and accents. */
const authorKey = (authors) =>
	authors
		.map((a) => a.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim())
		.sort()
		.join('|');
/** A title compared without its subtitle, a leading article, case or accents. */
const titleKey = (title) =>
	title
		.split(':')[0]
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/^(the|an?)\s+/, '')
		.replace(/\s+/g, ' ')
		.trim();
const unquote = (s) => (s.startsWith('"') ? s.slice(1, -1).replace(/\\(.)/g, '$1') : s);

// Existing files anywhere below out-dir: by ISBN/UID, and by file name (books without one).
const files = [];
for (const rel of await readdir(outDir, { recursive: true })) {
	if (!rel.endsWith('.md') || rel.split('/').some((p) => p.startsWith('.'))) continue;
	const text = await readFile(join(outDir, rel), 'utf8');
	const field = (k) => text.match(new RegExp(`^${k}: (.*)$`, 'm'))?.[1].trim();
	const authors = [...(text.match(/^authors:\n((?: {2}- .*\n)*)/m)?.[1] ?? '').matchAll(/^ {2}- (.*)$/gm)].map((m) =>
		unquote(m[1].trim())
	);
	const key = field('isbn') ?? field('storygraph_uid');
	files.push({
		rel,
		name: basename(rel),
		text,
		key: key && unquote(key),
		title: unquote(field('title') ?? ''),
		authors,
		added: unquote(field('added') ?? ''),
		readings: [...(text.match(/^dates_read:\n((?: {2}- .*\n)*)/m)?.[1] ?? '').matchAll(/^ {2}- (.*)$/gm)]
			.map((m) => unquote(m[1].trim()))
			.join('|')
	});
}
const byKey = new Map(files.filter((f) => f.key).map((f) => [f.key, f]));
const byName = new Map(files.map((f) => [f.name, f]));

const rows = parseCsv(await readFile(csvPath, 'utf8')).slice(0, limit);
const books = [];
// Cover lookups are paced, so this can take a while: say how far along it is, every 20 books
// (but not more than every few seconds, so books with cached covers don't flood the output).
console.log(`Preparing ${rows.length} books${covers ? ' (looking up covers on Open Library as needed)' : ''}…`);
let lastReport = Date.now();
for (const row of rows) {
	books.push(await bookFile(row));
	const n = books.length;
	if ((n % 20 === 0 && Date.now() - lastReport > 5000) || n === rows.length) {
		lastReport = Date.now();
		console.log(`  ${n}/${rows.length} books${covers ? `, ${lookups} Open Library lookups` : ''}`);
	}
}

/** File names used in this run: StoryGraph can list a book twice (with no ISBN to tell them apart). */
const used = new Set();
const claim = (base) => {
	let name = base;
	for (let n = 2; used.has(name); n++) name = base.replace(/\.md$/, `-${n}.md`);
	used.add(name);
	return name;
};
/** Files a book in this export is written to. */
const claimed = new Set();

// First, books found as they are: by ISBN/UID (keeping the file's name, as the title may have
// changed), or, without one, by name.
for (const book of books) {
	const keyed = book.key ? byKey.get(book.key) : undefined;
	book.fileName = claim(keyed ? keyed.name : book.name);
	book.found = book.key ? keyed : byName.get(book.fileName);
	if (book.found) claimed.add(book.found);
}

// Then edition changes: a book with a new ISBN (or a first one) whose old file is no longer
// claimed. Among old files by the same authors, those with the same title, narrowed (if more than
// one) to those with the same date added, then the same reading dates. A translated edition's
// title can be entirely different, so with no title alike the dates decide. Only a single fit
// counts, and at least one of these has to agree.
const counts = { new: 0, edition: 0, moved: 0, updated: 0, unchanged: 0, edited: 0 };
const unsure = [];
for (const book of books) {
	if (book.found) continue;
	let fits = files.filter((f) => !claimed.has(f) && authorKey(f.authors) === authorKey(book.authors));
	let agreed = false;
	for (const alike of [
		(f) => titleKey(f.title) === titleKey(book.title),
		(f) => !!f.added && f.added === book.added,
		(f) => !!f.readings && f.readings === book.readings
	]) {
		const narrower = fits.filter(alike);
		if (narrower.length) (fits = narrower), (agreed = true);
		if (agreed && fits.length === 1) break;
	}
	if (!agreed) continue;
	if (fits.length > 1) {
		unsure.push(`${book.title}: could be ${fits.map((f) => f.rel).join(' or ')}`);
		continue;
	}
	const old = fits[0];
	if (!old) continue;
	claimed.add(old);
	if (written[old.name] !== sha(old.text)) {
		// Edited by hand: left as it is, and the new edition isn't written beside it.
		book.skip = true;
		counts.edited++;
		console.log(`edited  ${old.rel} (a new edition, ${book.name}, but left as it is)`);
		continue;
	}
	used.delete(book.fileName);
	book.fileName = claim(book.name);
	written[book.fileName] = written[old.name];
	if (book.fileName !== old.name) delete written[old.name];
	book.found = old;
	book.edition = true;
}

// ---- Moving and writing ----

const writes = [];
for (const book of books) {
	if (book.skip) continue;
	const name = book.fileName;
	const rel = `${book.folder}/${name}`;
	if (book.found && book.found.rel !== rel) {
		// Moved as it is: the library follows a moved file by its hash, which a rewrite would change.
		await mkdir(dirname(join(outDir, rel)), { recursive: true });
		await rename(join(outDir, book.found.rel), join(outDir, rel));
		counts[book.edition ? 'edition' : 'moved']++;
		if (book.edition) console.log(`edition ${book.found.rel} → ${rel}`);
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
if ((counts.moved || counts.edition) && writes.length) await new Promise((r) => setTimeout(r, 10000));
for (const w of writes) {
	await put(w.rel, w.text);
	written[w.name] = sha(w.text);
	if (w.isNew) counts.new++;
	else if (!books.some((b) => b.edition && b.fileName === w.name)) counts.updated++;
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
const gone = files.filter((f) => !claimed.has(f));
console.log(
	`${rows.length} books: ${counts.new} new, ${counts.edition} new editions, ${counts.moved} moved, ${counts.updated} updated, ${counts.unchanged} unchanged, ${counts.edited} edited by hand`
);
for (const u of unsure) console.log(`unsure  ${u} (written as a new book; delete whichever you don't want)`);
if (gone.length) {
	console.log(`${gone.length} book file${gone.length === 1 ? ' isn’t' : 's aren’t'} in this export (left as they are)${gone.length > 20 ? '.' : ':'}`);
	if (gone.length <= 20) for (const f of gone) console.log(`  ${f.rel}`);
}
