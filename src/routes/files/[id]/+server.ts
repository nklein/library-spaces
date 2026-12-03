import { error } from '@sveltejs/kit';
import { readFile, stat } from 'node:fs/promises';
import { getItem } from '#lib/server/db.ts';
import { locateFile } from '#lib/server/paths.ts';
import { thumbnail } from '#lib/server/thumbs.ts';
import type { RequestHandler } from './$types';

/** `?thumb` asks for a small copy of a large image, for cards; anything else gets the file. */
export const GET: RequestHandler = async ({ params, url, request }) => {
	const item = getItem(Number(params.id));
	if (!item?.file_path) error(404, 'No stored file');
	let path: string;
	let type = item.mime || 'application/octet-stream';
	try {
		const found = await locateFile(item.file_path);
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
		error(404, `data/files/${item.file_path} is missing`);
	}
	// Files can change in place, so the browser revalidates every time; the ETag makes that cheap.
	const st = await stat(path);
	const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
	const cache = { etag, 'cache-control': 'private, no-cache' };
	if (request.headers.get('if-none-match') === etag)
		return new Response(null, { status: 304, headers: cache });
	return new Response(new Uint8Array(await readFile(path)), {
		headers: {
			'content-type': type,
			...cache,
			'x-content-type-options': 'nosniff',
			// Never let a stored file run script in this origin. Browsers won't show PDFs under this
			// policy, but their PDF viewers keep a PDF's own scripts away from the page's origin.
			...(type === 'application/pdf'
				? {}
				: { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" })
		}
	});
};
