import { parseDocument, stringify } from 'yaml';

/**
 * YAML front matter at the top of a Markdown, .link, or .space file:
 *
 *     ---
 *     title: The Left Hand of Darkness
 *     authors: [Ursula K. Le Guin]
 *     cover: images/9780441478125.jpg
 *     ---
 *
 * Read with a real YAML parser, but with YAML's "failsafe" schema: every value is text, as it's
 * written (an ISBN like 0441478123 isn't made a number, losing its leading zero; `no` stays "no").
 * Each field is a line of text or, for a list, several. Nested fields are shown on one line.
 * `title` names the item (instead of its file name) and `cover` is an image for its card.
 */

export type FrontValue = string | string[];

export interface FrontMatter {
	data: Record<string, FrontValue>;
	/** The text after the front matter. */
	body: string;
	/** Why the front matter isn't valid YAML, if it isn't: then it was read line by line. */
	error?: string;
}

/** A value, however nested, as one line of text. */
function flat(v: unknown): string {
	if (v === null || v === undefined) return '';
	if (Array.isArray(v)) return v.map(flat).filter(Boolean).join(', ');
	if (typeof v === 'object')
		return Object.entries(v)
			.map(([k, x]) => `${k}: ${flat(x)}`)
			.join('; ');
	return String(v).trimEnd(); // a `|` or `>` block ends with a newline
}

/** The front matter of `text`, or null if it doesn't start with a `---` block. */
export function parseFrontMatter(text: string): FrontMatter | null {
	const m = text.match(/^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
	if (!m) return null;
	const body = text.slice(m[0].length);
	// A repeated key is taken at its last value rather than refused: files are often edited by hand.
	const doc = parseDocument(m[1] ?? '', { schema: 'failsafe', uniqueKeys: false, prettyErrors: false });
	if (doc.errors.length) {
		const e = doc.errors[0];
		// Line numbers count from the first line inside the block, so the opening --- is line 1.
		const line = e.linePos?.[0].line;
		return { data: readLines(m[1] ?? ''), body, error: `${e.message.split('\n')[0]}${line ? ` (line ${line + 1})` : ''}` };
	}
	const js: unknown = doc.toJS({ maxAliasCount: 100 });
	if (js === null || js === undefined) return { data: {}, body };
	if (typeof js !== 'object' || Array.isArray(js))
		return { data: readLines(m[1] ?? ''), body, error: 'It isn’t a list of fields (`key: value` lines).' };
	const data: Record<string, FrontValue> = {};
	for (const [key, v] of Object.entries(js)) data[key] = Array.isArray(v) ? v.map(flat).filter(Boolean) : flat(v);
	return { data, body };
}

/**
 * Front matter that isn't valid YAML (say, `title: [Dev] Site`, which YAML reads as a list and
 * then trips over), read as the library read all front matter before: `key: value` lines, quoted
 * values, `[a, b]` lists, and `- item` lists under a key. Better than losing the title.
 */
function readLines(block: string): Record<string, FrontValue> {
	const unquote = (s: string) => {
		s = s.trim();
		if (s.length > 1 && s.startsWith('"') && s.endsWith('"'))
			return s.slice(1, -1).replace(/\\(.)/g, (_m, c) => ({ n: '\n', t: '\t' })[c as 'n' | 't'] ?? c);
		if (s.length > 1 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
		return s;
	};
	const data: Record<string, FrontValue> = {};
	let listKey: string | null = null;
	for (const line of block.split(/\r?\n/)) {
		if (!line.trim() || line.trim().startsWith('#')) continue;
		const item = line.match(/^\s*-\s+(.*)$/);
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
			listKey = key;
		} else {
			data[key] =
				value.startsWith('[') && value.endsWith(']')
					? value.slice(1, -1).split(',').map(unquote).filter(Boolean)
					: unquote(value);
			listKey = null;
		}
	}
	return data;
}

/**
 * A value as front matter writes it: plain if YAML reads that back as the same text, otherwise
 * quoted. Always one line.
 */
export function yamlScalar(value: string): string {
	const out = stringify(value, { lineWidth: 0 }).trimEnd();
	return out.includes('\n') ? JSON.stringify(value) : out;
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
 * Front matter as "key: value" lines, for the index: every field but the cover (an address, not
 * words anyone searches for). A .link file's fields are indexed this way, beside its page text.
 */
export function frontFieldsText(fm: FrontMatter | null): string {
	if (!fm) return '';
	return Object.entries(fm.data)
		.filter(([k, v]) => k !== 'cover' && frontText(v).trim())
		.map(([k, v]) => `${k}: ${frontText(v)}`)
		.join('\n');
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
