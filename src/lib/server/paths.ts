import { statSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { config } from './config';

const root = resolve(config.dataDir);

/**
 * data/files     the library's files: put files, folders, or symlinks to either here
 * data/failures  a `<path>.error` note for each file that couldn't be indexed
 * data/thumbs    small copies of large images for cards, made on demand
 */
export const paths = {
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

/** Where an item's file is, if it's there: `rel` under data/files. */
export async function locateFile(rel: string): Promise<{ abs: string; display: string } | null> {
	const abs = within(paths.files, rel);
	return (await stat(abs).catch(() => null))?.isFile() ? { abs, display: `data/files/${rel}` } : null;
}

/** Synchronous `locateFile`, for the startup migration and listing shown items. */
export function locateFileSync(rel: string): string | null {
	const abs = within(paths.files, rel);
	return statSync(abs, { throwIfNoEntry: false })?.isFile() ? abs : null;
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
