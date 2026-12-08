import { watch, type FSWatcher, type Stats } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { Item, Tree } from '#lib/types.ts';
import { config } from './config';
import { db, deleteItem, ensureVectorTable, getItem, getItemByPath, getMeta, hasVectorTable, setMeta } from './db';
import {
	MAX_READ_BYTES, addItem, coverRef, detectKind, documentPrompt, indexFetchedLink, indexFile, looksBinary, markIndexFailed, readItemFile, sha256, syncCoverChunk,
	UnsupportedFileError
} from './ingest';
import { embed, ModelError } from './models';
import { fetchUrl, htmlToText, linkFileName, linkFileText, pageIcon, parseLinkFile } from './links';
import { inTree, locateFile, paths, shownPath, TREES, within } from './paths';
import { adoptMovedSpace, isSpaceFile, syncSpaceFile } from './spacefiles';
import { excludesEntry, explain, onRulesChanged, rules, watchRules } from './rules';
import { describeCover, itemsNeedingCovers } from './covers';

/**
 * Keeps the index in step with data/managed and data/unmanaged: put files and folders in
 * data/managed, symlinks to folders and files elsewhere in data/unmanaged, and they're indexed.
 * A file's place is its tree and its path there; the rules apply to the path.
 *
 * - Both trees are watched. A file that appears or changes is indexed once it has stopped
 *   changing; one whose size and modification time match what was indexed is skipped, and one
 *   whose SHA-256 matches is only re-stamped, not re-indexed.
 * - A file that turns up with the same SHA-256 as an item whose file has gone missing is that
 *   file moved or renamed (into the other tree, too): the item follows it, keeping its places on
 *   spaces.
 * - Files that disappear aren't deleted from the index: their items are hidden until the files
 *   come back (or turn up elsewhere, as above).
 * - Symlinked folders aren't watched inside (they may be busy repositories). Touching the link
 *   itself (`touch -h data/unmanaged/<link>`) has it checked: new and changed files are indexed.
 *   At startup, only links touched or added since the last startup are looked inside.
 * - Symlinks that point into the app's data folder are never followed.
 * - data/index-rules.txt decides what is indexed. When the rules change, the library is
 *   reconciled: items now excluded are removed from the index, files now included are indexed.
 * - Files that can't be indexed stay where they are, with a `<tree>/<path>.error` note in
 *   data/failures; they're tried again once they change. Transient errors (e.g. Ollama not
 *   running) are retried a few times first.
 *
 * Everything that indexes goes through one queue (`serialize`): Ollama handles one request per
 * model at a time.
 */

const SETTLE_MS = 2000; // files modified more recently than this may still be copying
const DEBOUNCE_MS = 1000;
const RETRY_MS = 30_000;
const MAX_ATTEMPTS = 3;
/** When the first startup pass began (ms): links not touched since aren't looked inside. */
const SYNCED_AT = 'files_synced_at';
/** When a symlinked folder was last looked inside (ms), by its tree and path. */
const checkedKey = (tree: Tree, rel: string) => `link_checked:${tree}:${rel}`;
const markChecked = (tree: Tree, rel: string, at: number) => setMeta(checkedKey(tree, rel), String(at));

/** A place as one string, `managed/notes/a.md`: for the queue and the list of what happened. */
const keyOf = (tree: Tree, rel: string) => `${tree}/${rel}`;
function fromKey(key: string): [Tree, string] {
	const i = key.indexOf('/');
	return [key.slice(0, i) as Tree, key.slice(i + 1)];
}

export interface SyncEvent {
	/** Its tree and path: managed/notes/a.md. */
	path: string;
	status: 'ingested' | 'unchanged' | 'moved' | 'failed' | 'retrying' | 'excluded' | 'removed';
	itemId?: number;
	message?: string;
	at: string;
}

const state = {
	current: null as string | null,
	recent: [] as SyncEvent[],
	attempts: new Map<string, number>(),
	lastSync: null as string | null,
	reconcile: null as null | { at: string; removed: number; added: number; running: boolean },
	/** The Controls page's "Retry all": how far it got, and why it stopped early, if it did. */
	retryAll: null as null | { running: boolean; total: number; done: number; stopped: string | null },
	/** Re-embedding chunks that have no vectors (after the embedding model changed). */
	reembed: null as null | ReembedStatus,
	/** Describing cover images (see covers.ts): the current or last pass. */
	covers: null as null | CoverStatus
};

export interface CoverStatus {
	running: boolean;
	total: number;
	done: number;
	/** Why it stopped early (the model server failed); it tries again after a while. */
	stopped: string | null;
}

export interface ReembedStatus {
	running: boolean;
	model: string;
	total: number;
	done: number;
	/** Items whose files are missing: left for a later start. */
	skipped: number;
	/** Why it stopped early (the model server failed); it tries again after a while. */
	stopped: string | null;
}

function record(e: Omit<SyncEvent, 'at'>) {
	if (e.status === 'ingested') scheduleCovers(); // a new or changed file may have a cover
	state.recent.unshift({ ...e, at: new Date().toISOString() });
	state.recent.length = Math.min(state.recent.length, 50);
	console.log(`[files] ${e.status} ${e.path}${e.message ? `: ${e.message}` : ''}`);
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lstatOrNull = (p: string) => lstat(p).catch(() => null);

/** Indexing runs one thing at a time so the models aren't asked to do several things at once. */
let chain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
	const run = chain.then(fn);
	chain = run.catch(() => {});
	return run;
}

// ---- Safety: never walk into the app's own data ----

/** Folders that must never be walked, even through a symlink: the data folder and data/failures. */
let protectedDirs: Set<string> | null = null;
async function isProtected(dir: string): Promise<boolean> {
	protectedDirs ??= new Set(
		await Promise.all([resolve(config.dataDir), paths.failures].map((p) => realpath(p).catch(() => p)))
	);
	return protectedDirs.has(await realpath(dir).catch(() => dir));
}

const dataRoot = resolve(config.dataDir);
let realDataRoot: string | null = null;
const inData = (p: string, root: string) => p === root || p.startsWith(root + sep);

/** True if `abs` is a symlink that points into the data folder, directly or once resolved. */
async function linksIntoData(abs: string): Promise<boolean> {
	const st = await lstatOrNull(abs);
	if (!st?.isSymbolicLink()) return false;
	realDataRoot ??= await realpath(dataRoot).catch(() => dataRoot);
	const parent = await realpath(dirname(abs)).catch(() => dirname(abs));
	const direct = resolve(parent, await readlink(abs));
	const final = await realpath(abs).catch(() => null);
	return [direct, final].some((p) => p && (inData(p, dataRoot) || inData(p, realDataRoot!)));
}

/** True if any folder or link along `rel` in its tree is a symlink into data. */
async function reachedThroughDataLink(tree: Tree, rel: string): Promise<boolean> {
	const parts = rel.split('/');
	for (let i = 1; i <= parts.length; i++) {
		if (await linksIntoData(join(paths[tree], ...parts.slice(0, i)))) return true;
	}
	return false;
}

// ---- Failure notes ----

const noteFor = (tree: Tree, rel: string) => within(paths.failures, `${tree}/${rel}.error`);

async function writeFailureNote(tree: Tree, rel: string, text: string) {
	const note = noteFor(tree, rel);
	await mkdir(dirname(note), { recursive: true });
	await writeFile(note, `${new Date().toISOString()}\n${text}\n`);
}

const clearFailureNote = (tree: Tree, rel: string) => rm(noteFor(tree, rel), { force: true });

/** True if the file already failed and hasn't changed since (so retrying would fail again). */
async function failedBefore(tree: Tree, rel: string, abs: string): Promise<boolean> {
	const note = await stat(noteFor(tree, rel)).catch(() => null);
	const file = await stat(abs).catch(() => null);
	return !!note && !!file && file.mtimeMs <= note.mtimeMs;
}

// ---- Indexing one file ----

/** What was indexed, so an unchanged file can be skipped without reading it. */
function stamp(itemId: number, st: Stats) {
	db.prepare(`UPDATE items SET file_size = ?, file_mtime = ? WHERE id = ?`).run(st.size, st.mtimeMs, itemId);
}

/**
 * Put a failure on the file's item (made if need be, so the file shows up with the reason), and
 * stamp it: it isn't tried again until it changes, or from the item page or the Controls page.
 */
async function failedItem(tree: Tree, rel: string, abs: string, e: unknown) {
	const st = await stat(abs).catch(() => null);
	const hash =
		st && st.size <= MAX_READ_BYTES ? await readFile(abs).then((b) => sha256(new Uint8Array(b)), () => null) : null;
	const id = markIndexFailed(tree, rel, hash, e);
	if (st) stamp(id, st);
}

/** Index one file: `rel` in `tree`, found at `abs` (possibly through links). */
async function ingestOne(tree: Tree, rel: string, abs: string): Promise<'ok' | 'retry' | 'failed'> {
	// The rules may have changed since this file was queued (e.g. while a big folder is indexing).
	// Skipped quietly: a newly excluded folder can hold thousands of files.
	if (!explain(rules(), rel).included) return 'ok';
	const key = keyOf(tree, rel);
	state.current = key;
	try {
		const st = await stat(abs); // before reading: a change made meanwhile is picked up next time
		const r = await indexFile(tree, rel, abs);
		stamp(r.itemId, st);
		state.attempts.delete(key);
		await clearFailureNote(tree, rel);
		const after = explain(rules(), rel);
		if (!after.included) {
			// Excluded while it was being indexed.
			deleteItem(r.itemId);
			record({ path: key, status: 'removed', message: `Excluded by rule on line ${after.rule?.line} (${after.rule?.text})` });
			return 'ok';
		}
		record({ path: key, status: r.changed ? 'ingested' : 'unchanged', itemId: r.itemId });
		return 'ok';
	} catch (e) {
		const attempt = (state.attempts.get(key) ?? 0) + 1;
		if (!(e instanceof UnsupportedFileError) && attempt < MAX_ATTEMPTS) {
			state.attempts.set(key, attempt);
			record({ path: key, status: 'retrying', message: `${message(e)} (attempt ${attempt})` });
			return 'retry';
		}
		state.attempts.delete(key);
		const text = attempt > 1 ? `Gave up after ${attempt} attempts: ${message(e)}` : message(e);
		await writeFailureNote(tree, rel, text);
		await failedItem(tree, rel, abs, e);
		record({ path: key, status: 'failed', message: text });
		return 'failed';
	} finally {
		state.current = null;
		// A space's file (indexed, or not if the model server is down): its item gets its space.
		if (isSpaceFile(rel)) {
			try {
				syncSpaceFile(tree, rel, abs);
			} catch (e) {
				console.error(`[files] tying ${key} to its space failed:`, e);
			}
		}
	}
}

/**
 * A new file that is an existing item's file moved or renamed: same SHA-256 as an item whose
 * file is gone. The item follows it (same id, so its cards and arrows stay). True if adopted.
 */
async function adoptMoved(tree: Tree, rel: string, abs: string, st: Stats): Promise<boolean> {
	if (st.size > MAX_READ_BYTES) return false; // not read, so not hashed: it can't be followed
	const hash = sha256(new Uint8Array(await readFile(abs)));
	const candidates = (
		db.prepare(`SELECT * FROM items WHERE sha256 = ? AND file_path IS NOT NULL AND removed_at IS NULL`).all(hash) as Item[]
	)
		// The same name first: a file moved rather than another copy renamed.
		.sort((a, b) => Number(basename(b.file_path!) === basename(rel)) - Number(basename(a.file_path!) === basename(rel)));
	for (const item of candidates) {
		if (await locateFile(item)) continue; // still there: this is a copy
		const name = basename(rel);
		// The title follows the file name, unless it came from somewhere else (front matter).
		const title = item.title === basename(item.file_path!) ? name : item.title;
		db.prepare(`UPDATE items SET file_path = ?, tree = ?, title = ?, kind = ? WHERE id = ?`).run(
			rel, tree, title, detectKind(name), item.id
		);
		stamp(item.id, st);
		await clearFailureNote(tree, rel);
		record({ path: keyOf(tree, rel), status: 'moved', itemId: item.id, message: `from ${shownPath(item.tree, item.file_path!)}` });
		return true;
	}
	return false;
}

/** Bring one file's item up to date. */
async function syncFile(tree: Tree, rel: string, abs: string, settle = true): Promise<void> {
	if (!explain(rules(), rel).included) return;
	const st = await stat(abs).catch(() => null);
	if (!st?.isFile()) return;
	// A file dated in the future (a zip's times taken for the wrong time zone, a camera's clock)
	// would never settle: it's taken as it is.
	const age = Date.now() - st.mtimeMs;
	if (settle && age >= 0 && age < SETTLE_MS) return later(tree, rel, SETTLE_MS);
	const existing = getItemByPath(tree, rel);
	// Unchanged since it was indexed. (A removed item whose file is included again, because its
	// rule was deleted by hand, is re-indexed below: that restores it.)
	if (existing && !existing.removed_at && existing.file_size === st.size && existing.file_mtime === st.mtimeMs) return;
	if (await failedBefore(tree, rel, abs)) return;
	// A space's file moved and changed: its slug finds its space, and it's indexed where it is now.
	const movedSpace = !existing && isSpaceFile(rel) && adoptMovedSpace(tree, rel, abs);
	if (movedSpace) record({ path: keyOf(tree, rel), status: 'moved', message: 'a space’s file, found by its slug' });
	if (!existing && !movedSpace && (await adoptMoved(tree, rel, abs, st))) return;
	if ((await ingestOne(tree, rel, abs)) === 'retry') later(tree, rel, RETRY_MS);
}

// ---- Walking folders ----

/**
 * Included files under a directory. `prefix` is its path in its tree, used for the rules.
 * Symlinks to files are followed; symlinks to folders only when `followLink` says so. Skips
 * excluded folders and files, links into the data folder, protected folders and cycles.
 */
async function walkFiles(
	root: string,
	prefix: string,
	followLink: (abs: string) => Promise<boolean> | boolean = () => true
): Promise<string[]> {
	const out: string[] = [];
	const seen = new Set<string>();
	async function visit(dir: string, sub: string) {
		if (await isProtected(dir)) return;
		const real = await realpath(dir);
		if (seen.has(real)) return;
		seen.add(real);
		for (const name of (await readdir(dir)).sort()) {
			const abs = join(dir, name);
			const childSub = sub ? `${sub}/${name}` : name;
			const relPath = prefix ? `${prefix}/${childSub}` : childSub;
			if (await linksIntoData(abs)) continue;
			const st = await stat(abs).catch(() => null);
			if (st?.isDirectory()) {
				if (excludesEntry(rules(), `${relPath}/`)) continue;
				if ((await lstatOrNull(abs))?.isSymbolicLink() && !(await followLink(abs))) continue;
				await visit(abs, childSub);
			} else if (st?.isFile() && !excludesEntry(rules(), relPath)) {
				out.push(childSub);
			}
		}
	}
	await visit(root, '');
	return out;
}

// ---- Folders on disk ----

/**
 * Every folder in either tree (merged, by path), so empty ones show in the library as well as
 * those with items. Walked like the files are (excluded folders, links into the data folder and
 * cycles skipped; symlinked folders followed), and kept for a minute or until the watcher sees a
 * change: listing a folder shouldn't walk the trees each time.
 */
let diskFoldersCache: { at: number; dirs: Promise<string[]> } | null = null;
const DISK_FOLDERS_MS = 60_000;
export function diskFolders(): Promise<string[]> {
	if (!diskFoldersCache || Date.now() - diskFoldersCache.at > DISK_FOLDERS_MS) {
		const dirs = walkDirs().catch((e) => {
			console.error('[files] listing folders failed:', e);
			diskFoldersCache = null;
			return [] as string[];
		});
		diskFoldersCache = { at: Date.now(), dirs };
	}
	return diskFoldersCache.dirs;
}
/** Something changed on disk (or a folder was made): list the folders afresh next time. */
export const foldersChanged = () => {
	diskFoldersCache = null;
};

async function walkDirs(): Promise<string[]> {
	const out = new Set<string>();
	for (const tree of TREES) {
		const seen = new Set<string>();
		const visit = async (dir: string, rel: string) => {
			if (await isProtected(dir)) return;
			const real = await realpath(dir).catch(() => null);
			if (!real || seen.has(real)) return;
			seen.add(real);
			for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
				if (!e.isDirectory() && !e.isSymbolicLink()) continue;
				const abs = join(dir, e.name);
				const sub = rel ? `${rel}/${e.name}` : e.name;
				if (excludesEntry(rules(), `${sub}/`) || (await linksIntoData(abs))) continue;
				if (!(await stat(abs).catch(() => null))?.isDirectory()) continue;
				out.add(sub);
				await visit(abs, sub);
			}
		};
		await visit(paths[tree], '');
	}
	return [...out].sort();
}

/** Bring every file under the folder `rel` of a tree ('' for all of it) up to date. */
async function syncTree(tree: Tree, rel: string, followLink?: (abs: string) => Promise<boolean> | boolean) {
	const root = inTree(tree, rel);
	if (!(await lstatOrNull(root))) return;
	for (const sub of await walkFiles(root, rel, followLink)) {
		const fileRel = rel ? `${rel}/${sub}` : sub;
		try {
			await syncFile(tree, fileRel, join(root, sub));
		} catch (e) {
			record({ path: keyOf(tree, fileRel), status: 'failed', message: message(e) });
		}
	}
}

/** Something changed at `rel` in a tree (a file, a folder, or a symlink to either). */
async function syncPath(tree: Tree, rel: string) {
	const abs = within(paths[tree], rel);
	const st = await lstatOrNull(abs);
	// Gone: its item (if any) is hidden until the file comes back or turns up elsewhere.
	if (!st) return;
	if (await reachedThroughDataLink(tree, rel)) return;
	const target = st.isSymbolicLink() ? await stat(abs).catch(() => null) : st;
	if (!target) {
		await writeFailureNote(tree, rel, `Broken symlink (points to ${await readlink(abs)}).`);
		return;
	}
	if (target.isDirectory()) {
		if (!explain(rules(), `${rel}/x`).included) return; // the folder or one above it is excluded
		// A folder that appeared (or a link that was touched): look everywhere inside it.
		const started = Date.now();
		await syncTree(tree, rel);
		if (st.isSymbolicLink()) markChecked(tree, rel, started);
	} else if (target.isFile()) {
		await syncFile(tree, rel, abs);
	}
}

// ---- The watcher's queue ----

const pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let due = 0;

/** Look at `rel` in a tree again after `delay` ms (sooner if something else is due sooner). */
function later(tree: Tree, rel: string, delay = DEBOUNCE_MS) {
	pending.add(keyOf(tree, rel));
	const at = Date.now() + delay;
	if (timer && due <= at) return;
	if (timer) clearTimeout(timer);
	due = at;
	timer = setTimeout(() => {
		timer = null;
		serialize(flush).catch((e) => console.error('[files] sync failed:', e));
	}, delay);
}

async function flush() {
	state.lastSync = new Date().toISOString();
	const all = [...pending].sort();
	pending.clear();
	// A folder covers everything in it.
	const tops = all.filter((p) => !all.some((o) => o !== p && p.startsWith(`${o}/`)));
	for (const key of tops) {
		try {
			await syncPath(...fromKey(key));
		} catch (e) {
			record({ path: key, status: 'failed', message: message(e) });
		}
	}
}

// ---- Rules ----

/**
 * Remove items the rules now exclude (or that are reached through a link into the data folder).
 * Only touches the database, so it runs right away instead of waiting behind indexing.
 */
async function removeExcluded() {
	const r = rules();
	// Items removed from the library are kept on purpose (to be restored); leave them alone.
	const items = db
		.prepare(
			`SELECT id, file_path, coalesce(tree, 'managed') AS tree FROM items WHERE file_path IS NOT NULL AND removed_at IS NULL`
		)
		.all() as { id: number; file_path: string; tree: Tree }[];
	for (const item of items) {
		const why = explain(r, item.file_path);
		let message = `Excluded by rule on line ${why.rule?.line} (${why.rule?.text})`;
		if (why.included) {
			if (!(await reachedThroughDataLink(item.tree, item.file_path))) continue;
			message = "Points into the app's data folder";
		}
		deleteItem(item.id);
		if (state.reconcile) state.reconcile.removed++;
		record({ path: keyOf(item.tree, item.file_path), status: 'removed', message });
	}
}

/**
 * Bring the index in line with the rules: remove items that are now excluded, and index files in
 * both trees (linked folders included) that are now included but not yet indexed. Existing items
 * are not re-checked: that's for the watcher, the startup pass and touching links.
 */
async function reconcile() {
	await removeExcluded();
	for (const tree of TREES) {
		for (const rel of await walkFiles(paths[tree], '')) {
			// Not indexed yet, or removed from the library and now included again (its rule was
			// deleted by hand): index it. A removed item is re-indexed into the same item, so it's
			// restored.
			const existing = getItemByPath(tree, rel);
			if (existing && !existing.removed_at) continue;
			const abs = within(paths[tree], rel);
			if (await failedBefore(tree, rel, abs)) continue;
			if ((await ingestOne(tree, rel, abs)) === 'ok' && getItemByPath(tree, rel)) state.reconcile!.added++;
		}
	}
	state.reconcile!.running = false;
	console.log(`[files] reconciled: ${state.reconcile!.removed} removed, ${state.reconcile!.added} added`);
}

/** Apply the rules now: removals immediately, then newly included files after queued indexing. */
export function reconcileNow(): Promise<void> {
	state.reconcile = { at: new Date().toISOString(), removed: 0, added: 0, running: true };
	void removeExcluded().catch((e) => console.error('[files] removing excluded items failed:', e));
	return serialize(reconcile).catch((e) => console.error('[files] reconcile failed:', e));
}

// ---- Startup ----

/**
 * Catch up with what changed while the app was stopped: every file in both trees, except inside
 * symlinked folders whose link hasn't been touched (or added) since it was last looked inside.
 */
async function startupSync() {
	const started = Date.now();
	// The first time there is no record: don't look inside links (touch one to have it checked).
	const first = getMeta(SYNCED_AT);
	if (!first) setMeta(SYNCED_AT, String(started));
	const followed: [Tree, string][] = [];
	for (const tree of TREES) {
		const since = (rel: string) => Number(getMeta(checkedKey(tree, rel)) ?? first ?? started);
		await syncTree(tree, '', async (abs) => {
			const rel = relative(paths[tree], abs).split(sep).join('/');
			if (((await lstatOrNull(abs))?.mtimeMs ?? 0) <= since(rel)) return false;
			followed.push([tree, rel]);
			return true;
		});
	}
	for (const [tree, rel] of followed) markChecked(tree, rel, started);
	const looked = followed.map(([t, r]) => keyOf(t, r)).join(', ');
	console.log(`[files] startup pass done${looked ? ` (looked inside ${looked})` : ''}`);
}

/**
 * data/inbox is retired. Anything still in it moves to the same place in data/managed, to be
 * indexed there; an entry whose place is taken stays put, with a message.
 */
async function emptyOldInbox() {
	const inbox = join(dataRoot, 'inbox');
	const names = await readdir(inbox).catch(() => null);
	if (!names) return;
	for (const name of names) {
		if (name === '.DS_Store') {
			await rm(join(inbox, name), { force: true });
			continue;
		}
		const dest = within(paths.managed, name);
		if (await lstatOrNull(dest)) {
			console.warn(`[files] data/inbox/${name} not moved: data/managed/${name} already exists`);
			continue;
		}
		await rename(join(inbox, name), dest);
		console.log(`[files] moved data/inbox/${name} to data/managed/${name}`);
		later('managed', name);
	}
	await rmdir(inbox).catch(() => {}); // only once empty
}

/**
 * Re-index files whose items have no hash (asked for by a migration, e.g. SVGs becoming images).
 * Runs once at startup, through the same queue as everything else.
 */
async function reindexUnhashed() {
	const rows = db
		.prepare(
			`SELECT file_path, coalesce(tree, 'managed') AS tree FROM items
			 WHERE sha256 IS NULL AND file_path IS NOT NULL AND removed_at IS NULL`
		)
		.all() as { file_path: string; tree: Tree }[];
	for (const r of rows) {
		const found = await locateFile(r);
		if (found) await ingestOne(r.tree, r.file_path, found.abs);
	}
}

/**
 * Files that failed without getting an item (as unreadable or empty files once did, and PDFs
 * before their text was extracted): their failure notes would stop them being tried again, since
 * the files haven't changed. So drop those notes and index the files again: they get items now,
 * failed or not. Runs at startup; cheap, as every failure has an item now.
 */
async function retryFailuresWithoutItems() {
	const notes = (await readdir(paths.failures, { recursive: true }).catch(() => [] as string[])).filter((f) =>
		f.endsWith('.error')
	);
	for (const note of notes) {
		const [tree, rel] = fromKey(note.slice(0, -'.error'.length).split(sep).join('/'));
		if (!TREES.includes(tree) || getItemByPath(tree, rel)) continue;
		const found = await locateFile({ tree, file_path: rel });
		if (!found) continue;
		await clearFailureNote(tree, rel);
		console.log(`[files] indexing ${keyOf(tree, rel)} again: it failed without an item`);
		await ingestOne(tree, rel, found.abs);
	}
}

/** Watch both trees and the rules file, and catch up. Safe to call again (e.g. after a dev reload). */
export function startSync() {
	const g = globalThis as {
		__libraryInboxWatcher?: FSWatcher;
		__libraryFilesWatcher?: FSWatcher;
		__libraryTreeWatchers?: FSWatcher[];
		__libraryRulesHooked?: boolean;
	};
	g.__libraryInboxWatcher?.close(); // from before the inbox was retired
	g.__libraryFilesWatcher?.close(); // from before data/files was split in two
	for (const w of g.__libraryTreeWatchers ?? []) w.close();
	// Paths come relative to the tree. Inside symlinked folders nothing is reported, except the
	// link itself changing (which is how `touch -h` asks for a folder to be checked).
	g.__libraryTreeWatchers = TREES.map((tree) =>
		watch(paths[tree], { recursive: true }, (_type, name) => {
			foldersChanged(); // a folder may have come or gone
			if (name) later(tree, name.split(sep).join('/'));
		})
	);
	if (!g.__libraryRulesHooked) {
		g.__libraryRulesHooked = true;
		watchRules();
		onRulesChanged(() => {
			foldersChanged(); // excluded folders come or go
			void reconcileNow();
		});
	}
	console.log(`[files] watching ${paths.managed} and ${paths.unmanaged}`);
	// Rules may have been edited while the app was stopped.
	void removeExcluded().catch((e) => console.error('[files] removing excluded items failed:', e));
	serialize(emptyOldInbox).catch((e) => console.error('[files] emptying data/inbox failed:', e));
	serialize(startupSync).catch((e) => console.error('[files] startup pass failed:', e));
	serialize(reindexUnhashed).catch((e) => console.error('[files] re-indexing failed:', e));
	serialize(retryFailuresWithoutItems).catch((e) => console.error('[files] retrying failures failed:', e));
	// Last, so files changed while the server was stopped are re-indexed (with vectors) first.
	serialize(async () => startReembedding()).catch((e) => console.error('[embed] re-embedding failed:', e));
	// After that: describing covers is the slowest, and least needed, work there is.
	serialize(async () => startCovers()).catch((e) => console.error('[covers] describing covers failed:', e));
}

// ---- Describing covers ----

const COVERS_META = 'describe_covers';
/** How long after a file is indexed to look for new covers: an import of many files settles first. */
const COVERS_SETTLE_MS = 60_000;
const COVERS_RETRY_MS = 5 * 60_000;
let coversTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped to stop a pass in progress (its next step sees it). */
let coversRun = 0;

/** Whether covers are being described: off until turned on from the Controls page. */
export const describingCovers = () => getMeta(COVERS_META) === '1';

/** Turn describing covers on (it starts now, and keeps up with new files) or off (it stops). */
export function setDescribingCovers(on: boolean) {
	setMeta(COVERS_META, on ? '1' : '0');
	coversRun++;
	if (coversTimer) clearTimeout(coversTimer);
	coversTimer = null;
	if (state.covers?.running) state.covers.running = false;
	if (on) serialize(async () => startCovers()).catch((e) => console.error('[covers] describing covers failed:', e));
}

function scheduleCovers() {
	if (!describingCovers() || state.covers?.running) return;
	if (coversTimer) clearTimeout(coversTimer);
	coversTimer = setTimeout(() => {
		coversTimer = null;
		void serialize(async () => startCovers());
	}, COVERS_SETTLE_MS);
}

/**
 * Describe the covers that need it, an item at a time, each as its own turn in the queue so new
 * and changed files aren't kept waiting behind it.
 */
function startCovers() {
	if (!describingCovers() || state.covers?.running) return;
	const ids = itemsNeedingCovers();
	if (!ids.length) return;
	const run = ++coversRun;
	const status: CoverStatus = { running: true, total: ids.length, done: 0, stopped: null };
	state.covers = status;
	console.log(`[covers] describing the covers of ${ids.length} items`);
	const step = (i: number) => {
		if (run !== coversRun) return; // turned off, or turned on again (a new pass took over)
		if (i >= ids.length) {
			status.running = false;
			console.log(`[covers] done: ${status.done} items`);
			scheduleCovers(); // files indexed meanwhile
			return;
		}
		serialize(async () => {
			if (run !== coversRun) return;
			const item = getItem(ids[i]);
			const ref = item && !item.removed_at ? coverRef(item) : null;
			if (!item || !ref) return;
			state.current = `describing cover ${i + 1} of ${ids.length}`;
			try {
				const known = db.prepare(`SELECT 1 FROM cover_descriptions WHERE ref = ?`).get(ref);
				if (!known) await describeCover(ref);
				await syncCoverChunk(item.id);
			} finally {
				state.current = null;
			}
		}).then(
			() => {
				status.done++;
				step(i + 1);
			},
			(e) => {
				if (e instanceof ModelError) {
					status.running = false;
					status.stopped = message(e);
					console.error(`[covers] stopped: ${message(e)}. Trying again in five minutes.`);
					coversTimer = setTimeout(() => void serialize(async () => startCovers()), COVERS_RETRY_MS);
					return;
				}
				console.error(`[covers] item ${ids[i]} failed:`, e);
				status.done++;
				step(i + 1);
			}
		);
	};
	step(0);
}

// ---- Re-embedding ----

const REEMBED_RETRY_MS = 60_000;
let reembedTimer: ReturnType<typeof setTimeout> | null = null;

/** Items with chunks that have no vectors: every item with chunks, just after the model changed. */
function itemsNeedingVectors(): number[] {
	return db
		.prepare(
			hasVectorTable()
				? `SELECT DISTINCT c.item_id FROM chunks c
				   WHERE NOT EXISTS (SELECT 1 FROM vec_chunks v WHERE v.chunk_id = c.id) ORDER BY c.item_id`
				: `SELECT DISTINCT item_id FROM chunks ORDER BY item_id`
		)
		.pluck()
		.all() as number[];
}

/**
 * Embed an item's chunks that have no vectors, from the text already there: stored text, or the
 * chunk's range of its file. Nothing is fetched or described again. A file changed since it was
 * indexed is indexed again instead, as its ranges no longer fit it.
 */
async function reembedItem(id: number): Promise<'done' | 'skipped'> {
	const item = getItem(id);
	if (!item) return 'done';
	const chunks = db
		.prepare(
			`SELECT id, text, start, end FROM chunks c WHERE item_id = ?${
				hasVectorTable() ? ' AND NOT EXISTS (SELECT 1 FROM vec_chunks v WHERE v.chunk_id = c.id)' : ''
			} ORDER BY ord`
		)
		.all(id) as { id: number; text: string; start: number | null; end: number | null }[];
	if (!chunks.length) return 'done';

	let fileText = '';
	if (chunks.some((c) => c.start !== null) && item.file_path) {
		const ref = { tree: item.tree ?? 'managed', file_path: item.file_path } as const;
		const file = await readItemFile(ref, item.sha256);
		if (!file) return 'skipped'; // missing: hidden for now, and re-embedded at a later start
		if (!file.current) {
			const found = await locateFile(ref);
			if (!found) return 'skipped';
			await ingestOne(ref.tree, ref.file_path, found.abs);
			return 'done';
		}
		fileText = file.text;
	}
	const texts = chunks.map((c) => (c.start !== null && c.end !== null ? fileText.slice(c.start, c.end) : c.text));
	const vectors = await embed(texts.map((t) => documentPrompt(item.title, t)));
	ensureVectorTable(vectors[0].length);
	const exists = db.prepare(`SELECT 1 FROM chunks WHERE id = ?`);
	const insert = db.prepare(`INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)`);
	db.transaction(() => {
		chunks.forEach((c, i) => {
			// The item may have been removed or re-indexed while this was being embedded.
			if (exists.get(c.id)) insert.run(BigInt(c.id), Buffer.from(new Float32Array(vectors[i]).buffer));
		});
	})();
	return 'done';
}

/**
 * Re-embed every chunk without a vector, an item at a time, each as its own turn in the queue so
 * new and changed files aren't kept waiting behind it. Runs at every start, so a re-embedding cut
 * short carries on; when there's nothing to do it's one quick query.
 */
function startReembedding() {
	if (reembedTimer) clearTimeout(reembedTimer);
	reembedTimer = null;
	const ids = itemsNeedingVectors();
	if (!ids.length) {
		if (state.reembed?.running) state.reembed.running = false;
		return;
	}
	const status: ReembedStatus = {
		running: true, model: config.embed.model, total: ids.length, done: 0, skipped: 0, stopped: null
	};
	state.reembed = status;
	console.log(`[embed] re-embedding ${ids.length} items with ${config.embed.model}`);
	const step = (i: number) => {
		if (i >= ids.length) {
			status.running = false;
			console.log(
				`[embed] re-embedding done: ${status.done} items` +
					(status.skipped ? `, ${status.skipped} skipped (files missing; tried again at the next start)` : '')
			);
			return;
		}
		serialize(async () => {
			state.current = `re-embedding ${i + 1} of ${ids.length}`;
			try {
				return await reembedItem(ids[i]);
			} finally {
				state.current = null;
			}
		}).then(
			(r) => {
				if (r === 'skipped') status.skipped++;
				else status.done++;
				step(i + 1);
			},
			(e) => {
				if (e instanceof ModelError) {
					status.running = false;
					status.stopped = message(e);
					console.error(`[embed] re-embedding stopped: ${message(e)}. Trying again in a minute.`);
					reembedTimer = setTimeout(() => void serialize(async () => startReembedding()), REEMBED_RETRY_MS);
					return;
				}
				console.error(`[embed] re-embedding item ${ids[i]} failed:`, e);
				status.skipped++;
				step(i + 1);
			}
		);
	};
	step(0);
}

// ---- Restoring ----

/**
 * Bring back an item removed from the library: re-index it into the same item, so its places on
 * spaces and its folder are as they were. (For files, delete its exclude rule first.)
 */
export function restoreRemoved(id: number): Promise<{ ok: boolean; message?: string }> {
	return serialize(async () => {
		const item = getItem(id);
		if (!item?.removed_at) return { ok: true }; // already back (re-applying the rules did it)
		try {
			if (item.file_path) {
				const found = await locateFile(item);
				if (!found) return { ok: false, message: `${shownPath(item.tree, item.file_path)} is missing.` };
				const st = await stat(found.abs);
				await indexFile(item.tree ?? 'managed', item.file_path, found.abs);
				stamp(item.id, st);
			} else if (item.unindexed || item.kind === 'folder') {
				// A folder, or a link that couldn't be fetched: no text to index, it only needs to come back.
				db.prepare(`UPDATE items SET removed_at = NULL WHERE id = ?`).run(item.id);
			} else {
				// A link from before links were files: its text was kept.
				await addItem(
					{ kind: item.kind, title: item.title, content: item.content, source: item.source ?? undefined, mime: item.mime ?? undefined },
					item.id
				);
			}
			const path = item.file_path ? keyOf(item.tree ?? 'managed', item.file_path) : item.title;
			record({ path, status: 'ingested', itemId: item.id, message: 'Restored' });
			return { ok: true };
		} catch (e) {
			return { ok: false, message: message(e) };
		}
	});
}

/**
 * Re-index an item's file now (the Re-index button), through the queue. `refetch`: for a link,
 * fetch its page again even though its URL hasn't changed.
 */
export function reindexItem(item: Item, refetch = false): Promise<void> {
	return serialize(() => reindexNow(item, refetch));
}

/** reindexItem's work, for code already in the queue. */
async function reindexNow(item: Item, refetch = false): Promise<void> {
	const found = await locateFile(item);
	if (!found || !item.file_path) throw new Error(`${shownPath(item.tree, item.file_path ?? '')} is missing.`);
	const st = await stat(found.abs);
	const tree = item.tree ?? 'managed';
	const key = keyOf(tree, item.file_path);
	try {
		const r = await indexFile(tree, item.file_path, found.abs, { refetch });
		stamp(r.itemId, st);
		await clearFailureNote(tree, item.file_path);
		record({ path: key, status: r.changed ? 'ingested' : 'unchanged', itemId: r.itemId });
	} catch (e) {
		await failedItem(tree, item.file_path, found.abs, e);
		record({ path: key, status: 'failed', message: message(e) });
		throw e;
	}
}

/** Files edited on their item page are at most this big, so they fit in a text box. */
export const EDITABLE_BYTES = 512 * 1024;

/** The file of an item in data/managed, if it's really there: not reached through a symlink to elsewhere. */
async function ownFileOf(item: Item): Promise<string | null> {
	if (item.tree !== 'managed' || !item.file_path) return null;
	const found = await locateFile(item);
	if (!found) return null;
	const [real, root] = await Promise.all([realpath(found.abs), realpath(paths.managed)]);
	return real.startsWith(root + sep) ? found.abs : null;
}

/**
 * An item's file as text to edit on its item page, with its hash (to tell, when saving, whether it
 * changed meanwhile), or null if it can't be edited there: not in data/managed, bigger than
 * EDITABLE_BYTES, binary, or not UTF-8.
 */
export async function editableText(item: Item): Promise<{ text: string; hash: string } | null> {
	const abs = await ownFileOf(item).catch(() => null);
	if (!abs) return null;
	const st = await stat(abs).catch(() => null);
	if (!st?.isFile() || st.size > EDITABLE_BYTES) return null;
	const bytes = new Uint8Array(await readFile(abs));
	if (looksBinary(bytes)) return null;
	try {
		return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), hash: sha256(bytes) };
	} catch {
		return null;
	}
}

/**
 * Replace the text of an item's file in data/managed (edited on its item page) and index it again.
 * `expectedHash` is the SHA-256 of the file as it was when the editing began: if the file has
 * changed since, nothing is written. Line endings follow the file's: CRLF if it had them.
 */
export function saveEditedFile(item: Item, text: string, expectedHash: string): Promise<void> {
	return serialize(async () => {
		const abs = await ownFileOf(item);
		if (!abs) throw new Error('Only files in data/managed can be edited here.');
		const before = new Uint8Array(await readFile(abs));
		if (sha256(before) !== expectedHash)
			throw new Error('The file changed since you started editing it. Copy your changes, reload the page and edit again.');
		const lf = text.replace(/\r\n?/g, '\n');
		const crlf = new TextDecoder().decode(before.subarray(0, 65536)).includes('\r\n');
		// Written whole under a hidden name (excluded by the default rules), then renamed into place.
		const tmp = join(dirname(abs), `.${basename(abs)}.tmp`);
		await writeFile(tmp, crlf ? lf.replace(/\n/g, '\r\n') : lf);
		await rename(tmp, abs);
		await reindexNow(item);
	});
}

/** Files whose indexing failed because of the model server, so trying again could work. */
export function pendingRetries(): Item[] {
	return db
		.prepare(`SELECT * FROM items WHERE index_retry = 1 AND removed_at IS NULL AND file_path IS NOT NULL ORDER BY id`)
		.all() as Item[];
}

/**
 * Try every pending file again, one at a time, in the background. Stops at the first failure
 * that's the model server's again: the rest would only fail the same way.
 */
export function retryPending(): number {
	const items = pendingRetries();
	if (state.retryAll?.running || !items.length) return 0;
	const run: NonNullable<typeof state.retryAll> = { running: true, total: items.length, done: 0, stopped: null };
	state.retryAll = run;
	void (async () => {
		for (const item of items) {
			try {
				await reindexItem(item);
			} catch (e) {
				if (e instanceof ModelError) {
					run.stopped = message(e);
					break;
				}
			}
			run.done++;
		}
		run.running = false;
	})();
	return items.length;
}

// ---- Uploads, notes, links: files the library writes, in data/managed ----

/** A folder in data/managed, made if need be. */
async function managedFolder(rel: string): Promise<string> {
	const dir = inTree('managed', rel);
	await mkdir(dir, { recursive: true });
	return dir;
}

/** `name` in `folder` of data/managed, numbered if taken: "idea.md", "idea 2.md", ... */
async function freeName(folder: string, name: string): Promise<string> {
	const ext = extname(name);
	const stem = name.slice(0, name.length - ext.length);
	for (let n = 1; ; n++) {
		const candidate = n === 1 ? name : `${stem} ${n}${ext}`;
		if (!(await lstatOrNull(within(paths.managed, folder ? `${folder}/${candidate}` : candidate)))) return candidate;
	}
}

/**
 * Save an uploaded file in data/managed (in `folder`, or at the top) and index it right away,
 * through the same queue and rules as anything put there by hand. A file at the same path is
 * replaced (and re-indexed into the same item). Returns what happened.
 */
export async function saveUpload(file: File, folder = ''): Promise<SyncEvent> {
	const base = basename(file.name) || 'upload';
	const rel = folder ? `${folder}/${base}` : base;
	const abs = join(await managedFolder(folder), base);
	await writeFile(abs, new Uint8Array(await file.arrayBuffer()));
	const now = () => new Date().toISOString();
	const key = keyOf('managed', rel);
	const why = explain(rules(), rel);
	if (!why.included)
		return { path: key, status: 'excluded', message: `Saved, not indexed: rule on line ${why.rule?.line} (${why.rule?.text})`, at: now() };
	return serialize(async () => {
		const before = state.recent[0];
		await syncFile('managed', rel, abs, false);
		const ev = state.recent[0];
		return ev && ev !== before && ev.path === key ? ev : { path: key, status: 'retrying', message: 'Not indexed yet.', at: now() };
	});
}

/**
 * Save a note as a Markdown file in `folder` of data/managed and index it like any other file.
 * Named `name` (blank: the note's first line), with `.md` added unless it ends so, and numbered if
 * taken: "idea.md", "idea 2.md", ... An empty note gets its name as a heading, since an empty
 * file can't be indexed.
 */
export async function saveNote(folder: string, name: string, text: string): Promise<SyncEvent> {
	const firstLine = text.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
	let base = (name.trim() || firstLine.slice(0, 60).trim() || 'note').replace(/[/\\:\0]/g, '-').replace(/^\.+/, '').trim() || 'note';
	if (!/\.md$/i.test(base)) base += '.md';
	const title = base.replace(/\.md$/i, '');
	await managedFolder(folder);
	const file = await freeName(folder, base);
	return saveUpload(new File([text.trim() ? text : `# ${title}\n`], file), folder);
}

/**
 * Add a link: fetch the page, write a .link file for it in `folder` of data/managed (named after
 * its host and path, with `title` or the page's title, and the page's icon as its cover if it
 * declares one), and index it. An image or a PDF is saved there as a file of its own instead.
 * Returns the item's id.
 */
export function saveLink(url: string, title: string | undefined, folder: string): Promise<number | null> {
	return serialize(async () => {
		// Always a .link file, whatever the URL is (a page, a PDF, an image): nothing fetched is kept.
		const fetched = await fetchUrl(url);
		const dir = await managedFolder(folder);
		const at = (name: string) => (folder ? `${folder}/${name}` : name);
		const page = 'why' in fetched ? null : fetched;
		const html = page && /html/i.test(page.type) ? new TextDecoder().decode(page.bytes) : '';
		const cover = page && html ? pageIcon(html, page.finalUrl) : null;
		const name = await freeName(folder, linkFileName(url));
		const text = linkFileText(url, { title: title || htmlToText(html).title || undefined, cover });
		const abs = join(dir, name);
		await writeFile(abs, text);
		const st = await stat(abs);
		const fields = {
			tree: 'managed' as const, rel: at(name), sha256: sha256(new TextEncoder().encode(text)), title, cover, fileTags: [],
			fields: parseLinkFile(text)?.fields ?? ''
		};
		try {
			const itemId = await indexFetchedLink(url, fetched, fields);
			stamp(itemId, st);
			record({ path: keyOf('managed', at(name)), status: 'ingested', itemId });
			return itemId;
		} catch (e) {
			// The model server, most likely. The link is saved all the same, with its card saying why.
			await writeFailureNote('managed', at(name), message(e));
			await failedItem('managed', at(name), abs, e);
			record({ path: keyOf('managed', at(name)), status: 'failed', message: message(e) });
			return null;
		}
	});
}

export function syncStatus() {
	return {
		dirs: [paths.managed, paths.unmanaged],
		current: state.current,
		waiting: pending.size,
		retrying: [...state.attempts.keys()],
		recent: state.recent.slice(0, 20),
		lastSync: state.lastSync,
		reconcile: state.reconcile,
		retryAll: state.retryAll,
		reembed: state.reembed,
		covers: { on: describingCovers(), ...state.covers }
	};
}
