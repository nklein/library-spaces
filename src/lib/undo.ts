/**
 * The tab's side of undo: the record of its last undoable change (signed by the server, opaque
 * here) and where it was made ("space:6"). It's in sessionStorage, so each tab has its own; it
 * outlives reloads and trips to other sites, and goes when the tab closes.
 */

import type { SpaceArrow, SpaceCard } from '#lib/types.ts';
import { showNote } from '#lib/note.svelte.ts';

const KEY = 'library-spaces:undo';
/** `where` for a change whose page goes away (removing an item): it's undone from the next page. */
const NEXT = 'next';

interface Kept {
	where: string;
	record: string;
	/** Shown on arriving at the next page. */
	note?: string;
}

function read(): Kept | undefined {
	try {
		return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') ?? undefined;
	} catch {
		return undefined;
	}
}

/** Remember the record of a change just made at `where`, in place of the last one. */
export function keepUndo(where: string, record: string | undefined) {
	if (record) sessionStorage.setItem(KEY, JSON.stringify({ where, record } satisfies Kept));
}

/** The record of the last change, if it was made at `where`. */
export function keptUndo(where: string): string | undefined {
	const k = read();
	return k?.where === where ? k.record : undefined;
}

/**
 * Remember the record of a change whose page goes away with it: it can be undone from the page
 * the tab goes to next, which says so with `note`.
 */
export function keepUndoForNext(record: string | undefined, note: string) {
	if (record) sessionStorage.setItem(KEY, JSON.stringify({ where: NEXT, record, note } satisfies Kept));
}

export function dropUndo() {
	sessionStorage.removeItem(KEY);
}

/**
 * The tab is now at `where`: a change made somewhere else can't be undone any more, even on
 * coming back to it (it could be out of sight and out of mind by then). Reloading keeps it. A
 * change waiting for the next page is undone from here.
 */
export function arriveAt(where: string) {
	const k = read();
	if (k?.where === NEXT) {
		sessionStorage.setItem(KEY, JSON.stringify({ where, record: k.record } satisfies Kept));
		if (k.note) showNote(k.note);
	} else if (k && k.where !== where) dropUndo();
}

/** Where a page is, for undo: a space, an item page, a library view and folder, or a path. */
export function placeOf(
	url: { pathname: string; searchParams: { get(name: string): string | null } },
	data: Record<string, unknown>
): string {
	if (url.pathname === '/') {
		if (data.view === 'spaces') {
			// The dial changes the address without loading the page, so the address says which, by
			// its slug (or, in an old address, its number); places are kept by number.
			const param = url.searchParams.get('space');
			const spaces = (data.spaces ?? []) as { space: { id: number; slug: string } }[];
			const id =
				spaces.find((s) => s.space.slug === param)?.space.id ??
				(param && /^\d+$/.test(param) ? param : (data.space as { id: number } | undefined)?.id);
			return `space:${id}`;
		}
		return `library:${data.view}:${(data.place as { dir?: string } | undefined)?.dir ?? ''}`;
	}
	const item = url.pathname.match(/^\/item\/(\d+)/);
	if (item) return `item:${item[1]}`;
	return url.pathname;
}

/**
 * Whether ⌘Z at `target` is the text field's own (undoing typing) rather than ours: in a text
 * area, or a field with text in it. An empty field, such as a tag box just after adding a tag,
 * leaves it to us.
 */
export function textUndo(target: EventTarget | null): boolean {
	const el = target as HTMLElement | null;
	if (!el?.closest) return false;
	if (el.closest('textarea, [contenteditable=""], [contenteditable="true"]')) return true;
	return el instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit'].includes(el.type) && el.value !== '';
}

/** A space as the server has it: its cards and arrows, name and tags. */
export type SpaceNow = { id: number; name: string; tags: string[]; fileTags: string[]; cards: SpaceCard[]; arrows: SpaceArrow[] };

/** What an undo did (see Undone in #lib/server/undo.ts): the page shows `space`, or goes to `href`. */
export type Undone = { message: string; space?: SpaceNow; href?: string };

/**
 * ⌘Z at `where`: undo the tab's last change if it was made there, and show what happened. The
 * caller shows the result (a space, a page to go to, or data to load again); null if nothing was
 * done.
 */
export async function undoAt(where: string): Promise<Undone | null> {
	const record = keptUndo(where);
	if (!record) {
		showNote('Nothing to undo.');
		return null;
	}
	dropUndo();
	let r: Undone;
	try {
		const res = await fetch('/undo', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ record })
		});
		if (!res.ok) throw new Error((await res.text()) || res.statusText);
		r = await res.json();
	} catch (e) {
		r = { message: `Couldn't undo: ${e instanceof Error ? e.message : e}` };
	}
	showNote(r.message);
	return r;
}
