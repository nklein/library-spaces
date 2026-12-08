<script lang="ts">
	import 'katex/dist/katex.min.css';
	import '../app.css';
	import { page } from '$app/state';
	import { afterNavigate, goto, invalidateAll } from '$app/navigation';
	import { note } from '#lib/note.svelte.ts';
	import { arriveAt, placeOf, textUndo, undoAt } from '#lib/undo.ts';
	import { current, setPlace, startFrom, tab, viewHref as placeHref } from '#lib/place.svelte.ts';
	import type { LibraryView } from '#lib/browse.ts';
	import type { LayoutProps } from './$types';

	let { data, children }: LayoutProps = $props();

	// A new tab starts at the place in the library the server last saw.
	$effect(() => startFrom(data.sharedPlace));

	// Undo only works on the page the change was made on: going elsewhere lets go of it.
	afterNavigate(() => arriveAt(placeOf(page.url, page.data)));

	// ⌘Z on pages without their own (spaces and item pages have theirs): the Library views and
	// the rest, where a removal is undone from the page it led to.
	async function onkeydown(e: KeyboardEvent) {
		if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'z' || e.shiftKey || textUndo(e.target)) return;
		const where = placeOf(page.url, page.data);
		if (where.startsWith('space:') || where.startsWith('item:')) return;
		e.preventDefault();
		const r = await undoAt(where);
		if (r?.href) await goto(r.href);
		else if (r) await invalidateAll();
	}

	const nav = [
		{ href: '/search', label: 'Search & ask' },
		{ href: '/controls', label: 'Controls' }
	];

	const views = [
		{ id: 'spaces', label: 'Spaces' },
		{ id: 'grid', label: 'Grid' },
		{ id: 'list', label: 'List' },
		{ id: 'kinds', label: 'By type' }
	];

	/** The header's height, for what stays put below it (the library views' controls). */
	let headerHeight = $state(0);
	$effect(() => document.documentElement.style.setProperty('--header-height', `${headerHeight}px`));

	/** The view shown, if the page is the library's: Spaces, Grid, List, or By type. */
	const shownView = $derived(page.url.pathname === '/' ? (page.data as { view?: string }).view : undefined);
	/** A space's 📁 panel is open: the header's views switch the panel instead. */
	const panelOpen = $derived(shownView === 'spaces' && tab.panelOpen);
	/** The view to mark as the one shown: the panel's, while it's open. */
	const currentView = $derived(panelOpen ? tab.view : shownView);

	/** Every view keeps this tab's place in the library: folder, Folders switch, and filters. */
	function viewHref(view: string) {
		if (view === 'spaces') return '/?view=spaces'; // the space last viewed
		return placeHref(view as LibraryView, current(data.sharedPlace).place);
	}
	/** With a space's panel open, Grid, List and By type change the panel, and Spaces closes it. */
	function switchView(e: MouseEvent, view: string) {
		if (!panelOpen || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		if (view === 'spaces') tab.closePanel?.();
		else setPlace(view as LibraryView, tab.place, true);
	}
</script>

<svelte:head>
	<link rel="icon" href="/favicon.ico" sizes="any" />
	<link rel="icon" href="/logo.svg" type="image/svg+xml" />
	<link rel="apple-touch-icon" href="/logo.png" />
	<title>Library-Spaces</title>
</svelte:head>

<header bind:offsetHeight={headerHeight}>
	<a class="brand" href="/"><img src="/logo.svg" alt="" width="28" height="28" />Library-Spaces</a>
	<nav>
		{#each nav as n (n.href)}
			<a href={n.href} aria-current={page.url.pathname === n.href ? 'page' : undefined}>{n.label}</a>
		{/each}
	</nav>
	<!-- The library's views, always at hand: the header's right-hand end. -->
	<div class="views" role="group" aria-label="Library view">
		{#each views as v (v.id)}
			<a href={viewHref(v.id)} onclick={(e) => switchView(e, v.id)} aria-current={currentView === v.id ? 'page' : undefined}
				>{v.label}</a
			>
		{/each}
	</div>
</header>

<!-- Spaces fill the window below the header; everything else is a centered column. -->
<main class:full={page.data.fullBleed}>
	{@render children()}
</main>

{#if note.text}<p class="note" role="status">{note.text}</p>{/if}

<svelte:window {onkeydown} />

<style>
	.note {
		position: fixed; left: 50%; bottom: 0.75rem; transform: translateX(-50%); z-index: 20; margin: 0;
		max-width: calc(100% - 2rem); padding: 0.35rem 0.8rem; font-size: 0.85rem; background: var(--surface);
		border: 1px solid var(--accent); border-radius: 8px; box-shadow: 0 2px 8px rgb(0 0 0 / 0.15);
	}
</style>
