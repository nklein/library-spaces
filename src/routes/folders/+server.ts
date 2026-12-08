import { error, json } from '@sveltejs/kit';
import { ensureFolder } from '#lib/server/folders.ts';
import type { RequestHandler } from './$types';

/** The folder item for a folder (made if needed), so the folder can go on a space as a card. */
export const POST: RequestHandler = async ({ request }) => {
	const { path } = (await request.json()) as { path?: string };
	try {
		return json(ensureFolder(String(path ?? '')));
	} catch (e) {
		error(400, e instanceof Error ? e.message : String(e));
	}
};
