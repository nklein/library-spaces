import { error, redirect } from '@sveltejs/kit';
import { getItem } from '#lib/server/db.ts';
import { locateFile, shownPath } from '#lib/server/paths.ts';
import { serveFile, typeFor } from '#lib/server/serve.ts';
import { linkThumbnail, thumbnail } from '#lib/server/thumbs.ts';
import type { RequestHandler } from './$types';

/**
 * `?thumb` asks for a small copy of a large image, for cards; anything else gets the file. A link
 * goes to what it links to (so `#page=` reaches a linked PDF), and its thumbnail is of the image or
 * the PDF's first page.
 */
export const GET: RequestHandler = async ({ params, url, request }) => {
	const item = getItem(Number(params.id));
	if (item?.kind === 'link' && item.source && /^https?:/i.test(item.source)) {
		if (!url.searchParams.has('thumb')) redirect(302, item.source, { external: true });
		const mime = item.mime ?? '';
		if (mime === 'image/svg+xml') redirect(302, item.source, { external: true }); // vector: already small and sharp
		if (mime !== 'application/pdf' && !mime.startsWith('image/')) error(404, 'No thumbnail');
		const thumb = await linkThumbnail(item.id, item.source, mime).catch((e) => {
			console.error(`[thumbs] ${item.source}:`, e instanceof Error ? e.message : e);
			return null;
		});
		if (!thumb) error(404, 'No thumbnail');
		return serveFile(thumb, 'image/webp', request);
	}
	if (!item?.file_path) error(404, 'No stored file');
	let path: string;
	let type = item.mime || typeFor(item.file_path);
	let noThumb = false;
	try {
		const found = await locateFile(item);
		if (!found) throw new Error('missing');
		path = found.abs;
		if (url.searchParams.has('thumb') && (item.kind === 'image' || item.kind === 'pdf')) {
			const thumb = await thumbnail(item.id, found.abs, item.kind === 'pdf').catch((e) => {
				console.error(`[thumbs] ${item.file_path}:`, e instanceof Error ? e.message : e);
				return null; // fall back to the original
			});
			if (thumb) [path, type] = [thumb, 'image/webp'];
			// A PDF isn't a picture of itself: its card shows its excerpt instead.
			else noThumb = item.kind === 'pdf';
		}
	} catch {
		error(404, `${shownPath(item.tree, item.file_path)} is missing`);
	}
	if (noThumb) error(404, 'No thumbnail');
	return serveFile(path, type, request);
};
