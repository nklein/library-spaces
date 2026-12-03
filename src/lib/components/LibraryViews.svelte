<script lang="ts">
	import type { Snippet } from 'svelte';
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { crumbsFor, subfolderOf as relativeFolder, type Folder } from '#lib/browse.ts';
	import { KINDS, type Item, type ItemKind } from '#lib/types.ts';
	import ItemCard from './ItemCard.svelte';

	/** The Grid, List and By type views of the library, browsing by folder unless flattened. */
	let {
		data,
		switcher,
		error
	}: {
		data: {
			view: 'grid' | 'list' | 'kinds';
			kind?: ItemKind;
			dir: string;
			flat: boolean;
			/** Showing only items with all of these tags. */
			tags: string[];
			/** Tags that would narrow what's shown, with how many items shown have each. */
			tagOptions: { tag: string; count: number }[];
			folders: Folder[];
			items: Item[];
			counts: Record<string, number>;
			/** Symlinks in data/managed here, which belong in data/unmanaged. */
			strayLinks: string[];
		};
		switcher: Snippet;
		/** A folder that couldn't be made or removed. */
		error?: string;
	} = $props();

	/** Form actions keep the page's settings in the URL (view, folder, type). */
	const action = (name: string) => `?${page.url.searchParams}&/${name}`;
	let naming = $state(false);
	const folderName = $derived(data.dir.split('/').at(-1));

	/** A link to this page with some settings changed; the others (view, type, folder, tags) carry over. */
	function href(params: { kind?: string | null; dir?: string; flat?: boolean; tags?: string[] }) {
		const p = new URLSearchParams({ view: data.view });
		const kind = params.kind === undefined ? data.kind : params.kind;
		const dir = params.dir ?? data.dir;
		const flat = params.flat ?? data.flat;
		if (kind) p.set('kind', kind);
		if (dir) p.set('dir', dir);
		if (flat) p.set('flat', '1');
		for (const t of params.tags ?? data.tags) p.append('tag', t);
		return `/?${p}`;
	}
	/** Items are shown with the subfolder they're in when what's below the folder is shown too. */
	const below = $derived(data.flat || data.tags.length > 0);

	const crumbs = $derived(crumbsFor(data.dir));
	const subfolderOf = (item: Item) => relativeFolder(item, data.dir);

	const grouped = $derived(
		KINDS.map((k) => ({ kind: k, items: data.items.filter((i) => i.kind === k) })).filter(
			(g) => g.items.length
		)
	);
	const total = $derived(Object.values(data.counts).reduce((a, b) => a + b, 0));
</script>

{#snippet card(item: Item)}
	<ItemCard {item} href="/item/{item.id}/" folder={below ? subfolderOf(item) : ''} />
{/snippet}

{#snippet row(item: Item)}
	<a class="row" href="/item/{item.id}/">
		<span class="kind">{item.kind}</span>
		<span class="title">{#if below && subfolderOf(item)}<span class="muted">{subfolderOf(item)}/</span>{/if}{item.title}</span>
		<span class="muted date">{item.created_at.slice(0, 10)}</span>
	</a>
{/snippet}

<div class="toolbar">
	{@render switcher()}
	<a
		class="toggle"
		href={href({ flat: !data.flat })}
		role="switch"
		aria-checked={!data.flat}
		title={data.flat ? 'Show folders' : 'Show everything in and below this folder at once'}
	>
		<span class="track" aria-hidden="true"><span class="knob"></span></span>
		Folders
	</a>
	<div class="filters">
		<a href={href({ kind: null })} class:active={!data.kind}>All ({total})</a>
		{#each KINDS as k (k)}
			{#if data.counts[k]}
				<a href={href({ kind: k })} class:active={data.kind === k}>{k} ({data.counts[k]})</a>
			{/if}
		{/each}
	</div>
	{#if data.tags.length || data.tagOptions.length}
		<div class="tag-filter">
			{#each data.tags as t (t)}
				<a class="tag" href={href({ tags: data.tags.filter((x) => x !== t) })} title="Stop filtering by {t}">{t} <span aria-hidden="true">×</span></a>
			{/each}
			{#if data.tagOptions.length}
				<select
					aria-label="Filter by tag"
					onchange={(e) => {
						const t = e.currentTarget.value;
						if (t) void goto(href({ tags: [...data.tags, t] }));
					}}
				>
					<option value="">{data.tags.length ? 'And tag…' : 'Filter by tag…'}</option>
					{#each data.tagOptions as o (o.tag)}<option value={o.tag}>{o.tag} ({o.count})</option>{/each}
				</select>
			{/if}
		</div>
	{/if}
</div>

{#if total === 0}
	<div class="card empty">
		<p>Your library is empty.</p>
		<a href="/add">Add links, files, images or text</a>
	</div>
{:else}
	{#if crumbs.length || !data.flat}
		<nav class="crumbs" aria-label="Folder">
			<a href={href({ dir: '' })}>Library</a>
			{#each crumbs as c (c.dir)}
				<span class="muted">›</span>
				<a href={href({ dir: c.dir })}>{c.name}</a>
			{/each}
			<!-- A link is written into this folder as a .link file; a note can be shown in any folder. -->
			<span class="add-here">
				<a href="/add?folder={encodeURIComponent(data.dir)}#link">+ Link here</a>
				<a href="/add?folder={encodeURIComponent(data.dir)}#paste">+ Note here</a>
				<button class="link" onclick={() => (naming = !naming)}>+ Folder here</button>
				{#if data.dir}
					<form
						method="POST"
						action={action('removeFolder')}
						use:enhance={({ cancel }) => {
							if (!confirm(`Remove "${folderName}" from the library?`)) cancel();
						}}
					>
						<input type="hidden" name="dir" value={data.dir} />
						<button class="link danger-link">Remove folder</button>
					</form>
				{/if}
			</span>
		</nav>
	{/if}
	{#if naming}
		<form
			class="new-folder"
			method="POST"
			action={action('newFolder')}
			use:enhance={() => async ({ result, update }) => {
				await update();
				if (result.type === 'success') naming = false;
			}}
		>
			<input type="hidden" name="dir" value={data.dir} />
			<!-- svelte-ignore a11y_autofocus -->
			<input name="folderName" autocomplete="off" placeholder="New folder name" aria-label="New folder name" autofocus required
				onkeydown={(e) => e.key === 'Escape' && (naming = false)} />
			<button>Make folder</button>
			<button type="button" class="secondary" onclick={() => (naming = false)}>Cancel</button>
		</form>
	{/if}
	{#if error}<p class="error small">{error}</p>{/if}
	{#if data.strayLinks.length}
		<div class="stray small" role="note">
			<p>
				{data.strayLinks.length === 1 ? 'This is a symlink' : 'These are symlinks'} in <code>data/managed</code>,
				where the library deletes files when asked to, even through a link into another folder. Links
				to folders and files elsewhere belong in <code>data/unmanaged</code>, at the same path, where
				nothing is ever written or deleted:
			</p>
			<ul>
				{#each data.strayLinks as l (l)}<li><code>{l}</code></li>{/each}
			</ul>
		</div>
	{/if}

	{#if !data.folders.length && !data.items.length}
		<p class="muted">
			Nothing here{data.kind ? ` of type ${data.kind}` : ''}{data.tags.length ? ` tagged ${data.tags.join(' and ')}` : ''}.
		</p>
	{/if}

	{#if data.view === 'list'}
		{#if data.folders.length || data.items.length}
			<div class="card list">
				{#each data.folders as f (f.dir)}
					<a class="row" href={href({ dir: f.dir })}>
						<span class="kind">folder</span>
						<span class="title">📁 {f.name}</span>
						<span class="muted date">{f.count} item{f.count === 1 ? '' : 's'}</span>
					</a>
				{/each}
				{#each data.items as item (item.id)}{@render row(item)}{/each}
			</div>
		{/if}
	{:else}
		{#if data.folders.length}
			<div class="grid folders">
				{#each data.folders as f (f.dir)}
					<a class="card item folder-card" href={href({ dir: f.dir })}>
						<strong class="title">📁 {f.name}</strong>
						<span class="muted small">{f.count} item{f.count === 1 ? '' : 's'}</span>
					</a>
				{/each}
			</div>
		{/if}
		{#if data.view === 'grid'}
			{#if data.items.length}
				<div class="grid">
					{#each data.items as item (item.id)}{@render card(item)}{/each}
				</div>
			{/if}
		{:else}
			{#each grouped as g (g.kind)}
				<section>
					<h2>{g.kind} <span class="muted">({g.items.length})</span></h2>
					<div class="grid">
						{#each g.items as item (item.id)}{@render card(item)}{/each}
					</div>
				</section>
			{/each}
		{/if}
	{/if}
{/if}

<style>
	.stray {
		margin: 0.5rem 0 1rem; padding: 0.5rem 0.8rem; border-radius: var(--radius);
		border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent);
		background: color-mix(in srgb, var(--danger) 8%, transparent);
	}
	.stray p { margin: 0 0 0.3rem; }
	.stray ul { margin: 0; padding-left: 1.2rem; }
	.toolbar { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; margin-bottom: 1.25rem; }
	.toggle { display: inline-flex; align-items: center; gap: 0.45rem; color: var(--text); text-decoration: none; font-size: 0.9rem; }
	.track { width: 2rem; height: 1.1rem; border-radius: 999px; background: var(--border); position: relative; transition: background 0.15s; }
	.knob { position: absolute; top: 0.15rem; left: 0.15rem; width: 0.8rem; height: 0.8rem; border-radius: 50%; background: var(--bg); transition: transform 0.15s; }
	.toggle[aria-checked='true'] .track { background: var(--accent); }
	.toggle[aria-checked='true'] .knob { transform: translateX(0.9rem); }
	.filters { display: flex; flex-wrap: wrap; gap: 0.75rem; font-size: 0.9rem; }
	.filters a { color: var(--muted); text-decoration: none; }
	.filters a.active { color: var(--text); font-weight: 600; }

	.tag-filter { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; font-size: 0.85rem; }
	.tag-filter .tag {
		padding: 0.1rem 0.55rem; border-radius: 999px; text-decoration: none; color: var(--text);
		background: color-mix(in srgb, var(--accent) 14%, transparent);
	}
	.tag-filter .tag span { color: var(--muted); }
	.tag-filter select { width: auto; max-width: 16rem; padding: 0.2rem 0.4rem; font-size: 0.85rem; }
	.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 1rem; }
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
	.new-folder input[name='folderName'] { flex: 1; }
	.folders { margin-bottom: 1rem; }
	.folder-card { display: flex; flex-direction: column; gap: 0.25rem; text-decoration: none; color: var(--text); }
	.folder-card:hover { border-color: var(--accent); }
	.small { font-size: 0.85rem; }

	section { margin-bottom: 2rem; }
	h2 { font-size: 1.1rem; text-transform: capitalize; }
	.empty { text-align: center; padding: 3rem 1rem; }
</style>
