import { fail } from '@sveltejs/kit';
import { db } from '#lib/server/db.ts';
import { inboxStatus, reconcileNow } from '#lib/server/inbox.ts';
import { explain, parseRules, rulesStatus, saveRules } from '#lib/server/rules.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = () => ({
	rules: rulesStatus(),
	reconcile: inboxStatus().reconcile
});

/** Items that these rules would remove from the index, with the rule responsible. */
function wouldRemove(text: string) {
	const { rules } = parseRules(text);
	const rows = db.prepare(`SELECT id, file_path FROM items WHERE file_path IS NOT NULL ORDER BY file_path`).all() as {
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
	rescan: async () => {
		void reconcileNow();
		return { action: 'rescan' as const, started: true };
	}
};
