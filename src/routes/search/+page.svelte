<script lang="ts">
	import { isScoped, placeQuery, scopeQuery, type Scope } from '#lib/browse.ts';
	import type { AskEvent, SearchHit } from '#lib/types.ts';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	/**
	 * What Search and Ask are limited to (from "Search here" in the library, or the address): shown
	 * as chips, each with a × to widen it, and kept when searching again.
	 */
	const scoped = $derived(isScoped(data.scope));
	/** This page with the scope changed, keeping the search. */
	const widen = (change: Partial<Scope>) => {
		const query = scopeQuery({ ...data.scope, ...change });
		const q = data.q ? `q=${encodeURIComponent(data.q)}` : '';
		const both = [q, query].filter(Boolean).join('&');
		return both ? `/search?${both}` : '/search';
	};
	/** The scope in the library: Grid, everything at and below the folder. */
	const inLibrary = $derived(`/?${placeQuery('grid', { ...data.scope, flat: true })}`);

	type Phase = 'idle' | 'searching' | 'reading' | 'writing' | 'done' | 'stopped' | 'error';

	let question = $state('');
	/** Which form has the focus: the other form's button turns secondary, so Enter's target stands out. */
	let active = $state<'search' | 'ask' | null>(null);
	const track = (which: 'search' | 'ask') => ({
		onfocusin: () => (active = which),
		onfocusout: (e: FocusEvent) => {
			if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null) && active === which) active = null;
		}
	});
	let phase = $state<Phase>('idle');
	let answer = $state('');
	let sources = $state<SearchHit[]>([]);
	let stats = $state<Extract<AskEvent, { type: 'done' }> | null>(null);
	let errorMessage = $state('');
	let elapsed = $state(0);
	let controller: AbortController | null = null;

	const busy = $derived(phase === 'searching' || phase === 'reading' || phase === 'writing');

	/** Split the answer so citations like [2] become links to the matching source card. */
	const parts = $derived(answer.split(/(\[\d+\])/g));

	function fmt(seconds: number) {
		const s = Math.floor(seconds);
		return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
	}

	function handle(e: AskEvent) {
		switch (e.type) {
			case 'sources':
				sources = e.sources;
				phase = 'reading';
				break;
			case 'token':
				phase = 'writing';
				answer += e.text;
				break;
			case 'done':
				stats = e;
				phase = 'done';
				break;
			case 'error':
				errorMessage = e.message;
				phase = 'error';
				break;
		}
	}

	async function ask(event: SubmitEvent) {
		event.preventDefault();
		if (!question.trim() || busy) return;
		const ctrl = (controller = new AbortController());
		phase = 'searching';
		answer = '';
		sources = [];
		stats = null;
		errorMessage = '';
		elapsed = 0;
		const started = performance.now();
		const timer = setInterval(() => (elapsed = (performance.now() - started) / 1000), 250);

		try {
			const where = scopeQuery(data.scope);
			const res = await fetch(`/search/ask${where ? `?${where}` : ''}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ question }),
				signal: ctrl.signal
			});
			if (!res.ok || !res.body) throw new Error((await res.text()) || res.statusText);

			const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
			let buffer = '';
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				buffer += value;
				const lines = buffer.split('\n');
				buffer = lines.pop() ?? '';
				for (const line of lines) if (line.trim()) handle(JSON.parse(line));
			}
			// `phase` is updated inside handle(), which TypeScript's narrowing can't see.
			if ((phase as Phase) !== 'error') phase = 'done';
		} catch (e) {
			if (ctrl.signal.aborted) phase = 'stopped';
			else {
				errorMessage = e instanceof Error ? e.message : String(e);
				phase = 'error';
			}
		} finally {
			clearInterval(timer);
			elapsed = (performance.now() - started) / 1000;
			controller = null;
		}
	}

	function stop() {
		controller?.abort();
	}
</script>

{#snippet hitList(hits: SearchHit[], numbered: boolean)}
	<ol class="hits">
		{#each hits as h, i (i)}
			<li class="card" id={numbered ? `source-${i + 1}` : undefined}>
				<div class="meta">
					{#if numbered}<strong>[{i + 1}]</strong>{/if}
					<span class="kind">{h.kind}</span>
					<a href="/item/{h.item_id}/" title={h.path}>{h.title}</a>
					{#if h.pages}
						<!-- The browser's PDF viewer opens at the page given after #page=. -->
						<a class="small" href="/files/{h.item_id}#page={h.pages.start}" title="Open the PDF at this page">
							{h.pages.start === h.pages.end ? `p. ${h.pages.start}` : `pp. ${h.pages.start}–${h.pages.end}`}
						</a>
					{/if}
					{#if h.match === 'exact'}
						{#if h.lines}<span class="muted small">lines {h.lines.start}–{h.lines.end}</span>{/if}
						<span class="score exact" title="Contains a term from your question">exact</span>
					{:else}
						<span class="muted score" title="Closeness in meaning (1 = same)">{(1 - h.distance).toFixed(3)}</span>
					{/if}
				</div>
				{#if h.path && h.path !== h.title}<p class="muted small path">{h.path}</p>{/if}
				{#if h.note}<p class="muted small">{h.note}</p>{/if}
				{#if h.match === 'exact'}
					<pre class="lines">{h.text}</pre>
				{:else}
					<p>{h.text.slice(0, 400)}{h.text.length > 400 ? '…' : ''}</p>
				{/if}
			</li>
		{/each}
	</ol>
{/snippet}

<h1>Search &amp; ask</h1>

{#if scoped}
	<p class="scope">
		<span class="muted">Only in</span>
		{#if data.scope.dir}
			<a class="chip" href={widen({ dir: '' })} title="Search the whole library, not just this folder">{data.scope.dir} <span aria-hidden="true">×</span></a>
		{/if}
		{#each data.scope.tags as t (t)}
			<a class="chip" href={widen({ tags: data.scope.tags.filter((x) => x !== t) })} title="Stop limiting to “{t}”">tagged {t} <span aria-hidden="true">×</span></a>
		{/each}
		{#if data.scope.kind}
			<a class="chip" href={widen({ kind: null })} title="Search every type">{data.scope.kind} <span aria-hidden="true">×</span></a>
		{/if}
		<a class="small" href={inLibrary}>Show in the library</a>
	</p>
{/if}

<div class="cols">
	<section>
		<h2>Search</h2>
		<form method="GET" class="bar" {...track('search')}>
			<input name="q" value={data.q} placeholder="Find things by meaning, or `exact names` in backticks…" />
			<!-- Searching again keeps the scope. -->
			{#if data.scope.dir}<input type="hidden" name="dir" value={data.scope.dir} />{/if}
			{#each data.scope.tags as t (t)}<input type="hidden" name="tag" value={t} />{/each}
			{#if data.scope.kind}<input type="hidden" name="kind" value={data.scope.kind} />{/if}
			<button class:secondary={active === 'ask'}>Search</button>
		</form>
		{#if data.error}
			<p class="error">{data.error}</p>
		{:else if data.q && !data.hits.length}
			<p class="muted">{scoped ? 'Nothing to search in that part of the library.' : 'No results. Add something to the library first.'}</p>
		{/if}
		{@render hitList(data.hits, false)}
	</section>

	<section>
		<h2>Ask your library</h2>
		<form class="bar ask" onsubmit={ask} {...track('ask')}>
			<!-- Room for a long question. Enter starts a new line; ⌘Enter (Ctrl+Enter) asks. -->
			<textarea
				name="question"
				rows="5"
				bind:value={question}
				placeholder="Ask a question… (⌘Enter to ask)"
				onkeydown={(e) => {
					if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
						e.preventDefault();
						e.currentTarget.form?.requestSubmit();
					}
				}}
			></textarea>
			{#if busy}
				<button type="button" class="secondary" onclick={stop}>Stop</button>
			{:else}
				<button class:secondary={active === 'search'}>Ask</button>
			{/if}
		</form>

		{#if phase !== 'idle'}
			<p class="status muted" aria-live="polite">
				{#if phase === 'searching'}
					Searching… {fmt(elapsed)}
				{:else if phase === 'reading'}
					Reading {sources.length} excerpt{sources.length === 1 ? '' : 's'}… {fmt(elapsed)}
				{:else if phase === 'writing'}
					Writing… {fmt(elapsed)}
				{:else if phase === 'stopped'}
					Stopped after {fmt(elapsed)}.
				{:else if phase === 'done'}
					Done in {fmt(elapsed)}
					{#if stats?.readSeconds !== undefined && stats.writeSeconds !== undefined}
						· read {fmt(stats.readSeconds)}, wrote {fmt(stats.writeSeconds)}
					{/if}
				{/if}
			</p>
		{/if}

		{#if errorMessage}<p class="error">{errorMessage}</p>{/if}

		{#if answer}
			<div class="card answer">
				{#each parts as part, i (i)}
					{#if /^\[\d+\]$/.test(part)}<a href="#source-{part.slice(1, -1)}">{part}</a>{:else}{part}{/if}
				{/each}
				{#if phase === 'writing'}<span class="cursor" aria-hidden="true">▍</span>{/if}
			</div>
		{/if}

		{#if sources.length}
			<h3 class="muted">
				Sources: {sources.length} excerpt{sources.length === 1 ? '' : 's'}
				{#if stats?.promptTokens}
					· {stats.promptTokens.toLocaleString()} prompt tokens
				{/if}
			</h3>
			{@render hitList(sources, true)}
		{/if}
	</section>
</div>

<style>
	.small { font-size: 0.85rem; margin: 0; }
	.scope { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; margin: -0.25rem 0 1rem; font-size: 0.9rem; }
	.chip {
		padding: 0.1rem 0.55rem; border-radius: 999px; text-decoration: none; color: var(--text);
		background: color-mix(in srgb, var(--accent) 14%, transparent);
	}
	.chip span { color: var(--muted); }
	.scope .small { margin-left: 0.4rem; }
	.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 2rem; }
	h2 { font-size: 1.05rem; }
	h3 { font-size: 0.9rem; font-weight: 600; }
	/* Each button goes under its box, which takes the column's full width. */
	.bar { display: flex; flex-direction: column; align-items: flex-start; gap: 0.5rem; margin-bottom: 1rem; }
	.bar input, .bar textarea { align-self: stretch; }
	/* Search, Ask and Stop all the same width, whatever their words. */
	.bar button { min-width: 6rem; }
	.ask textarea { resize: vertical; line-height: 1.4; }
	.status { font-size: 0.9rem; font-variant-numeric: tabular-nums; margin: 0 0 0.75rem; }
	.hits { list-style: none; padding: 0; display: flex; flex-direction: column; gap: 0.75rem; }
	.hits p { margin: 0.5rem 0 0; font-size: 0.9rem; white-space: pre-wrap; overflow-wrap: anywhere; }
	.hits li:target { border-color: var(--accent); }
	.meta { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }
	.lines { margin: 0.5rem 0 0; font-size: 0.78rem; white-space: pre; overflow-x: auto; }
	.path { overflow-wrap: anywhere; }
	.exact { color: var(--accent); font-weight: 600; }
	.score { margin-left: auto; font-size: 0.8rem; font-variant-numeric: tabular-nums; }
	.answer { white-space: pre-wrap; }
	.cursor { animation: blink 1s steps(2) infinite; color: var(--accent); }
	@keyframes blink { 50% { opacity: 0; } }
	@media (prefers-reduced-motion: reduce) { .cursor { animation: none; } }
</style>
