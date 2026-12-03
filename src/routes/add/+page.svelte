<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import type { SubmitFunction } from '$app/forms';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let busy = $state<string | null>(null);

	const track =
		(name: string): SubmitFunction =>
		() => {
			busy = name;
			return async ({ update }) => {
				await update();
				busy = null;
			};
		};

	// Keep the indexing status fresh while this page is open.
	$effect(() => {
		const id = setInterval(() => invalidateAll(), 3000);
		return () => clearInterval(id);
	});

	const statusLabel: Record<string, string> = {
		ingested: 'Indexed',
		unchanged: 'Unchanged',
		moved: 'Moved',
		failed: 'Failed',
		retrying: 'Will retry',
		excluded: 'Excluded',
		removed: 'Removed'
	};
</script>

<h1>Add to library</h1>

<section class="card files">
	<h2>Files</h2>
	<p class="muted small">
		Put files and folders anywhere in <code>{data.files.dirs[0]}</code>, the library's own, and
		symlinks to folders or files elsewhere (other repositories) in <code>{data.files.dirs[1]}</code>,
		which the library never writes to. The two are shown as one: a folder can have things from both.
		Files are indexed as they appear and again when they change; a file moved or renamed keeps its
		item (and its places on spaces). Linked folders aren't watched inside: <code>touch -h</code> the
		link to have one checked. Files that can't be read get a <code>.error</code> note in
		<code>data/failures/</code>.
	</p>
	<p class="small">
		{#if data.files.current}
			Working on <strong>{data.files.current}</strong>.
		{:else if data.files.waiting}
			{data.files.waiting} waiting.
		{:else}
			Nothing waiting.
		{/if}
		{#if data.files.retrying.length}
			<span class="muted">Retrying: {data.files.retrying.join(', ')}</span>
		{/if}
	</p>
	{#if data.files.recent.length}
		<ul class="events">
			{#each data.files.recent as e, i (i)}
				<li>
					<span class="kind status-{e.status}">{statusLabel[e.status]}</span>
					{#if e.itemId}<a href="/item/{e.itemId}/">{e.path}</a>{:else}<span>{e.path}</span>{/if}
					{#if e.message}<span class="muted">{e.message}</span>{/if}
				</li>
			{/each}
		</ul>
	{/if}
</section>

<datalist id="folder-suggestions">
	{#each data.folders as f (f)}<option value={f}></option>{/each}
</datalist>

<div class="forms">
	<form class="card" method="POST" action="?/files" enctype="multipart/form-data" use:enhance={track('files')}>
		<h2>Upload files</h2>
		<p class="muted small">Saved in <code>data/managed/</code> and indexed, like files put there by hand.</p>
		<input type="file" name="files" multiple required />
		<button disabled={!!busy}>{busy === 'files' ? 'Indexing…' : 'Upload'}</button>
		{#if form?.form === 'files' && 'error' in form && form.error}<pre class="error">{form.error}</pre>{/if}
		{#if form?.form === 'files' && 'results' in form}
			<ul class="events">
				{#each form.results as r, i (i)}
					<li>
						<span class="kind status-{r.status}">{statusLabel[r.status]}</span>
						{#if r.itemId}<a href="/item/{r.itemId}/">{r.path}</a>{:else}<span>{r.path}</span>{/if}
						{#if r.message}<span class="muted">{r.message}</span>{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</form>

	<form id="link" class="card" method="POST" action="?/link" use:enhance={track('link')}>
		<h2>Link</h2>
		<p class="muted small">
			Saved as a <code>.link</code> file in the folder (in <code>data/managed/</code>): front matter
			with its name and the page's icon, then the URL. Edit, move or rename it like any file. The
			page is fetched and its text indexed; one that can't be fetched (say it needs a password) is
			added anyway, without its text. Images and PDFs are saved as files of their own.
		</p>
		<input name="url" type="url" placeholder="https://…" required />
		<input name="title" placeholder="Name (blank: the page's title)" aria-label="Name" />
		<input name="folder" value={data.folder} list="folder-suggestions" placeholder="Folder (blank: top level)" aria-label="Folder" />
		<button disabled={!!busy}>{busy === 'link' ? 'Fetching…' : 'Add link'}</button>
		{#if form?.form === 'link' && 'error' in form && form.error}<pre class="error">{form.error}</pre>{/if}
	</form>

	<form id="paste" class="card wide" method="POST" action="?/text" use:enhance={track('text')}>
		<h2>Paste</h2>
		<p class="muted small">
			Saved as a file in <code>data/managed/notes/</code>, then indexed. It can be shown in any folder;
			the file stays put.
		</p>
		<div class="row">
			<input name="name" placeholder="File name, e.g. idea.md or snippet.py" aria-label="File name" />
			<select name="type" aria-label="Type, if the file name has no extension">
				<option value=".txt">Text</option>
				<option value=".md">Markdown</option>
				<option value=".tex">LaTeX</option>
				<option value="code">Code</option>
			</select>
		</div>
		<input name="folder" value={data.folder} list="folder-suggestions" placeholder="Show in folder (blank: notes)" aria-label="Show in folder" />
		<textarea name="content" rows="8" placeholder="Paste a note, a formula, a snippet…" required></textarea>
		<button disabled={!!busy}>{busy === 'text' ? 'Indexing…' : 'Save'}</button>
		{#if form?.form === 'text' && 'error' in form && form.error}<pre class="error">{form.error}</pre>{/if}
	</form>
</div>

<style>
	.files { margin-bottom: 1rem; }
	.forms { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 1rem; }
	.wide { grid-column: 1 / -1; }
	form { display: flex; flex-direction: column; gap: 0.6rem; align-items: stretch; }
	form button { align-self: flex-start; }
	h2 { font-size: 1.05rem; margin: 0 0 0.4rem; }
	.small { font-size: 0.85rem; margin: 0 0 0.5rem; }
	code { font-size: 0.85em; overflow-wrap: anywhere; }
	.row { display: grid; grid-template-columns: 1fr 10rem; gap: 0.6rem; }
	.events { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 0.35rem; font-size: 0.85rem; }
	.events li { display: flex; gap: 0.5rem; align-items: baseline; flex-wrap: wrap; overflow-wrap: anywhere; }
	.status-failed { color: var(--danger); border-color: var(--danger); }
	.status-ingested { color: var(--accent); border-color: var(--accent); }
</style>
