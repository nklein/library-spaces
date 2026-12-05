/**
 * YAML front matter at the top of a Markdown file:
 *
 *     ---
 *     title: The Left Hand of Darkness
 *     authors: [Ursula K. Le Guin]
 *     cover: images/9780441478125.jpg
 *     ---
 *
 * Only the simple YAML front matter uses is understood (no dependency for it): `key: value`,
 * quoted values, `[a, b]` lists and `- item` lists under a key. Anything else is skipped.
 * `title` names the item (instead of its file name) and `cover` is an image for its card.
 */

export type FrontValue = string | string[];

export interface FrontMatter {
	data: Record<string, FrontValue>;
	/** The text after the front matter. */
	body: string;
}

const unquote = (s: string) => {
	s = s.trim();
	// YAML: double quotes take backslash escapes; in single quotes, '' is a quote.
	if (s.length > 1 && s.startsWith('"') && s.endsWith('"'))
		return s.slice(1, -1).replace(/\\(.)/g, (_m, c) => ({ n: '\n', t: '\t' })[c as 'n' | 't'] ?? c);
	if (s.length > 1 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
	return s;
};

/** `[a, "b, c", d]` as a list. */
function inlineList(s: string): string[] {
	const out: string[] = [];
	let cur = '';
	let quote = '';
	for (const ch of s.slice(1, -1)) {
		if (quote) {
			if (ch === quote) quote = '';
			cur += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === ',') {
			out.push(unquote(cur));
			cur = '';
		} else cur += ch;
	}
	if (cur.trim()) out.push(unquote(cur));
	return out.filter((v) => v !== '');
}

/** The front matter of `text`, or null if it doesn't start with a `---` block. */
export function parseFrontMatter(text: string): FrontMatter | null {
	const m = text.match(/^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
	if (!m) return null;
	const data: Record<string, FrontValue> = {};
	let listKey: string | null = null;
	for (const line of m[1].split(/\r?\n/)) {
		if (!line.trim() || line.trim().startsWith('#')) continue;
		const item = line.match(/^\s+-\s+(.*)$/) ?? line.match(/^-\s+(.*)$/);
		if (item && listKey) {
			(data[listKey] as string[]).push(unquote(item[1]));
			continue;
		}
		const kv = line.match(/^([A-Za-z0-9_][\w .-]*?)\s*:\s*(.*)$/);
		if (!kv) continue;
		const [, key, raw] = kv;
		const value = raw.trim();
		if (!value) {
			data[key] = [];
			listKey = key; // a "- item" list may follow
		} else {
			data[key] = value.startsWith('[') && value.endsWith(']') ? inlineList(value) : unquote(value);
			listKey = null;
		}
	}
	return { data, body: text.slice(m[0].length) };
}

/** A front matter value as one line of text. */
export const frontText = (v: FrontValue | undefined) => (Array.isArray(v) ? v.join(', ') : (v ?? ''));

/**
 * A `cover`: an http(s) URL (e.g. an Open Library cover), used as it is, or a path, tidied: one
 * within the Markdown file's folder (relative, downward only), or, starting with "/", one from
 * the top of its tree (/books/cover-art/a.jpg is data/managed/books/cover-art/a.jpg for a file in
 * data/managed), so a shared folder of covers serves files anywhere. Otherwise null. A path is
 * served from /item/<id>/<cover> (see that route, which also refuses symlinks).
 */
export function coverPath(v: FrontValue | undefined): string | null {
	const s = frontText(v).trim();
	if (/^https?:\/\/[^\s]+$/i.test(s)) return s;
	// A single leading "/" means from the top of the tree; "//host" and other schemes are refused.
	const fromTop = s.startsWith('/') && !s.startsWith('//');
	const rest = fromTop ? s.slice(1) : s;
	if (!rest || /^([a-z][a-z0-9+.-]*:|\/|\\)/i.test(rest)) return null;
	const parts = rest.split('/').filter((p) => p && p !== '.');
	if (!parts.length || parts.some((p) => p === '..' || p.includes('\\') || p.includes('\0'))) return null;
	return (fromTop ? '/' : '') + parts.join('/');
}

/**
 * What a Markdown file's card shows when it has no cover: its front matter as "key: value" lines
 * (title and cover are shown otherwise; links are left for the item page), then the start of its
 * body.
 */
export function frontSnippet(fm: FrontMatter, chars: number): string {
	const lines = Object.entries(fm.data)
		.filter(([k, v]) => k !== 'title' && k !== 'cover' && frontText(v) && !/^https?:\/\//i.test(frontText(v)))
		.map(([k, v]) => `${k}: ${frontText(v)}`);
	return [...lines, ...(lines.length ? [''] : []), fm.body.trimStart()].join('\n').slice(0, chars);
}
