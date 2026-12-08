import { error, json } from '@sveltejs/kit';
import { applySpaceOp, getSpace, spaceArrows, spaceCards } from '#lib/server/spaces.ts';
import type { SpaceOp } from '#lib/types.ts';
import type { RequestHandler } from './$types';

/** The space as it is now: a tab showing it catches up with changes made in other tabs. */
export const GET: RequestHandler = ({ params }) => {
	const space = getSpace(Number(params.id));
	if (!space) error(404, 'No such space');
	return json({ id: space.id, name: space.name, tags: space.tags, fileTags: space.fileTags, cards: spaceCards(space.id), arrows: spaceArrows(space.id) });
};

/** Saves one change made on a space's canvas (view, card positions, arrows). */
export const POST: RequestHandler = async ({ params, request }) => {
	const space = getSpace(Number(params.id));
	if (!space) error(404, 'No such space');
	try {
		return json(applySpaceOp(space.id, (await request.json()) as SpaceOp));
	} catch (e) {
		error(400, e instanceof Error ? e.message : String(e));
	}
};
