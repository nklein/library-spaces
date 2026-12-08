import { json } from '@sveltejs/kit';
import { undo } from '#lib/server/undo.ts';
import type { RequestHandler } from './$types';

/** ⌘Z: undo the change in a record the tab kept (signed when the change was made). */
export const POST: RequestHandler = async ({ request }) => {
	const { record } = (await request.json()) as { record?: unknown };
	return json(await undo(record));
};
