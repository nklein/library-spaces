import { existsSync, mkdirSync, readFileSync, statSync, watchFile, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from './config';

/**
 * Include/exclude rules for what gets indexed, kept in data/index-rules.txt (editable on disk or
 * on the /controls page). Paths are relative to data/managed and data/unmanaged alike.
 */

export interface Rule {
	line: number;
	/** The line as written, to quote it. */
	text: string;
	action: 'include' | 'exclude';
	type: 'name' | 'regex';
	pattern: string;
	regex?: RegExp;
}

export interface RuleError {
	line: number;
	message: string;
}

mkdirSync(config.dataDir, { recursive: true });
export const RULES_FILE = join(config.dataDir, 'index-rules.txt');

export const DEFAULT_RULES = `# What gets indexed from data/managed and data/unmanaged.
#
# One rule per line:   include|exclude   name|regex   <pattern>
#   name   exact match on a file or folder name, at any depth (e.g. node_modules)
#   regex  JavaScript regular expression tested against the path in either folder,
#          e.g. "notes/rust/hello.rs". Folder paths end with "/", e.g. "library-app/build/".
#
# Later lines win; anything no line matches is included. An excluded folder is skipped
# entirely, so nothing inside it can be included again (like .gitignore).
# The app's own data folder is never indexed, even through a symlink, and neither are
# hidden files and folders (.git/, .env, .DS_Store, ...): no rule can include them.
# Lines starting with # are comments.

# LaTeX build leftovers: main.aux, main.log, main.synctex.gz, ...
exclude regex \\.(aux|log|out|toc|lof|lot|fls|fdb_latexmk|synctex(\\.gz)?|bbl|blg|bcf|run\\.xml|nav|snm|vrb|dvi|xdv)$

# Dependencies
exclude name node_modules

# Backups and editor leftovers: notes.md~, notes.md.bak
exclude regex (~|\\.bak)/?$

# Examples:
# exclude regex ^library-app/build/$
# exclude regex \\.(lock|log)$
`;

export function parseRules(text: string): { rules: Rule[]; errors: RuleError[] } {
	const rules: Rule[] = [];
	const errors: RuleError[] = [];
	text.split('\n').forEach((raw, i) => {
		const line = i + 1;
		const s = raw.trim();
		if (!s || s.startsWith('#')) return;
		const m = s.match(/^(include|exclude)\s+(name|regex)\s+(.+)$/);
		if (!m) {
			errors.push({ line, message: 'Expected: include|exclude name|regex <pattern>' });
			return;
		}
		const [, action, type, pattern] = m as unknown as [string, Rule['action'], Rule['type'], string];
		if (type === 'regex') {
			try {
				rules.push({ line, text: s, action, type, pattern, regex: new RegExp(pattern) });
			} catch (e) {
				errors.push({ line, message: e instanceof Error ? e.message : String(e) });
			}
		} else {
			rules.push({ line, text: s, action, type, pattern });
		}
	});
	return { rules, errors };
}

/**
 * Hidden files and folders (names starting with ".") are always left out, whatever the rules say:
 * they're where secrets live (.env, .git/, .ssh/), and an include rule written for something else
 * mustn't make them browsable. Not a line in the file, so it has no line number (0).
 */
export const HIDDEN_RULE: Rule = {
	line: 0,
	text: 'Hidden files and folders (names starting with ".") are always left out.',
	action: 'exclude',
	type: 'regex',
	pattern: '(^|/)\\.[^/]+/?$',
	regex: /(^|\/)\.[^/]+\/?$/
};

/**
 * The rule deciding `path` (folders end with "/"): the hidden-files rule for a hidden name, else
 * the last rule matching it, or undefined if none does.
 */
export function matchRule(rules: Rule[], path: string): Rule | undefined {
	const name = path.replace(/\/$/, '').split('/').pop() ?? '';
	if (name.startsWith('.') && name !== '.' && name !== '..') return HIDDEN_RULE;
	for (let i = rules.length - 1; i >= 0; i--) {
		const r = rules[i];
		if (r.type === 'name' ? r.pattern === name : r.regex!.test(path)) return r;
	}
	return undefined;
}

/** Whether a single file or folder path (folders end with "/") is excluded by itself. */
export function excludesEntry(rules: Rule[], path: string): boolean {
	return matchRule(rules, path)?.action === 'exclude';
}

/**
 * Whether a file at `relPath` should be indexed: neither it nor any folder above it is excluded.
 * Returns the excluding rule and the path it matched, if any.
 */
export function explain(rules: Rule[], relPath: string): { included: boolean; rule?: Rule; matched?: string } {
	const parts = relPath.split('/');
	for (let i = 1; i < parts.length; i++) {
		const folder = parts.slice(0, i).join('/') + '/';
		const rule = matchRule(rules, folder);
		if (rule?.action === 'exclude') return { included: false, rule, matched: folder };
	}
	const rule = matchRule(rules, relPath);
	return { included: rule?.action !== 'exclude', rule, matched: rule ? relPath : undefined };
}

// ---- Loading, watching, saving ----

interface Loaded {
	text: string;
	rules: Rule[];
	errors: RuleError[];
	loadedAt: string;
}

let current: Loaded = load();
const listeners = new Set<(changed: Loaded) => void>();

function load(): Loaded {
	// Synchronous so the rules exist before anything is ingested.
	if (!existsSync(RULES_FILE)) writeFileSync(RULES_FILE, DEFAULT_RULES);
	const text = readFileSync(RULES_FILE, 'utf8');
	const { rules, errors } = parseRules(text);
	return { text, rules, errors, loadedAt: new Date().toISOString() };
}

/**
 * The active rules. If the file has errors, the last valid rules stay in force (the defaults, if
 * the file was already broken when the app started).
 */
let active: Rule[] = current.errors.length ? parseRules(DEFAULT_RULES).rules : current.rules;

export function rules(): Rule[] {
	return active;
}

export function rulesStatus() {
	return {
		file: RULES_FILE,
		text: current.text,
		errors: current.errors,
		loadedAt: current.loadedAt,
		/** False when the file has errors and the previous rules are still being used. */
		applied: current.errors.length === 0
	};
}

function reload() {
	const next = load();
	if (next.text === current.text) return;
	current = next;
	if (next.errors.length) {
		console.warn(`[rules] ${RULES_FILE} has errors; keeping the previous rules:`, next.errors);
		return;
	}
	active = next.rules;
	console.log(`[rules] loaded ${next.rules.length} rules`);
	for (const fn of listeners) fn(next);
}

/** Call `fn` whenever valid new rules take effect (file edited or saved from the web). */
export function onRulesChanged(fn: () => void) {
	listeners.add(fn);
}

let watching = false;
/** Poll the rules file for edits made outside the app (editors often replace the file). */
export function watchRules() {
	if (watching) return;
	watching = true;
	watchFile(RULES_FILE, { interval: 1000 }, () => {
		try {
			if (statSync(RULES_FILE, { throwIfNoEntry: false })) reload();
		} catch (e) {
			console.error('[rules] reload failed:', e);
		}
	});
}

/** Validate and save new rules text. Returns the errors instead of saving if there are any. */
export async function saveRules(text: string): Promise<RuleError[]> {
	const normalized = text.replace(/\r\n/g, '\n');
	const { errors } = parseRules(normalized);
	if (errors.length) return errors;
	await writeFile(RULES_FILE, normalized.endsWith('\n') ? normalized : normalized + '\n');
	reload();
	return [];
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Add a rule excluding exactly this path, e.g. when an item is removed from the library. */
const REMOVED = 'Removed from library';
const exactRule = (relPath: string) => `exclude regex ^${escapeRegex(relPath)}$`;

/** Paths excluded by "Remove from library" (a "# Removed from library <date>" comment + exact rule). */
export function removedPaths(): { path: string; date: string }[] {
	const lines = current.text.split('\n');
	const out: { path: string; date: string }[] = [];
	lines.forEach((line, i) => {
		const m = line.trim().match(/^# Removed from library\s*(.*)$/);
		const rule = lines[i + 1]?.trim().match(/^exclude regex \^(.*)\$$/);
		if (m && rule) out.push({ path: rule[1].replace(/\\(.)/g, '$1'), date: m[1] });
	});
	return out;
}

/** Delete the exact-path exclude rule for `relPath` (and its "Removed from library" comment). */
export const unexcludeExactPath = (relPath: string) => unexclude(exactRule(relPath));

/** The rule "Remove from library" adds for a whole folder: everything at or below it. */
const folderRule = (folder: string) => `exclude regex ^${escapeRegex(folder)}/`;
export const excludeFolderPath = (folder: string, why: string) => addRule(folderRule(folder), why);
export const unexcludeFolderPath = (folder: string) => unexclude(folderRule(folder));
export const forgetRemovedFolder = (folder: string) => forget(folderRule(folder));

async function unexclude(rule: string): Promise<boolean> {
	const lines = current.text.split('\n');
	const at = lines.findIndex((l) => l.trim() === rule);
	if (at < 0) return false;
	let from = at;
	if (lines[from - 1]?.trim().startsWith(`# ${REMOVED}`)) from--;
	if (from > 0 && !lines[from - 1].trim()) from--; // the blank line excludeExactPath added
	lines.splice(from, at - from + 1);
	await saveRules(lines.join('\n'));
	return true;
}

/**
 * Keep `relPath` excluded but take it off the Controls page's removed list: the "Removed from
 * library" comment above its rule becomes a "Forgotten" one, which removedPaths doesn't match.
 */
export const forgetRemovedPath = (relPath: string) => forget(exactRule(relPath));

async function forget(rule: string): Promise<void> {
	const lines = current.text.split('\n');
	const at = lines.findIndex((l) => l.trim() === rule);
	const m = lines[at - 1]?.trim().match(/^# Removed from library\s*(.*)$/);
	if (at < 0 || !m) return;
	const today = new Date().toISOString().slice(0, 10);
	lines[at - 1] = `# Forgotten ${today} (removed from library${m[1] ? ` ${m[1]}` : ''})`;
	await saveRules(lines.join('\n'));
}

export const excludeExactPath = (relPath: string, why: string) => addRule(exactRule(relPath), why);

async function addRule(rule: string, why: string) {
	const text = current.text.endsWith('\n') ? current.text : current.text + '\n';
	await saveRules(`${text}\n# ${why}\n${rule}\n`);
}
