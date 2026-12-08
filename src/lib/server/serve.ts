import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { Readable } from 'node:stream';

/** Content types for files served beside an item (images and the like a page refers to). */
const TYPES: Record<string, string> = {
	'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
	'.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif', '.ico': 'image/x-icon',
	'.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.json': 'application/json', '.mp4': 'video/mp4',
	'.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav'
};

export const typeFor = (path: string) => TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';

/** The one byte range a request asks for (`Range: bytes=a-b`, `a-`, or `-n`), if it's satisfiable. */
function rangeOf(header: string | null, size: number): { start: number; end: number } | null {
	const m = header?.match(/^bytes=(\d*)-(\d*)$/);
	if (!m || (!m[1] && !m[2])) return null;
	const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
	const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
	return start <= end ? { start, end } : null;
}

/**
 * A file from the library as a response. Files can change in place, so the browser revalidates
 * every time; the ETag makes that cheap. Streamed, with byte ranges, so big files (videos) neither
 * fill memory nor need to arrive whole before they play or seek.
 */
export async function serveFile(path: string, type: string, request: Request): Promise<Response> {
	const st = await stat(path);
	const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
	const cache = { etag, 'cache-control': 'private, no-cache' };
	if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: cache });
	const range = rangeOf(request.headers.get('range'), st.size);
	const { start, end } = range ?? { start: 0, end: st.size - 1 };
	const body = st.size ? (Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream) : null;
	return new Response(body, {
		status: range ? 206 : 200,
		headers: {
			'content-type': type,
			'content-length': String(st.size ? end - start + 1 : 0),
			'accept-ranges': 'bytes',
			...(range ? { 'content-range': `bytes ${start}-${end}/${st.size}` } : {}),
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
