import { browser } from '$app/env';
import { untrack } from 'svelte';
import { TOP, parsePlace, placeQuery, type LibraryView, type Place } from '#lib/browse.ts';

/**
 * This tab's place in the library (see Place in browse.ts) and its last library view, so Grid,
 * List, By type, and a space's 📁 panel all pick up where you were. Each tab keeps its own, in
 * sessionStorage, so two tabs don't move each other about. The server keeps the last one any tab
 * used (meta `last_place`): a new tab starts from that.
 */

const KEY = 'library.place';

export const tab = $state<{
	view: LibraryView;
	place: Place;
	/** Whether this tab's space has its 📁 panel open (it shows `view` at `place`). */
	panelOpen: boolean;
	/** Closes the panel, going back to moving about the space: set by the space showing it. */
	closePanel: (() => void) | null;
	/** Whether this tab has a place of its own yet (else it takes the server's). */
	started: boolean;
}>({ view: 'grid', place: { ...TOP }, panelOpen: false, closePanel: null, started: false });

if (browser) {
	const kept = sessionStorage.getItem(KEY);
	if (kept) {
		Object.assign(tab, parsePlace(kept));
		tab.started = true;
	}
}

const same = (a: Place, b: Place) =>
	a.dir === b.dir && a.flat === b.flat && a.kind === b.kind && a.tags.join('\n') === b.tags.join('\n');

/** A new tab starts from the place the server last saw (from the layout's data). */
export function startFrom(shared: string | null | undefined) {
	// On the server this module is shared by every request: it's only ever set in the browser.
	if (!browser || untrack(() => tab.started)) return;
	Object.assign(tab, parsePlace(shared));
	tab.started = true;
}

/**
 * Note where this tab is now. `save` also tells the server (library pages do that themselves as
 * they load; the panel, which doesn't load pages, asks for it).
 */
export function setPlace(view: LibraryView, place: Place, save = false) {
	if (!browser) return;
	// Called from effects: reading the tab's place here mustn't make them run again when it changes.
	const changed = untrack(() => view !== tab.view || !same(place, tab.place));
	const copy = { ...place, tags: [...place.tags] };
	tab.view = view;
	tab.place = copy;
	tab.started = true;
	// Not read back from `tab`, which would make a calling effect depend on what it just wrote.
	const json = JSON.stringify({ view, place: copy });
	sessionStorage.setItem(KEY, json);
	if (save && changed) void fetch('/place', { method: 'POST', body: json }).catch(() => {});
}

/**
 * This tab's view and place; while the page is made on the server (no tab yet), the server's last
 * one, `shared`.
 */
export const current = (shared: string | null | undefined) =>
	browser && tab.started ? { view: tab.view, place: tab.place } : parsePlace(shared);

/** The address of a library view at a place. */
export const viewHref = (view: LibraryView, place: Place) => `/?${placeQuery(view, place)}`;
