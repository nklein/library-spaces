import { execFile } from 'node:child_process';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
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
export async function thumbnail(itemId: number, abs: string): Promise<string | null> {
	if (abs.toLowerCase().endsWith('.svg')) return null; // vector: already small and sharp
	const st = await stat(abs);
	if (st.size < SMALL) return null;
	const name = `${itemId}-${st.size}-${Math.round(st.mtimeMs)}.webp`;
	const out = join(paths.thumbs, name);
	if (await stat(out).catch(() => null)) return out;

	let pending = inFlight.get(name);
	if (!pending) {
		pending = queued(() => make(itemId, abs, out, name)).finally(() => inFlight.delete(name));
		inFlight.set(name, pending);
	}
	await pending;
	return out;
}

const inFlight = new Map<string, Promise<void>>();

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
