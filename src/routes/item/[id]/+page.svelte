<script lang="ts">
	import { applyAction, deserialize, enhance, type SubmitFunction } from '$app/forms';
	import { afterNavigate, beforeNavigate, goto, invalidateAll } from '$app/navigation';
	import { coverSrc, folderOf } from '#lib/browse.ts';
	import TagInput from '#lib/components/TagInput.svelte';
	import { current, viewHref } from '#lib/place.svelte.ts';
	import { keepUndo, keepUndoForNext, keptUndo, textUndo, undoAt } from '#lib/undo.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	const item = $derived(data.item);
	/** A LaTeX file's tab: its source first; Math shows only its display math, which may be little. */
	let tab = $state<'rendered' | 'source'>('source');
	let svgTab = $state<'image' | 'source'>('image');
	/** A PDF's extracted text, page by page: pdftotext ends each page with a form feed. */
	const pdfPages = $derived(
		(item.kind === 'pdf' || (item.kind === 'link' && item.mime === 'application/pdf')) && item.content
			? item.content.replace(/\f$/, '').split('\f')
			: []
	);
	/** A linked image or PDF page that won't load: then the link is offered instead. */
	let linkedImageFailed = $state(false);

	/** Breadcrumbs for the folder the item appears in, like foo › bar. */
	const crumbs = $derived(
		folderOf(item)
			.split('/')
			.filter(Boolean)
			.map((name, i, all) => ({ name, dir: all.slice(0, i + 1).join('/') }))
	);

	// ---- Editing the file (smallish text files in data/managed) ----

	let editing = $state(false);
	let draft = $state('');
	/** The file's hash when editing began: saving refuses if the file has changed since. */
	let editHash = $state('');
	let editError = $state('');
	let saving = $state(false);
	const unsaved = $derived(editing && draft !== data.editable?.text);
	function startEdit() {
		if (!data.editable) return;
		draft = data.editable.text;
		editHash = data.editable.hash;
		editError = '';
		editing = true;
	}
	const submitEdit: SubmitFunction = () => {
		saving = true;
		editError = '';
		return async ({ result, update }) => {
			saving = false;
			if (result.type === 'failure' || result.type === 'error') {
				editError = result.type === 'failure' ? String(result.data?.editError ?? 'Couldn’t save.') : 'Couldn’t save.';
				return;
			}
			editing = false;
			await update({ reset: false });
		};
	};
	// ---- Undo (⌘Z): the tab's last change, if it was made on this page ----

	async function undoLast() {
		await posting;
		const r = await undoAt(`item:${item.id}`);
		if (r?.href) await goto(r.href);
		else if (r) await invalidateAll();
	}
	function onkeydown(e: KeyboardEvent) {
		if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !e.shiftKey && !textUndo(e.target)) {
			e.preventDefault();
			void undoLast();
		}
	}

	beforeNavigate(({ cancel, type }) => {
		if (!unsaved) return;
		// Closing or reloading the tab: the browser asks by itself (it ignores the message).
		if (type === 'leave') return cancel();
		if (!confirm('Leave without saving your changes to the file?')) cancel();
	});

	/** Fetching a link again takes a few seconds. */
	let refetching = $state(false);

	/** Front matter fields for the table; its tags are shown with the item's other tags. */
	const front = $derived((data.rendered.front ?? []).filter((f) => f.key !== 'tags'));
	/** Tags from the file's front matter can only be changed in the file; the others here. */
	const fileTags = $derived(data.tags.filter((t) => t.fromFile).map((t) => t.tag));
	let ownTags = $derived(data.tags.filter((t) => !t.fromFile).map((t) => t.tag));
	let tagError = $state('');
	/** Send a list (tags, spaces) to one of this page's actions; returns what went wrong, if anything. */
	// One at a time: a change sends the last one's undo record, so it has to have come back.
	let posting: Promise<unknown> = Promise.resolve();
	function postList(action: string, field: string, values: string[], what: string): Promise<string> {
		const p = posting.then(() => postListNow(action, field, values, what));
		posting = p.catch(() => {});
		return p;
	}
	async function postListNow(action: string, field: string, values: string[], what: string) {
		const body = new FormData();
		for (const v of values) body.append(field, v);
		const last = keptUndo(`item:${item.id}`);
		if (last) body.append('undo', last);
		const res = await fetch(`?/${action}`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
		const result = deserialize(await res.text());
		// An undoable change comes back with its record, for ⌘Z.
		if (result.type === 'success' && typeof result.data?.undo === 'string') keepUndo(`item:${item.id}`, result.data.undo);
		await invalidateAll();
		return result.type === 'failure' ? String(result.data?.error ?? `Couldn’t save the ${what}.`) : result.type === 'error' ? `Couldn’t save the ${what}.` : '';
	}
	async function saveTags(next: string[]) {
		ownTags = next;
		tagError = await postList('tags', 'tag', next, 'tags');
	}

	/**
	 * Tags it probably should have, going by the items most like it (see guesses.ts): only offered.
	 * Not for spaces (their tags are in their files) or folders, nor removed items.
	 */
	let guesses = $state<{ tag: string; share: number }[]>([]);
	let guessRound = $state(0);
	$effect(() => {
		void guessRound;
		void ownTags.length; // a tag added another way may answer one
		const id = item.id;
		if (item.kind === 'space' || item.kind === 'folder' || item.removed_at) {
			guesses = [];
			return;
		}
		let stale = false;
		fetch(`/guesses?item=${id}`)
			.then((r) => (r.ok ? r.json() : { guesses: [] }))
			.then((d: { guesses: typeof guesses }) => {
				if (!stale) guesses = d.guesses;
			})
			.catch(() => {});
		return () => {
			stale = true;
		};
	});
	/** ✓ adds it like any tag (so ⌘Z takes it off again); ✕ turns it down for good. */
	async function answerGuess(tag: string, accept: boolean) {
		guesses = guesses.filter((g) => g.tag !== tag);
		if (accept) await saveTags([...ownTags, tag]);
		else await fetch('/guesses', { method: 'POST', body: JSON.stringify({ item: item.id, tag, accept: false }) });
		guessRound++;
	}

	/** The spaces it's on, picked like tags: by label (a name, or a name and number when names repeat). */
	const labelOf = $derived(new Map(data.spaces.map((s) => [s.id, s.label])));
	const spaceIdOf = $derived(new Map(data.spaces.map((s) => [s.label.toLowerCase(), s.id])));
	const spaceSlugOf = $derived(new Map(data.spaces.map((s) => [s.label.toLowerCase(), s.slug])));
	let onSpaces = $derived(
		data.onSpaces
			.map((s) => labelOf.get(s.id) ?? '')
			.filter(Boolean)
			.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
	);
	let spaceError = $state('');
	async function saveSpaces(next: string[]) {
		// Taking it off a space takes its arrows there too: ask first.
		const kept = new Set(next.map((l) => l.toLowerCase()));
		const losing = data.onSpaces.filter((s) => s.arrows && !kept.has((labelOf.get(s.id) ?? '').toLowerCase()));
		const arrows = losing.reduce((n, s) => n + s.arrows, 0);
		if (
			losing.length &&
			!confirm(`Take it off ${losing.map((s) => `“${labelOf.get(s.id)}”`).join(', ')}? Its ${arrows} arrow${arrows === 1 ? '' : 's'} there will go too.`)
		)
			return;
		onSpaces = next;
		spaceError = await postList('spaces', 'space', next, 'spaces');
	}
	const spaceHref = (label: string) => {
		const slug = spaceSlugOf.get(label.toLowerCase());
		return slug ? `/?space=${encodeURIComponent(slug)}` : '/?view=spaces';
	};
	/** A tag links to the Grid of the item's folder, showing what has it there and below. */
	function tagHref(tag: string) {
		const p = new URLSearchParams({ view: 'grid' });
		if (folderOf(item)) p.set('dir', folderOf(item));
		p.set('flat', '1');
		p.set('tag', tag);
		return `/?${p}`;
	}

	/** A message as a sentence: most already end with a full stop. */
	const sentence = (m: string) => (/[.!?)]$/.test(m) ? m : `${m}.`);

	/** Whether this page was reached from another page of the app (so Back returns there). */
	let cameFromApp = $state(false);
	afterNavigate(({ from }) => {
		if (from) cameFromApp = true;
	});
	/** A breadcrumb: the Library at `dir`, in this tab's view, Folders switch, and filters. */
	function libraryHref(dir: string) {
		const { view, place } = current(data.sharedPlace);
		return viewHref(view, { ...place, dir });
	}

	/**
	 * After removing the item, go back to the page it was opened from (the browser puts the scroll
	 * position back, so you land near where it was), rather than to a fixed page.
	 */
	const removed: SubmitFunction = ({ cancel }) => {
		// Its cards come off its spaces (until it's restored), so a chance to think again.
		const on = data.onSpaces.map((s) => `“${labelOf.get(s.id) ?? ''}”`);
		if (
			on.length &&
			!confirm(
				`“${item.title}” is on ${on.length === 1 ? 'the space' : 'the spaces'} ${on.join(', ')}. Remove it from the library? ` +
					`Its cards come off ${on.length === 1 ? 'that space' : 'those spaces'} until it's restored (⌘Z, or Restore on the Controls page).`
			)
		) {
			cancel();
			return;
		}
		return removedResult;
	};
	const removedResult: ReturnType<SubmitFunction> = async ({ result }) => {
		if (result.type !== 'success' || !result.data?.removed) return applyAction(result);
		// This page goes away with it, so ⌘Z on the page it leads to brings it back.
		keepUndoForNext(String(result.data.undo), `Removed “${result.data.title}” from the library. ⌘Z to undo.`);
		// A removed space's page is gone too: to another space, rather than back to it.
		if (cameFromApp && !result.data.space) history.back();
		else await goto(String(result.data.to));
	};
</script>

<nav class="crumbs small" aria-label="Folder">
	<a href={libraryHref('')}>Library</a>
	{#each crumbs as c (c.dir)}
		<span class="muted">›</span>
		<a href={libraryHref(c.dir)}>{c.name}</a>
	{/each}
</nav>

<div class="head">
	<div>
		<span class="kind">{item.kind}</span>
		<h1>{item.title}</h1>
		{#if item.kind === 'space' && item.space_id}
			<p><a class="open-space" href="/?space={encodeURIComponent(item.space_slug ?? String(item.space_id))}">Open the space →</a></p>
		{/if}
		{#if item.source?.startsWith('http')}
			<a href={item.source} target="_blank" rel="noopener noreferrer">{item.source}</a>
		{/if}
		<p class="muted small">
			{#if data.file}<code>{data.file.location}</code> · {/if}
			{#if item.unindexed || !item.indexed_at}Added {item.created_at}{:else}Indexed {item.indexed_at ?? item.created_at}{/if}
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
		{#if guesses.length}
			<div class="tag-row small guesses">
				<span class="muted" title="Guessed from the items most like this one">Maybe</span>
				{#each guesses as g (g.tag)}
					<span class="guess" title="{Math.round(g.share * 100)}% of the votes of the items most like this one">
						<span class="guess-tag">{g.tag}</span>
						<button type="button" class="guess-yes" title="Tag it “{g.tag}”" onclick={() => answerGuess(g.tag, true)}>✓</button>
						<button type="button" class="guess-no" title="It isn’t: don’t suggest it again" onclick={() => answerGuess(g.tag, false)}>✕</button>
					</span>
				{/each}
			</div>
		{/if}
		{#if tagError}<p class="error small">{tagError}</p>{/if}
		{#if !item.removed_at}
			<div class="tag-row small">
				<label for="item-space-input" class="muted">Spaces</label>
				<TagInput
					id="item-space-input"
					tags={onSpaces}
					suggestions={data.spaces.map((s) => s.label)}
					ontags={saveSpaces}
					href={spaceHref}
					placeholder="Put it on a space (a new name makes one)"
					placeholderMore="Add a space"
					maxlength={200}
					whole
				/>
			</div>
			{#if spaceError}<p class="error small">{spaceError}</p>{/if}
		{/if}
		{#if data.fileStatus === 'changed' && !item.index_error}
			<form method="POST" action="?/reindex" class="notice small" use:enhance>
				The file has changed since it was indexed.
				<button class="secondary">Re-index</button>
			</form>
		{:else if data.fileStatus === 'missing'}
			<p class="notice small error">The file is no longer at <code>{data.file?.location}</code>.</p>
		{/if}
		{#if data.frontError}
			<p class="notice small">
				The file's front matter isn't valid YAML ({data.frontError}), so it was read line by line, as
				<code>key: value</code> lines. Quoting a value that starts with <code>[</code>, <code>{'{'}</code>,
				or another YAML character usually fixes it.
			</p>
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
		{#if item.index_error && !item.removed_at}
			<form
				method="POST"
				action="?/reindex"
				class="notice small"
				use:enhance={() => {
					refetching = true;
					return async ({ update }) => {
						await update();
						refetching = false;
					};
				}}
			>
				{#if !item.indexed_at}Not indexed: {sentence(item.index_error)}{:else}Re-indexing failed: {sentence(item.index_error)} The text
					indexed before is kept.{/if}
				<button class="secondary" disabled={refetching}>{refetching ? 'Trying…' : 'Retry'}</button>
			</form>
		{/if}
		{#if item.removed_at}
			<p class="notice small error">
				Removed from library {item.removed_at.slice(0, 10)}. <a href="/controls#removed">Restore it on the Controls page</a>.
			</p>
		{/if}
		{#if form?.error}<p class="error small">{form.error}</p>{/if}
	</div>
	{#if !item.removed_at}
		<div class="side">
			{#if data.editable && !editing}
				<button class="secondary" onclick={startEdit} title="Change the file's text">Edit</button>
			{/if}
			<form method="POST" action="?/delete" use:enhance={removed}>
				<button class="danger" title={item.file_path ? 'Removes it from the index and adds an exclude rule for this path; the file stays where it is' : undefined}>
					Remove from library
				</button>
			</form>
		</div>
	{/if}
</div>

{#if editing}
	<form class="editor" method="POST" action="?/edit" use:enhance={submitEdit}>
		<input type="hidden" name="hash" value={editHash} />
		<!-- svelte-ignore a11y_autofocus -->
		<textarea
			name="text"
			bind:value={draft}
			spellcheck="false"
			aria-label="The file's text"
			autofocus
			onkeydown={(e) => {
				if ((e.metaKey || e.ctrlKey) && e.key === 's') {
					e.preventDefault();
					e.currentTarget.form?.requestSubmit();
				}
			}}
		></textarea>
		{#if editError}<p class="error small">{editError}</p>{/if}
		<div class="editor-buttons">
			<span class="muted small">Saved to <code>{data.file?.location}</code> and indexed again.</span>
			<button type="button" class="secondary" disabled={saving} onclick={() => (!unsaved || confirm('Throw away your changes?')) && (editing = false)}>Cancel</button>
			<button disabled={saving || !unsaved}>{saving ? 'Saving…' : 'Save'}</button>
		</div>
	</form>
{:else}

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
		<button class:secondary={tab !== 'source'} onclick={() => (tab = 'source')}>Source</button>
		<button class:secondary={tab !== 'rendered'} onclick={() => (tab = 'rendered')}>Math</button>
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
{:else if item.kind === 'markdown' || item.kind === 'space'}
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
	{#if data.rendered.html?.trim()}
		<article class="card prose">{@html data.rendered.html}</article>
	{:else if item.kind === 'space'}
		<p class="muted small">No description yet: Edit adds one, after the front matter.</p>
	{/if}
{:else if data.page?.as === 'image'}
	<!-- Shown from where it is: the library keeps only its description. -->
	{#if linkedImageFailed}
		<p class="notice small muted">
			The image can't be shown here. <a href={item.source} target="_blank" rel="noopener noreferrer">Open it in a new tab</a>.
		</p>
	{:else}
		<a href={item.source} target="_blank" rel="noopener noreferrer">
			<img class="full linked" src={item.source} alt={item.title} referrerpolicy="no-referrer" onerror={() => (linkedImageFailed = true)} />
		</a>
	{/if}
	{#if item.content && !item.unindexed}
		<h2>Description (indexed)</h2>
		<p class="pre">{item.content}</p>
	{/if}
{:else if data.page?.as === 'pdf'}
	{#await data.page.refused}
		<div class="pdf waiting"></div>
	{:then refused}
		{#if refused}
			<p class="notice small muted">
				The PDF can't be shown here: {refused}.
				<a href={item.source} target="_blank" rel="noopener noreferrer">Open it in a new tab</a>.
			</p>
			{#if !linkedImageFailed}
				<a href={item.source} target="_blank" rel="noopener noreferrer">
					<img class="first-page" src="/files/{item.id}?thumb" alt="The first page of {item.title}" onerror={() => (linkedImageFailed = true)} />
				</a>
			{/if}
		{:else}
			<!-- The browser's own PDF viewer, on the PDF where it is. -->
			<iframe class="pdf" src={item.source} title={item.title} referrerpolicy="no-referrer"></iframe>
		{/if}
	{/await}
	{#if pdfPages.length}
		<details class="pages">
			<summary>Text (indexed), {pdfPages.length} page{pdfPages.length === 1 ? '' : 's'}</summary>
			{#each pdfPages as text, i (i)}
				<h3 class="small muted"><a href="/files/{item.id}#page={i + 1}" target="_blank" rel="noopener noreferrer">Page {i + 1}</a></h3>
				<p class="pre">{text}</p>
			{/each}
		</details>
	{/if}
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
{:else if item.kind === 'file'}
	<p><a href="/files/{item.id}" target="_blank" rel="noopener">Open the file</a> (the library can't read it, so it isn't indexed).</p>
{:else if item.content}
	<article class="card pre">{item.content}</article>
{/if}
{/if}

<svelte:window {onkeydown} onbeforeunload={(e) => { if (unsaved) e.preventDefault(); }} />

<style>
	.head { display: flex; justify-content: space-between; gap: 1rem; align-items: flex-start; margin-bottom: 1rem; }
	.head > div { flex: 1; min-width: 0; overflow-wrap: anywhere; }
	.crumbs { display: flex; gap: 0.4rem; flex-wrap: wrap; margin-bottom: 0.5rem; }
	.tag-row { display: flex; gap: 0.6rem; align-items: center; margin: 0.5rem 0; max-width: 48rem; }
	.tag-row > :global(.tags) { flex: 1; }
	.guesses { flex-wrap: wrap; gap: 0.4rem; }
	.guess { display: inline-flex; align-items: center; gap: 0.15rem; }
	.guess-tag {
		padding: 0.05rem 0.5rem; border-radius: 999px; color: var(--muted);
		border: 1px dashed color-mix(in srgb, var(--accent) 60%, transparent);
	}
	.guess button {
		background: none; border: 0; padding: 0 0.2rem; cursor: pointer; font: inherit; color: var(--muted);
	}
	.guess .guess-yes:hover { color: var(--accent); }
	.guess .guess-no:hover { color: var(--danger, #b42318); }
	.tag-row > label { min-width: 3.4rem; }
	.head > .side { display: flex; gap: 0.5rem; align-items: flex-start; flex: 0 0 auto; }
	.editor { display: flex; flex-direction: column; gap: 0.6rem; }
	.editor textarea {
		min-height: 60vh; font-family: ui-monospace, monospace; font-size: 0.85rem; line-height: 1.5; resize: vertical; tab-size: 4;
	}
	.editor-buttons { display: flex; gap: 0.5rem; align-items: center; justify-content: flex-end; }
	.editor-buttons .muted { margin-right: auto; }
	.notice { display: flex; gap: 0.75rem; align-items: center; flex-wrap: wrap; margin: 0.5rem 0; }
	code { font-size: 0.85em; }
	h1 { margin: 0.4rem 0; }
	h2 { font-size: 1rem; }
	.small { font-size: 0.85rem; }
	/* SVGs often have no size of their own and a transparent background: give them room and a backdrop. */
	.full.svg { width: 100%; max-height: 75vh; object-fit: contain; background: #fff; padding: 1rem; }
	.full { max-width: 100%; border-radius: var(--radius); border: 1px solid var(--border); }
	.full.linked { max-height: 80vh; object-fit: contain; }
	.first-page { display: block; max-width: min(100%, 640px); max-height: 80vh; border: 1px solid var(--border); border-radius: var(--radius); background: #fff; }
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
