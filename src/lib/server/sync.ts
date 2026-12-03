import { watch, type FSWatcher, type Stats } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Item } from '#lib/types.ts';
import { config } from './config';
import { db, deleteItem, getItem, getItemByPath, getMeta, setMeta } from './db';
import { addItem, detectKind, indexFile, sha256, UnsupportedFileError } from './ingest';
import { locateFile, ownedFile, paths, within } from './paths';
import { excludesEntry, explain, onRulesChanged, rules, watchRules } from './rules';

/**
 * Keeps the index in step with data/files: put files, folders, or symlinks to either anywhere
 * under it, and they're indexed.
 *
 * - data/files is watched. A file that appears or changes is indexed once it has stopped
 *   changing; one whose size and modification time match what was indexed is skipped, and one
 *   whose SHA-256 matches is only re-stamped, not re-indexed.
 * - A file that turns up with the same SHA-256 as an item whose file has gone missing is that
 *   file moved or renamed: the item follows it, keeping its places on spaces.
 * - Files that disappear aren't deleted from the index: their items are hidden until the files
 *   come back (or turn up elsewhere, as above).
 * - Symlinked folders aren't watched inside (they may be busy repositories). Touching the link
 *   itself (`touch -h data/files/<link>`) has it checked: new and changed files are indexed. At
 *   startup, only links touched or added since the last startup are looked inside.
 * - Symlinks that point into the app's data folder are never followed.
 * - data/index-rules.txt decides what is indexed. When the rules change, the library is
 *   reconciled: items now excluded are removed from the index, files now included are indexed.
 * - Files that can't be indexed stay where they are, with a `<path>.error` note in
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
/** When a symlinked folder was last looked inside (ms), by its path under data/files. */
const checkedKey = (rel: string) => `link_checked:${rel}`;
const markChecked = (rel: string, at: number) => setMeta(checkedKey(rel), String(at));

export interface SyncEvent {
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
	reconcile: null as null | { at: string; removed: number; added: number; running: boolean }
};

function record(e: Omit<SyncEvent, 'at'>) {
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

/** True if any folder or link along `rel` (a path under data/files) is a symlink into data. */
async function reachedThroughDataLink(rel: string): Promise<boolean> {
	const parts = rel.split('/');
	for (let i = 1; i <= parts.length; i++) {
		if (await linksIntoData(join(paths.files, ...parts.slice(0, i)))) return true;
	}
	return false;
}

// ---- Failure notes ----

async function writeFailureNote(rel: string, text: string) {
	const note = within(paths.failures, `${rel}.error`);
	await mkdir(dirname(note), { recursive: true });
	await writeFile(note, `${new Date().toISOString()}\n${text}\n`);
}

const clearFailureNote = (rel: string) => rm(within(paths.failures, `${rel}.error`), { force: true });

/** True if the file already failed and hasn't changed since (so retrying would fail again). */
async function failedBefore(rel: string, abs: string): Promise<boolean> {
	const note = await stat(within(paths.failures, `${rel}.error`)).catch(() => null);
	const file = await stat(abs).catch(() => null);
	return !!note && !!file && file.mtimeMs <= note.mtimeMs;
}

// ---- Indexing one file ----

/** What was indexed, so an unchanged file can be skipped without reading it. */
function stamp(itemId: number, st: Stats) {
	db.prepare(`UPDATE items SET file_size = ?, file_mtime = ? WHERE id = ?`).run(st.size, st.mtimeMs, itemId);
}

/** Index one file. `rel` is its path under data/files; `abs` where it is (possibly through links). */
async function ingestOne(rel: string, abs: string): Promise<'ok' | 'retry' | 'failed'> {
	// The rules may have changed since this file was queued (e.g. while a big folder is indexing).
	// Skipped quietly: a newly excluded folder can hold thousands of files.
	if (!explain(rules(), rel).included) return 'ok';
	state.current = rel;
	try {
		const st = await stat(abs); // before reading: a change made meanwhile is picked up next time
		const r = await indexFile(rel, abs);
		stamp(r.itemId, st);
		state.attempts.delete(rel);
		await clearFailureNote(rel);
		const after = explain(rules(), rel);
		if (!after.included) {
			// Excluded while it was being indexed.
			deleteItem(r.itemId);
			record({ path: rel, status: 'removed', message: `Excluded by rule on line ${after.rule?.line}` });
			return 'ok';
		}
		record({ path: rel, status: r.changed ? 'ingested' : 'unchanged', itemId: r.itemId });
		return 'ok';
	} catch (e) {
		const attempt = (state.attempts.get(rel) ?? 0) + 1;
		if (!(e instanceof UnsupportedFileError) && attempt < MAX_ATTEMPTS) {
			state.attempts.set(rel, attempt);
			record({ path: rel, status: 'retrying', message: `${message(e)} (attempt ${attempt})` });
			return 'retry';
		}
		state.attempts.delete(rel);
		const text = attempt > 1 ? `Gave up after ${attempt} attempts: ${message(e)}` : message(e);
		await writeFailureNote(rel, text);
		record({ path: rel, status: 'failed', message: text });
		return 'failed';
	} finally {
		state.current = null;
	}
}

/**
 * A new file that is an existing item's file moved or renamed: same SHA-256 as an item whose
 * file is gone. The item follows it (same id, so its cards and arrows stay). True if adopted.
 */
async function adoptMoved(rel: string, abs: string, st: Stats): Promise<boolean> {
	const hash = sha256(new Uint8Array(await readFile(abs)));
	const candidates = (
		db.prepare(`SELECT * FROM items WHERE sha256 = ? AND file_path IS NOT NULL AND removed_at IS NULL`).all(hash) as Item[]
	)
		// The same name first: a file moved rather than another copy renamed.
		.sort((a, b) => Number(basename(b.file_path!) === basename(rel)) - Number(basename(a.file_path!) === basename(rel)));
	for (const item of candidates) {
		if (await locateFile(item.file_path!)) continue; // still there: this is a copy
		const name = basename(rel);
		// The title follows the file name, unless it came from somewhere else (front matter).
		const title = item.title === basename(item.file_path!) ? name : item.title;
		db.prepare(`UPDATE items SET file_path = ?, title = ?, kind = ? WHERE id = ?`).run(rel, title, detectKind(name), item.id);
		stamp(item.id, st);
		await clearFailureNote(rel);
		record({ path: rel, status: 'moved', itemId: item.id, message: `from ${item.file_path}` });
		return true;
	}
	return false;
}

/** Bring one file's item up to date. */
async function syncFile(rel: string, abs: string, settle = true): Promise<void> {
	if (!explain(rules(), rel).included) return;
	const st = await stat(abs).catch(() => null);
	if (!st?.isFile()) return;
	if (settle && Date.now() - st.mtimeMs < SETTLE_MS) return later(rel, SETTLE_MS);
	const existing = getItemByPath(rel);
	// Unchanged since it was indexed. (A removed item whose file is included again, because its
	// rule was deleted by hand, is re-indexed below: that restores it.)
	if (existing && !existing.removed_at && existing.file_size === st.size && existing.file_mtime === st.mtimeMs) return;
	if (await failedBefore(rel, abs)) return;
	if (!existing && (await adoptMoved(rel, abs, st))) return;
	if ((await ingestOne(rel, abs)) === 'retry') later(rel, RETRY_MS);
}

// ---- Walking folders ----

/**
 * Included files under a directory. `prefix` is its path under data/files, used for the rules.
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

/** Bring every file under the folder `rel` ('' for all of data/files) up to date. */
async function syncTree(rel: string, followLink?: (abs: string) => Promise<boolean> | boolean) {
	const root = rel ? within(paths.files, rel) : paths.files;
	for (const sub of await walkFiles(root, rel, followLink)) {
		const fileRel = rel ? `${rel}/${sub}` : sub;
		try {
			await syncFile(fileRel, join(root, sub));
		} catch (e) {
			record({ path: fileRel, status: 'failed', message: message(e) });
		}
	}
}

/** Something changed at `rel` (a file, a folder, or a symlink to either). */
async function syncPath(rel: string) {
	const abs = within(paths.files, rel);
	const st = await lstatOrNull(abs);
	// Gone: its item (if any) is hidden until the file comes back or turns up elsewhere.
	if (!st) return;
	if (await reachedThroughDataLink(rel)) return;
	const target = st.isSymbolicLink() ? await stat(abs).catch(() => null) : st;
	if (!target) {
		await writeFailureNote(rel, `Broken symlink (points to ${await readlink(abs)}).`);
		return;
	}
	if (target.isDirectory()) {
		if (!explain(rules(), `${rel}/x`).included) return; // the folder or one above it is excluded
		// A folder that appeared (or a link that was touched): look everywhere inside it.
		const started = Date.now();
		await syncTree(rel);
		if (st.isSymbolicLink()) markChecked(rel, started);
	} else if (target.isFile()) {
		await syncFile(rel, abs);
	}
}

// ---- The watcher's queue ----

const pending = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;
let due = 0;

/** Look at `rel` again after `delay` ms (sooner if something else is due sooner). */
function later(rel: string, delay = DEBOUNCE_MS) {
	pending.add(rel);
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
	for (const rel of tops) {
		try {
			await syncPath(rel);
		} catch (e) {
			record({ path: rel, status: 'failed', message: message(e) });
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
	const items = db.prepare(`SELECT id, file_path FROM items WHERE file_path IS NOT NULL AND removed_at IS NULL`).all() as {
		id: number;
		file_path: string;
	}[];
	for (const item of items) {
		const why = explain(r, item.file_path);
		let message = `Excluded by rule on line ${why.rule?.line}`;
		if (why.included) {
			if (!(await reachedThroughDataLink(item.file_path))) continue;
			message = "Points into the app's data folder";
		}
		deleteItem(item.id);
		if (state.reconcile) state.reconcile.removed++;
		record({ path: item.file_path, status: 'removed', message });
	}
}

/**
 * Bring the index in line with the rules: remove items that are now excluded, and index files in
 * data/files (linked folders included) that are now included but not yet indexed. Existing items
 * are not re-checked: that's for the watcher, the startup pass and touching links.
 */
async function reconcile() {
	await removeExcluded();
	for (const rel of await walkFiles(paths.files, '')) {
		// Not indexed yet, or removed from the library and now included again (its rule was deleted
		// by hand): index it. A removed item is re-indexed into the same item, so it's restored.
		const existing = getItemByPath(rel);
		if (existing && !existing.removed_at) continue;
		const abs = within(paths.files, rel);
		if (await failedBefore(rel, abs)) continue;
		if ((await ingestOne(rel, abs)) === 'ok' && getItemByPath(rel)) state.reconcile!.added++;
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
 * Catch up with what changed while the app was stopped: every file in data/files, except inside
 * symlinked folders whose link hasn't been touched (or added) since it was last looked inside.
 */
async function startupSync() {
	const started = Date.now();
	// The first time there is no record: don't look inside links (touch one to have it checked).
	const first = getMeta(SYNCED_AT);
	if (!first) setMeta(SYNCED_AT, String(started));
	const since = (rel: string) => Number(getMeta(checkedKey(rel)) ?? first ?? started);
	const followed: string[] = [];
	await syncTree('', async (abs) => {
		const rel = relative(paths.files, abs).split(sep).join('/');
		if (((await lstatOrNull(abs))?.mtimeMs ?? 0) <= since(rel)) return false;
		followed.push(rel);
		return true;
	});
	for (const rel of followed) markChecked(rel, started);
	console.log(`[files] startup pass done${followed.length ? ` (looked inside ${followed.join(', ')})` : ''}`);
}

/**
 * data/inbox is retired. Anything still in it moves to the same place in data/files, to be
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
		const dest = within(paths.files, name);
		if (await lstatOrNull(dest)) {
			console.warn(`[files] data/inbox/${name} not moved: data/files/${name} already exists`);
			continue;
		}
		await rename(join(inbox, name), dest);
		console.log(`[files] moved data/inbox/${name} to data/files/${name}`);
		later(name);
	}
	await rmdir(inbox).catch(() => {}); // only once empty
}

/**
 * Re-index files whose items have no hash (asked for by a migration, e.g. SVGs becoming images).
 * Runs once at startup, through the same queue as everything else.
 */
async function reindexUnhashed() {
	const rows = db
		.prepare(`SELECT file_path FROM items WHERE sha256 IS NULL AND file_path IS NOT NULL AND removed_at IS NULL`)
		.pluck()
		.all() as string[];
	for (const rel of rows) {
		const found = await locateFile(rel);
		if (found) await ingestOne(rel, found.abs);
	}
}

/**
 * PDFs used to fail as binary files; now their text is extracted. Their failure notes would stop
 * them being tried again (the files haven't changed), so drop those notes and index the files.
 * Runs at startup; cheap once there are no such notes.
 */
async function retryPdfFailures() {
	const notes = (await readdir(paths.failures, { recursive: true }).catch(() => [] as string[])).filter((f) =>
		f.toLowerCase().endsWith('.pdf.error')
	);
	for (const note of notes) {
		const rel = note.slice(0, -'.error'.length).split(sep).join('/');
		const text = await readFile(join(paths.failures, note), 'utf8').catch(() => '');
		if (!text.includes('Unsupported binary file type')) continue;
		const found = await locateFile(rel);
		if (!found || getItemByPath(rel)) continue;
		await clearFailureNote(rel);
		console.log(`[files] retrying ${rel}: PDFs are supported now`);
		await ingestOne(rel, found.abs);
	}
}

/** Watch data/files and the rules file, and catch up. Safe to call again (e.g. after a dev reload). */
export function startSync() {
	const g = globalThis as { __libraryInboxWatcher?: FSWatcher; __libraryFilesWatcher?: FSWatcher; __libraryRulesHooked?: boolean };
	g.__libraryInboxWatcher?.close(); // from before the inbox was retired
	g.__libraryFilesWatcher?.close();
	// Paths come relative to data/files. Inside symlinked folders nothing is reported, except
	// the link itself changing (which is how `touch -h` asks for a folder to be checked).
	g.__libraryFilesWatcher = watch(paths.files, { recursive: true }, (_type, name) => {
		if (name) later(name.split(sep).join('/'));
	});
	if (!g.__libraryRulesHooked) {
		g.__libraryRulesHooked = true;
		watchRules();
		onRulesChanged(() => void reconcileNow());
	}
	console.log(`[files] watching ${paths.files}`);
	// Rules may have been edited while the app was stopped.
	void removeExcluded().catch((e) => console.error('[files] removing excluded items failed:', e));
	serialize(emptyOldInbox).catch((e) => console.error('[files] emptying data/inbox failed:', e));
	serialize(startupSync).catch((e) => console.error('[files] startup pass failed:', e));
	serialize(reindexUnhashed).catch((e) => console.error('[files] re-indexing failed:', e));
	serialize(retryPdfFailures).catch((e) => console.error('[files] retrying PDFs failed:', e));
}

// ---- Restoring, uploads, notes ----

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
				const found = await locateFile(item.file_path);
				if (!found) return { ok: false, message: `data/files/${item.file_path} is missing.` };
				const st = await stat(found.abs);
				await indexFile(item.file_path, found.abs);
				stamp(item.id, st);
			} else if (item.unindexed || item.kind === 'folder') {
				// A folder, or a link that couldn't be fetched: no text to index, it only needs to come back.
				db.prepare(`UPDATE items SET removed_at = NULL WHERE id = ?`).run(item.id);
			} else {
				// A link: its text was kept.
				await addItem(
					{ kind: item.kind, title: item.title, content: item.content, source: item.source ?? undefined, mime: item.mime ?? undefined },
					item.id
				);
			}
			record({ path: item.file_path ?? item.title, status: 'ingested', itemId: item.id, message: 'Restored' });
			return { ok: true };
		} catch (e) {
			return { ok: false, message: message(e) };
		}
	});
}

/** A folder in data/files the library may write into: really inside it, not through a symlink. */
async function writableFolder(rel: string): Promise<string> {
	const dir = rel ? within(paths.files, rel) : paths.files;
	await mkdir(dir, { recursive: true });
	const [root, real] = await Promise.all([realpath(paths.files), realpath(dir)]);
	const back = relative(root, real);
	if (back.startsWith('..') || isAbsolute(back)) throw new Error(`data/files/${rel} is a linked folder; not writing into it.`);
	return dir;
}

/**
 * Save an uploaded file in data/files (in `folder`, or at the top) and index it right away,
 * through the same queue and rules as anything put there by hand. A file of the library's own
 * at the same path is replaced (and re-indexed into the same item). Returns what happened.
 */
export async function saveUpload(file: File, folder = ''): Promise<SyncEvent> {
	const base = basename(file.name) || 'upload';
	const rel = folder ? `${folder}/${base}` : base;
	const dir = await writableFolder(folder);
	const abs = join(dir, base);
	if ((await lstatOrNull(abs)) && !(await ownedFile(rel)))
		throw new Error(`data/files/${rel} already exists and isn't a file of the library's own.`);
	await writeFile(abs, new Uint8Array(await file.arrayBuffer()));
	const now = () => new Date().toISOString();
	const why = explain(rules(), rel);
	if (!why.included)
		return { path: rel, status: 'excluded', message: `Saved, not indexed: rule on line ${why.rule?.line}`, at: now() };
	return serialize(async () => {
		const before = state.recent[0];
		await syncFile(rel, abs, false);
		const ev = state.recent[0];
		return ev && ev !== before && ev.path === rel ? ev : { path: rel, status: 'retrying', message: 'Not indexed yet.', at: now() };
	});
}

const NOTES = 'notes';

/**
 * Save pasted text as a file under data/files/notes/ and index it like any other file. `fileName`
 * is made safe and, if taken, numbered: "idea.md", "idea 2.md", ...
 */
export async function saveNote(fileName: string, text: string): Promise<SyncEvent> {
	const safe = fileName.replace(/[/\\:\0]/g, '-').replace(/^\.+/, '').trim() || 'note.txt';
	const ext = extname(safe);
	const stem = safe.slice(0, safe.length - ext.length);
	for (let n = 1; ; n++) {
		const name = n === 1 ? safe : `${stem} ${n}${ext}`;
		if (await lstatOrNull(within(paths.files, `${NOTES}/${name}`))) continue;
		return saveUpload(new File([text], name), NOTES);
	}
}

export function syncStatus() {
	return {
		dir: paths.files,
		current: state.current,
		waiting: pending.size,
		retrying: [...state.attempts.keys()],
		recent: state.recent.slice(0, 20),
		lastSync: state.lastSync,
		reconcile: state.reconcile
	};
}
