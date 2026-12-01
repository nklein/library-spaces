import { error, json } from '@sveltejs/kit';
import { applySpaceOp, getSpace } from '#lib/server/spaces.ts';
import type { SpaceOp } from '#lib/types.ts';
import type { RequestHandler } from './$types';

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
