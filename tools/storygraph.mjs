#!/usr/bin/env node
/**
 * StoryGraph export → Markdown files with front matter, one per book.
 *
 *     node tools/storygraph.mjs <out-dir> <StoryGraphExport.csv> [--limit N] [--no-covers] [--no-details]
 *     npm run tool:storygraph <StoryGraphExport.csv>   (into data/managed/books/storygraph)
 *
 * Each book becomes <out-dir>/<folder>/<title-slug>-<isbn>.md: front matter (title, authors, isbn,
 * status, dates, rating, tags, cover, subjects, …), then a body with the review, if any, and the
 * book's descriptions. Every book is
 * tagged `storygraph` and `book`, besides the tags it has on StoryGraph. The library reads
 * `title` and `cover` (see docs/FILE-FORMATS.md, "Front matter"); everything else is indexed and shown.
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
 * book in all its editions) names some edition's; failing both, or with no ISBN, a search by
 * title and author finds one. The cover is linked by ID, which unlike lookups by ISBN isn't
 * rate-limited. `?default=false` makes a missing cover fail, so the card shows the excerpt
 * instead. Failing all that, with GOOGLE_BOOKS_KEY set (in the environment or the repository's
 * .env), Google Books has a last try, by ISBN and then title and author. --no-covers makes no new
 * lookups but still uses what earlier runs found (cached), so files keep their covers. Covers chosen by hand go in <out-dir>/.covers-manual.json (see manualCover).
 *
 * Descriptions and subjects (see "Descriptions and subjects" below) come from Open Library's
 * record of the book's work, and a second description from Google Books (with GOOGLE_BOOKS_KEY),
 * so the library has something to index about what each book is; cached in <out-dir>/.details.json.
 * Subjects go in the front matter; descriptions in the body, which keeps their paragraphs and lists.
 * --no-details makes no new lookups, using only what earlier runs found, as --no-covers does.
 *
 * No dependencies: Node 20+ (for fetch).
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rmdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- Arguments ----

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i < 0 ? null : args.splice(i, name.startsWith('--no-') ? 1 : 2).slice(1)[0] ?? true;
};
const limit = Number(flag('--limit') ?? Infinity);
const covers = !flag('--no-covers');
const details = !flag('--no-details');
const [outDir, csvArg] = args;
// The export, relative to where the command was typed: `npm run` runs scripts from the repository's
// folder (INIT_CWD is where you were). The output folder is the script's own, so stays as it is.
const csvPath = csvArg && resolve(process.env.INIT_CWD || process.cwd(), csvArg);
// GOOGLE_BOOKS_KEY can be in the repository's .env (gitignored) rather than the environment.
try {
	process.loadEnvFile(join(dirname(fileURLToPath(import.meta.url)), '..', '.env'));
} catch {
	// No .env: the environment alone.
}
const googleKey = process.env.GOOGLE_BOOKS_KEY;
if (!csvPath || !outDir) {
	console.error('Usage: node tools/storygraph.mjs <out-dir> <StoryGraphExport.csv> [--limit N] [--no-covers] [--no-details]');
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
async function openLibrary(path, query) {
	await new Promise((r) => setTimeout(r, Math.max(0, lastLookup + 1000 - Date.now())));
	lastLookup = Date.now();
	lookups++;
	const res = await fetch(`https://openlibrary.org${path}.json${query ? `?${query}` : ''}`, {
		headers: { 'user-agent': 'library-spaces storygraph import' },
		signal: AbortSignal.timeout(20000)
	});
	if (res.ok) return res.json();
	if (res.status === 404) return null;
	throw new Error(`${res.status} ${res.statusText}`);
}

/** Whether Open Library has the image for a cover ID (covers.openlibrary.org isn't rate-limited). */
async function coverThere(id) {
	const res = await fetch(`https://covers.openlibrary.org/b/id/${id}-M.jpg?default=false`, {
		method: 'HEAD',
		headers: { 'user-agent': 'library-spaces storygraph import' },
		signal: AbortSignal.timeout(20000)
	});
	if (res.ok) return true;
	if (res.status === 404) return false;
	throw new Error(`cover ${id}: ${res.status} ${res.statusText}`);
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
	if (!covers) return null; // --no-covers: only what earlier runs found
	let id = null;
	try {
		const edition = await openLibrary(`/isbn/${isbn}`);
		id = firstCover(edition);
		const work = edition?.works?.[0]?.key;
		if (!id && work) {
			const fromWork = firstCover(await openLibrary(work));
			if (fromWork) {
				if (await coverThere(fromWork)) id = fromWork;
				else console.warn(`  no cover for ${isbn}: ${work}'s first cover (${fromWork}) isn't there`);
			}
		}
	} catch (e) {
		console.warn(`  cover lookup for ${isbn} failed (${e.message}); will try again next run`);
		return null; // not cached: a transient failure
	}
	coverCache[isbn] = id ?? 0;
	return id;
}

/**
 * Text compared loosely: no accents (ø and the like too, which have none to drop), case,
 * punctuation or leading article. `title` also drops a subtitle.
 */
function loose(text, title = false) {
	let t = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
	t = t.replace(/[øœæßłđ]/g, (c) => ({ ø: 'o', œ: 'oe', æ: 'ae', ß: 'ss', ł: 'l', đ: 'd' })[c]);
	if (title) t = t.split(':')[0].replace(/^\s*(the|an?)\s+/, '');
	return t.replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * A cover found by searching Open Library for the title and first author, for a book with no
 * ISBN or none with a cover. Only a result with the same title (loosely, or as one part of its
 * title) and one of the book's authors (by surname) counts: the search also returns other books
 * by the author, and other authors' books with the title. Cached like ISBN lookups, under
 * "search:<title>|<author>".
 */
async function searchCover(title, authors, author = authors[0]) {
	if (!title || !author) return null;
	const key = `search:${loose(title, true)}|${loose(author)}`;
	const cached = coverCache[key];
	if (typeof cached === 'number') return cached || null;
	if (!covers) return null;
	const want = loose(title, true);
	const surnames = authors.map((a) => loose(a).split(' ').at(-1)).filter(Boolean);
	let id = null;
	try {
		const q = new URLSearchParams({
			// Without a leading article, which the match ignores anyway: with one, the search
			// returns only titles with that word ("A Brave New World" missed Brave New World).
			title: title.split(':')[0].trim().replace(/^(the|an?)\s+/i, ''),
			// The surname alone: the search wants the name as Open Library has it ("P. J. Tracy",
			// not "P.J. Tracy"), and the match below checks the author anyway.
			author: author.split(/\s+/).at(-1),
			limit: '10',
			fields: 'key,title,author_name,cover_i'
		});
		const found = await openLibrary(`/search`, q);
		const doc = (found?.docs ?? []).find(
			(d) =>
				d.cover_i > 0 &&
				// Any part of its title: Open Library can put the series first ("The Lost Fleet:
				// Beyond the Frontier: Dreadnaught").
				(d.title ?? '').split(':').some((part) => loose(part, true) === want) &&
				(d.author_name ?? []).some((n) => surnames.includes(loose(n).split(' ').at(-1)))
		);
		if (doc && (await coverThere(doc.cover_i))) id = doc.cover_i;
	} catch (e) {
		console.warn(`  cover search for “${title}” by ${author} failed (${e.message}); will try again next run`);
		return null;
	}
	coverCache[key] = id ?? 0;
	return id;
}

/**
 * The authors to search by, in StoryGraph's order: its first is sometimes whoever wrote the
 * introduction (Programming Pearls lists Patrick Chan before Jon Bentley), so a search that
 * finds nothing tries the next. At most three: anthologies list dozens.
 */
const searchAuthors = (authors) => [...new Map(authors.map((a) => [loose(a), a])).values()].filter(Boolean).slice(0, 3);

/** searchCover by each of the book's first few authors, until one finds a cover. */
async function searchCovers(title, authors) {
	for (const author of searchAuthors(authors)) {
		const id = await searchCover(title, authors, author);
		if (id) return id;
	}
	return null;
}

/** When the last Google Books request started: paced like Open Library's. */
let lastGoogle = 0;
/** Google Books requests made this run, for the progress lines. */
let googleLookups = 0;

/** Set when Google Books refuses for the day (its quota): no more requests this run. */
let googleRefused = false;
/** Google descriptions not looked up because of that, to say so at the end. */
let googleSkipped = 0;

/** Google Books volumes for a query (`isbn:…`, `intitle:… inauthor:…`); throws on failures. */
async function googleVolumes(q, fields = 'items(volumeInfo(title,subtitle,authors,imageLinks))') {
	if (googleRefused) throw new Error('Google Books refused earlier in this run');
	await new Promise((r) => setTimeout(r, Math.max(0, lastGoogle + 1000 - Date.now())));
	lastGoogle = Date.now();
	googleLookups++;
	const params = new URLSearchParams({
		q,
		maxResults: '10',
		fields,
		key: googleKey
	});
	const res = await fetch(`https://www.googleapis.com/books/v1/volumes?${params}`, {
		signal: AbortSignal.timeout(20000)
	});
	// Never the URL in messages: it has the key.
	if (res.status === 429 || res.status === 403) googleRefused = true;
	if (!res.ok) throw new Error(`Google Books: ${res.status} ${res.statusText}`);
	return (await res.json()).items ?? [];
}

/** A volume's cover, as Google gives it (its thumbnail, over https, without the page-curl effect). */
const googleImage = (v) =>
	v.volumeInfo?.imageLinks?.thumbnail?.replace(/^http:/, 'https:').replace(/&edge=curl/, '') ?? null;

/**
 * A cover from Google Books, the last resort when Open Library has none (its images are smaller):
 * by ISBN, then by title and author, matched as for Open Library's search. Only with
 * GOOGLE_BOOKS_KEY set: without a key, requests share one daily quota that is often used up.
 * Cached under "google:<isbn>" (or "google:<title>|<author>") as the image's URL, or 0.
 */
async function googleCover(isbn, title, authors) {
	if (!googleKey || !title) return null;
	const [first, ...others] = searchAuthors(authors);
	const key = isbn ? `google:${isbn}` : `google:${loose(title, true)}|${loose(first ?? '')}`;
	let url = coverCache[key];
	if (typeof url !== 'string' && url !== 0) {
		if (!covers) return null;
		try {
			// An ISBN names the book: its volume needs no matching.
			url = isbn ? ((await googleVolumes(`isbn:${isbn}`)).map(googleImage).find(Boolean) ?? null) : null;
			if (!url && first) url = await googleTitleSearch(title, authors, first);
		} catch (e) {
			console.warn(`  Google cover lookup for “${title}” failed (${e.message}); will try again next run`);
			return null;
		}
		coverCache[key] = url ?? 0;
	}
	if (url) return url;
	// Then by the next authors, each cached on its own.
	for (const author of others) {
		const k = `google:${loose(title, true)}|${loose(author)}`;
		let found = coverCache[k];
		if (typeof found !== 'string' && found !== 0) {
			if (!covers) return null;
			try {
				found = await googleTitleSearch(title, authors, author);
			} catch (e) {
				console.warn(`  Google cover lookup for “${title}” by ${author} failed (${e.message}); will try again next run`);
				return null;
			}
			coverCache[k] = found ?? 0;
		}
		if (found) return found;
	}
	return null;
}

/** Google Books' cover for a title by `author`, if a result has the title and one of the authors. */
async function googleTitleSearch(title, authors, author) {
	const want = loose(title, true);
	const surnames = authors.map((a) => loose(a).split(' ').at(-1)).filter(Boolean);
	const fits = (v) =>
		!!googleImage(v) &&
		(v.volumeInfo.title ?? '').split(':').some((part) => loose(part, true) === want) &&
		(v.volumeInfo.authors ?? []).some((n) => surnames.includes(loose(n).split(' ').at(-1)));
	const t = title.split(':')[0].trim().replace(/^(the|an?)\s+/i, '');
	const found = (await googleVolumes(`intitle:"${t}" inauthor:${author.split(/\s+/).at(-1)}`)).find(fits);
	return found ? googleImage(found) : null;
}

/**
 * Covers chosen by hand, in <out-dir>/.covers-manual.json: by ISBN (or StoryGraph's UID), or by
 * "title|author" (the first author; compared loosely, like the search), each to a `cover` as the
 * book's file should have it: a URL, or a path from the top of the tree ("/books/cover-art/a.jpg",
 * which still works when the book's file moves). It's used instead of any lookup and written into
 * the file like any other field, so the file isn't edited by hand and still gets StoryGraph's
 * changes.
 */
const manualPath = join(outDir, '.covers-manual.json');
let manual = new Map();
function manualCover(isbn, title, authors) {
	return (
		(isbn && manual.get(isbn)) || manual.get(`${loose(title ?? '', true)}|${loose(authors[0] ?? '')}`) || null
	);
}

// ---- Descriptions and subjects ----

const detailsCachePath = join(outDir, '.details.json');
/** By "ol:<isbn>" or "ol:<title>|<author>" (Open Library) and "google:…" (Google Books): what was found, or 0. */
let detailsCache = {};

/** A description as Open Library gives it: a string, or `{ type, value }`. */
const olText = (d) => (typeof d === 'string' ? d : (d?.value ?? '')).trim();

/**
 * Subject headings worth keeping: Open Library's are catalogue headings, close to tags, but mixed
 * with machine-made entries (`award:hugo_award=2013`, `nyt:…=2020-09-27`, `series:Harry_Potter`,
 * "42.66 ethology", call numbers like "Qa36 .a36 1998", BISAC codes like "Soc001000"), which are
 * left out. Headings in other languages stay: better to index some that aren't wanted than to
 * miss some that are. Duplicates (by case) go, and only the first `max` are kept (Harry Potter
 * has 124).
 */
function cleanSubjects(list, max) {
	const seen = new Set();
	const out = [];
	for (const raw of Array.isArray(list) ? list : []) {
		const s = String(raw).replace(/\s+/g, ' ').trim().replace(/\.$/, '');
		// Machine-made: `key:value` and `key=value` entries, and classification numbers ("42.66 ethology").
		if (!s || /^[\w-]+:\S/.test(s) || /=/.test(s) || /^\d+(\.\d+)+\b/.test(s)) continue;
		// Library call numbers ("Qa36 .a36 1998", "Pt2621.a26 a6 2009") and BISAC codes ("Soc001000"):
		// letters then digits, with plenty of digits overall, so "Da5id Meier" and "Art3mis" stay.
		if (/^[a-z]{1,3}\d+([.-]\d+)*(\.[a-z]\d+)?$/i.test(s.split(' ')[0]) && (s.match(/\d/g) ?? []).length >= 4) continue;
		const letters = s.match(/\p{L}/gu) ?? [];
		if (letters.length < 3) continue; // stray fragments ("l")
		const key = s.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(s);
		if (out.length === max) break;
	}
	return out;
}

/**
 * What Open Library's record of the book's work says: its description, subjects, and the people and
 * places it's about. Found through the ISBN's edition, or, with no ISBN (or none Open Library
 * knows), by searching for the title and an author, matched as for covers. The edition's own
 * description is kept too (`edition`): it's of the edition you have, in its language, where the
 * work's is in whatever language its last editor wrote. Cached; a failure isn't, so it's tried
 * again next run.
 */
async function openLibraryDetails(isbn, title, authors) {
	const author = searchAuthors(authors)[0];
	const key = isbn ? `ol:${isbn}` : `ol:${loose(title ?? '', true)}|${loose(author ?? '')}`;
	const hit = detailsCache[key];
	// Earlier runs kept only the work's description: the edition is looked up once more for its own.
	const stale = isbn && hit && !('edition' in hit);
	if (key in detailsCache && !(stale && details)) return hit || null;
	if (!details) return null; // --no-details: only what earlier runs found
	let edition = null;
	let work = null;
	try {
		if (stale) {
			edition = await openLibrary(`/isbn/${isbn}`);
			detailsCache[key] = { ...hit, edition: olText(edition?.description) };
			return detailsCache[key];
		}
		if (isbn) {
			edition = await openLibrary(`/isbn/${isbn}`);
			work = edition?.works?.[0]?.key ?? null;
		}
		if (!work && title && author) {
			const want = loose(title, true);
			const surnames = authors.map((a) => loose(a).split(' ').at(-1)).filter(Boolean);
			const q = new URLSearchParams({
				title: title.split(':')[0].trim().replace(/^(the|an?)\s+/i, ''),
				author: author.split(/\s+/).at(-1),
				limit: '10',
				fields: 'key,title,author_name'
			});
			const doc = ((await openLibrary('/search', q))?.docs ?? []).find(
				(d) =>
					(d.title ?? '').split(':').some((part) => loose(part, true) === want) &&
					(d.author_name ?? []).some((n) => surnames.includes(loose(n).split(' ').at(-1)))
			);
			work = doc?.key ?? null;
		}
		const record = work ? await openLibrary(work) : null;
		const editionText = olText(edition?.description);
		// Kept as Open Library has them (tidied when written), so changing the tidying needs no lookups.
		const found = (record || editionText) && {
			description: olText(record?.description),
			edition: editionText,
			subjects: record?.subjects ?? [],
			people: record?.subject_people ?? [],
			places: record?.subject_places ?? []
		};
		detailsCache[key] = found || 0;
		return found || null;
	} catch (e) {
		console.warn(`  details lookup for “${title}” failed (${e.message}); will try again next run`);
		return null;
	}
}

/**
 * Google Books' description of the book: by ISBN, then by title and an author (only a result with
 * the title and one of the authors counts: a search can find other books). Often a publisher's
 * blurb rather than a synopsis, so it's kept beside Open Library's, not instead of it. Cached.
 */
async function googleDescription(isbn, title, authors) {
	if (!googleKey || !title) return '';
	const author = searchAuthors(authors)[0];
	const key = isbn ? `google:${isbn}` : `google:${loose(title, true)}|${loose(author ?? '')}`;
	if (key in detailsCache) return detailsCache[key] || '';
	if (!details) return '';
	const fields = 'items(volumeInfo(title,authors,description))';
	try {
		let text = '';
		if (isbn) text = (await googleVolumes(`isbn:${isbn}`, fields)).map((v) => v.volumeInfo?.description).find(Boolean) ?? '';
		if (!text && author) {
			const want = loose(title, true);
			const surnames = authors.map((a) => loose(a).split(' ').at(-1)).filter(Boolean);
			const t = title.split(':')[0].trim().replace(/^(the|an?)\s+/i, '');
			const found = (await googleVolumes(`intitle:"${t}" inauthor:${author.split(/\s+/).at(-1)}`, fields)).find(
				(v) =>
					v.volumeInfo?.description &&
					(v.volumeInfo.title ?? '').split(':').some((part) => loose(part, true) === want) &&
					(v.volumeInfo.authors ?? []).some((n) => surnames.includes(loose(n).split(' ').at(-1)))
			);
			text = found?.volumeInfo.description ?? '';
		}
		detailsCache[key] = text.trim() || 0;
		return text.trim();
	} catch (e) {
		if (/refused earlier/.test(e.message)) googleSkipped++;
		else console.warn(`  Google description for “${title}” failed (${e.message}); will try again next run`);
		return '';
	}
}

/**
 * A description as a section of the body. Most are Markdown or plain text, but either source can
 * give HTML (<p>, <br>, <i>), made Markdown like reviews. Kept from upsetting the file's own
 * sections: lines lose their indentation (four spaces would make a code block), a heading in it is
 * put below the section's, and a line of dashes (Open Library's separator) gets a blank line
 * before it, so it's a rule rather than turning the line above into a heading.
 */
function descriptionText(text) {
	const lines = (/<\/?(p|br|i|b|em|strong|a)\b[^>]*>/i.test(text) ? reviewText(text) : text)
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((l) => l.trim())
		.map((l) => (/^#{1,6}\s/.test(l) ? `###${l.replace(/^#+/, '')}` : l))
		.flatMap((l) => (/^\s*([-=_*])(\s*\1){2,}\s*$/.test(l) ? ['', '---'] : [l]));
	// No runs of blank lines, and none at either end.
	const kept = lines.filter((l, i) => l || (i > 0 && lines[i - 1]));
	while (kept.length && !kept[0]) kept.shift();
	while (kept.length && !kept.at(-1)) kept.pop();
	return kept.join('\n');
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
	}
	const chosen = manualCover(isbn, row.Title, list(row.Authors));
	if (chosen) fm.push(['cover', chosen]);
	else {
		// By ISBN first; then, with no ISBN or no cover for it, by title and author.
		// Then Google Books, if Open Library has none.
		const id = (isIsbn && (await coverId(isbn))) || (await searchCovers(row.Title, list(row.Authors)));
		const url = id
			? `https://covers.openlibrary.org/b/id/${id}-M.jpg?default=false`
			: await googleCover(isIsbn ? isbn : null, row.Title, list(row.Authors));
		if (url) fm.push(['cover', url]);
	}
	const descriptions = [];
	{
		// Both descriptions, when both have one: Open Library's is usually a synopsis, Google's often
		// a blurb, and between them most books get one.
		const ol = await openLibraryDetails(isIsbn ? isbn : null, row.Title, list(row.Authors));
		const google = await googleDescription(isIsbn ? isbn : null, row.Title, list(row.Authors));
		// The edition's own description if it has one, else the work's.
		const olDescription = ol?.edition || ol?.description;
		if (olDescription) descriptions.push(['Open Library Description', descriptionText(olDescription)]);
		if (google) descriptions.push(['Google Description', descriptionText(google)]);
		for (const [k, v, max] of [['subjects', ol?.subjects, 30], ['subject_people', ol?.people, 15], ['subject_places', ol?.places, 15]]) {
			const kept = cleanSubjects(v, max);
			if (kept.length) fm.push([k, kept]);
		}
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
	// After your own words: they're what the card's excerpt shows.
	for (const [heading, text] of descriptions) if (text) lines.push(`## ${heading}`, '', text, '');
	return {
		key: isbn,
		folder: folderFor(row),
		name: `${slug(row.Title)}${isbn ? `-${isbn}` : ''}.md`,
		text: lines.join('\n'),
		hasCover: fm.some(([k]) => k === 'cover'),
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
detailsCache = JSON.parse(await readFile(detailsCachePath, 'utf8').catch(() => '{}'));
{
	const text = await readFile(manualPath, 'utf8').catch(() => '{}');
	let entries;
	try {
		entries = Object.entries(JSON.parse(text));
	} catch (e) {
		console.error(`${manualPath} isn't valid JSON (${e.message}); fix it and run again.`);
		process.exit(1);
	}
	// "title|author" keys are compared loosely; ISBNs and UIDs as they are.
	const keyOf = (k) => {
		const at = k.lastIndexOf('|');
		return at < 0 ? k.trim() : `${loose(k.slice(0, at), true)}|${loose(k.slice(at + 1))}`;
	};
	manual = new Map(entries.filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [keyOf(k), v.trim()]));
}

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
console.log(
	`Preparing ${rows.length} books${covers || details ? ` (looking up ${[covers && 'covers', details && 'descriptions and subjects'].filter(Boolean).join(' and ')} on Open Library${googleKey ? ' and Google Books' : ''} as needed)` : ''}…`
);
let lastReport = Date.now();
for (const row of rows) {
	books.push(await bookFile(row));
	const n = books.length;
	if ((n % 20 === 0 && Date.now() - lastReport > 5000) || n === rows.length) {
		lastReport = Date.now();
		const google = googleKey ? `, ${googleLookups} Google Books` : '';
		console.log(`  ${n}/${rows.length} books${covers || details ? `, ${lookups} Open Library lookups${google}` : ''}`);
		// Kept as it goes: a long first run stopped part-way doesn't have to look them all up again.
		if (details) await writeFile(detailsCachePath, JSON.stringify(detailsCache, null, '\t') + '\n');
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
if (details) await writeFile(detailsCachePath, JSON.stringify(detailsCache, null, '\t') + '\n');
const gone = files.filter((f) => !claimed.has(f));
console.log(
	`${rows.length} books: ${counts.new} new, ${counts.edition} new editions, ${counts.moved} moved, ${counts.updated} updated, ${counts.unchanged} unchanged, ${counts.edited} edited by hand` +
		(covers ? `; ${books.filter((b) => !b.hasCover).length} without a cover` : '')
);
if (googleSkipped)
	console.log(`Google Books refused (its daily quota): ${googleSkipped} books' Google descriptions are left for a later run.`);
for (const u of unsure) console.log(`unsure  ${u} (written as a new book; delete whichever you don't want)`);
if (gone.length) {
	console.log(`${gone.length} book file${gone.length === 1 ? ' isn’t' : 's aren’t'} in this export (left as they are)${gone.length > 20 ? '.' : ':'}`);
	if (gone.length <= 20) for (const f of gone) console.log(`  ${f.rel}`);
}
