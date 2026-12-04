import { json } from '@sveltejs/kit';
import { syncStatus } from '#lib/server/sync.ts';

/** What indexing is doing, polled by the Controls page (reloading the page would lose rule edits). */
export const GET = () => {
	const { current, waiting, retrying, recent } = syncStatus();
	return json({ current, waiting, retrying, recent });
};
