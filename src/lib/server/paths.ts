import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Tree } from '#lib/types.ts';
import { config } from './config';

const root = resolve(config.dataDir);

/**
 * data/managed    the library's own files: it writes, moves and deletes them as asked
 * data/unmanaged  symlinks to folders and files elsewhere (other repositories): never written to
 * data/failures   a `<tree>/<path>.error` note for each file that couldn't be indexed
 * data/thumbs     small copies of large images for cards, made on demand
 *
 * The library shows the two trees merged: `notes/a.md` is at that path whichever tree it's in.
 */
export const paths = {
	managed: join(root, 'managed'),
	unmanaged: join(root, 'unmanaged'),
	failures: join(root, 'failures'),
	/** Thumbnails of large images, made on demand; safe to delete. */
	thumbs: join(root, 'thumbs')
};

export const TREES: readonly Tree[] = ['managed', 'unmanaged'];

/** How a path in a tree is shown: data/managed/notes/a.md. */
export const shownPath = (tree: Tree | null, rel: string) => `data/${tree ?? 'managed'}/${rel}`;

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

/** An item's file: which tree it's in and its path there. */
export type FileRef = { tree: Tree | null; file_path: string | null };

const treeDir = (tree: Tree | null) => paths[tree ?? 'managed'];

/** Where an item's file is, if it's there. */
export async function locateFile(ref: FileRef): Promise<{ abs: string; display: string } | null> {
	if (!ref.file_path) return null;
	const abs = within(treeDir(ref.tree), ref.file_path);
	return (await stat(abs).catch(() => null))?.isFile() ? { abs, display: shownPath(ref.tree, ref.file_path) } : null;
}

/** Synchronous `locateFile`, for the startup migration and listing shown items. */
export function locateFileSync(ref: FileRef): string | null {
	if (!ref.file_path) return null;
	const abs = within(treeDir(ref.tree), ref.file_path);
	return statSync(abs, { throwIfNoEntry: false })?.isFile() ? abs : null;
}

/** `rel` in a tree, as an absolute path ('' for the tree itself). */
export const inTree = (tree: Tree, rel: string) => (rel ? within(paths[tree], rel) : paths[tree]);

/**
 * The absolute path of an item's file if the library owns it and may delete it: a file in
 * data/managed. Otherwise null.
 */
export function ownedFile(ref: FileRef): string | null {
	return ref.file_path && (ref.tree ?? 'managed') === 'managed' ? within(paths.managed, ref.file_path) : null;
}
