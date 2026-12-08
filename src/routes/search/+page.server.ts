import { scopeFromQuery } from '#lib/browse.ts';
import { search } from '#lib/server/search.ts';
import type { PageServerLoad } from './$types';

/** `q` is the search; `dir`, `tag` and `kind` (the library views' names) limit it and Ask. */
export const load: PageServerLoad = async ({ url }) => {
	const q = url.searchParams.get('q')?.trim() ?? '';
	const scope = scopeFromQuery(url.searchParams);
	if (!q) return { q, scope, hits: [], error: '' };
	try {
		return { q, scope, hits: await search(q, scope), error: '' };
	} catch (e) {
		return { q, scope, hits: [], error: e instanceof Error ? e.message : String(e) };
	}
};
