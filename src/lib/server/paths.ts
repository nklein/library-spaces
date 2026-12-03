import { statSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { config } from './config';

const root = resolve(config.dataDir);

/**
 * data/inbox     drop files, directories, or symlinks to either here
 * data/files     entries move here once ingested, keeping their relative paths
 * data/failures  entries that could not be ingested, each with a `<name>.error` note
 * data/thumbs    small copies of large images for cards, made on demand
 *
 * inbox/x, files/x and failures/x sit at the same depth, so moving a relative symlink between
 * them keeps it pointing at the same target.
 */
export const paths = {
	inbox: join(root, 'inbox'),
	files: join(root, 'files'),
	failures: join(root, 'failures'),
	/** Thumbnails of large images, made on demand; safe to delete. */
	thumbs: join(root, 'thumbs')
};

/**
 * Resolve a path relative to one of the data directories, refusing anything that escapes it
 * lexically (`..`, absolute paths). Symlinks inside may point anywhere; that's intended.
 */
export function within(base: string, rel: string): string {
	const abs = resolve(base, rel);
	const back = relative(base, abs);
	if (!back || back.startsWith('..') || isAbsolute(back) || back.split(sep).includes('..'))
		throw new Error(`Path escapes ${base}: ${rel}`);
	return abs;
}

/**
 * Where an item's file is now: normally data/files, but files under a symlinked folder stay
 * reachable only through data/inbox until the whole folder has been ingested and the link moves.
 */
export async function locateFile(
	rel: string
): Promise<{ abs: string; display: string; inInbox: boolean } | null> {
	for (const [dir, base] of [['files', paths.files], ['inbox', paths.inbox]] as const) {
		const abs = within(base, rel);
		if ((await stat(abs).catch(() => null))?.isFile())
			return { abs, display: `data/${dir}/${rel}`, inInbox: dir === 'inbox' };
	}
	return null;
}

/** Synchronous `locateFile`, for the startup migration. */
export function locateFileSync(rel: string): string | null {
	for (const base of [paths.files, paths.inbox]) {
		const abs = within(base, rel);
		if (statSync(abs, { throwIfNoEntry: false })?.isFile()) return abs;
	}
	return null;
}

/**
 * The absolute path of `rel` in data/files if the library owns that file and may delete it: a
 * plain file (not a symlink) whose folder really is inside data/files, not reached through a
 * symlink into another repository. Otherwise null.
 */
export async function ownedFile(rel: string): Promise<string | null> {
	const abs = within(paths.files, rel);
	if (!(await lstat(abs).catch(() => null))?.isFile()) return null;
	const [root, dir] = await Promise.all([realpath(paths.files), realpath(dirname(abs))]).catch(() => []);
	if (!root || !dir) return null;
	const back = relative(root, dir);
	return back.startsWith('..') || isAbsolute(back) ? null : abs;
}
