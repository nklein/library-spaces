import { error, json } from '@sveltejs/kit';
import { getItem } from '#lib/server/db.ts';
import { answerGuess, guessForFilter, guessTags } from '#lib/server/guesses.ts';
import { cleanTags } from '#lib/tags.ts';
import type { RequestHandler } from './$types';

/**
 * Guessed tags (see guesses.ts). GET `?item=<id>`: guesses for one item. GET `?tag=a&tag=b`: items
 * that have all but one of the tags and look like they should have the other.
 */
export const GET: RequestHandler = ({ url }) => {
	const item = Number(url.searchParams.get('item'));
	if (item) return json({ guesses: guessTags(item) });
	return json({ guesses: guessForFilter(cleanTags(url.searchParams.getAll('tag'))) });
};

/** POST `{ item, tag, accept }`: take a guess as a tag, or turn it down for that item. */
export const POST: RequestHandler = async ({ request }) => {
	const body = (await request.json().catch(() => null)) as { item?: unknown; tag?: unknown; accept?: unknown } | null;
	const id = Number(body?.item);
	const [tag] = cleanTags([String(body?.tag ?? '')]);
	if (!id || !tag || !getItem(id)) error(400, 'Expected { item, tag, accept }');
	answerGuess(id, tag, body?.accept === true);
	return json({ ok: true });
};
