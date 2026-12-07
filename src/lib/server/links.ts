import { cleanTags } from '#lib/tags.ts';
import { coverPath, frontText, parseFrontMatter } from './frontmatter';

/**
 * Links are `.link` files: front matter like a Markdown file's, then the URL.
 *
 *     ---
 *     title: Kissing number - Wikipedia
 *     cover: https://en.wikipedia.org/static/apple-touch/wikipedia.png
 *     ---
 *     https://en.wikipedia.org/wiki/Kissing_number
 *
 * The page's text is fetched when the link is indexed and kept in the database (it exists
 * nowhere else); it's fetched again only when the URL changes or on Re-index.
 */

export const LINK_EXT = '.link';

export interface LinkFile {
	url: string;
	title?: string;
	cover: string | null;
	tags: string[];
}

/** What a .link file says, or null if it holds no http(s) URL after its front matter. */
export function parseLinkFile(text: string): LinkFile | null {
	const fm = parseFrontMatter(text);
	const url = (fm?.body ?? text)
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean);
	if (!url || !/^https?:\/\/\S+$/i.test(url)) return null;
	const tags = fm?.data.tags ?? [];
	return {
		url,
		title: frontText(fm?.data.title).trim() || undefined,
		cover: coverPath(fm?.data.cover),
		tags: cleanTags(Array.isArray(tags) ? tags : tags.split(','))
	};
}

/** A YAML value: plain if that reads back the same, otherwise double-quoted (JSON is valid YAML). */
const yamlValue = (s: string) =>
	/^[^\s'"[\]{}#&*!|>%@`,?:-]/.test(s) && !/:\s|\s#|:$|\s$/.test(s) ? s : JSON.stringify(s);

/** The text of a .link file. */
export function linkFileText(url: string, { title, cover }: { title?: string; cover?: string | null }): string {
	const fields = [title && `title: ${yamlValue(title)}`, cover && `cover: ${yamlValue(cover)}`].filter(Boolean);
	return `${fields.length ? `---\n${fields.join('\n')}\n---\n` : ''}${url}\n`;
}

/**
 * A file name for a link: its host and path, e.g. en.wikipedia.org-wiki-Kissing_number.link
 * (a page's .html and the query are left out).
 */
export function linkFileName(url: string): string {
	const u = new URL(url);
	const path = decodeURIComponent(u.pathname)
		.replace(/\/+$/, '')
		.replace(/\.(html?|php|aspx?)$/i, '')
		.split('/')
		.filter(Boolean);
	const name = [u.host, ...path]
		.join('-')
		.replace(/[\\/:*?"<>|\0\s]+/g, '-')
		.replace(/^\.+/, '')
		.slice(0, 120);
	return `${name || 'link'}${LINK_EXT}`;
}

/**
 * A fetched URL: its bytes and type, or why it couldn't be fetched. Only what can be indexed is
 * downloaded (pages, PDFs, images): for anything else (a video, say) `bytes` is empty.
 */
export type Fetched = { why: string } | { type: string; bytes: Uint8Array; finalUrl: string };

/** Types whose content is indexed: web pages and other text, PDFs, and images. */
export const indexableType = (type: string) => !type || /^text\/|html|xml|json|^application\/pdf|^image\//i.test(type);

/** Bigger downloads are given up on: a PDF or image this size is rare, and it's all held in memory. */
const MAX_FETCH_BYTES = 256 * 2 ** 20;

/** The body, unless it grows past `max` bytes (then null). */
async function readLimited(res: Response, max: number): Promise<Uint8Array | null> {
	if (!res.body) return new Uint8Array();
	const parts: Uint8Array[] = [];
	let size = 0;
	for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
		size += part.length;
		if (size > max) {
			void res.body.cancel().catch(() => {});
			return null;
		}
		parts.push(part);
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const p of parts) (bytes.set(p, at), (at += p.length));
	return bytes;
}

export async function fetchUrl(url: string): Promise<Fetched> {
	// 15 seconds for the server to answer; then longer for the body, which may be a big PDF.
	const abort = new AbortController();
	let timer = setTimeout(() => abort.abort(new DOMException('timed out', 'TimeoutError')), 15_000);
	try {
		return await fetchWith(url, abort.signal, () => {
			clearTimeout(timer);
			timer = setTimeout(() => abort.abort(new DOMException('timed out', 'TimeoutError')), 300_000);
		});
	} finally {
		clearTimeout(timer);
	}
}

async function fetchWith(url: string, signal: AbortSignal, answered: () => void): Promise<Fetched> {
	let res: Response;
	try {
		res = await fetch(url, { signal, redirect: 'follow' });
	} catch (e) {
		const err = e as Error & { cause?: { code?: string } };
		return { why: err.name === 'TimeoutError' ? 'timed out' : `couldn't reach it (${err.cause?.code ?? err.message})` };
	}
	answered();
	if (!res.ok) {
		void res.body?.cancel();
		return { why: `${res.status} ${res.statusText}`.trim() };
	}
	const type = res.headers.get('content-type') ?? '';
	const finalUrl = res.url || url;
	if (!indexableType(type)) {
		void res.body?.cancel().catch(() => {});
		return { type, bytes: new Uint8Array(), finalUrl };
	}
	const tooBig = { why: `too large to fetch (over ${MAX_FETCH_BYTES / 2 ** 20} MiB)` };
	if (Number(res.headers.get('content-length') ?? 0) > MAX_FETCH_BYTES) {
		void res.body?.cancel().catch(() => {});
		return tooBig;
	}
	let bytes: Uint8Array | null;
	try {
		bytes = await readLimited(res, MAX_FETCH_BYTES);
	} catch (e) {
		const err = e as Error;
		return { why: err.name === 'TimeoutError' ? 'timed out' : `the download failed (${err.message})` };
	}
	return bytes ? { type, bytes, finalUrl } : tooBig;
}

const entities = (s: string) =>
	s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'").replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

export function htmlToText(html: string): { title: string; text: string } {
	const title = entities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim();
	const text = entities(
		html
			.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
			.replace(/<\/(p|div|li|h[1-6]|br|tr|section|article)>/gi, '\n\n')
			.replace(/<[^>]+>/g, ' ')
	)
		.replace(/[ \t]+/g, ' ')
		.replace(/\n\s*\n\s*(\n\s*)+/g, '\n\n')
		.trim();
	return { title, text };
}

/** The attributes of an HTML tag, names lowercased. */
function attributes(tag: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g))
		out[m[1].toLowerCase()] = entities(m[2] ?? m[3] ?? m[4] ?? '');
	return out;
}

/**
 * The page's own icon, for a link's cover: an apple-touch-icon (made for home screens, so
 * large) if it has one, otherwise its largest declared icon. Null if it declares none.
 */
export function pageIcon(html: string, pageUrl: string): string | null {
	const body = html.search(/<body[\s>]/i);
	const head = body > 0 ? html.slice(0, body) : html;
	const base = attributes(head.match(/<base\b[^>]*>/i)?.[0] ?? '').href;
	const icons = [...head.matchAll(/<link\b[^>]*>/gi)]
		.map((m) => attributes(m[0]))
		.filter((a) => a.href && /(^|\s)(apple-touch-icon(-precomposed)?|icon)(\s|$)/i.test(a.rel ?? ''))
		.map((a) => ({
			href: a.href,
			touch: /apple-touch-icon/i.test(a.rel),
			// "180x180" → 180; "any" (an SVG) counts as large.
			size: /any/i.test(a.sizes ?? '') ? 1000 : Math.max(0, ...(a.sizes ?? '').split(/\s+/).map((s) => parseInt(s) || 0))
		}))
		.sort((a, b) => Number(b.touch) - Number(a.touch) || b.size - a.size);
	if (!icons.length) return null;
	try {
		const url = new URL(icons[0].href, base ? new URL(base, pageUrl) : pageUrl);
		return /^https?:$/.test(url.protocol) ? url.href : null;
	} catch {
		return null;
	}
}
