<script lang="ts">
	import { enhance } from '$app/forms';
	import type { SubmitFunction } from '$app/forms';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { crumbsFor, subfolderOf as relativeFolder, type Folder } from '#lib/browse.ts';
	import { KINDS, type Item, type ItemKind } from '#lib/types.ts';
	import { keepUndoForNext } from '#lib/undo.ts';
	import ItemCard from './ItemCard.svelte';

	/** The Grid, List and By type views of the library, browsing by folder unless flattened. */
	let {
		data,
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
		/** A folder that couldn't be made or removed. */
		error?: string;
	} = $props();

	/** Form actions keep the page's settings in the URL (view, folder, type). */
	const action = (name: string) => `?${page.url.searchParams}&/${name}`;
	/** Naming a new folder or space here (a small form under the breadcrumbs). */
	let naming = $state<'folder' | 'space' | null>(null);
	const folderName = $derived(data.dir.split('/').at(-1));

	// ---- Adding here: uploads, notes and links go into this folder of data/managed ----

	let noteDialog = $state<HTMLDialogElement>();
	let linkDialog = $state<HTMLDialogElement>();
	let uploadForm = $state<HTMLFormElement>();
	let fileInput = $state<HTMLInputElement>();
	/** The add under way, and what went wrong with the last one. */
	let adding = $state<'upload' | 'note' | 'link' | null>(null);
	let addError = $state<{ kind: 'upload' | 'note' | 'link'; text: string } | null>(null);
	/** Where things added here go, as the dialogs say it. */
	const here = $derived(data.dir ? `“${folderName}”` : 'the top level');

	/** "+ Add here": what was picked. The menu goes back to its label straight away. */
	function addHere(e: Event & { currentTarget: HTMLSelectElement }) {
		const what = e.currentTarget.value;
		e.currentTarget.value = '';
		if (what === 'upload') fileInput?.click();
		else if (what === 'note') openDialog(noteDialog);
		else if (what === 'link') openDialog(linkDialog);
		else if (what === 'folder' || what === 'space') naming = what;
	}

	/** Where an item's card goes: a space's item opens the space; anything else, its page. */
	const itemHref = (item: Item) =>
		item.kind === 'space' && item.space_slug ? `/?space=${encodeURIComponent(item.space_slug)}` : `/item/${item.id}/`;

	function openDialog(d: HTMLDialogElement | undefined) {
		addError = null;
		d?.showModal();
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
	<ItemCard {item} href={itemHref(item)} folder={below ? subfolderOf(item) : ''} />
{/snippet}

{#snippet row(item: Item)}
	<a class="row" href={itemHref(item)}>
		<span class="kind">{item.kind}</span>
		<span class="title">{#if below && subfolderOf(item)}<span class="muted">{subfolderOf(item)}/</span>{/if}{item.title}</span>
		<span class="muted date">{item.created_at.slice(0, 10)}</span>
	</a>
{/snippet}

<div class="toolbar">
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

{#if crumbs.length || !data.flat || total === 0}
		<nav class="crumbs" aria-label="Folder">
			<a href={href({ dir: '' })}>Library</a>
			{#each crumbs as c (c.dir)}
				<span class="muted">›</span>
				<a href={href({ dir: c.dir })}>{c.name}</a>
			{/each}
			<!-- Uploads, notes (Markdown files), links (.link files), folders and spaces (.space files)
			     go into this folder of data/managed. -->
			<span class="add-here">
				{#if data.dir}
					<form
						method="POST"
						action={action('removeFolder')}
						use:enhance={({ cancel }) => {
							if (!confirm(`Remove "${folderName}" from the library?`)) {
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
						<input type="hidden" name="dir" value={data.dir} />
						<button class="link danger-link">Remove folder</button>
					</form>
				{/if}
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
		</nav>
	{/if}
	{#if naming}
		<!-- A new folder stays on this page; a new space opens (the action redirects to it). -->
		<form
			class="new-folder"
			method="POST"
			action={action(naming === 'folder' ? 'newFolder' : 'space')}
			use:enhance={() => async ({ result, update }) => {
				await update();
				if (result.type === 'success' || result.type === 'redirect') naming = null;
			}}
		>
			<input type="hidden" name="dir" value={data.dir} />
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

	{#if total === 0 && !data.folders.length}
		<div class="card empty">
			<p>Your library is empty.</p>
			<p class="muted small">Add files, notes and links with the + buttons above, or put files in <code>data/managed</code>.</p>
		</div>
	{:else if !data.folders.length && !data.items.length}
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

<form bind:this={uploadForm} class="hidden" method="POST" action={action('upload')} enctype="multipart/form-data" use:enhance={submitAdd('upload')}>
	<input type="hidden" name="dir" value={data.dir} />
	<input bind:this={fileInput} type="file" name="files" multiple onchange={() => fileInput?.files?.length && uploadForm?.requestSubmit()} />
</form>

<dialog bind:this={noteDialog} class="add-dialog" aria-labelledby="note-title">
	<form method="POST" action={action('note')} use:enhance={submitAdd('note')}>
		<h2 id="note-title">New note in {here}</h2>
		<input type="hidden" name="dir" value={data.dir} />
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
		<input type="hidden" name="dir" value={data.dir} />
		<input name="url" type="url" placeholder="https://…" aria-label="URL" required />
		<input name="title" autocomplete="off" placeholder="Name (blank: the page’s title)" aria-label="Name" />
		<p class="muted small">
			Saved as a <code>.link</code> file in this folder of <code>data/managed</code>. The page is fetched
			and its text indexed; one that can’t be fetched is added anyway, without its text. Images and
			PDFs are saved as files of their own.
		</p>
		{#if addError?.kind === 'link'}<pre class="error small">{addError.text}</pre>{/if}
		<div class="buttons">
			<button type="button" class="secondary" onclick={() => linkDialog?.close()}>Cancel</button>
			<button disabled={!!adding}>{adding === 'link' ? 'Fetching…' : 'Add link'}</button>
		</div>
	</form>
</dialog>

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

	/* On a line of its own from the start: it grows as tags are chosen, and would jump down. */
	.tag-filter { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; font-size: 0.85rem; }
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
	.new-folder input:not([type='hidden']) { flex: 1; }
	/* Styled as a secondary button (outlined, like Duplicate space) with a faint tint of the accent so it's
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
</style>
