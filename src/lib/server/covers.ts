import { readFile, stat } from 'node:fs/promises';
import type { Tree } from '#lib/types.ts';
import { db, getItemByPath } from './db';
import { COVER_ORD, coverRef, describeFetchedImage, UnsupportedFileError } from './ingest';
import { fetchUrl } from './links';
import { paths, TREES, within } from './paths';
import { typeFor } from './serve';

/**
 * Cover images (front matter `cover`) are described by the chat model, and the description is
 * indexed with the item (see COVER_ORD in ingest.ts), so a book can be found by what's on its
 * cover. Describing takes the local model a while per image, and a library can have thousands of
 * covers, so it happens in the background, one item at a time, and only once turned on from the
 * Controls page (see the pass in sync.ts). Descriptions are kept by where the cover is, so
 * re-indexing a file doesn't describe its cover again. Nothing of the image is kept.
 */

/** Covers bigger than this aren't described. */
const MAX_COVER_BYTES = 64 * 2 ** 20;

/** Why a cover couldn't be described, other than the model server failing: kept, not retried. */
class CoverError extends Error {}

const save = db.prepare(
	`INSERT INTO cover_descriptions (ref, text, error, described_at) VALUES (?, ?, ?, datetime('now'))
	 ON CONFLICT (ref) DO UPDATE SET text = excluded.text, error = excluded.error, described_at = excluded.described_at`
);

/** The image at `ref`, and its type. */
async function coverImage(ref: string): Promise<{ bytes: Uint8Array; type: string }> {
	if (/^https?:\/\//i.test(ref)) {
		const fetched = await fetchUrl(ref);
		if ('why' in fetched) throw new CoverError(`couldn't fetch it: ${fetched.why}`);
		const type = fetched.type.split(';')[0].trim().toLowerCase();
		if (!type.startsWith('image/')) throw new CoverError(`not an image (${type || 'no type'})`);
		return { bytes: fetched.bytes, type };
	}
	const [tree, path] = splitRef(ref);
	let abs: string;
	try {
		abs = within(paths[tree], path);
	} catch {
		throw new CoverError('not inside its tree');
	}
	const st = await stat(abs).catch(() => null);
	if (!st?.isFile()) throw new CoverError('no such file');
	if (st.size > MAX_COVER_BYTES) throw new CoverError('too large');
	const type = typeFor(abs);
	if (!type.startsWith('image/')) throw new CoverError(`not an image (${type})`);
	return { bytes: new Uint8Array(await readFile(abs)), type };
}

function splitRef(ref: string): [Tree, string] {
	const at = ref.indexOf(':');
	const tree = ref.slice(0, at) as Tree;
	if (!TREES.includes(tree)) throw new CoverError('not in the library');
	return [tree, ref.slice(at + 1)];
}

/**
 * Describe the cover at `ref` and keep the description, or why it couldn't be. A cover that is
 * itself an image in the library uses that image's description. Throws only if the model server
 * fails (a ModelError), so it can be tried again later.
 */
export async function describeCover(ref: string): Promise<void> {
	try {
		if (!/^https?:\/\//i.test(ref)) {
			const [tree, path] = splitRef(ref);
			const image = getItemByPath(tree, path);
			if (image?.kind === 'image' && image.content && !image.removed_at) {
				save.run(ref, image.content, null);
				return;
			}
		}
		const { bytes, type } = await coverImage(ref);
		save.run(ref, (await describeFetchedImage(bytes, type)).trim(), null);
	} catch (e) {
		if (e instanceof CoverError || e instanceof UnsupportedFileError) {
			save.run(ref, null, e.message);
			return;
		}
		throw e;
	}
}

/**
 * Items whose covers need work: never described, or described (for another item with the same
 * cover, say) but not yet in this item's index. Covers that couldn't be described are left out.
 */
export function itemsNeedingCovers(): number[] {
	const items = db
		.prepare(`SELECT id, cover, tree, file_path FROM items WHERE cover IS NOT NULL AND removed_at IS NULL ORDER BY id`)
		.all() as { id: number; cover: string; tree: Tree | null; file_path: string | null }[];
	const known = new Map(
		(db.prepare(`SELECT ref, text IS NOT NULL AS ok FROM cover_descriptions`).all() as { ref: string; ok: number }[]).map(
			(r) => [r.ref, !!r.ok]
		)
	);
	const indexed = new Set(db.prepare(`SELECT item_id FROM chunks WHERE ord = ?`).pluck().all(COVER_ORD) as number[]);
	return items
		.filter((i) => {
			const ref = coverRef(i);
			if (!ref) return false;
			const ok = known.get(ref);
			return ok === undefined || (ok && !indexed.has(i.id));
		})
		.map((i) => i.id);
}

/** How many items' covers are described and indexed, and how many couldn't be described. */
export function coverCounts(): { described: number; failed: number; waiting: number } {
	const described = (db.prepare(`SELECT count(DISTINCT item_id) FROM chunks WHERE ord = ?`).pluck().get(COVER_ORD) as number) ?? 0;
	const failed = db
		.prepare(`SELECT id, cover, tree, file_path FROM items WHERE cover IS NOT NULL AND removed_at IS NULL`)
		.all() as { id: number; cover: string; tree: Tree | null; file_path: string | null }[];
	const errors = new Set(db.prepare(`SELECT ref FROM cover_descriptions WHERE text IS NULL`).pluck().all() as string[]);
	return {
		described,
		failed: failed.filter((i) => errors.has(coverRef(i) ?? '')).length,
		waiting: itemsNeedingCovers().length
	};
}
