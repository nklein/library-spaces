<script lang="ts">
	import { applyAction, deserialize, enhance, type SubmitFunction } from '$app/forms';
	import { afterNavigate, invalidateAll } from '$app/navigation';
	import { coverSrc, folderOf } from '#lib/browse.ts';
	import TagInput from '#lib/components/TagInput.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const item = $derived(data.item);
	let tab = $state<'rendered' | 'source'>('rendered');
	let svgTab = $state<'image' | 'source'>('image');
	/** A PDF's extracted text, page by page: pdftotext ends each page with a form feed. */
	const pdfPages = $derived(item.kind === 'pdf' ? item.content.replace(/\f$/, '').split('\f') : []);

	/** Breadcrumbs for the folder the item appears in, like foo › bar. */
	const crumbs = $derived(
		folderOf(item)
			.split('/')
			.filter(Boolean)
			.map((name, i, all) => ({ name, dir: all.slice(0, i + 1).join('/') }))
	);
	let folderDraft = $derived(folderOf(item));

	/** Renaming a link: the name being typed, while the form is open. */
	let renaming = $state(false);
	let nameDraft = $derived(item.title);
	/** Fetching a link again takes a few seconds. */
	let refetching = $state(false);

	/** Front matter fields for the table; its tags are shown with the item's other tags. */
	const front = $derived((data.rendered.front ?? []).filter((f) => f.key !== 'tags'));
	/** Tags from the file's front matter can only be changed in the file; the others here. */
	const fileTags = $derived(data.tags.filter((t) => t.fromFile).map((t) => t.tag));
	let ownTags = $derived(data.tags.filter((t) => !t.fromFile).map((t) => t.tag));
	let tagError = $state('');
	async function saveTags(next: string[]) {
		ownTags = next;
		const body = new FormData();
		for (const t of next) body.append('tag', t);
		const res = await fetch('?/tags', { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
		const result = deserialize(await res.text());
		tagError = result.type === 'failure' ? String(result.data?.error ?? 'Couldn’t save the tags.') : result.type === 'error' ? 'Couldn’t save the tags.' : '';
		await invalidateAll();
	}
	/** A tag links to the Grid of the item's folder, showing what has it there and below. */
	function tagHref(tag: string) {
		const p = new URLSearchParams({ view: 'grid' });
		if (folderOf(item)) p.set('dir', folderOf(item));
		p.set('tag', tag);
		return `/?${p}`;
	}

	/** Whether this page was reached from another page of the app (so Back returns there). */
	let cameFromApp = $state(false);
	afterNavigate(({ from }) => {
		if (from) cameFromApp = true;
	});

	/**
	 * After removing the item, go back to the page it was opened from (the browser puts the scroll
	 * position back, so you land near where it was), rather than to a fixed page.
	 */
	const removed: SubmitFunction = () => async ({ result }) => {
		if (result.type === 'redirect' && cameFromApp) history.back();
		else await applyAction(result);
	};
</script>

<nav class="crumbs small" aria-label="Folder">
	<a href="/?view=grid">Library</a>
	{#each crumbs as c (c.dir)}
		<span class="muted">›</span>
		<a href="/?view=grid&dir={encodeURIComponent(c.dir)}">{c.name}</a>
	{/each}
</nav>

<div class="head">
	<div>
		<span class="kind">{item.kind}</span>
		{#if renaming}
			<form
				method="POST"
				action="?/rename"
				class="rename"
				use:enhance={() => async ({ update }) => {
					await update({ reset: false });
					renaming = false;
				}}
			>
				<!-- svelte-ignore a11y_autofocus -->
				<input name="title" bind:value={nameDraft} aria-label="Name" autofocus
					onkeydown={(e) => e.key === 'Escape' && (renaming = false)} />
				<button>Save</button>
				<button type="button" class="secondary" onclick={() => (renaming = false)}>Cancel</button>
			</form>
		{:else}
			<h1>
				{item.title}
				{#if item.source?.startsWith('http')}
					<button class="secondary small rename-btn" onclick={() => { nameDraft = item.title; renaming = true; }}>Rename</button>
				{/if}
			</h1>
		{/if}
		{#if item.source?.startsWith('http')}
			<a href={item.source} target="_blank" rel="noopener noreferrer">{item.source}</a>
		{/if}
		<p class="muted small">
			{#if data.file}<code>{data.file.location}</code> · {/if}
			{#if item.unindexed}Added {item.created_at}{:else}Indexed {item.indexed_at ?? item.created_at}{/if}
			{#if item.sha256}· <span title="SHA-256 of the indexed bytes: {item.sha256}">sha256 {item.sha256.slice(0, 12)}…</span>{/if}
		</p>
		<div class="tag-row small">
			<label for="item-tag-input" class="muted">Tags</label>
			<TagInput
				id="item-tag-input"
				tags={ownTags}
				fixed={fileTags}
				fixedTitle="From the file's front matter: change it there"
				suggestions={data.tagSuggestions}
				ontags={saveTags}
				href={tagHref}
			/>
		</div>
		{#if tagError}<p class="error small">{tagError}</p>{/if}
		{#if data.fileStatus === 'changed'}
			<form method="POST" action="?/reindex" class="notice small" use:enhance>
				The file has changed since it was indexed.
				<button class="secondary">Re-index</button>
			</form>
		{:else if data.fileStatus === 'missing'}
			<p class="notice small error">The file is no longer at <code>{data.file?.location}</code>.</p>
		{/if}
		{#if data.page && !item.unindexed && !item.removed_at}
			<form
				method="POST"
				action="?/refetch"
				class="notice small"
				use:enhance={() => {
					refetching = true;
					return async ({ update }) => {
						await update();
						refetching = false;
					};
				}}
			>
				<button class="secondary" disabled={refetching} title="Fetch the page again and re-index its text">
					{refetching ? 'Fetching…' : 'Re-index'}
				</button>
			</form>
		{/if}
		{#if item.unindexed}
			<form
				method="POST"
				action="?/refetch"
				class="notice small"
				use:enhance={() => {
					refetching = true;
					return async ({ update }) => {
						await update();
						refetching = false;
					};
				}}
			>
				Not indexed: {item.unindexed}.
				<button class="secondary" disabled={refetching}>{refetching ? 'Fetching…' : 'Fetch again'}</button>
			</form>
		{/if}
		{#if item.removed_at}
			<p class="notice small error">
				Removed from library {item.removed_at.slice(0, 10)}. <a href="/rules#removed">Restore it on the Rules page</a>.
			</p>
		{/if}
		{#if data.movable}
			<form
				method="POST"
				action="?/folder"
				class="move small"
				use:enhance={() => async ({ update }) => update({ reset: false })}
			>
				<label for="item-folder">Shown in folder</label>
				<input
					id="item-folder"
					name="folder"
					bind:value={folderDraft}
					list="item-folder-suggestions"
					placeholder={item.file_path ? 'notes (where the file is)' : 'top level'}
				/>
				<datalist id="item-folder-suggestions">
					{#each data.folders as f (f)}<option value={f}></option>{/each}
				</datalist>
				<button class="secondary" disabled={folderDraft === folderOf(item)}>Move</button>
			</form>
		{/if}
		{#if form?.error}<p class="error small">{form.error}</p>{/if}
	</div>
	{#if !item.removed_at}
	<form method="POST" action="?/delete" use:enhance={removed}>
		<button class="danger" title={item.file_path ? 'Removes it from the index and adds an exclude rule for this path; the file stays in data/files' : undefined}>
			Remove from library
		</button>
	</form>
	{/if}
</div>

{#if item.kind === 'image'}
	{#if data.svgSource}
		<div class="tabs">
			<button class:secondary={svgTab !== 'image'} onclick={() => (svgTab = 'image')}>Image</button>
			<button class:secondary={svgTab !== 'source'} onclick={() => (svgTab = 'source')}>Source</button>
		</div>
	{/if}
	{#if data.svgSource && svgTab === 'source'}
		{@html data.svgSource}
	{:else}
		<img class="full" class:svg={!!data.svgSource} src="/files/{item.id}" alt={item.title} />
	{/if}
	<h2>Description (indexed)</h2>
	<p class="pre">{item.content}</p>
{:else if item.kind === 'pdf'}
	<!-- The browser's own PDF viewer. -->
	<iframe class="pdf" src="/files/{item.id}" title={item.title}></iframe>
	<details class="pages">
		<summary>Text (indexed), {pdfPages.length} page{pdfPages.length === 1 ? '' : 's'}</summary>
		{#each pdfPages as text, i (i)}
			<h3 class="small muted"><a href="/files/{item.id}#page={i + 1}">Page {i + 1}</a></h3>
			<p class="pre">{text}</p>
		{/each}
	</details>
{:else if item.kind === 'latex'}
	<div class="tabs">
		<button class:secondary={tab !== 'rendered'} onclick={() => (tab = 'rendered')}>Math</button>
		<button class:secondary={tab !== 'source'} onclick={() => (tab = 'source')}>Source</button>
	</div>
	{#if tab === 'rendered'}
		{#if data.rendered.math?.length}
			<div class="card math">
				{#each data.rendered.math as m, i (i)}<div>{@html m}</div>{/each}
			</div>
		{:else}
			<p class="muted">No display math found in this document.</p>
		{/if}
	{:else}
		{@html data.rendered.html}
	{/if}
{:else if item.kind === 'code'}
	{@html data.rendered.html}
{:else if item.kind === 'markdown'}
	{#if item.cover || front.length}
		<!-- Front matter. The page is /item/<id>/, so the cover's relative path resolves beside the file. -->
		<section class="front card">
			{#if item.cover}
				<img class="cover" src={coverSrc(item, false)} alt="Cover of {item.title}" referrerpolicy="no-referrer" />
			{/if}
			{#if front.length}
				<dl>
					{#each front as f (f.key)}
						<dt>{f.key}</dt>
						<dd>{#if /^https?:\/\/\S+$/.test(f.value)}<a href={f.value} target="_blank" rel="noopener noreferrer">{f.value}</a>{:else}{f.value}{/if}</dd>
					{/each}
				</dl>
			{/if}
		</section>
	{/if}
	<article class="card prose">{@html data.rendered.html}</article>
{:else if data.page}
	{#await data.page.refused}
		<div class="page-frame waiting"></div>
	{:then refused}
		{#if refused}
			<p class="notice small muted">
				The page can't be shown here: {refused}.
				<a href={item.source} target="_blank" rel="noopener noreferrer">Open it in a new tab</a>.
			</p>
		{:else}
			<iframe class="page-frame" src={item.source} title={item.title}
				sandbox={data.page.sandbox} referrerpolicy="no-referrer"></iframe>
		{/if}
	{/await}
	{#if item.content}
		<details class="pages">
			<summary>Text (indexed)</summary>
			<p class="pre">{item.content}</p>
		</details>
	{/if}
{:else if item.content}
	<article class="card pre">{item.content}</article>
{/if}

<style>
	.head { display: flex; justify-content: space-between; gap: 1rem; align-items: flex-start; margin-bottom: 1rem; }
	.head > div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	.crumbs { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.5rem; }
	.tag-row { display: flex; gap: 0.6rem; align-items: center; margin: 0.5rem 0; max-width: 48rem; }
	.tag-row > :global(.tags) { flex: 1; }
	.move { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; margin: 0.5rem 0; }
	.move input { width: auto; flex: 0 1 18rem; padding: 0.3rem 0.5rem; }
	.move button { padding: 0.3rem 0.7rem; }
	.notice { display: flex; gap: 0.75rem; align-items: center; flex-wrap: wrap; margin: 0.5rem 0; }
	code { font-size: 0.85em; }
	h1 { margin: 0.4rem 0; }
	.rename-btn { padding: 0.15rem 0.55rem; vertical-align: middle; margin-left: 0.4rem; font-weight: normal; }
	.rename { display: flex; gap: 0.5rem; align-items: center; margin: 0.4rem 0; }
	.rename input { flex: 1; font-size: 1.2rem; padding: 0.3rem 0.5rem; }
	h2 { font-size: 1rem; }
	.small { font-size: 0.85rem; }
	/* SVGs often have no size of their own and a transparent background: give them room and a backdrop. */
	.full.svg { width: 100%; max-height: 75vh; object-fit: contain; background: #fff; padding: 1rem; }
	.full { max-width: 100%; border-radius: var(--radius); border: 1px solid var(--border); }
	.pre { white-space: pre-wrap; }
	.pdf { width: 100%; height: 80vh; border: 1px solid var(--border); border-radius: var(--radius); }
	.front { display: flex; gap: 1.25rem; align-items: flex-start; margin-bottom: 1rem; }
	.front .cover { max-width: 180px; max-height: 270px; border-radius: 4px; object-fit: contain; }
	.front dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.3rem 1rem; margin: 0; font-size: 0.9rem; }
	.front dt { color: var(--muted); }
	.front dd { margin: 0; overflow-wrap: anywhere; }
	.page-frame { display: block; width: 100%; height: 75vh; border: 1px solid var(--border); border-radius: var(--radius); background: #fff; }
	.page-frame.waiting { background: var(--surface); }
	.pages h3 { margin: 1.2rem 0 0.3rem; font-weight: 600; }
	.tabs { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
	.math { display: flex; flex-direction: column; gap: 1rem; overflow-x: auto; }
	.prose :global(img) { max-width: 100%; }
	.prose :global(pre) { overflow-x: auto; }
</style>
