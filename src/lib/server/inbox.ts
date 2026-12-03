import { watch, readdirSync, type FSWatcher, type Stats } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { config } from './config';
import { db, deleteItem, getItem, getItemByPath } from './db';
import { addItem, indexFile, UnsupportedFileError } from './ingest';
import { locateFile, paths, within } from './paths';
import { excludesEntry, explain, onRulesChanged, rules, watchRules } from './rules';

/**
 * Ingests whatever is dropped into data/inbox: files, directories, and symlinks to either.
 *
 * - Ingested entries MOVE (never copy) to the same relative path under data/files, so
 *   data/inbox/foo/bar.md becomes data/files/foo/bar.md. Symlinks move as symlinks.
 * - Symlinks that point into the app's data folder are never followed (that's already in the
 *   library, or is the database); they move to data/files unindexed, like excluded entries.
 * - Real directories are processed file by file. A symlink to a directory is indexed through the
 *   link and then moved as a single link.
 * - data/index-rules.txt decides what is indexed. Excluded entries still move to data/files (they
 *   are yours), just unindexed; excluded folders are never descended into.
 * - Files that can't be ingested move to data/failures with a `<name>.error` note. (For files
 *   inside a symlinked directory only the note is written; the link itself still moves.)
 * - Transient errors (e.g. Ollama not running) leave the entry in the inbox to retry; after
 *   MAX_ATTEMPTS it is treated as a failure.
 * - Dropping something at a path that already exists in data/files replaces it and re-indexes the
 *   same item, unless its SHA-256 matches what was indexed, in which case nothing is redone.
 * - When the rules change, the library is reconciled: items now excluded are removed from the
 *   index, and files in data/files now included are indexed.
 */

const SETTLE_MS = 2000; // files modified more recently than this may still be copying
const DEBOUNCE_MS = 1000;
const RETRY_MS = 30_000;
const MAX_ATTEMPTS = 3;

export interface InboxEvent {
	path: string;
	status: 'ingested' | 'unchanged' | 'failed' | 'retrying' | 'excluded' | 'removed';
	itemId?: number;
	message?: string;
	at: string;
}

const state = {
	current: null as string | null,
	recent: [] as InboxEvent[],
	attempts: new Map<string, number>(),
	lastScan: null as string | null,
	reconcile: null as null | { at: string; removed: number; added: number; running: boolean }
};

function record(e: Omit<InboxEvent, 'at'>) {
	state.recent.unshift({ ...e, at: new Date().toISOString() });
	state.recent.length = Math.min(state.recent.length, 50);
	console.log(`[inbox] ${e.status} ${e.path}${e.message ? `: ${e.message}` : ''}`);
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const lstatOrNull = (p: string) => lstat(p).catch(() => null);

/** Ingestion runs one entry at a time so the models aren't asked to do several things at once. */
let chain: Promise<unknown> = Promise.resolve();
function serialize<T>(fn: () => Promise<T>): Promise<T> {
	const run = chain.then(fn);
	chain = run.catch(() => {});
	return run;
}

/**
 * Folders that must never be walked, even through a symlink: the app's data folder (which holds
 * the inbox, the database and possibly secrets) and its inbox/failures folders.
 */
let protectedDirs: Set<string> | null = null;
async function isProtected(dir: string): Promise<boolean> {
	protectedDirs ??= new Set(
		await Promise.all(
			[resolve(config.dataDir), paths.inbox, paths.failures].map((p) => realpath(p).catch(() => p))
		)
	);
	return protectedDirs.has(await realpath(dir).catch(() => dir));
}

const dataRoot = resolve(config.dataDir);
let realDataRoot: string | null = null;
const inData = (p: string, root: string) => p === root || p.startsWith(root + sep);

/**
 * True if `abs` is a symlink that points into the data folder, either directly (the link's own
 * target) or once all links are resolved.
 */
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

async function moveEntry(fromRoot: string, toRoot: string, rel: string) {
	const src = within(fromRoot, rel);
	const dest = within(toRoot, rel);
	await mkdir(dirname(dest), { recursive: true });
	const existing = await lstatOrNull(dest);
	if (existing?.isDirectory())
		throw new Error(`Can't replace the directory ${dest} with a file or link.`);
	if (existing) await unlink(dest);
	await rename(src, dest);
}

async function writeFailureNote(rel: string, text: string) {
	const note = within(paths.failures, `${rel}.error`);
	await mkdir(dirname(note), { recursive: true });
	await writeFile(note, `${new Date().toISOString()}\n${text}\n`);
}

const clearFailureNote = (rel: string) =>
	rm(within(paths.failures, `${rel}.error`), { force: true });

/** True if the file already failed and hasn't changed since (so retrying would fail again). */
async function failedBefore(rel: string, abs: string): Promise<boolean> {
	const note = await stat(within(paths.failures, `${rel}.error`)).catch(() => null);
	const file = await stat(abs).catch(() => null);
	return !!note && !!file && file.mtimeMs <= note.mtimeMs;
}

/** Move an entry from the inbox to data/failures with a note; used for unexpected errors. */
async function quarantine(rel: string, e: unknown) {
	record({ path: rel, status: 'failed', message: message(e) });
	try {
		await writeFailureNote(rel, message(e));
		await moveEntry(paths.inbox, paths.failures, rel);
	} catch (moveError) {
		console.error(`[inbox] could not move ${rel} to failures:`, moveError);
	}
}

/** Index one file. `rel` is its path under data/files once moved; `abs` is where it is now. */
async function ingestOne(rel: string, abs: string): Promise<'ok' | 'retry' | 'failed'> {
	// The rules may have changed since this file was queued (e.g. while a big folder is ingesting).
	// Skipped quietly: a newly excluded folder can hold thousands of files.
	if (!explain(rules(), rel).included) return 'ok';
	state.current = rel;
	try {
		const r = await indexFile(rel, abs);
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

function settling(st: Stats) {
	return Date.now() - st.mtimeMs < SETTLE_MS;
}

/**
 * Included files under a directory, following symlinks. `prefix` is the directory's path under
 * data/files, used for the rules. Skips excluded folders and files, protected folders and cycles.
 */
async function walkFiles(root: string, prefix: string): Promise<string[]> {
	const out: string[] = [];
	const seen = new Set<string>();
	async function visit(dir: string, sub: string) {
		if (await isProtected(dir)) return;
		const real = await realpath(dir);
		if (seen.has(real)) return;
		seen.add(real);
		for (const name of (await readdir(dir)).sort()) {
			const childSub = sub ? `${sub}/${name}` : name;
			const relPath = prefix ? `${prefix}/${childSub}` : childSub;
			if (await linksIntoData(join(dir, name))) continue;
			const st = await stat(join(dir, name)).catch(() => null);
			if (st?.isDirectory()) {
				if (!excludesEntry(rules(), `${relPath}/`)) await visit(join(dir, name), childSub);
			} else if (st?.isFile() && !excludesEntry(rules(), relPath)) {
				out.push(childSub);
			}
		}
	}
	await visit(root, '');
	return out;
}

/** Move an excluded inbox entry to data/files as-is, without indexing it. */
async function moveExcluded(rel: string, why?: string) {
	await moveEntry(paths.inbox, paths.files, rel);
	const message = why ?? `Rule on line ${explain(rules(), rel).rule?.line ?? '?'}`;
	record({ path: rel, status: 'excluded', message });
}

const DATA_LINK = "Points into the app's data folder";

/** Ingest a single file (or a symlink to one) and move it on. Returns false if it should be retried. */
async function processFile(rel: string, abs: string, settle: boolean): Promise<boolean> {
	if (settle && settling(await stat(abs))) {
		scheduleScan(SETTLE_MS);
		return false;
	}
	const r = await ingestOne(rel, abs);
	if (r === 'ok') await moveEntry(paths.inbox, paths.files, rel);
	if (r === 'failed') await moveEntry(paths.inbox, paths.failures, rel);
	return r !== 'retry';
}

async function processLink(rel: string, abs: string, settle: boolean): Promise<boolean> {
	if (await linksIntoData(abs)) return moveExcluded(rel, DATA_LINK).then(() => true);
	const target = await stat(abs).catch(() => null);
	if (!target) {
		const text = `Broken symlink (points to ${await readlink(abs)}).`;
		await writeFailureNote(rel, text);
		await moveEntry(paths.inbox, paths.failures, rel);
		record({ path: rel, status: 'failed', message: text });
		return true;
	}
	if (target.isFile()) {
		if (excludesEntry(rules(), rel)) return moveExcluded(rel).then(() => true);
		return processFile(rel, abs, settle);
	}
	if (!target.isDirectory()) return true;
	if (excludesEntry(rules(), `${rel}/`)) return moveExcluded(rel).then(() => true);

	let retry = false;
	for (const sub of await walkFiles(abs, rel)) {
		const fileRel = join(rel, sub);
		const fileAbs = join(abs, sub);
		if (settle && settling(await stat(fileAbs))) {
			scheduleScan(SETTLE_MS);
			retry = true;
			continue;
		}
		if (await failedBefore(fileRel, fileAbs)) continue;
		if ((await ingestOne(fileRel, fileAbs)) === 'retry') retry = true;
	}
	if (retry) return false; // move the link once everything under it is done
	await moveEntry(paths.inbox, paths.files, rel);
	return true;
}

/** Process an inbox entry at `rel` (relative to data/inbox). Returns false if work remains. */
async function processPath(rel: string, settle = true): Promise<boolean> {
	const abs = within(paths.inbox, rel);
	const st = await lstatOrNull(abs);
	if (!st) return true;
	if (basename(rel) === '.DS_Store') {
		await rm(abs, { force: true }); // Finder litter; would keep directories from emptying
		return true;
	}
	if (st.isSymbolicLink()) return processLink(rel, abs, settle);
	if (st.isFile()) {
		if (excludesEntry(rules(), rel)) return moveExcluded(rel).then(() => true);
		return processFile(rel, abs, settle);
	}
	if (!st.isDirectory()) return true;
	if (excludesEntry(rules(), `${rel}/`)) return moveExcluded(rel).then(() => true);

	let done = true;
	for (const child of (await readdir(abs)).sort()) {
		try {
			if (!(await processPath(join(rel, child), settle))) done = false;
		} catch (e) {
			await quarantine(join(rel, child), e);
		}
	}
	if (done) await rmdir(abs).catch(() => {}); // only succeeds once empty
	return done;
}

async function scan() {
	state.lastScan = new Date().toISOString();
	for (const name of (await readdir(paths.inbox)).sort()) {
		try {
			await processPath(name);
		} catch (e) {
			await quarantine(name, e);
		}
	}
	if (state.attempts.size) scheduleScan(RETRY_MS);
}

/**
 * Remove items the rules now exclude (or that are reached through a link into the data folder).
 * Only touches the database, so it runs right away instead of waiting behind ingestion.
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
			message = DATA_LINK;
		}
		deleteItem(item.id);
		if (state.reconcile) state.reconcile.removed++;
		record({ path: item.file_path, status: 'removed', message });
	}
}

/**
 * Bring the index in line with the rules: remove items that are now excluded, and index files in
 * data/files that are now included but not yet indexed. Existing items are not re-hashed.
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
	console.log(`[inbox] reconciled: ${state.reconcile!.removed} removed, ${state.reconcile!.added} added`);
}

let timer: ReturnType<typeof setTimeout> | null = null;
function scheduleScan(delay = DEBOUNCE_MS) {
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		timer = null;
		serialize(scan).catch((e) => console.error('[inbox] scan failed:', e));
	}, delay);
}

/** Re-apply the rules to the whole library (also runs automatically when the rules change). */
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
 * Only files still in data/files or the inbox: anything moved to data/failures is yours to put
 * back. Runs at startup; cheap once there are no such notes.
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
		console.log(`[inbox] retrying ${rel}: PDFs are supported now`);
		await ingestOne(rel, found.abs);
	}
}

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
				await indexFile(item.file_path, found.abs);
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

/** Apply the rules now: removals immediately, then newly included files after queued ingestion. */
export function reconcileNow(): Promise<void> {
	state.reconcile = { at: new Date().toISOString(), removed: 0, added: 0, running: true };
	void removeExcluded().catch((e) => console.error('[inbox] removing excluded items failed:', e));
	return serialize(reconcile).catch((e) => console.error('[inbox] reconcile failed:', e));
}

/** Watch data/inbox and the rules file. Safe to call again (e.g. after a dev reload). */
export function startInbox() {
	const g = globalThis as { __libraryInboxWatcher?: FSWatcher; __libraryRulesHooked?: boolean };
	g.__libraryInboxWatcher?.close();
	g.__libraryInboxWatcher = watch(paths.inbox, { recursive: true }, () => scheduleScan());
	if (!g.__libraryRulesHooked) {
		g.__libraryRulesHooked = true;
		watchRules();
		onRulesChanged(() => void reconcileNow());
	}
	console.log(`[inbox] watching ${paths.inbox}`);
	// Rules may have been edited while the app was stopped.
	void removeExcluded().catch((e) => console.error('[inbox] removing excluded items failed:', e));
	scheduleScan(0);
	serialize(reindexUnhashed).catch((e) => console.error('[inbox] re-indexing failed:', e));
	serialize(retryPdfFailures).catch((e) => console.error('[inbox] retrying PDFs failed:', e));
}

/**
 * Put an uploaded file into the inbox and ingest it right away, through the same queue and rules
 * as anything dropped there by hand. Returns what happened to it.
 */
export async function ingestUpload(file: File, folder = ''): Promise<InboxEvent> {
	const base = basename(file.name) || 'upload';
	const name = folder ? `${folder}/${base}` : base;
	const abs = within(paths.inbox, name);
	if (await lstatOrNull(abs)) throw new Error(`"${name}" is already waiting in the inbox.`);
	await mkdir(dirname(abs), { recursive: true });
	await writeFile(abs, new Uint8Array(await file.arrayBuffer()));
	return serialize(async () => {
		try {
			await processPath(name, false);
		} catch (e) {
			await quarantine(name, e);
		}
		return (
			state.recent.find((e) => e.path === name) ?? {
				path: name, status: 'retrying', message: 'Still in the inbox.', at: new Date().toISOString()
			}
		);
	});
}

const NOTES = 'notes';

/**
 * Save pasted text as a file under data/files/notes/ and index it like any other file. `fileName`
 * is made safe and, if taken, numbered: "idea.md", "idea 2.md", ...
 */
export async function ingestNote(fileName: string, text: string): Promise<InboxEvent> {
	const safe = fileName.replace(/[/\\:\0]/g, '-').replace(/^\.+/, '').trim() || 'note.txt';
	const ext = extname(safe);
	const stem = safe.slice(0, safe.length - ext.length);
	for (let n = 1; ; n++) {
		const name = n === 1 ? safe : `${stem} ${n}${ext}`;
		const rel = `${NOTES}/${name}`;
		if ((await lstatOrNull(within(paths.files, rel))) || (await lstatOrNull(within(paths.inbox, rel))))
			continue;
		return ingestUpload(new File([text], name), NOTES);
	}
}

export function inboxStatus() {
	let waiting: string[] = [];
	try {
		waiting = readdirSync(paths.inbox).filter((n) => n !== '.DS_Store').sort();
	} catch {
		/* inbox missing; reported as empty */
	}
	return {
		dir: paths.inbox,
		waiting,
		current: state.current,
		retrying: [...state.attempts.keys()],
		recent: state.recent.slice(0, 20),
		lastScan: state.lastScan,
		reconcile: state.reconcile
	};
}
