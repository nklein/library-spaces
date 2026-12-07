import { error } from '@sveltejs/kit';
import { getItem } from '#lib/server/db.ts';
import { locateFile, shownPath } from '#lib/server/paths.ts';
import { serveFile, typeFor } from '#lib/server/serve.ts';
import { thumbnail } from '#lib/server/thumbs.ts';
import type { RequestHandler } from './$types';

/** `?thumb` asks for a small copy of a large image, for cards; anything else gets the file. */
export const GET: RequestHandler = async ({ params, url, request }) => {
	const item = getItem(Number(params.id));
	if (!item?.file_path) error(404, 'No stored file');
	let path: string;
	let type = item.mime || typeFor(item.file_path);
	try {
		const found = await locateFile(item);
		if (!found) throw new Error('missing');
		path = found.abs;
		if (url.searchParams.has('thumb') && item.kind === 'image') {
			const thumb = await thumbnail(item.id, found.abs).catch((e) => {
				console.error(`[thumbs] ${item.file_path}:`, e instanceof Error ? e.message : e);
				return null; // fall back to the original
			});
			if (thumb) [path, type] = [thumb, 'image/webp'];
		}
	} catch {
		error(404, `${shownPath(item.tree, item.file_path)} is missing`);
	}
	return serveFile(path, type, request);
};
