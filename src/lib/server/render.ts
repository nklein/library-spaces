import katex from 'katex';
import { marked } from 'marked';
import { bundledLanguages, codeToHtml } from 'shiki';
import { extname } from 'node:path';
import type { Item } from '#lib/types.ts';
import { frontText, parseFrontMatter } from './frontmatter';

const EXT_LANG: Record<string, string> = {
	'.py': 'python', '.rb': 'ruby', '.rs': 'rust', '.sh': 'bash', '.zsh': 'bash', '.yml': 'yaml',
	'.h': 'c', '.hpp': 'cpp', '.cc': 'cpp', '.kt': 'kotlin', '.cs': 'csharp', '.el': 'elisp',
	'.lsp': 'common-lisp', '.cl': 'common-lisp', '.lisp': 'common-lisp',
	'.asd': 'common-lisp', // ASDF system definitions are Common Lisp '.clj': 'clojure',
	'.scm': 'scheme', '.hs': 'haskell', '.ml': 'ocaml', '.jl': 'julia', '.mjs': 'javascript',
	'.js': 'javascript', '.ts': 'typescript', '.md': 'markdown', '.tex': 'latex', '.sty': 'latex',
	'.bib': 'bibtex'
};

export function langFor(filename: string | null): string {
	const ext = extname(filename ?? '').toLowerCase();
	const lang = EXT_LANG[ext] ?? ext.slice(1);
	return lang in bundledLanguages ? lang : 'text';
}

export function highlight(code: string, lang: string) {
	return codeToHtml(code, {
		lang,
		themes: { light: 'github-light', dark: 'github-dark' },
		defaultColor: false
	});
}

const DISPLAY_MATH =
	/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\begin\{(equation|align|gather|multline)\*?\}([\s\S]+?)\\end\{\3\*?\}/g;

/** KaTeX renders math, not whole documents: render each display-math block found in the source. */
export function renderLatexMath(src: string): string[] {
	const blocks = [...src.matchAll(DISPLAY_MATH)].map((m) => {
		const body = m[1] ?? m[2] ?? m[4];
		return m[3]?.startsWith('align') ? `\\begin{aligned}${body}\\end{aligned}` : body;
	});
	// A bare snippet with no delimiters is treated as one formula.
	if (!blocks.length && !/\\documentclass|\\begin\{document\}/.test(src)) blocks.push(src);
	// KaTeX has no \label (nothing here refers to it anyway): it would show as an error.
	return blocks.map((b) =>
		katex.renderToString(b.replace(/\\label\{[^{}]*\}/g, ''), { displayMode: true, throwOnError: false })
	);
}

export interface Rendered {
	html?: string;
	math?: string[];
	/** Markdown front matter, field by field (title and cover are shown otherwise). */
	front?: { key: string; value: string }[];
}

/** Markdown from your own files (trusted) as HTML. */
export const renderMarkdown = async (md: string) => (md.trim() ? await marked.parse(md) : '');

/** Server-side rendering for the detail view. Markdown is trusted: it comes from your own files. */
export async function renderItem(item: Item): Promise<Rendered> {
	switch (item.kind) {
		case 'code':
			return { html: await highlight(item.content, langFor(item.file_path ?? item.source)) };
		case 'latex':
			return {
				math: renderLatexMath(item.content),
				html: await highlight(item.content, langFor(item.file_path ?? item.source ?? 'x.tex'))
			};
		case 'space':
		case 'markdown': {
			// Front matter isn't Markdown: it's shown as a table of fields, above the body.
			const fm = parseFrontMatter(item.content);
			if (!fm) return { html: await marked.parse(item.content) };
			const front = Object.entries(fm.data)
				// A space's slug is the app's: not shown.
				.filter(([k, v]) => k !== 'title' && k !== 'cover' && !(item.kind === 'space' && k === 'space') && frontText(v))
				.map(([key, v]) => ({ key, value: frontText(v) }));
			return { html: await marked.parse(fm.body), front };
		}
		default:
			return {};
	}
}
