<script lang="ts">
	import { browse, byTitle, crumbsFor, folderOf, folderPathOf, inside, subfolderOf, type Folder } from '#lib/browse.ts';
	import { hasAllTags, tagOptions } from '#lib/tags.ts';
	import { KINDS, type Item } from '#lib/types.ts';
	import ItemCard from './ItemCard.svelte';

	/**
	 * The library by type and folder, marking which items are on the space. Clicking an item adds
	 * it to the space or takes it off.
	 */
	let {
		items,
		dirs = [],
		self,
		inSpace,
		ontoggle,
		onaddall,
		onfolder
	}: {
		items: Item[];
		/** Folders on disk: empty ones show too. */
		dirs?: string[];
		/** The open space's own item: it can't go on itself. */
		self?: number;
		inSpace: Set<number>;
		ontoggle: (item: Item, add: boolean) => void;
		/** Put all of these on the space (⌘A: everything shown). */
		onaddall: (items: Item[]) => void;
		/** Put a folder on the space as a card, or take it off. */
		onfolder: (path: string, add: boolean) => void;
	} = $props();

	let dir = $state('');
	let flat = $state(false);
	/** Showing only items with all of these tags, at and below the folder. */
	let tags = $state<string[]>([]);

	const below = $derived(items.filter((i) => i.kind !== 'folder' && inside(folderOf(i), dir)));
	const matching = $derived(below.filter((i) => hasAllTags(i.tags, tags)));
	// By title, A–Z, like the rest of the library (browse sorts its own).
	const shown = $derived(
		tags.length
			? // Everything below that matches, after the subfolders with matches (counting only those).
				{ folders: browse(matching, dir).folders, items: byTitle(matching) }
			: flat
				? // Everything below, after this folder's subfolders (still there to go further down).
					{ folders: browse(items, dir, dirs).folders, items: byTitle(below) }
				: browse(items, dir, dirs)
	);
	const options = $derived(tagOptions(tags.length ? shown.items : below, tags));
	const grouped = $derived(
		KINDS.map((k) => ({ kind: k, items: shown.items.filter((i) => i.kind === k) })).filter(
			(g) => g.items.length
		)
	);
	const crumbs = $derived(crumbsFor(dir));
	const onSpace = (f: Folder) =>
		items.filter((i) => i.kind !== 'folder' && inSpace.has(i.id) && inside(folderOf(i), f.dir)).length;
	/** Whether the folder itself is on the space, as a card. */
	const folderOn = (f: Folder) =>
		items.some((i) => i.kind === 'folder' && folderPathOf(i) === f.dir && inSpace.has(i.id));

	function toggle(item: Item) {
		if (item.id === self) return;
		ontoggle(item, !inSpace.has(item.id));
	}

	/** ⌘A adds every item shown (not folder cards), e.g. everything with the chosen tags. */
	function onkeydown(e: KeyboardEvent) {
		if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'a') return;
		// Not while typing; the tag menu may still have focus after choosing a tag, which is fine.
		if ((e.target as Element).closest?.('input, textarea, [contenteditable]')) return;
		e.preventDefault();
		onaddall(shown.items.filter((i) => i.id !== self));
	}
</script>

<svelte:window {onkeydown} />

<div class="picker">
	<div class="bar">
		<nav class="crumbs" aria-label="Folder">
			<button class="link" onclick={() => (dir = '')}>Library</button>
			{#each crumbs as c (c.dir)}
				<span class="muted">›</span>
				<button class="link" onclick={() => (dir = c.dir)}>{c.name}</button>
			{/each}
		</nav>
		<button
			class="toggle"
			role="switch"
			aria-checked={!flat}
			onclick={() => (flat = !flat)}
			title={flat ? 'Show folders' : 'Show everything in and below this folder at once'}
		>
			<span class="track" aria-hidden="true"><span class="knob"></span></span>
			Folders
		</button>
		<span class="muted small">Click an item to add it to this space or take it off; ⌘A adds everything shown.</span>
		{#if tags.length || options.length}
			<div class="tag-filter">
				{#each tags as t (t)}
					<button class="tag" title="Stop filtering by {t}" onclick={() => (tags = tags.filter((x) => x !== t))}
						>{t} <span aria-hidden="true">×</span></button
					>
				{/each}
				{#if options.length}
					<select
						aria-label="Filter by tag"
						onchange={(e) => {
							const t = e.currentTarget.value;
							e.currentTarget.value = '';
							if (t) tags = [...tags, t];
						}}
					>
						<option value="">{tags.length ? 'And tag…' : 'Filter by tag…'}</option>
						{#each options as o (o.tag)}<option value={o.tag}>{o.tag} ({o.count})</option>{/each}
					</select>
				{/if}
			</div>
		{/if}
	</div>

	{#if shown.folders.length}
		<div class="grid folders">
			{#each shown.folders as f (f.dir)}
				{@const n = onSpace(f)}
				{@const on = folderOn(f)}
				<div class="card folder-card" class:some={n > 0} class:on>
					<button class="open" onclick={() => (dir = f.dir)}>
						<strong>📁 {f.name}</strong>
						<span class="muted small">{n} of {f.count} on this space</span>
					</button>
					<button class="badge" aria-pressed={on} onclick={() => onfolder(f.dir, !on)}
						title={on ? 'Take the folder card off this space' : 'Put the folder itself on this space as a card'}>
						{on ? '✓ Folder on this space' : '+ Add folder'}
					</button>
				</div>
			{/each}
		</div>
	{/if}

	{#each grouped as g (g.kind)}
		<section>
			<h2>{g.kind} <span class="muted">({g.items.length})</span></h2>
			<div class="grid">
				{#each g.items as item (item.id)}
					{@const on = inSpace.has(item.id)}
					{@const itself = item.id === self}
					<ItemCard
						{item}
						folder={flat || tags.length ? subfolderOf(item, dir) : ''}
						class={itself ? 'itself' : on ? 'on' : 'off'}
						role="checkbox"
						aria-checked={on}
						aria-disabled={itself}
						tabindex={itself ? -1 : 0}
						onclick={() => toggle(item)}
						onkeydown={(e) => (e.key === ' ' || e.key === 'Enter') && (e.preventDefault(), toggle(item))}
					>
						<span class="badge">{itself ? 'This space' : on ? '✓ On this space' : '+ Add'}</span>
					</ItemCard>
				{/each}
			</div>
		</section>
	{:else}
		{#if !shown.folders.length}<p class="muted">Nothing here.</p>{/if}
	{/each}
</div>

<style>
	.picker { padding: 1rem 1.25rem 3rem 5rem; max-width: 1200px; }
	.bar { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; margin-bottom: 1rem; }
	.crumbs { display: flex; gap: 0.4rem; flex-wrap: wrap; align-items: baseline; }
	.link { background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; }
	.toggle { display: inline-flex; align-items: center; gap: 0.45rem; background: none; border: 0; padding: 0; color: var(--text); font-size: 0.9rem; }
	.track { width: 2rem; height: 1.1rem; border-radius: 999px; background: var(--border); position: relative; }
	.knob { position: absolute; top: 0.15rem; left: 0.15rem; width: 0.8rem; height: 0.8rem; border-radius: 50%; background: var(--bg); transition: transform 0.15s; }
	.toggle[aria-checked='true'] .track { background: var(--accent); }
	.toggle[aria-checked='true'] .knob { transform: translateX(0.9rem); }
	.small { font-size: 0.85rem; }
	.tag-filter { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; font-size: 0.85rem; }
	.tag-filter .tag {
		padding: 0.1rem 0.55rem; border: 0; border-radius: 999px; color: var(--text); font-size: 0.85rem;
		background: color-mix(in srgb, var(--accent) 14%, transparent); cursor: pointer;
	}
	.tag-filter .tag span { color: var(--muted); }
	.tag-filter select { width: auto; max-width: 16rem; padding: 0.2rem 0.4rem; font-size: 0.85rem; }
	.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 1rem; }
	.folders { margin-bottom: 1.5rem; }
	.folder-card { display: flex; flex-direction: column; gap: 0.4rem; color: var(--text); }
	.folder-card:hover { border-color: var(--accent); }
	.folder-card.on { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
	.open { display: flex; flex-direction: column; gap: 0.25rem; text-align: left; background: none; border: 0; padding: 0; color: inherit; cursor: pointer; }
	.folder-card .badge { align-self: flex-start; margin: 0; background: none; border: 0; padding: 0; cursor: pointer; }
	.folder-card.some { border-left: 4px solid var(--accent); }
	section { margin-bottom: 2rem; }
	h2 { font-size: 1.1rem; text-transform: capitalize; }
	.picker :global(.item) { cursor: pointer; }
	.picker :global(.item.off) { opacity: 0.6; }
	.picker :global(.item.on) { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
	.picker :global(.item.itself) { opacity: 0.5; cursor: default; }
	.picker :global(.item:hover) { opacity: 1; }
	.badge { margin-left: auto; font-size: 0.75rem; color: var(--accent); white-space: nowrap; }
</style>
