import { error } from '@sveltejs/kit';
import { readFile } from 'node:fs/promises';
import { getItem } from '#lib/server/db.ts';
import { locateFile } from '#lib/server/paths.ts';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params }) => {
	const item = getItem(Number(params.id));
	if (!item?.file_path) error(404, 'No stored file');
	let bytes: Buffer;
	try {
		const found = await locateFile(item.file_path);
		if (!found) throw new Error('missing');
		bytes = await readFile(found.abs);
	} catch {
		error(404, `data/files/${item.file_path} is missing`);
	}
	return new Response(new Uint8Array(bytes), {
		headers: {
			'content-type': item.mime || 'application/octet-stream',
			// Files can change in place now, so revalidate instead of caching for an hour.
			'cache-control': 'private, no-cache',
			// Never let a stored file run script in this origin.
			'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox"
		}
	});
};
