#!/usr/bin/env node
/**
 * Unpack Overleaf projects into the library.
 *
 *     node tools/overleaf.mjs <dest-dir> <download.zip> [--dry-run]
 *     npm run tool:overleaf -- <download.zip> [--dry-run]   (into data/managed/overleaf)
 *
 * Overleaf's project list downloads several projects as one zip holding a zip per project. Each
 * project's zip is unpacked into its own folder, <dest-dir>/<project name>/, keeping its
 * subfolders.
 *
 * Downloading again later updates a project's folder in place: changed files are copied over,
 * files gone from the project are deleted, and unchanged files (by content) are left alone, so the
 * library doesn't index them again. Wiping and rewriting the folder would make its items disappear for a
 * moment and index everything afresh.
 *
 * Only files this tool put there are ever deleted: each project folder keeps a list of them in
 * .overleaf-import.json (hidden from the library by the index rules). A note or link added to the
 * folder in the app stays. Projects not in the download are left as they are, so deleting one on
 * Overleaf doesn't delete it here.
 *
 * Needs `unzip` (macOS has it). No dependencies: Node 20+.
 */

import { execFile } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// ---- Arguments ----

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const [destArg, zipArg] = args.filter((a) => a !== '--dry-run');
if (!destArg || !zipArg) {
	console.error('Usage: node tools/overleaf.mjs <dest-dir> <download.zip> [--dry-run]');
	process.exit(2);
}
const dest = resolve(destArg);
const zip = resolve(zipArg);
// data/unmanaged holds links into other repositories: the library never writes there.
if (dest.split(sep).includes('unmanaged')) {
	console.error(`Not writing into ${dest}: data/unmanaged is never written to. Use a folder in data/managed.`);
	process.exit(2);
}
await stat(zip).catch(() => {
	console.error(`No file at ${zip}.`);
	process.exit(2);
});

/** Left out of every project: macOS's extra folders and files, and LaTeX's build leftovers. */
const skip = (rel) =>
	rel.split('/').some((p) => p === '__MACOSX' || p === '.DS_Store' || p.startsWith('._')) ||
	/\.(aux|log|out|toc|lof|lot|fls|fdb_latexmk|synctex\.gz|synctex|bbl|blg|bcf|run\.xml|nav|snm|vrb|dvi|xdv)$/i.test(rel);

/** A project's folder name: its zip's name, without characters that are awkward in paths. */
const folderName = (zipName) =>
	basename(zipName, '.zip')
		.replace(/[/\\:\u0000-\u001f]/g, '-')
		.replace(/^[.\s]+|\s+$/g, '')
		.replace(/\s+/g, ' ') || 'untitled';

/** Regular files under `dir` (relative paths, with "/"); symlinks and other oddities are skipped. */
async function filesUnder(dir) {
	const out = [];
	async function visit(d) {
		for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
			const abs = join(d, e.name);
			if (e.isDirectory()) await visit(abs);
			else if (e.isFile()) out.push(relative(dir, abs).split(sep).join('/'));
		}
	}
	await visit(dir);
	return out;
}

const sameFile = async (a, b) => {
	const [sa, sb] = await Promise.all([stat(a), stat(b).catch(() => null)]);
	if (!sb?.isFile() || sa.size !== sb.size) return false;
	const [ba, bb] = await Promise.all([readFile(a), readFile(b)]);
	return ba.equals(bb);
};

/** Remove `dir` and empty folders above it, up to (not including) `top`. */
async function pruneEmpty(dir, top) {
	while (dir !== top && dir.startsWith(top + sep)) {
		if ((await readdir(dir).catch(() => ['?'])).length) return;
		await rmdir(dir).catch(() => {});
		dir = dirname(dir);
	}
}

// ---- Unpacking ----

const work = await mkdtemp(join(tmpdir(), 'overleaf-'));
const totals = { projects: 0, added: 0, updated: 0, removed: 0, same: 0, failed: 0 };
try {
	await run('unzip', ['-qq', '-o', zip, '-d', join(work, 'outer')]);
	// The projects' zips sit at the top; a zip further in is a file of a project.
	const inner = (await filesUnder(join(work, 'outer'))).filter((f) => !f.includes('/') && f.toLowerCase().endsWith('.zip'));
	// A single project's download: the zip is the project itself.
	if (!inner.length) inner.push(null);
	const names = new Set();
	for (const z of inner) {
		const name = folderName(z ? basename(z) : basename(zip));
		if (names.has(name)) {
			console.warn(`Two projects are named “${name}”; skipped the second (${z}). Rename one on Overleaf.`);
			continue;
		}
		names.add(name);
		const src = join(work, 'p', name);
		await mkdir(dirname(src), { recursive: true }); // unzip makes only the last folder
		try {
			if (z) await run('unzip', ['-qq', '-o', join(work, 'outer', z), '-d', src]);
			else await rename(join(work, 'outer'), src);
			await syncProject(name, src);
		} catch (e) {
			// One bad project doesn't stop the rest.
			totals.failed++;
			console.warn(`${name}: skipped (${e.cmd?.startsWith('unzip') ? 'not a zip file unzip can read' : e.message})`);
		}
	}
} finally {
	await rm(work, { recursive: true, force: true });
}
console.log(
	`${dryRun ? '(dry run) ' : ''}${totals.projects} project${totals.projects === 1 ? '' : 's'}: ` +
		`${totals.added} added, ${totals.updated} updated, ${totals.removed} removed, ${totals.same} unchanged` +
		(totals.failed ? `; ${totals.failed} skipped.` : '.')
);

/** Bring <dest>/<name> up to date with the unpacked project in `src`. */
async function syncProject(name, src) {
	const target = join(dest, name);
	const manifestPath = join(target, '.overleaf-import.json');
	const before = new Set(JSON.parse(await readFile(manifestPath, 'utf8').catch(() => '{"files":[]}')).files ?? []);
	const files = (await filesUnder(src)).filter((f) => !skip(f)).sort();
	const counts = { added: [], updated: [], removed: [], same: 0 };
	for (const rel of files) {
		const from = join(src, rel);
		const to = join(target, rel);
		const exists = !!(await lstat(to).catch(() => null));
		if (exists && (await sameFile(from, to))) {
			counts.same++;
			continue;
		}
		(exists ? counts.updated : counts.added).push(rel);
		if (dryRun) continue;
		await mkdir(dirname(to), { recursive: true });
		// Into place in one step, so the library never reads half a file.
		const tmp = join(dirname(to), `.${basename(to)}.overleaf-tmp`);
		// Dated now, not as in the zip: Overleaf writes the zip's times in UTC, which unzip takes for
		// local time (hours in the future here), and they're only when it was downloaded anyway.
		await copyFile(from, tmp);
		await rename(tmp, to);
	}
	const now = new Set(files);
	for (const rel of before) {
		if (now.has(rel)) continue;
		const to = join(target, rel);
		if (!(await lstat(to).catch(() => null))) continue;
		counts.removed.push(rel);
		if (dryRun) continue;
		await rm(to, { force: true });
		await pruneEmpty(dirname(to), target);
	}
	if (!dryRun) {
		await mkdir(target, { recursive: true });
		await writeFile(manifestPath, JSON.stringify({ files }, null, '\t') + '\n');
	}
	totals.projects++;
	totals.added += counts.added.length;
	totals.updated += counts.updated.length;
	totals.removed += counts.removed.length;
	totals.same += counts.same;
	const parts = [
		counts.added.length && `${counts.added.length} added`,
		counts.updated.length && `${counts.updated.length} updated`,
		counts.removed.length && `${counts.removed.length} removed`,
		counts.same && `${counts.same} unchanged`
	].filter(Boolean);
	console.log(`${name}: ${parts.join(', ') || 'empty'}`);
	for (const [mark, list] of [['+', counts.added], ['~', counts.updated], ['-', counts.removed]])
		for (const rel of list) console.log(`  ${mark} ${rel}`);
}
