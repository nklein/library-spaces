import { fail } from '@sveltejs/kit';
import { basename } from 'node:path';
import { db, getItem, getItemByPath, listRemovedItems } from '#lib/server/db.ts';
import { inboxStatus, reconcileNow, restoreRemoved } from '#lib/server/inbox.ts';
import {
	explain,
	parseRules,
	removedPaths,
	rules,
	rulesStatus,
	saveRules,
	unexcludeExactPath
} from '#lib/server/rules.ts';
import type { Actions, PageServerLoad } from './$types';

/**
 * What "Remove from library" took out: removed items (kept, so they come back to their places
 * on spaces), plus removal rules from before items were kept, which come back as new items.
 */
function removedList() {
	const kept = listRemovedItems().map((i) => ({
		key: `id:${i.id}`,
		id: i.id as number | null,
		path: i.file_path,
		title: i.title,
		where: i.file_path ? `data/files/${i.file_path}` : (i.source ?? ''),
		date: i.removed_at?.slice(0, 10) ?? '',
		kept: true
	}));
	const older = removedPaths()
		.filter((r) => !getItemByPath(r.path))
		.map((r) => ({
			key: `path:${r.path}`,
			id: null as number | null,
			path: r.path as string | null,
			title: basename(r.path),
			where: `data/files/${r.path}`,
			date: r.date,
			kept: false
		}));
	return [...kept, ...older];
}

export const load: PageServerLoad = () => ({
	rules: rulesStatus(),
	reconcile: inboxStatus().reconcile,
	removed: removedList()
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
		.map((r) => ({ id: r.id, path: r.file_path, line: r.why.rule?.line, matched: r.why.matched }));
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
			test: test && { path: test.path, included: test.included, line: test.rule?.line, matched: test.matched }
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
		const item = key.startsWith('id:') ? getItem(Number(key.slice(3))) : undefined;
		const path = item ? item.file_path : key.startsWith('path:') ? key.slice(5) : null;
		const failed = (error: string) => fail(400, { action: 'restore' as const, key, error });
		if (!item && !path) return failed('Nothing to restore.');
		if (path) {
			await unexcludeExactPath(path);
			const why = explain(rules(), path);
			if (!why.included)
				return failed(
					`Still excluded by the rule on line ${why.rule?.line}` +
						(why.matched && why.matched !== path ? ` (which matches the folder ${why.matched})` : '') +
						'.'
				);
		}
		let itemId: number | undefined;
		if (item) {
			const r = await restoreRemoved(item.id);
			if (!r.ok) return failed(r.message ?? "Couldn't index it.");
			itemId = item.id;
		} else {
			await reconcileNow(); // indexes newly included files, this one among them
			itemId = getItemByPath(path!)?.id;
			if (itemId === undefined) return failed("It's included again but couldn't be indexed; see the Add page.");
		}
		return { action: 'restore' as const, key, restored: item?.title ?? basename(path!), itemId };
	},
	rescan: async () => {
		void reconcileNow();
		return { action: 'rescan' as const, started: true };
	}
};
