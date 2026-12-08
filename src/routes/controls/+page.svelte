<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	// What indexing is doing: polled on its own, since reloading the page would lose rule edits.
	let fresh = $state<typeof data.indexing | null>(null);
	const indexing = $derived(fresh ?? data.indexing);
	$effect(() => {
		const id = setInterval(async () => {
			const res = await fetch('/controls/indexing').catch(() => null);
			if (res?.ok) fresh = await res.json();
		}, 3000);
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

	// Editable copies (writable deriveds): keep unsaved edits across "Check", and follow the file
	// again after a save or when the page data changes.
	let text = $derived(form && 'text' in form && form.text !== undefined ? form.text : data.rules.text);
	let testPath = $derived(form && 'testPath' in form ? form.testPath : '');
	const dirty = $derived(text !== data.rules.text);

	const errors = $derived(form && 'errors' in form ? form.errors : data.rules.errors);

	let editor = $state<HTMLTextAreaElement>();

	/** Select line `n` in the editor and scroll it into view. */
	function showLine(n: number) {
		if (!editor) return;
		const lines = text.split('\n');
		const start = lines.slice(0, n - 1).reduce((sum, l) => sum + l.length + 1, 0);
		editor.focus();
		editor.setSelectionRange(start, start + (lines[n - 1]?.length ?? 0));
		const lineHeight = parseFloat(getComputedStyle(editor).lineHeight);
		// Roughly: long lines wrap, so a line can sit lower than its number suggests.
		editor.scrollTop = Math.max(0, (n - 1) * lineHeight - editor.clientHeight / 3);
	}

	/** The removed item being restored (re-indexing takes a few seconds). */
	let restoring = $state<string | null>(null);
	const restoreForm = (key: string) => () => {
		restoring = key;
		return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			restoring = null;
		};
	};

	/** Forget and Delete can't be undone (places on spaces go with them), so ask first. */
	const forgetForm =
		(r: { title: string; owned: boolean; onSpaces: boolean }) =>
		({ cancel }: { cancel: () => void }) => {
			const spaces = r.onSpaces ? ' It’s on spaces: its cards and their arrows go too.' : '';
			if (!confirm(`${r.owned ? 'Delete' : 'Forget'} "${r.title}"?${spaces}`)) cancel();
			return async ({ update }: { update: (o?: { reset?: boolean }) => Promise<void> }) => update({ reset: false });
		};
</script>

{#snippet onSpaces(on: boolean)}
	{#if on}<span class="on-spaces">On spaces</span>{:else}Not on any space{/if}
{/snippet}

{#snippet lineLink(n: number)}
	<button type="button" class="line-link" title="Show line {n} in the rules" onclick={() => showLine(n)}>line {n}</button>
{/snippet}

<h1>Controls</h1>

<section class="indexing" id="indexing">
	<h2>Indexing</h2>
	<p class="small">
		{#if indexing.current}
			Working on <strong>{indexing.current}</strong>{#if indexing.waiting}, {indexing.waiting} more waiting{/if}.
		{:else if indexing.waiting}
			{indexing.waiting} waiting.
		{:else}
			Nothing waiting.
		{/if}
		{#if indexing.retrying.length}<span class="muted">Retrying: {indexing.retrying.join(', ')}</span>{/if}
	</p>
	{#if data.reembed?.running}
		<p class="card result">
			Re-embedding with the new embedding model, <strong>{data.reembed.model}</strong>: {data.reembed.done} of
			{data.reembed.total} items done. Until it finishes, search by meaning finds only what's been done.
			<button type="button" class="secondary" onclick={() => invalidateAll()}>Refresh</button>
		</p>
	{:else if data.reembed?.stopped}
		<p class="card result error">
			Re-embedding with <strong>{data.reembed.model}</strong> stopped after {data.reembed.done} of
			{data.reembed.total} items: {data.reembed.stopped}. It tries again every minute.
		</p>
	{/if}
	{#if indexing.recent.length}
		<details>
			<summary class="small">Recently</summary>
			<ul class="events">
				{#each indexing.recent as e, i (i)}
					<li>
						<span class="kind status-{e.status}">{statusLabel[e.status]}</span>
						{#if e.itemId}<a href="/item/{e.itemId}/">{e.path}</a>{:else}<span>{e.path}</span>{/if}
						{#if e.message}<span class="muted">{e.message}</span>{/if}
					</li>
				{/each}
			</ul>
		</details>
	{/if}
</section>

<section class="covers" id="covers">
	<h2>Cover images</h2>
	<form method="POST" action="?/covers" class="card result" use:enhance>
		<p>
			{#if data.covers.on}
				Describing cover images:
				{#if data.covers.running}
					{data.covers.done} of {data.covers.total} done.
				{:else if data.covers.stopped}
					<span class="error">stopped: {data.covers.stopped}. It tries again in a few minutes.</span>
				{:else if data.covers.waiting}
					{data.covers.waiting} waiting.
				{:else}
					all done; new ones are described as files come in.
				{/if}
			{:else}
				Cover images aren't being described.
			{/if}
			<span class="muted small">
				{data.covers.described} described{#if data.covers.failed}, {data.covers.failed} couldn't be{/if}{#if data.covers.waiting && !data.covers.running},
					{data.covers.waiting} not yet{/if}.
			</span>
		</p>
		<p class="muted small">
			With this on, the chat model describes each item's cover (its front matter <code>cover</code>),
			and the description is indexed with the item, so search finds it by what's on its cover. It
			works in the background, one cover at a time, after any other indexing, but it keeps the model
			busy: about ten seconds a cover on an Apple M3, so a few hours for a thousand. Nothing of the
			images is kept.
		</p>
		<input type="hidden" name="on" value={data.covers.on ? '0' : '1'} />
		<button class={data.covers.on ? 'secondary' : ''}>{data.covers.on ? 'Stop describing covers' : 'Describe covers'}</button>
		{#if data.covers.running}
			<button type="button" class="secondary" onclick={() => invalidateAll()}>Refresh</button>
		{/if}
	</form>
</section>

<section class="pending" id="pending">
	<h2>Waiting to be indexed</h2>
	{#if data.retryAll?.running}
		<p class="card result">
			Retrying: {data.retryAll.done} of {data.retryAll.total} done…
			<button type="button" class="secondary" onclick={() => invalidateAll()}>Refresh</button>
		</p>
	{:else if data.pending.count}
		<form method="POST" action="?/retry" class="card result" use:enhance>
			<p>
				<strong>{data.pending.count}</strong> file{data.pending.count === 1 ? '' : 's'} couldn't be indexed because
				the model server failed{#if data.pending.why}, most recently: {data.pending.why}{/if}.
			</p>
			<p class="muted small">
				For example
				{#each data.pending.some as p, i (p.id)}{i ? ', ' : ''}<a href="/item/{p.id}/">{p.title}</a>{/each}{data.pending.count >
				data.pending.some.length
					? ', …'
					: ''}. They show in the library without their text until indexed.
			</p>
			{#if data.retryAll?.stopped}
				<p class="error small">The last Retry all stopped after {data.retryAll.done} of {data.retryAll.total}: {data.retryAll.stopped}</p>
			{/if}
			<button>Retry all</button>
		</form>
	{:else}
		<p class="muted small">
			Nothing. Files the model server couldn't index (unreachable, key refused, out of credit) are
			counted here, to try again in one go.
		</p>
	{/if}
</section>

<h2>Index rules</h2>
<p class="muted">
	Decide what gets indexed from <code>data/managed</code> and <code>data/unmanaged</code> (paths are
	the same in both, as the library shows them). Saved to
	<code>{data.rules.file}</code>, which you can also edit directly; changes there are picked up
	within a second. When the rules change, newly excluded items are removed from the index and newly
	included files are indexed. Excluded files are never moved or deleted.
</p>

{#if !data.rules.applied}
	<p class="error">
		The rules file has errors, so the previous rules are still in effect. Fix the lines below.
	</p>
{/if}

<form method="POST" class="card editor" use:enhance={() => async ({ update }) => update({ reset: false })}>
	<textarea name="text" bind:value={text} bind:this={editor} rows="22" spellcheck="false" aria-label="Rules"></textarea>

	{#if errors?.length}
		<ul class="errors">
			{#each errors as e (e.line)}<li class="error">{@render lineLink(e.line)}: {e.message}</li>{/each}
		</ul>
	{/if}

	<div class="row">
		<input name="testPath" bind:value={testPath} placeholder="Test a path, e.g. library-app/node_modules/x/index.js" />
		<button formaction="?/check" class="secondary">Check</button>
		<button formaction="?/save" disabled={!dirty}>Save</button>
	</div>
</form>

{#if form?.action === 'check' && 'test' in form && form.test}
	<p class="card result">
		<code>{form.test.path}</code> would be
		<strong>{form.test.included ? 'included' : 'excluded'}</strong>
		{#if form.test.line}by {@render lineLink(form.test.line)}{#if form.test.matched && form.test.matched !== form.test.path},
				which matched the folder <code>{form.test.matched}</code>{/if}:{:else if form.test.rule}{#if form.test.matched && form.test.matched !== form.test.path}
				(the folder <code>{form.test.matched}</code> is hidden){/if}: {form.test.rule}{:else}(no rule matches).{/if}
		{#if form.test.rule && form.test.line}
			<input class="quoted" readonly value={form.test.rule} aria-label="Line {form.test.line} of the rules" />
		{/if}
	</p>
{/if}

{#if form?.action === 'check' && 'removals' in form && !form.errors?.length}
	<section class="card result">
		{#if form.removals.length}
			<p>Saving would remove <strong>{form.removals.length}</strong> item{form.removals.length === 1 ? '' : 's'} from the index:</p>
			<ul class="paths">
				{#each form.removals.slice(0, 100) as r (r.id)}
					<li><a href="/item/{r.id}/">{r.path}</a> <span class="muted">{#if r.line}{@render lineLink(r.line)}: <code>{r.rule}</code>{:else if r.rule}{r.rule}{/if}</span></li>
				{/each}
			</ul>
			{#if form.removals.length > 100}<p class="muted">…and {form.removals.length - 100} more.</p>{/if}
		{:else}
			<p>Saving would not remove anything from the index.</p>
		{/if}
		<p class="muted small">Newly included files are found when the rules are applied.</p>
	</section>
{/if}

{#if form?.action === 'save' && 'saved' in form}
	<p class="card result">Saved. {form.removed} item{form.removed === 1 ? '' : 's'} removed; looking for newly included files…</p>
{/if}

<form method="POST" action="?/rescan" class="rescan" use:enhance>
	<button class="secondary">Re-apply rules to the whole library</button>
	{#if data.reconcile}
		<span class="muted small">
			{#if data.reconcile.running}Running…{:else}Last run {data.reconcile.at}: {data.reconcile.removed} removed, {data.reconcile.added} added.{/if}
		</span>
	{/if}
</form>

<section class="removed" id="removed">
	<h2>Removed from library</h2>
	{#if form?.action === 'forget' && 'forgotten' in form}
		<p class="card result">
			{form.deleted ? 'Deleted' : 'Forgot'} {form.forgotten}.
		</p>
	{/if}
	{#if form?.action === 'restore' && 'restored' in form && form.restored}
		<p class="card result">
			Restored <a href={form.href}>{form.restored}</a>.
			{#if 'warning' in form && form.warning}{form.warning}{/if}
		</p>
	{/if}
	{#if data.removed.length}
		<p class="muted small">
			What "Remove from library" took out. Each file's removal is an exclude rule in the list above;
			Restore deletes that rule and indexes it again, back on its spaces and in its folder. Delete
			drops it for good, with its places on spaces, its file and its rule. Files in
			<code>data/unmanaged</code> (other repositories) are never deleted: Forget drops the item but
			keeps the file excluded. For a folder with things in both, Forget deletes what's in
			<code>data/managed</code> and keeps the rest excluded.
		</p>
		<ul class="removed-list">
			{#each data.removed as r (r.key)}
				<li class="card">
					<div class="what">
						<strong>{#if r.id}<a href="/item/{r.id}/">{r.title}</a>{:else}{r.title}{/if}</strong>
						<span class="muted small where">{r.where}</span>
						<span class="muted small"
							>Removed {r.date}{#if !r.kept}{' · '}comes back as a new item, not on any spaces{:else}{' · '}{@render onSpaces(r.onSpaces)}{/if}</span
						>
						{#if (form?.action === 'restore' || form?.action === 'forget') && form.key === r.key && 'error' in form}
							<span class="error small">{form.error}</span>
						{/if}
					</div>
					<div class="actions">
						<form method="POST" action="?/restore" use:enhance={restoreForm(r.key)}>
							<input type="hidden" name="key" value={r.key} />
							<button class="secondary" disabled={restoring !== null}>
								{restoring === r.key ? 'Restoring…' : 'Restore'}
							</button>
						</form>
						<form method="POST" action="?/forget" use:enhance={forgetForm(r)}>
							<input type="hidden" name="key" value={r.key} />
							<button class="secondary" disabled={restoring !== null}>{r.owned ? 'Delete' : 'Forget'}</button>
						</form>
					</div>
				</li>
			{/each}
		</ul>
	{:else}
		<p class="muted small">Nothing. Things you remove with "Remove from library" show up here, ready to restore.</p>
	{/if}
</section>

<section class="removed" id="missing">
	<h2>Missing files</h2>
	{#if form?.action === 'forgetMissing' && 'forgotten' in form}
		<p class="card result">Forgot {form.forgotten}.</p>
	{/if}
	{#if data.missing.length}
		<p class="muted small">
			Items whose files are gone from disk: deleted, or in a linked folder that isn't there now. They're
			hidden but kept, so a file that comes back (or turns up moved) takes up its item again, with its
			places on spaces. Forget drops them for good.
		</p>
		<ul class="removed-list">
			{#each data.missing as m (m.key)}
				<li class="card">
					<div class="what">
						<strong>{#if m.id}<a href="/item/{m.id}/">{m.title}</a>{:else}{m.title}{/if}</strong>
						<span class="muted small where">{m.where}</span>
						<span class="muted small">{@render onSpaces(m.onSpaces)}</span>
						{#if form?.action === 'forgetMissing' && form.key === m.key && 'error' in form}
							<span class="error small">{form.error}</span>
						{/if}
					</div>
					<div class="actions">
						<form method="POST" action="?/forgetMissing" use:enhance={forgetForm({ title: m.title, owned: false, onSpaces: m.onSpaces })}>
							<input type="hidden" name="key" value={m.key} />
							<button class="secondary">Forget</button>
						</form>
					</div>
				</li>
			{/each}
		</ul>
	{:else}
		<p class="muted small">Nothing. Items whose files are deleted from disk show up here.</p>
	{/if}
</section>

<style>
	.removed { margin-top: 2.5rem; }
	.removed h2, h2 { font-size: 1.1rem; }
	.pending { margin-bottom: 2rem; }
	.indexing { margin-bottom: 2rem; }
	.indexing p { margin: 0 0 0.4rem; }
	.small { font-size: 0.85rem; }
	.events { list-style: none; padding: 0; margin: 0.4rem 0 0; display: flex; flex-direction: column; gap: 0.35rem; font-size: 0.85rem; }
	.events li { display: flex; gap: 0.5rem; align-items: baseline; flex-wrap: wrap; overflow-wrap: anywhere; }
	.status-failed { color: var(--danger); border-color: var(--danger); }
	.status-ingested { color: var(--accent); border-color: var(--accent); }
	.pending p { margin: 0 0 0.6rem; }
	.on-spaces { color: var(--accent); font-weight: 600; }
	.removed-list { list-style: none; padding: 0; display: flex; flex-direction: column; gap: 0.6rem; }
	.removed-list li { display: flex; gap: 1rem; align-items: center; justify-content: space-between; padding: 0.7rem 1rem; }
	.actions { display: flex; gap: 0.5rem; flex-shrink: 0; }
	.what { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; }
	.where { overflow-wrap: anywhere; }
	.editor { display: flex; flex-direction: column; gap: 0.75rem; }
	textarea { font-family: ui-monospace, monospace; font-size: 0.85rem; line-height: 1.45; resize: vertical; }
	.quoted { display: block; margin-top: 0.6rem; font-family: ui-monospace, monospace; font-size: 0.85rem; }
	.line-link {
		padding: 0; border: 0; background: none; color: inherit; font: inherit; text-decoration: underline dotted;
		cursor: pointer;
	}
	.line-link:hover { color: var(--accent); }
	.row { display: flex; gap: 0.5rem; flex-wrap: wrap; }
	.row input { flex: 1 1 18rem; }
	.errors { margin: 0; padding-left: 1.2rem; font-size: 0.9rem; }
	.result { margin-top: 1rem; overflow-wrap: anywhere; }
	.paths { font-size: 0.85rem; max-height: 20rem; overflow: auto; }
	.rescan { display: flex; gap: 0.75rem; align-items: center; flex-wrap: wrap; margin-top: 1.5rem; }
	code { font-size: 0.85em; overflow-wrap: anywhere; }
</style>
