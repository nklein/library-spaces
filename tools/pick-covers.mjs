#!/usr/bin/env node
/**
 * Pick covers by hand for StoryGraph books that have none.
 *
 *     node tools/pick-covers.mjs <storygraph-dir> <cover-art-dir> [book.md …] [--browser "Brave Browser"] [--no-open]
 *     npm run tool:pick-covers   (data/managed/books/storygraph and data/managed/books/cover-art)
 *
 * Goes through the books in <storygraph-dir> whose files have no `cover`, most recently changed
 * first (so stopping early still covers the newest). For each: its title and authors, then
 * "Search for a cover? [Y/n/q]". Yes opens a Google Images search in the browser and asks for the
 * image's URL. The image is downloaded into <cover-art-dir>, named like the book's file, and
 * listed in <storygraph-dir>/.covers-manual.json, which the StoryGraph importer
 * (tools/storygraph.mjs) writes into the book's file on its next run.
 *
 * Books named after the folders are gone through instead, in that order, whether they have a
 * cover or not: for replacing poor ones. A cover chosen here comes before any the importer looked
 * up. A book can be named by its file's path in any of the usual forms: absolute, relative to the
 * folder you're in (where you ran npm, for `npm run`), relative to <storygraph-dir>, as the library
 * shows it (relative to the top of the tree: "books/storygraph/read/…"), or by its file's name
 * alone, if only one book has it. Anything that isn't a book file in <storygraph-dir> is skipped,
 * with a warning.
 *
 * Both folders have to be in the same tree (data/managed or data/unmanaged): the cover is given as
 * a path from the top of the tree ("/books/cover-art/a.jpg"), which keeps working when the
 * importer moves a book. (Covers in data/unmanaged are only served if no symlink is on the way.)
 *
 * The URL can be an image's address (right-click, Copy Image Address), a Google Images result
 * link (its imgurl is used), or a data: URL (what Google's thumbnails copy as).
 *
 * No dependencies: Node 20+ (for fetch).
 */

import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

// ---- Arguments ----

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i < 0 ? null : args.splice(i, name.startsWith('--no-') ? 1 : 2).slice(1)[0] ?? true;
};
const browser = flag('--browser') ?? 'Brave Browser';
const noOpen = !!flag('--no-open');
const [bookDir, artDir] = args.slice(0, 2).map((a) => a && resolve(a));
/** Books named on the command line (see the top for the forms): just these, covers or not. */
const named = args.slice(2);
/** The folder the command was typed in: `npm run` runs scripts from the repository's. */
const here = process.env.INIT_CWD || process.cwd();
if (!bookDir || !artDir) {
	console.error(
		'Usage: node tools/pick-covers.mjs <storygraph-dir> <cover-art-dir> [book.md …] [--browser "Brave Browser"] [--no-open]'
	);
	process.exit(2);
}

/** The top of the tree (…/managed or …/unmanaged) a folder is in, or null. */
function treeTop(dir) {
	const parts = dir.split(sep);
	for (let i = parts.length - 1; i > 0; i--) if (parts[i] === 'managed' || parts[i] === 'unmanaged') return parts.slice(0, i + 1).join(sep);
	return null;
}
const top = treeTop(artDir);
if (!top || treeTop(bookDir) !== top) {
	console.error('Both folders have to be in the same tree (data/managed or data/unmanaged), so the cover can be a path from its top.');
	process.exit(2);
}
await stat(artDir).catch(() => {
	console.error(`${artDir} doesn't exist; make it first.`);
	process.exit(2);
});

// ---- Books without covers ----

/** A file's front matter fields we need: title, authors, isbn/storygraph_uid, cover. */
function frontMatter(text) {
	const m = text.match(/^---\n([\s\S]*?)\n---/);
	if (!m) return null;
	const fm = m[1];
	const one = (k) => {
		const v = fm.match(new RegExp(`^${k}: (.*)$`, 'm'))?.[1]?.trim();
		if (v === undefined) return undefined;
		try {
			return v.startsWith('"') ? JSON.parse(v) : v;
		} catch {
			return v;
		}
	};
	const authors = (fm.match(/^authors:\n((?: {2}- .*\n?)+)/m)?.[1] ?? '')
		.split('\n')
		.map((l) => l.replace(/^\s*- /, '').trim())
		.filter(Boolean)
		.map((a) => (a.startsWith('"') ? JSON.parse(a) : a));
	return { title: one('title') ?? '', authors, id: one('isbn') ?? one('storygraph_uid'), cover: one('cover') };
}

const books = [];
const bookAt = async (path) => {
	const fm = frontMatter(await readFile(path, 'utf8'));
	return fm && { ...fm, path, name: basename(path, '.md'), mtime: (await stat(path)).mtimeMs };
};
async function walk(dir) {
	for (const e of await readdir(dir, { withFileTypes: true })) {
		if (e.name.startsWith('.')) continue;
		const path = join(dir, e.name);
		if (e.isDirectory()) await walk(path);
		else if (e.name.endsWith('.md')) {
			const book = await bookAt(path);
			if (book && !book.cover) books.push(book);
		}
	}
}
/** Is `path` a file? */
const isFile = (path) => stat(path).then((s) => s.isFile(), () => false);

/** Every book file's path under <storygraph-dir>, for finding one by its name alone. */
let allBooks = null;
async function bookFiles(dir = bookDir, out = []) {
	for (const e of await readdir(dir, { withFileTypes: true })) {
		if (e.name.startsWith('.')) continue;
		const path = join(dir, e.name);
		if (e.isDirectory()) await bookFiles(path, out);
		else if (e.name.endsWith('.md')) out.push(path);
	}
	return out;
}

/**
 * The book file a command-line argument names, or why not. Tried in turn: as given (absolute, or
 * relative to the folder the command was typed in), relative to <storygraph-dir>, relative to the
 * top of the tree, then as a file name alone. The first that exists has to be a book file in
 * <storygraph-dir> (symlinks followed on both sides).
 */
async function namedBook(arg) {
	const tries = isAbsolute(arg) ? [arg] : [resolve(here, arg), resolve(bookDir, arg), resolve(top, arg)];
	let path = null;
	for (const t of tries) if (await isFile(t)) { path = t; break; }
	if (!path && !arg.includes('/')) {
		allBooks ??= await bookFiles();
		const name = arg.endsWith('.md') ? arg : `${arg}.md`;
		const found = allBooks.filter((p) => basename(p) === name);
		if (found.length > 1) return { why: `more than one book is called that (${found.map((p) => relative(bookDir, p)).join(', ')})` };
		path = found[0] ?? null;
	}
	if (!path) return { why: 'no such file' };
	const [real, realDir] = await Promise.all([realpath(path), realpath(bookDir)]);
	const rel = relative(realDir, real);
	if (rel.startsWith('..') || isAbsolute(rel)) return { why: `not in ${bookDir}` };
	if (!real.endsWith('.md') || rel.split(sep).some((p) => p.startsWith('.'))) return { why: 'not a book file' };
	return { path };
}

if (named.length) {
	// In the order given; a cover they have already (a poor one) is replaced by the one chosen.
	for (const arg of named) {
		const found = await namedBook(arg);
		const book = found.path ? await bookAt(found.path).catch(() => null) : null;
		if (book) books.push(book);
		else console.warn(`${arg}: ${found.why ?? 'not a book file (no front matter)'}; skipped.`);
	}
} else {
	await walk(bookDir);
	books.sort((a, b) => b.mtime - a.mtime);
}

const manualPath = join(bookDir, '.covers-manual.json');
let manual;
try {
	manual = JSON.parse(await readFile(manualPath, 'utf8').catch(() => '{}'));
} catch (e) {
	console.error(`${manualPath} isn't valid JSON (${e.message}); fix it and run again.`);
	process.exit(1);
}
/** The book's key in .covers-manual.json, as the importer looks it up. */
const keyOf = (b) => b.id || `${b.title}|${b.authors[0] ?? ''}`;

/** As the importer compares them (see `loose` there): no accents, case, punctuation or leading article. */
function loose(text, title = false) {
	let t = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
	t = t.replace(/[øœæßłđ]/g, (c) => ({ ø: 'o', œ: 'oe', æ: 'ae', ß: 'ss', ł: 'l', đ: 'd' })[c]);
	if (title) t = t.split(':')[0].replace(/^\s*(the|an?)\s+/, '');
	return t.replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
const looseKey = (k) => {
	const at = k.lastIndexOf('|');
	return at < 0 ? k.trim() : `${loose(k.slice(0, at), true)}|${loose(k.slice(at + 1))}`;
};
const chosen = new Set(Object.keys(manual).map(looseKey));
/** Keep the file's own indentation (two spaces, a tab, …) when writing it back. */
const indent = (await readFile(manualPath, 'utf8').catch(() => '')).match(/^\{\n([ \t]+)"/)?.[1] ?? '\t';
/** Atomically, so a crash never leaves half a file. */
async function put(path, data) {
	const tmp = join(resolve(path, '..'), `.${basename(path)}.tmp`);
	await writeFile(tmp, data);
	await rename(tmp, path);
}

// Chosen already (this run's importer hasn't written them in yet): skipped, unless named.
const todo = named.length ? books : books.filter((b) => !chosen.has(looseKey(keyOf(b))));
if (!todo.length) {
	console.log(named.length ? 'None of those is a book to go through.' : 'Every book has a cover (or one chosen, waiting for the importer).');
	process.exit(0);
}

// ---- Fetching an image ----

const TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif' };

/** The image a pasted URL stands for: its bytes and extension. Throws with a message saying why not. */
async function fetchImage(input) {
	let url = input.trim();
	// A Google Images result link: the image is its imgurl.
	try {
		const u = new URL(url);
		if (/(^|\.)google\./.test(u.hostname) && u.searchParams.get('imgurl')) url = u.searchParams.get('imgurl');
	} catch {
		throw new Error('That isn’t a URL.');
	}
	const data = url.match(/^data:(image\/[a-z+.-]+);base64,(.*)$/is);
	if (data) {
		const ext = TYPES[data[1].toLowerCase()];
		if (!ext) throw new Error(`Not an image type I know (${data[1]}).`);
		return { bytes: Buffer.from(data[2], 'base64'), ext };
	}
	if (!/^https?:\/\//i.test(url)) throw new Error('Only http(s) and data: URLs.');
	const res = await fetch(url, {
		headers: { 'user-agent': 'Mozilla/5.0 (library-spaces cover picker)', accept: 'image/*' },
		signal: AbortSignal.timeout(30000)
	});
	if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
	const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
	if (type === 'text/html')
		throw new Error('That’s a web page, not an image: right-click the image itself and Copy Image Address.');
	const ext = TYPES[type];
	if (!ext) throw new Error(`Not an image (${type || 'no content type'}).`);
	const bytes = Buffer.from(await res.arrayBuffer());
	if (!bytes.length) throw new Error('The image was empty.');
	return { bytes, ext };
}

// ---- Going through them ----

/**
 * A Google Images search for the book's cover, by its first three authors: StoryGraph's first is
 * sometimes whoever wrote the introduction, which alone finds other books, and anthologies list
 * dozens. "goodreads" puts its covers first: they're good quality and a good size. No size
 * filter: it can hide the smaller ones.
 */
const googleImages = (b) =>
	`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(`${b.title.split(':')[0]} ${b.authors.slice(0, 3).join(' ')} book cover goodreads`)}`;
const search = (b) =>
	!noOpen && execFile('open', ['-a', browser, googleImages(b)], (e) => e && console.warn(`  Couldn't open ${browser}: ${e.message}`));

// Lines are read as they come and queued, so answers typed (or piped) ahead aren't lost.
const rl = createInterface({ input: process.stdin, output: process.stdout });
const lines = rl[Symbol.asyncIterator]();
/** Ask, and wait for a line; end of input (Ctrl-D) stops, keeping what's been chosen. */
async function ask(prompt) {
	process.stdout.write(prompt);
	const { value, done } = await lines.next();
	if (done) {
		console.log();
		finish();
	}
	if (!process.stdin.isTTY) console.log(value); // echo piped answers, so the transcript reads right
	return value;
}
let added = 0;
function finish() {
	console.log(
		added
			? `Chose ${added} cover${added === 1 ? '' : 's'}. Run the StoryGraph importer to write them into the books' files.`
			: 'No covers chosen.'
	);
	process.exit(0);
}

console.log(
	named.length
		? `${todo.length} book${todo.length === 1 ? '' : 's'} as named. q quits.\n`
		: `${todo.length} books without a cover, most recently changed first. q quits.\n`
);
for (const [i, b] of todo.entries()) {
	console.log(`[${i + 1}/${todo.length}] ${relative(bookDir, b.path)}`);
	console.log(`  ${b.title}${b.authors.length ? ` by ${b.authors.join(', ')}` : ''}`);
	const answer = (await ask('Search for a cover? [Y/n/q] ')).trim().toLowerCase();
	if (answer === 'q') break;
	if (answer && answer !== 'y' && answer !== 'yes') {
		console.log();
		continue;
	}
	search(b);
	while (true) {
		const url = (await ask('Image URL: ')).trim();
		if (!url) break;
		try {
			const { bytes, ext } = await fetchImage(url);
			const file = join(artDir, `${b.name}.${ext}`);
			await put(file, bytes);
			const cover = `/${relative(top, file).split(sep).join('/')}`;
			manual[keyOf(b)] = cover;
			// Saved each time, so stopping part way keeps what's been chosen.
			await put(manualPath, JSON.stringify(manual, null, indent) + '\n');
			added++;
			console.log(`  Saved ${cover} (${Math.round(bytes.length / 1024)} KB).`);
			break;
		} catch (e) {
			console.log(`  Couldn't get that image: ${e.message} Try another, or press Enter to skip.`);
		}
	}
	console.log();
}
finish();
