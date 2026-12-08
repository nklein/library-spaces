<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '$app/forms';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		byTitle,
		countKinds,
		crumbsFor,
		folderOf,
		folderPathOf,
		inside,
		libraryView,
		placeQuery,
		scopeQuery,
		subfolderOf as relativeFolder,
		type Folder,
		type LibraryView,
		type Place
	} from '#lib/browse.ts';
	import { KINDS, type Item, type ItemKind } from '#lib/types.ts';
	import { keepUndoForNext } from '#lib/undo.ts';
	import ItemCard from './ItemCard.svelte';

	/**
	 * The Grid, List and By type views of the library, browsing by folder unless flattened. On the
	 * library's own page (`mode: 'page'`) cards open items and the folder and filters are in the
	 * address. In a space's 📁 panel (`mode: 'select'`) the same views put items on the space or
	 * take them off, and moving about calls `onplace` instead (links still work in a new tab).
	 */
	let {
		mode = 'page',
		view,
		place,
		items,
		dirs = [],
		strayLinks = [],
		onSpaces = [],
		error,
		onplace,
		self,
		inSpace = new Set(),
		ontoggle,
		onaddall,
		onfolder
	}: {
		mode?: 'page' | 'select';
		view: LibraryView;
		place: Place;
		/** Every item shown in the library (those with files to be found), folder items too. */
		items: Item[];
		/** Folders on disk: empty ones show too. */
		dirs?: string[];
		/** Page: symlinks in data/managed here, which belong in data/unmanaged. */
		strayLinks?: string[];
		/** Page: the items with a card on some space (to warn before removing a folder of them). */
		onSpaces?: number[];
		/** Page: a folder that couldn't be made or removed. */
		error?: string;
		/** Select: moving to another place (folder, Folders switch, filters). */
		onplace?: (place: Place) => void;
		/** Select: the open space's own item, which can't go on itself. */
		self?: number;
		/** Select: what's on the space. */
		inSpace?: Set<number>;
		/** Select: put an item on the space, or take it off. */
		ontoggle?: (item: Item, add: boolean) => void;
		/** Select: put all of these on the space (⌘A: everything shown). */
		onaddall?: (items: Item[]) => void;
		/** Select: put a folder on the space as a card, or take it off. */
		onfolder?: (path: string, add: boolean) => void;
	} = $props();

	const selecting = $derived(mode === 'select');
	const shown = $derived(libraryView(items, dirs, place));
	const counts = $derived(countKinds(items));

	/** Form actions keep the page's settings in the URL (view, folder, type). */
	const action = (name: string) => `?${page.url.searchParams}&/${name}`;
	/** Naming a new folder or space here (a small form under the breadcrumbs). */
	let naming = $state<'folder' | 'space' | null>(null);
	let namingForm = $state<HTMLFormElement>();
	const folderName = $derived(place.dir.split('/').at(-1));

	// ---- Adding here: uploads, notes and links go into this folder of data/managed ----

	let noteDialog = $state<HTMLDialogElement>();
	let linkDialog = $state<HTMLDialogElement>();
	let uploadForm = $state<HTMLFormElement>();
	let fileInput = $state<HTMLInputElement>();
	/** The add under way, and what went wrong with the last one. */
	let adding = $state<'upload' | 'note' | 'link' | null>(null);
	let addError = $state<{ kind: 'upload' | 'note' | 'link'; text: string } | null>(null);
	/** Where things added here go, as the dialogs say it. */
	const here = $derived(place.dir ? `“${folderName}”` : 'the top level');

	/** "+ Add here": what was picked. The menu goes back to its label straight away. */
	function addHere(e: Event & { currentTarget: HTMLSelectElement }) {
		const what = e.currentTarget.value;
		e.currentTarget.value = '';
		if (what === 'upload') fileInput?.click();
		else if (what === 'note') openDialog(noteDialog);
		else if (what === 'link') openDialog(linkDialog);
		else if (what === 'folder' || what === 'space') {
			naming = what;
			focusSoon(() => namingForm?.querySelector('input:not([type=hidden])'));
		}
	}

	/**
	 * Focus the field to type in once the menu has closed. Left to `autofocus`, some browsers
	 * (Safari) hand focus back to the menu afterwards, so it's done again on the next frame.
	 */
	function focusSoon(field: () => HTMLElement | null | undefined) {
		requestAnimationFrame(() => requestAnimationFrame(() => field()?.focus()));
	}

	/** Where an item's card goes: a space's item opens the space; anything else, its page. */
	const itemHref = (item: Item) =>
		item.kind === 'space' && item.space_slug ? `/?space=${encodeURIComponent(item.space_slug)}` : `/item/${item.id}/`;

	function openDialog(d: HTMLDialogElement | undefined) {
		addError = null;
		d?.showModal();
		focusSoon(() => d?.querySelector('input:not([type=hidden])'));
	}
	/** Submit, then close the form's dialog (if any) and clear it; on a failure, keep both and say why. */
	const submitAdd =
		(kind: 'upload' | 'note' | 'link'): SubmitFunction =>
		() => {
			adding = kind;
			addError = null;
			return async ({ result, formElement, update }) => {
				adding = null;
				if (result.type === 'failure') {
					addError = { kind, text: String(result.data?.addError ?? 'That didn’t work.') };
					return;
				}
				formElement.closest('dialog')?.close();
				formElement.reset();
				await update();
			};
		};

	// ---- Moving about: the folder, the Folders switch, and the filters ----

	type Change = { kind?: ItemKind | null; dir?: string; flat?: boolean; tags?: string[] };
	const moved = (c: Change): Place => ({
		kind: c.kind === undefined ? place.kind : c.kind,
		dir: c.dir ?? place.dir,
		flat: c.flat ?? place.flat,
		tags: c.tags ?? place.tags
	});
	/** The address of this view with some settings changed; the others carry over. */
	const href = (c: Change) => `/?${placeQuery(view, moved(c))}`;
	/** Go there: on the page, by following the link; in the panel, without leaving the space. */
	function go(c: Change) {
		if (selecting) onplace?.(moved(c));
		else void goto(href(c));
	}
	/** A plain click on a link in the panel moves the panel; a click to open a new tab still does. */
	function follow(e: MouseEvent, c: Change) {
		if (!selecting || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		e.preventDefault();
		go(c);
	}

	/** Items are shown with the subfolder they're in when what's below the folder is shown too. */
	const below = $derived(place.flat);

	const crumbs = $derived(crumbsFor(place.dir));
	const subfolderOf = (item: Item) => relativeFolder(item, place.dir);

	const grouped = $derived(
		KINDS.map((k) => ({ kind: k, items: shown.items.filter((i) => i.kind === k) })).filter((g) => g.items.length)
	);
	const total = $derived(Object.values(counts).reduce((a, b) => a + b, 0));

	// ---- Selecting (in the panel) ----

	/** How many items in a folder (and below) are on the space. */
	const onSpace = (f: Folder) =>
		items.filter((i) => i.kind !== 'folder' && inSpace.has(i.id) && inside(folderOf(i), f.dir)).length;
	/** Whether the folder itself is on the space, as a card. */
	const folderOn = (f: Folder) => items.some((i) => i.kind === 'folder' && folderPathOf(i) === f.dir && inSpace.has(i.id));

	function toggle(item: Item) {
		if (item.id === self) return;
		ontoggle?.(item, !inSpace.has(item.id));
	}
	const toggleKey = (e: KeyboardEvent, item: Item) => {
		if (e.key !== ' ' && e.key !== 'Enter') return;
		e.preventDefault();
		toggle(item);
	};

	// ---- Guessed tags: items that look like they belong in a tag filter (see guesses.ts) ----

	/** For the tag filter: items with all but one of its tags that look like they have that one too. */
	let guessed = $state<{ id: number; tag: string; share: number }[]>([]);
	$effect(() => {
		const tags = place.tags;
		if (!tags.length) {
			guessed = [];
			return;
		}
		let stale = false;
		fetch(`/guesses?${new URLSearchParams(tags.map((t) => ['tag', t]))}`)
			.then((r) => (r.ok ? r.json() : { guesses: [] }))
			.then((d: { guesses: typeof guessed }) => {
				if (!stale) guessed = d.guesses;
			})
			.catch(() => {});
		return () => {
			stale = true;
		};
	});
	const byId = $derived(new Map(items.map((i) => [i.id, i])));
	/**
	 * The guesses here: in this folder (and below it, without Folders), of the type chosen, not on
	 * the space itself.
	 * By title, like the items above them, rather than by how sure the guess is.
	 */
	const guesses = $derived.by(() => {
		const tagOf = new Map<number, string>();
		for (const g of guessed) {
			const item = byId.get(g.id);
			if (item && item.id !== self && (!place.kind || item.kind === place.kind) &&
				(place.flat ? inside(folderOf(item), place.dir) : folderOf(item) === place.dir))
				tagOf.set(item.id, g.tag);
		}
		return byTitle(items.filter((i) => tagOf.has(i.id))).map((item) => ({ item, tag: tagOf.get(item.id)! }));
	});
	/**
	 * Guesses answered here: they stay where they are until the view is next loaded (moving them
	 * straight away made the page jump about), a taken one with its tag drawn solid, a turned-down
	 * one with its tag struck through.
	 */
	let answered = $state(new Map<number, 'taken' | 'refused'>());
	$effect(() => {
		void place.tags;
		answered = new Map();
	});
	/** Take a guess (the item gets the tag), or turn it down (it isn't guessed again). */
	async function answer(item: Item, tag: string, accept: boolean) {
		answered = new Map([...answered, [item.id, accept ? 'taken' : 'refused']]);
		await fetch('/guesses', { method: 'POST', body: JSON.stringify({ item: item.id, tag, accept }) });
	}

	/** ⌘A in the panel adds every item shown (not folder cards), e.g. everything with the chosen tags. */
	function onkeydown(e: KeyboardEvent) {
		if (!selecting || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'a') return;
		// Not while typing; the tag menu may still have focus after choosing a tag, which is fine.
		if ((e.target as Element).closest?.('input, textarea, [contenteditable]')) return;
		e.preventDefault();
		onaddall?.(shown.items.filter((i) => i.id !== self));
	}
</script>

<svelte:window {onkeydown} />

{#snippet badge(item: Item)}
	<span class="badge">{item.id === self ? 'This space' : inSpace.has(item.id) ? '✓ On this space' : '+ Add to space'}</span>
{/snippet}

{#snippet folderBadge(f: Folder)}
	{@const on = folderOn(f)}
	<button class="badge folder-badge" aria-pressed={on} onclick={() => onfolder?.(f.dir, !on)}
		title={on ? 'Take the folder card off this space' : 'Put the folder itself on this space as a card'}>
		{on ? '✓ Folder on this space' : '+ Add to space'}
	</button>
{/snippet}

{#snippet card(item: Item)}
	{#if selecting}
		{@const itself = item.id === self}
		<ItemCard
			{item}
			folder={below ? subfolderOf(item) : ''}
			class={itself ? 'itself' : inSpace.has(item.id) ? 'on' : 'off'}
			role="checkbox"
			aria-checked={inSpace.has(item.id)}
			aria-disabled={itself}
			tabindex={itself ? -1 : 0}
			onclick={() => toggle(item)}
			onkeydown={(e) => toggleKey(e, item)}
		>
			{@render badge(item)}
		</ItemCard>
	{:else}
		<ItemCard {item} href={itemHref(item)} folder={below ? subfolderOf(item) : ''} />
	{/if}
{/snippet}

{#snippet rowContent(item: Item)}
	<span class="kind">{item.kind}</span>
	<span class="title">{#if below && subfolderOf(item)}<span class="muted">{subfolderOf(item)}/</span>{/if}{item.title}</span>
	{#if selecting}{@render badge(item)}{:else}<span class="muted date">{item.created_at.slice(0, 10)}</span>{/if}
{/snippet}

{#snippet row(item: Item)}
	{#if selecting}
		{@const itself = item.id === self}
		<div
			class={['row', itself ? 'itself' : inSpace.has(item.id) ? 'on' : 'off']}
			role="checkbox"
			aria-checked={inSpace.has(item.id)}
			aria-disabled={itself}
			tabindex={itself ? -1 : 0}
			onclick={() => toggle(item)}
			onkeydown={(e) => toggleKey(e, item)}
		>
			{@render rowContent(item)}
		</div>
	{:else}
		<a class="row" href={itemHref(item)}>{@render rowContent(item)}</a>
	{/if}
{/snippet}

<!-- This stays put while the folders and items below it scroll, so the filters and breadcrumbs (and,
     on the library page, the header's views) are at hand at the end of a long list. -->
<div class="pinned" class:pinned-top={!selecting}>
<div class="toolbar">
	<a
		class="toggle"
		href={href({ flat: !place.flat })}
		onclick={(e) => follow(e, { flat: !place.flat })}
		role="switch"
		aria-checked={!place.flat}
		title={place.flat ? 'Show folders' : 'Show everything in and below this folder at once'}
	>
		<span class="track" aria-hidden="true"><span class="knob"></span></span>
		Folders
	</a>
	<div class="filters">
		<a href={href({ kind: null })} onclick={(e) => follow(e, { kind: null })} class:active={!place.kind}>All ({total})</a>
		{#each KINDS as k (k)}
			{#if counts[k]}
				<a href={href({ kind: k })} onclick={(e) => follow(e, { kind: k })} class:active={place.kind === k}>{k} ({counts[k]})</a>
			{/if}
		{/each}
	</div>
	{#if selecting}
		<span class="muted small">Click an item to add it to this space or take it off; ⌘A adds everything shown.</span>
	{/if}
	{#if place.tags.length || shown.tagOptions.length}
		<div class="tag-filter">
			{#each place.tags as t (t)}
				{@const rest = place.tags.filter((x) => x !== t)}
				<a class="tag" href={href({ tags: rest })} onclick={(e) => follow(e, { tags: rest })} title="Stop filtering by {t}">{t} <span aria-hidden="true">×</span></a>
			{/each}
			{#if shown.tagOptions.length}
				<select
					aria-label="Filter by tag"
					onchange={(e) => {
						const t = e.currentTarget.value;
						e.currentTarget.value = '';
						if (t) go({ tags: [...place.tags, t] });
					}}
				>
					<option value="">{place.tags.length ? 'And tag…' : 'Filter by tag…'}</option>
					{#each shown.tagOptions as o (o.tag)}<option value={o.tag}>{o.tag} ({o.count})</option>{/each}
				</select>
			{/if}
		</div>
	{/if}
</div>

	<!-- Always shown, even at the top with nothing to go up to: it's also where "+ Add here" is. -->
	<nav class="crumbs" aria-label="Folder">
		<a href={href({ dir: '' })} onclick={(e) => follow(e, { dir: '' })}>Library</a>
		{#each crumbs as c (c.dir)}
			<span class="muted">›</span>
			<a href={href({ dir: c.dir })} onclick={(e) => follow(e, { dir: c.dir })}>{c.name}</a>
		{/each}
		<!-- Uploads, notes (Markdown files), links (.link files), folders and spaces (.space files)
		     go into this folder of data/managed. Not from a space's panel. -->
		{#if !selecting}
		<span class="add-here">
			{#if place.dir}
				<form
					method="POST"
					action={action('removeFolder')}
					use:enhance={({ cancel }) => {
						// Anything in it (or the folder's own card) on a space comes off, until it's restored.
						const on = new Set(onSpaces);
						const carded = items.some(
							(i) => on.has(i.id) && inside(i.kind === 'folder' ? folderPathOf(i) : folderOf(i), place.dir)
						);
						const warning = carded
							? ' Some of what’s in it is on spaces: those cards come off until it’s restored (⌘Z, or Restore on the Controls page).'
							: '';
						if (!confirm(`Remove "${folderName}" from the library?${warning}`)) {
							cancel();
							return;
						}
						return async ({ result, update }) => {
							if (result.type !== 'success' || !result.data?.removedFolder) return update();
							// Undone from the parent folder, which says so.
							const { removedFolder, undo, to } = result.data;
							keepUndoForNext(String(undo), `Removed the folder “${removedFolder}” from the library. ⌘Z to undo.`);
							await goto(String(to));
						};
					}}
				>
					<input type="hidden" name="dir" value={place.dir} />
					<button class="link danger-link">Remove folder</button>
				</form>
			{/if}
			<!-- Search and Ask limited to what's shown: this folder and below, with the tags and type. -->
			<a
				class="search-here"
				href="/search{scopeQuery(place) ? `?${scopeQuery(place)}` : ''}"
				title="Search and ask in {place.dir || 'the library'}{place.tags.length ? `, tagged ${place.tags.join(' and ')}` : ''}{place.kind ? `, ${place.kind} only` : ''}"
				>Search here</a
			>
			<!-- Last in the row: the easiest place to reach for. -->
			<select class="add-menu" aria-label="Add here" disabled={!!adding} onchange={addHere}>
				<option value="">{adding === 'upload' ? 'Uploading…' : '+ Add here'}</option>
				<option value="upload">Upload files…</option>
				<option value="note">Note…</option>
				<option value="link">Link…</option>
				<option value="folder">Folder…</option>
				<option value="space">Space…</option>
			</select>
		</span>
		{/if}
	</nav>
	{#if naming && !selecting}
		<!-- A new folder stays on this page; a new space opens (the action redirects to it). -->
		<form
			bind:this={namingForm}
			class="new-folder"
			method="POST"
			action={action(naming === 'folder' ? 'newFolder' : 'space')}
			use:enhance={() => async ({ result, update }) => {
				await update();
				if (result.type === 'success' || result.type === 'redirect') naming = null;
			}}
		>
			<input type="hidden" name="dir" value={place.dir} />
			{#key naming}
				<!-- svelte-ignore a11y_autofocus -->
				<input name={naming === 'folder' ? 'folderName' : 'spaceName'} autocomplete="off" required autofocus
					placeholder={naming === 'folder' ? 'New folder name' : 'New space name'}
					aria-label={naming === 'folder' ? 'New folder name' : 'New space name'}
					onkeydown={(e) => e.key === 'Escape' && (naming = null)} />
			{/key}
			<button>{naming === 'folder' ? 'Make folder' : 'Make space'}</button>
			<button type="button" class="secondary" onclick={() => (naming = null)}>Cancel</button>
		</form>
	{/if}
	{#if error}<p class="error small">{error}</p>{/if}
	{#if addError?.kind === 'upload'}<pre class="error small">{addError.text}</pre>{/if}
</div>
	{#if strayLinks.length && !selecting}
		<div class="stray small" role="note">
			<p>
				{strayLinks.length === 1 ? 'This is a symlink' : 'These are symlinks'} in <code>data/managed</code>,
				where the library deletes files when asked to, even through a link into another folder. Links
				to folders and files elsewhere belong in <code>data/unmanaged</code>, at the same path, where
				nothing is ever written or deleted:
			</p>
			<ul>
				{#each strayLinks as l (l)}<li><code>{l}</code></li>{/each}
			</ul>
		</div>
	{/if}

	{#if total === 0 && !shown.folders.length && !selecting}
		<div class="card empty">
			<p>Your library is empty.</p>
			<p class="muted small">Add files, notes and links with the + buttons above, or put files in <code>data/managed</code>.</p>
		</div>
	{:else if !shown.folders.length && !shown.items.length}
		<p class="muted">
			Nothing here{place.kind ? ` of type ${place.kind}` : ''}{place.tags.length ? ` tagged ${place.tags.join(' and ')}` : ''}.
		</p>
	{/if}

	{#if view === 'list'}
		{#if shown.folders.length || shown.items.length}
			<div class="card list" class:selecting>
				{#each shown.folders as f (f.dir)}
					{#if selecting}
						{@const n = onSpace(f)}
						<div class="row folder-row" class:some={n > 0} class:on={folderOn(f)}>
							<span class="kind">folder</span>
							<a class="title" href={href({ dir: f.dir })} onclick={(e) => follow(e, { dir: f.dir })}>📁 {f.name}</a>
							<span class="muted date">{n} of {f.count} on this space {@render folderBadge(f)}</span>
						</div>
					{:else}
						<a class="row" href={href({ dir: f.dir })}>
							<span class="kind">folder</span>
							<span class="title">📁 {f.name}</span>
							<span class="muted date">{f.count} item{f.count === 1 ? '' : 's'}</span>
						</a>
					{/if}
				{/each}
				{#each shown.items as item (item.id)}{@render row(item)}{/each}
			</div>
		{/if}
	{:else}
		{#if shown.folders.length}
			<div class="grid folders">
				{#each shown.folders as f (f.dir)}
					{#if selecting}
						{@const n = onSpace(f)}
						<div class="card item folder-card" class:some={n > 0} class:on={folderOn(f)}>
							<a class="open" href={href({ dir: f.dir })} onclick={(e) => follow(e, { dir: f.dir })}>
								<strong class="title">📁 {f.name}</strong>
								<span class="muted small">{n} of {f.count} on this space</span>
							</a>
							{@render folderBadge(f)}
						</div>
					{:else}
						<a class="card item folder-card" href={href({ dir: f.dir })}>
							<strong class="title">📁 {f.name}</strong>
							<span class="muted small">{f.count} item{f.count === 1 ? '' : 's'}</span>
						</a>
					{/if}
				{/each}
			</div>
		{/if}
		{#if view === 'grid'}
			{#if shown.items.length}
				<div class="grid" class:selecting>
					{#each shown.items as item (item.id)}{@render card(item)}{/each}
				</div>
			{/if}
		{:else}
			{#each grouped as g (g.kind)}
				<section>
					<h2>{g.kind} <span class="muted">({g.items.length})</span></h2>
					<div class="grid" class:selecting>
						{#each g.items as item (item.id)}{@render card(item)}{/each}
					</div>
				</section>
			{/each}
		{/if}
	{/if}

	{#if guesses.length}
		<!-- Only offered: nothing is tagged until ✓. In a space's panel they can go on the space, but
		     tagging is left to the library's own pages. -->
		<section class="guessed">
			<h2>
				{guesses.length} more look{guesses.length === 1 ? 's' : ''} like
				{#if place.tags.length === 1}<em>{place.tags[0]}</em>{:else}they belong here{/if}
				<span class="muted small">guessed from the items most like them</span>
			</h2>
			{#if view === 'list'}
				<div class="card list" class:selecting>
					{#each guesses as g (g.item.id)}
						<div class="guess-row">
							{@render row(g.item)}
							{@render guessBar(g.item, g.tag)}
						</div>
					{/each}
				</div>
			{:else}
				<div class="grid" class:selecting>
					{#each guesses as g (g.item.id)}
						<div class="guess">
							{@render card(g.item)}
							{@render guessBar(g.item, g.tag)}
						</div>
					{/each}
				</div>
			{/if}
		</section>
	{/if}

{#snippet guessBar(item: Item, tag: string)}
	<p class="guess-bar small">
		{#if answered.get(item.id) === 'taken'}
			<span class="muted">Tagged</span> <span class="guess-tag taken">{tag}</span>
		{:else if answered.get(item.id) === 'refused'}
			<span class="muted">Not</span> <span class="guess-tag refused">{tag}</span>
		{:else}
			<span class="muted">Looks like</span> <span class="guess-tag">{tag}</span>
		{/if}
		{#if !selecting && !answered.has(item.id)}
			<button type="button" class="secondary" title="Tag it “{tag}”" onclick={() => answer(item, tag, true)}>✓ Tag it</button>
			<button type="button" class="secondary" title="It isn’t: don’t suggest it again" onclick={() => answer(item, tag, false)}>✕</button>
		{/if}
	</p>
{/snippet}

{#if !selecting}
<form bind:this={uploadForm} class="hidden" method="POST" action={action('upload')} enctype="multipart/form-data" use:enhance={submitAdd('upload')}>
	<input type="hidden" name="dir" value={place.dir} />
	<input bind:this={fileInput} type="file" name="files" multiple onchange={() => fileInput?.files?.length && uploadForm?.requestSubmit()} />
</form>

<dialog bind:this={noteDialog} class="add-dialog" aria-labelledby="note-title">
	<form method="POST" action={action('note')} use:enhance={submitAdd('note')}>
		<h2 id="note-title">New note in {here}</h2>
		<input type="hidden" name="dir" value={place.dir} />
		<input name="name" autocomplete="off" placeholder="Name (blank: its first line)" aria-label="Name" />
		<textarea name="content" rows="12" placeholder="Markdown…" aria-label="Contents"></textarea>
		<p class="muted small">Saved as a Markdown file in this folder of <code>data/managed</code>.</p>
		{#if addError?.kind === 'note'}<pre class="error small">{addError.text}</pre>{/if}
		<div class="buttons">
			<button type="button" class="secondary" onclick={() => noteDialog?.close()}>Cancel</button>
			<button disabled={!!adding}>{adding === 'note' ? 'Saving…' : 'Save note'}</button>
		</div>
	</form>
</dialog>

<dialog bind:this={linkDialog} class="add-dialog" aria-labelledby="link-title">
	<form method="POST" action={action('link')} use:enhance={submitAdd('link')}>
		<h2 id="link-title">New link in {here}</h2>
		<input type="hidden" name="dir" value={place.dir} />
		<input name="url" type="url" placeholder="https://…" aria-label="URL" required />
		<input name="title" autocomplete="off" placeholder="Name (blank: the page’s title)" aria-label="Name" />
		<p class="muted small">
			Saved as a <code>.link</code> file in this folder of <code>data/managed</code>. The page is fetched
			and its text indexed (a PDF’s text, or an image’s description), and nothing else is kept. One
			that can’t be fetched is added anyway, without its text.
		</p>
		{#if addError?.kind === 'link'}<pre class="error small">{addError.text}</pre>{/if}
		<div class="buttons">
			<button type="button" class="secondary" onclick={() => linkDialog?.close()}>Cancel</button>
			<button disabled={!!adding}>{adding === 'link' ? 'Fetching…' : 'Add link'}</button>
		</div>
	</form>
</dialog>

{/if}

<style>
	.stray {
		margin: 0.5rem 0 1rem; padding: 0.5rem 0.8rem; border-radius: var(--radius);
		border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
		background: color-mix(in srgb, var(--danger) 8%, transparent);
	}
	.stray p { margin: 0 0 0.3rem; }
	.stray ul { margin: 0; padding-left: 1.2rem; }
	/* In a space's panel, at the top of the panel (which scrolls itself), reaching up over its
	   padding so nothing scrolls by in the gap above. */
	.pinned {
		position: sticky; top: 0; z-index: 5; background: var(--bg);
		margin-top: -1rem; padding-top: 1rem; border-bottom: 1px solid var(--border); margin-bottom: 1rem;
	}
	/* On the library page, under the header (which stays put too), reaching up to it. */
	.pinned-top { top: var(--header-height, 0); margin-top: -1.5rem; padding-top: 1.5rem; }
	.toolbar { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; margin-bottom: 1.25rem; }
	.toggle { display: inline-flex; align-items: center; gap: 0.45rem; color: var(--text); text-decoration: none; font-size: 0.9rem; }
	.track { width: 2rem; height: 1.1rem; border-radius: 999px; background: var(--border); position: relative; transition: background 0.15s; }
	.knob { position: absolute; top: 0.15rem; left: 0.15rem; width: 0.8rem; height: 0.8rem; border-radius: 50%; background: var(--bg); transition: transform 0.15s; }
	.toggle[aria-checked='true'] .track { background: var(--accent); }
	.toggle[aria-checked='true'] .knob { transform: translateX(0.9rem); }
	.filters { display: flex; flex-wrap: wrap; gap: 0.75rem; font-size: 0.9rem; }
	.filters a { color: var(--muted); text-decoration: none; }
	.filters a.active { color: var(--text); font-weight: 600; }

	/* On a line of its own from the start: it grows as tags are chosen, and would jump down. */
	.tag-filter { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; font-size: 0.85rem; }
	.tag-filter .tag {
		padding: 0.1rem 0.55rem; border-radius: 999px; text-decoration: none; color: var(--text);
		background: color-mix(in srgb, var(--accent) 14%, transparent);
	}
	.tag-filter .tag span { color: var(--muted); }
	.tag-filter select { width: auto; max-width: 16rem; padding: 0.2rem 0.4rem; font-size: 0.85rem; }
	.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 1rem; }

	.guessed { margin-top: 2rem; padding-top: 1rem; border-top: 1px dashed var(--border); }
	.guessed h2 { text-transform: none; font-size: 1rem; font-weight: 600; display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: baseline; }
	.guess { display: flex; flex-direction: column; gap: 0.35rem; }
	.guess > :global(:first-child) { flex: 1; opacity: 0.8; }
	.guess-row { border-bottom: 1px solid var(--border); }
	.guess-row:last-child { border-bottom: 0; }
	.guess-row :global(.row) { border-bottom: 0; }
	.guess-row .guess-bar { padding: 0 1rem 0.5rem 8rem; }
	.guess-bar { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; margin: 0; }
	.guess-bar button { padding: 0.1rem 0.5rem; font-size: 0.8rem; }
	.guess-tag {
		padding: 0.05rem 0.5rem; border-radius: 999px; border: 1px dashed color-mix(in srgb, var(--accent) 60%, transparent);
	}
	.guess-tag.taken { border-style: solid; background: color-mix(in srgb, var(--accent) 14%, transparent); }
	.guess-tag.refused { border-color: var(--border); color: var(--muted); text-decoration: line-through; }
	.title { overflow-wrap: anywhere; }

	.list { padding: 0; }
	.row { display: grid; grid-template-columns: 6rem 1fr auto; gap: 1rem; align-items: center; padding: 0.6rem 1rem; border-bottom: 1px solid var(--border); text-decoration: none; color: var(--text); }
	.row:last-child { border-bottom: 0; }
	.row:hover { background: var(--bg); }
	.row .title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.date { font-size: 0.85rem; }

	.crumbs { display: flex; gap: 0.4rem; flex-wrap: wrap; align-items: baseline; margin-bottom: 1rem; }
	.add-here { margin-left: auto; display: flex; gap: 1rem; font-size: 0.85rem; align-items: baseline; }
	.link { background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; font: inherit; text-decoration: underline; }
	.danger-link { color: var(--danger, #b42318); }
	.new-folder { display: flex; gap: 0.5rem; align-items: center; margin: -0.25rem 0 1rem; max-width: 32rem; }
	.new-folder input:not([type='hidden']) { flex: 1; }
	/* Styled as a secondary button (outlined, like the space details' buttons) with a faint tint of the accent so it's
	   easy to spot, and its own arrow in the text colour. */
	.add-menu {
		width: auto; appearance: none; cursor: pointer; font-size: 0.85rem; font-weight: 600;
		padding: 0.3rem 1.6rem 0.3rem 0.75rem; border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border));
		border-radius: 6px;
		background: color-mix(in srgb, var(--accent) 12%, transparent) no-repeat right 0.55rem center / 0.6rem
			url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%231d1c1a' stroke-width='1.6'/%3E%3C/svg%3E");
		color: var(--text);
	}
	@media (prefers-color-scheme: dark) {
		.add-menu {
			/* A dark background needs more of the tint to show it. */
			background-color: color-mix(in srgb, var(--accent) 22%, transparent);
			background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 10 6'%3E%3Cpath d='M1 1l4 4 4-4' fill='none' stroke='%23ecebe8' stroke-width='1.6'/%3E%3C/svg%3E");
		}
	}
	.add-menu:disabled { opacity: 0.6; cursor: progress; }
	/* The open list in the page's own colours, not the button's. */
	.add-menu option { background: var(--bg); color: var(--text); font-weight: normal; }
	.folders { margin-bottom: 1rem; }
	/* An outlined button beside "+ Add here", without its tint: that one's the main action. */
	.search-here {
		font-weight: 600; padding: 0.3rem 0.75rem; border: 1px solid var(--border); border-radius: 6px;
		color: var(--text); text-decoration: none; background: var(--surface);
	}
	.search-here:hover { border-color: color-mix(in srgb, var(--accent) 35%, var(--border)); }
	.folder-card { display: flex; flex-direction: column; gap: 0.25rem; text-decoration: none; color: var(--text); }
	.folder-card:hover { border-color: var(--accent); }
	.small { font-size: 0.85rem; }

	section { margin-bottom: 2rem; }
	h2 { font-size: 1.1rem; text-transform: capitalize; }
	.empty { text-align: center; padding: 3rem 1rem; }
	.hidden { display: none; }
	.link:disabled { color: var(--muted); cursor: default; text-decoration: none; }
	.add-dialog {
		width: min(40rem, calc(100vw - 2rem)); padding: 1.25rem; border: 1px solid var(--border);
		border-radius: var(--radius); background: var(--surface); color: var(--text);
	}
	.add-dialog::backdrop { background: rgb(0 0 0 / 0.35); }
	.add-dialog form { display: flex; flex-direction: column; gap: 0.6rem; }
	.add-dialog h2 { font-size: 1.05rem; margin: 0 0 0.2rem; text-transform: none; }
	.add-dialog p { margin: 0; }
	.add-dialog textarea { font-family: var(--mono, ui-monospace, monospace); resize: vertical; }
	.add-dialog .buttons { display: flex; justify-content: flex-end; gap: 0.5rem; }
	/* In a space's panel: what's on the space stands out; the rest is faint until pointed at. */
	.selecting :global(.item), .selecting .row { cursor: pointer; }
	.selecting :global(.item.off), .selecting .row.off { opacity: 0.6; }
	.selecting :global(.item.on) { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
	.selecting .row.on { background: color-mix(in srgb, var(--accent) 10%, transparent); }
	.selecting :global(.item.itself), .selecting .row.itself { opacity: 0.5; cursor: default; }
	.selecting :global(.item:hover), .selecting .row:hover { opacity: 1; }
	.badge { margin-left: auto; font-size: 0.75rem; color: var(--accent); white-space: nowrap; }
	.folder-badge { background: none; border: 0; padding: 0; cursor: pointer; align-self: flex-start; margin: 0; }
	.folder-card .open { display: flex; flex-direction: column; gap: 0.25rem; text-decoration: none; color: inherit; }
	/* The folder's link covers its whole card or row, so a click anywhere but the button opens it. */
	.folder-card, .folder-row { position: relative; cursor: pointer; }
	.folder-card .open::after, .folder-row .title::after { content: ''; position: absolute; inset: 0; }
	.folder-badge { position: relative; z-index: 1; }
	.folder-card.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
	.folder-card.some { border-left: 4px solid var(--accent); }
	/* Drawn inside, so the row's columns stay in line with the others. */
	.folder-row.some { box-shadow: inset 4px 0 0 var(--accent); }
	.folder-row .title { text-decoration: none; color: var(--text); }
	.folder-row .date { display: flex; gap: 0.75rem; align-items: baseline; }
</style>
