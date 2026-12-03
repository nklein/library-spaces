import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';

/** Content types for files served beside an item (images and the like a page refers to). */
const TYPES: Record<string, string> = {
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
	'.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.ico': 'image/x-icon',
	'.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.json': 'application/json', '.mp4': 'video/mp4',
	'.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav'
};

export const typeFor = (path: string) => TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';

/**
 * A file from the library as a response. Files can change in place, so the browser revalidates
 * every time; the ETag makes that cheap.
 */
export async function serveFile(path: string, type: string, request: Request): Promise<Response> {
	const st = await stat(path);
	const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
	const cache = { etag, 'cache-control': 'private, no-cache' };
	if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: cache });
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
}
