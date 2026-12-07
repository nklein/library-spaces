import { parsePlace } from '#lib/browse.ts';
import { rememberPlace } from '#lib/server/spaces.ts';
import type { RequestHandler } from './$types';

/** A space's 📁 panel moved to another place in the library: remember it for new tabs. */
export const POST: RequestHandler = async ({ request }) => {
	const { view, place } = parsePlace(await request.text());
	rememberPlace(view, place);
	return new Response(null, { status: 204 });
};
