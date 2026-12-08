import { fail } from '@sveltejs/kit';
import { existsSync } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { basename } from 'node:path';
import { db, deleteItem, getItem, getItemByPath, listRemovedItems } from '#lib/server/db.ts';
import { pendingRetries, reconcileNow, retryPending, setDescribingCovers, syncStatus } from '#lib/server/sync.ts';
import { coverCounts } from '#lib/server/covers.ts';
import {
	explain,
	forgetRemovedPath,
	parseRules,
	removedPaths,
	rules,
	rulesStatus,
	saveRules,
	unexcludeExactPath
} from '#lib/server/rules.ts';
import { dropFolder, folderOwned, removedFolders, restoreFolder, restoreItem } from '#lib/server/folders.ts';
import { inTree, locateFileSync, ownedFile, paths, shownPath, TREES, within } from '#lib/server/paths.ts';
import { folderOf } from '#lib/browse.ts';
import type { Item, Tree } from '#lib/types.ts';
import { dropThumbnails } from '#lib/server/thumbs.ts';
import { itemsOnSpaces } from '#lib/server/spaces.ts';
import type { Actions, PageServerLoad } from './$types';

/** The tree a path is in (data/managed first), for removal rules from before items were kept. */
async function treeOf(path: string): Promise<Tree | null> {
	for (const tree of TREES) if (await lstat(within(paths[tree], path)).catch(() => null)) return tree;
	return null;
}

/** An item at `path` in either tree. */
const itemAt = (path: string) => TREES.map((t) => getItemByPath(t, path)).find(Boolean);

/**
 * What "Remove from library" took out: removed items (kept, so they come back to their places
 * on spaces), plus removal rules from before items were kept, which come back as new items.
 */
async function removedList(onSpaces: Set<number>) {
	// A removed folder is one entry, standing for everything removed with it.
	const folders = await Promise.all(
		removedFolders().map(async (f) => ({
			key: `folder:${f.path}`,
			id: null as number | null,
			path: null as string | null,
			title: f.path,
			where: `Folder, ${f.items.filter((i) => i.kind !== 'folder').length} items`,
			date: f.folder.removed_at?.slice(0, 10) ?? '',
			kept: true,
			onSpaces: [f.folder, ...f.items].some((i) => onSpaces.has(i.id)),
			owned: await folderOwned(f.path, f.items)
		}))
	);
	const inFolders = new Set(removedFolders().flatMap((f) => [f.folder.id, ...f.items.map((i) => i.id)]));
	const kept = listRemovedItems()
		.filter((i) => !inFolders.has(i.id))
		.map((i) => ({
			key: `id:${i.id}`,
			id: i.id as number | null,
			path: i.file_path,
			title: i.title,
			where: i.file_path ? shownPath(i.tree, i.file_path) : (i.source ?? ''),
			date: i.removed_at?.slice(0, 10) ?? '',
			kept: true,
			onSpaces: onSpaces.has(i.id),
			// Owned: the library holds all of it (a file in data/managed, or an old link with no
			// file), so the button is Delete. A file in data/unmanaged gets Forget.
			owned: !i.file_path || !!ownedFile(i)
		}));
	const older = await Promise.all(
		removedPaths()
			.filter((r) => !itemAt(r.path))
			.map(async (r) => {
				const tree = await treeOf(r.path);
				return {
					key: `path:${r.path}`,
					id: null as number | null,
					path: r.path as string | null,
					title: basename(r.path),
					where: shownPath(tree, r.path),
					date: r.date,
					kept: false,
					onSpaces: false,
					owned: tree !== 'unmanaged'
				};
			})
	);
	return [...folders, ...kept, ...older];
}

/**
 * Items whose files are gone from disk (deleted, or in a linked folder that's no longer there).
 * They're hidden, but kept, so a file that comes back (or turns up moved) takes up its item again,
 * with its places on spaces. Grouped under the highest folder that's gone with them, so a deleted
 * folder is one entry.
 */
function missingGroups(): { tree: Tree; dir: string | null; items: Item[] }[] {
	const missing = (
		db.prepare(`SELECT * FROM items WHERE file_path IS NOT NULL AND removed_at IS NULL ORDER BY tree, file_path`).all() as Item[]
	).filter((i) => locateFileSync(i) === null);
	const exists = new Map<string, boolean>();
	const there = (tree: Tree, dir: string) => {
		const key = `${tree}:${dir}`;
		if (!exists.has(key)) exists.set(key, existsSync(inTree(tree, dir)));
		return exists.get(key)!;
	};
	const groups = new Map<string, { tree: Tree; dir: string | null; items: Item[] }>();
	for (const item of missing) {
		const tree = item.tree ?? 'managed';
		const parts = folderOf(item).split('/').filter(Boolean);
		let dir: string | null = null;
		for (let k = 1; k <= parts.length && dir === null; k++)
			if (!there(tree, parts.slice(0, k).join('/'))) dir = parts.slice(0, k).join('/');
		const key = dir === null ? `id:${item.id}` : `dir:${tree}:${dir}`;
		if (!groups.has(key)) groups.set(key, { tree, dir, items: [] });
		groups.get(key)!.items.push(item);
	}
	return [...groups.values()];
}

const missingKey = (g: { tree: Tree; dir: string | null; items: Item[] }) =>
	g.dir === null ? `id:${g.items[0].id}` : `dir:${g.tree}:${g.dir}`;

function missingList(onSpaces: Set<number>) {
	return missingGroups().map((g) => ({
		key: missingKey(g),
		id: g.dir === null ? g.items[0].id : null,
		title: g.dir === null ? g.items[0].title : `${g.dir}/`,
		where:
			g.dir === null
				? shownPath(g.tree, g.items[0].file_path!)
				: `Folder ${shownPath(g.tree, g.dir)}, ${g.items.length} item${g.items.length === 1 ? '' : 's'}`,
		onSpaces: g.items.some((i) => onSpaces.has(i.id))
	}));
}

/** Files waiting for the model server: how many, a few of them, and the latest reason. */
function pending() {
	const items = pendingRetries().filter((i) => locateFileSync(i) !== null);
	return {
		count: items.length,
		some: items.slice(-5).reverse().map((i) => ({ id: i.id, title: i.title })),
		why: items.at(-1)?.index_error ?? null
	};
}

export const load: PageServerLoad = async () => ({
	indexing: (({ current, waiting, retrying, recent }) => ({ current, waiting, retrying, recent }))(syncStatus()),
	pending: pending(),
	retryAll: syncStatus().retryAll,
	reembed: syncStatus().reembed,
	covers: { ...syncStatus().covers, ...coverCounts() },
	rules: rulesStatus(),
	reconcile: syncStatus().reconcile,
	...(await (async () => {
		const onSpaces = new Set(itemsOnSpaces());
		return { removed: await removedList(onSpaces), missing: missingList(onSpaces) };
	})())
});

/** Items that these rules would remove from the index, with the rule responsible. */
function wouldRemove(text: string) {
	const { rules } = parseRules(text);
	const rows = db.prepare(`SELECT id, file_path FROM items WHERE file_path IS NOT NULL AND removed_at IS NULL ORDER BY file_path`).all() as {
		id: number;
		file_path: string;
	}[];
	return rows
		.map((r) => ({ ...r, why: explain(rules, r.file_path) }))
		.filter((r) => !r.why.included)
		.map((r) => ({ id: r.id, path: r.file_path, line: r.why.rule?.line, rule: r.why.rule?.text, matched: r.why.matched }));
}

export const actions: Actions = {
	check: async ({ request }) => {
		const form = await request.formData();
		const text = String(form.get('text') ?? '');
		const testPath = String(form.get('testPath') ?? '').trim().replace(/^\/+/, '');
		const { rules, errors } = parseRules(text);
		const test = testPath ? { path: testPath, ...explain(rules, testPath) } : null;
		return {
			action: 'check' as const,
			text,
			testPath,
			errors,
			removals: errors.length ? [] : wouldRemove(text),
			test: test && { path: test.path, included: test.included, line: test.rule?.line, rule: test.rule?.text, matched: test.matched }
		};
	},
	save: async ({ request }) => {
		const text = String((await request.formData()).get('text') ?? '');
		const removals = wouldRemove(text);
		const errors = await saveRules(text);
		if (errors.length) return fail(400, { action: 'save' as const, text, errors });
		return { action: 'save' as const, saved: true, removed: removals.length };
	},
	/** Undo "Remove from library": drop the item's exclude rule and index it again. */
	restore: async ({ request }) => {
		const form = await request.formData();
		const key = String(form.get('key') ?? '');
		if (key.startsWith('folder:')) {
			const path = key.slice(7);
			const r = await restoreFolder(path);
			if (!r.ok) return fail(400, { action: 'restore' as const, key, error: r.message ?? "Couldn't restore it." });
			return { action: 'restore' as const, key, restored: path, warning: r.message, href: `/?view=grid&dir=${encodeURIComponent(path)}` };
		}
		const failed = (error: string) => fail(400, { action: 'restore' as const, key, error });
		if (key.startsWith('id:')) {
			const item = getItem(Number(key.slice(3)));
			if (!item) return failed('Nothing to restore.');
			const r = await restoreItem(item.id);
			if (!r.ok) return failed(r.message ?? "Couldn't index it.");
			return { action: 'restore' as const, key, restored: item.title, href: `/item/${item.id}/` };
		}
		// Only its exclude rule is left (no item): include the path again and index what's there.
		const path = key.startsWith('path:') ? key.slice(5) : null;
		if (!path) return failed('Nothing to restore.');
		await unexcludeExactPath(path);
		const why = explain(rules(), path);
		if (!why.included)
			return failed(
				`Still excluded by the rule on line ${why.rule?.line} (${why.rule?.text})` +
					(why.matched && why.matched !== path ? `, which matches the folder ${why.matched}` : '') +
					'.'
			);
		await reconcileNow(); // indexes newly included files, this one among them
		const itemId = itemAt(path)?.id;
		if (itemId === undefined) return failed("It's included again but couldn't be indexed; see Indexing, above.");
		return { action: 'restore' as const, key, restored: basename(path), href: `/item/${itemId}/` };
	},
	/**
	 * Drop a removed item for good: its row goes, and with it its cards, arrows and folder. A file
	 * in data/managed is deleted, and then its exclude rule too. A file in data/unmanaged (another
	 * repository) is never touched: its rule stays so it isn't indexed again, and only the rule's
	 * comment changes, which takes it off this list.
	 */
	forget: async ({ request }) => {
		const key = String((await request.formData()).get('key') ?? '');
		if (key.startsWith('folder:')) {
			const { deleted } = await dropFolder(key.slice(7));
			return { action: 'forget' as const, key, forgotten: key.slice(7), deleted };
		}
		const item = key.startsWith('id:') ? getItem(Number(key.slice(3))) : undefined;
		const path = item ? item.file_path : key.startsWith('path:') ? key.slice(5) : null;
		if (item && !item.removed_at)
			return fail(400, { action: 'forget' as const, key, error: "It's back in the library; remove it first." });
		if (!item && !path) return fail(400, { action: 'forget' as const, key, error: 'Nothing to forget.' });
		let deleted = !path; // a link has no file: it's all in the library
		if (path) {
			const abs = item ? ownedFile(item) : (await treeOf(path)) === 'managed' ? within(paths.managed, path) : null;
			if (abs) {
				try {
					await unlink(abs).catch((e) => {
						if (e.code !== 'ENOENT') throw e; // already gone is as good
					});
					deleted = true;
				} catch (e) {
					return fail(500, { action: 'forget' as const, key, error: `Couldn't delete the file: ${(e as Error).message}` });
				}
			}
			// With the file gone its rule has nothing left to exclude.
			if (deleted) await unexcludeExactPath(path);
			else await forgetRemovedPath(path);
		}
		if (item) {
			deleteItem(item.id);
			await dropThumbnails(item.id);
		}
		return { action: 'forget' as const, key, forgotten: item?.title ?? basename(path!), deleted };
	},
	/**
	 * Drop the items of files that are gone from disk, for good: their index entries, tags, and
	 * places on spaces. Only what's still missing: a file that came back meanwhile keeps its item.
	 */
	forgetMissing: async ({ request }) => {
		const key = String((await request.formData()).get('key') ?? '');
		const group = missingGroups().find((g) => missingKey(g) === key);
		if (!group) return fail(400, { action: 'forgetMissing' as const, key, error: 'It isn’t missing any more.' });
		for (const item of group.items) {
			deleteItem(item.id);
			await dropThumbnails(item.id);
		}
		const n = group.items.length;
		return {
			action: 'forgetMissing' as const,
			key,
			forgotten: group.dir === null ? group.items[0].title : `${group.dir}/ (${n} item${n === 1 ? '' : 's'})`
		};
	},
	rescan: async () => {
		void reconcileNow();
		return { action: 'rescan' as const, started: true };
	},
	/** Try every file the model server failed on again (in the background). */
	retry: async () => {
		return { action: 'retry' as const, retrying: retryPending() };
	},
	/** Turn describing cover images on or off (see covers.ts). */
	covers: async ({ request }) => {
		const on = (await request.formData()).get('on') === '1';
		setDescribingCovers(on);
		return { action: 'covers' as const, on };
	}
};
