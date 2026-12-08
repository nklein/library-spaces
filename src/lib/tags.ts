/** Tags, on spaces and items: shared by the server and the browser. */

/** Tidy tags: trimmed, no leading #, no duplicates (ignoring case), at most 50 of 50 chars. */
export function cleanTags(tags: unknown): string[] {
	if (!Array.isArray(tags)) throw new Error('Bad tags.');
	const seen = new Map<string, string>();
	for (const t of tags) {
		if (typeof t !== 'string') throw new Error('Bad tags.');
		const tag = t.trim().replace(/^#+/, '').trim().slice(0, 50);
		if (tag && !seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
	}
	return [...seen.values()].slice(0, 50);
}

/** Whether `have` has every one of `want` (ignoring case). */
export const hasAllTags = (have: string[], want: string[]) =>
	want.every((w) => have.some((h) => h.toLowerCase() === w.toLowerCase()));

/**
 * Tags to offer for narrowing a filter: those on `items`, but not among `chosen`, with how many
 * of the items have each, alphabetically (a long list is easier to find a tag in that way).
 */
export function tagOptions(items: { tags: string[] }[], chosen: string[]): { tag: string; count: number }[] {
	const counts = new Map<string, { tag: string; count: number }>();
	const skip = new Set(chosen.map((t) => t.toLowerCase()));
	for (const i of items)
		for (const t of i.tags) {
			const k = t.toLowerCase();
			if (skip.has(k)) continue;
			const c = counts.get(k) ?? { tag: t, count: 0 };
			c.count++;
			counts.set(k, c);
		}
	return [...counts.values()].sort((a, b) => a.tag.localeCompare(b.tag, undefined, { sensitivity: 'base' }));
}
