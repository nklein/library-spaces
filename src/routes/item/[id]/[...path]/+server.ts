import { error } from '@sveltejs/kit';
import { lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getItem } from '#lib/server/db.ts';
import { locateFile, shownPath } from '#lib/server/paths.ts';
import { serveFile, typeFor } from '#lib/server/serve.ts';
import { thumbnail } from '#lib/server/thumbs.ts';
import type { RequestHandler } from './$types';

/**
 * Files beside an item's file, by path relative to its folder: /item/918/images/a.jpg is
 * images/a.jpg next to item 918's file. This is what lets a Markdown file's relative image
 * references show (the item page is /item/<id>/, so they resolve to here). Only downward: no "..", and nothing below the item's folder
 * may be a symlink, so it can't reach anywhere the folder doesn't really contain. A Markdown
 * file's front matter cover is served from here too, as a thumbnail for cards with `?thumb`.
 */
export const GET: RequestHandler = async ({ params, request, url }) => {
	const item = getItem(Number(params.id));
	if (!item?.file_path) error(404, 'This item has no file');
	const parts = params.path.split('/');
	if (!params.path || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0')))
		error(400, 'Only paths down from the item’s folder');
	const found = await locateFile(item);
	if (!found) error(404, `${shownPath(item.tree, item.file_path)} is missing`);
	let path = dirname(found.abs);
	for (const part of parts) {
		path = join(path, part);
		const st = await lstat(path).catch(() => null);
		if (!st) error(404, 'Not found');
		if (st.isSymbolicLink()) error(403, 'Not following symlinks here');
	}
	if (!(await lstat(path)).isFile()) error(404, 'Not a file');
	// `?thumb` for the item's cover, on cards: a small copy if the image is large.
	if (url.searchParams.has('thumb') && params.path === item.cover && typeFor(path).startsWith('image/')) {
		const thumb = await thumbnail(item.id, path).catch((e) => {
			console.error(`[thumbs] ${params.path} (item ${item.id}):`, e instanceof Error ? e.message : e);
			return null; // fall back to the original
		});
		if (thumb) return serveFile(thumb, 'image/webp', request);
	}
	return serveFile(path, typeFor(path), request);
};
