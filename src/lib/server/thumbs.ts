import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fetchUrl } from './links';
import { paths } from './paths';

const run = promisify(execFile);

/** Longest side of a thumbnail: a card's image is ~160px tall, so this covers 2x screens. */
const SIZE = 640;
/** Files this small are served as they are; making a thumbnail wouldn't save anything. */
const SMALL = 300_000;
/** At most this many conversions at once: each one decodes a whole image in memory. */
const MAX_RUNNING = 2;

/**
 * A small WebP of an image file, for cards. Photos can be 100+ megapixels, and a space or a grid
 * full of them, scaled down by the browser, keeps it decoding and resampling on every pan.
 * Thumbnails live in data/thumbs, named by item and the file's size and mtime, so a file that
 * changes gets a new one; they are never written next to the files (folders may be symlinks into
 * other repositories). Returns null when the original should be served instead.
 */
export async function thumbnail(itemId: number, abs: string, pdf = false): Promise<string | null> {
	if (abs.toLowerCase().endsWith('.svg')) return null; // vector: already small and sharp
	const st = await stat(abs);
	if (st.size < SMALL && !pdf) return null; // a PDF always needs one: it's its first page
	const name = `${itemId}-${st.size}-${Math.round(st.mtimeMs)}.webp`;
	const out = join(paths.thumbs, name);
	if (await stat(out).catch(() => null)) return out;

	let pending = inFlight.get(name);
	if (!pending) {
		pending = queued(() => (pdf ? fromFirstPage(itemId, abs, out, name) : make(itemId, abs, out, name))).finally(() =>
			inFlight.delete(name)
		);
		inFlight.set(name, pending);
	}
	await pending;
	return out;
}

const inFlight = new Map<string, Promise<void>>();

/** Links whose thumbnail couldn't be made, and when: not tried again for a while. */
const linkFailures = new Map<string, number>();
const LINK_RETRY_MS = 10 * 60_000;

/**
 * A thumbnail for a link to an image or a PDF (its first page), for cards and for a PDF that
 * can't be shown in a frame. The file is fetched again, made into a thumbnail, and let go: only
 * the thumbnail is kept, in data/thumbs, named by item and URL.
 */
export async function linkThumbnail(itemId: number, url: string, mime: string): Promise<string> {
	const name = `${itemId}-link-${createHash('sha256').update(url).digest('hex').slice(0, 16)}.webp`;
	const out = join(paths.thumbs, name);
	if (await stat(out).catch(() => null)) return out;
	if (Date.now() - (linkFailures.get(name) ?? 0) < LINK_RETRY_MS) throw new Error('failed recently');

	let pending = inFlight.get(name);
	if (!pending) {
		pending = queued(async () => {
			const fetched = await fetchUrl(url);
			if ('why' in fetched || !fetched.bytes.length) throw new Error('why' in fetched ? fetched.why : 'nothing fetched');
			const dir = await mkdtemp(join(tmpdir(), 'library-thumb-'));
			try {
				const source = join(dir, 'fetched');
				await writeFile(source, fetched.bytes);
				await (mime === 'application/pdf' ? fromFirstPage(itemId, source, out, name) : make(itemId, source, out, name));
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
		})
			.catch((e) => {
				linkFailures.set(name, Date.now());
				throw e;
			})
			.finally(() => inFlight.delete(name));
		inFlight.set(name, pending);
	}
	await pending;
	return out;
}

/**
 * A PDF's thumbnail: its first page, rendered by poppler (which the library needs for PDFs anyway;
 * ImageMagick would need Ghostscript, which Debian's ImageMagick won't use for PDFs by default).
 */
async function fromFirstPage(itemId: number, pdf: string, out: string, name: string): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), 'library-page-'));
	try {
		const page = join(dir, 'page');
		await run('pdftoppm', ['-png', '-f', '1', '-l', '1', '-singlefile', '-scale-to', String(SIZE * 2), pdf, page], {
			timeout: 120_000
		});
		await make(itemId, `${page}.png`, out, name);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function make(itemId: number, abs: string, out: string, name: string): Promise<void> {
	await mkdir(paths.thumbs, { recursive: true });
	const tmp = `${out}.tmp`;
	await run(
		'magick',
		[
			// Lets libjpeg decode at a fraction of full size: far faster and lighter on huge photos.
			'-define', `jpeg:size=${SIZE * 2}x${SIZE * 2}`,
			`${abs}[0]`, // first frame of an animated GIF or WebP
			'-auto-orient',
			'-thumbnail', `${SIZE}x${SIZE}>`,
			'-quality', '80',
			`webp:${tmp}`
		],
		{ timeout: 120_000 }
	);
	await rename(tmp, out);
	// Drop thumbnails of earlier versions of this file.
	for (const f of await readdir(paths.thumbs))
		if (f.startsWith(`${itemId}-`) && f !== name) await unlink(join(paths.thumbs, f)).catch(() => {});
}

/** Delete an item's thumbnails, when the item itself is deleted (its id may be reused). */
export async function dropThumbnails(itemId: number): Promise<void> {
	const files = await readdir(paths.thumbs).catch(() => [] as string[]);
	for (const f of files) if (f.startsWith(`${itemId}-`)) await unlink(join(paths.thumbs, f)).catch(() => {});
}

let running = 0;
const waiting: (() => void)[] = [];

async function queued<T>(task: () => Promise<T>): Promise<T> {
	if (running >= MAX_RUNNING) await new Promise<void>((go) => waiting.push(go));
	running++;
	try {
		return await task();
	} finally {
		running--;
		waiting.shift()?.();
	}
}
