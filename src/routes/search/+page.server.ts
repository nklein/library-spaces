import { search } from '#lib/server/search.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url }) => {
	const q = url.searchParams.get('q')?.trim() ?? '';
	if (!q) return { q, hits: [], error: '' };
	try {
		return { q, hits: await search(q), error: '' };
	} catch (e) {
		return { q, hits: [], error: e instanceof Error ? e.message : String(e) };
	}
};
