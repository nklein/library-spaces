<script lang="ts" module>
	export interface PickerRow {
		id: number;
		name: string;
		cards: number;
		tags: string[];
	}
</script>

<script lang="ts">
	/**
	 * A table of every space, to jump straight to one by name, whatever the dial is filtered to.
	 * Typing filters by name; tags chosen from the menu become pills, and only spaces having all
	 * of them are listed.
	 */
	let {
		rows,
		current,
		onpick,
		onclose
	}: {
		rows: PickerRow[];
		/** The open space, marked in the table. */
		current: number;
		onpick: (id: number) => void;
		onclose: () => void;
	} = $props();

	let query = $state('');
	/** Tags to filter on, as shown on the first space found with them. */
	let pills = $state<string[]>([]);
	let queryField: HTMLInputElement;

	const sorted = $derived(
		[...rows].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }))
	);
	const shown = $derived.by(() => {
		const q = query.trim().toLowerCase();
		const want = pills.map((p) => p.toLowerCase());
		return sorted.filter(
			(r) =>
				r.name.toLowerCase().includes(q) &&
				want.every((t) => r.tags.some((x) => x.toLowerCase() === t))
		);
	});
	/** Tags on the spaces listed now, not already pills: choosing one narrows the list further. */
	const offered = $derived.by(() => {
		const seen = new Map<string, string>();
		const have = new Set(pills.map((p) => p.toLowerCase()));
		for (const r of shown)
			for (const t of r.tags) if (!have.has(t.toLowerCase()) && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
		return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
	});

	$effect(() => {
		queryField.focus();
	});

	function addPill(e: Event) {
		const el = e.currentTarget as HTMLSelectElement;
		if (el.value) pills = [...pills, el.value];
		el.value = '';
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.stopPropagation();
			onclose();
		}
	}

	/** Enter in the name filter opens the first space listed. */
	function onQueryKey(e: KeyboardEvent) {
		if (e.key === 'Enter' && shown.length) {
			e.preventDefault();
			onpick(shown[0].id);
		}
	}

	function onRowKey(e: KeyboardEvent, id: number) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			onpick(id);
		}
	}
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="backdrop" data-ui onclick={(e) => e.target === e.currentTarget && onclose()}>
	<div class="picker card" role="dialog" aria-label="Switch spaces" tabindex="-1" {onkeydown}>
		<div class="head">
			<h2>Switch spaces</h2>
			<button class="close" aria-label="Close" onclick={onclose}>×</button>
		</div>

		<div class="filters">
			<input
				bind:this={queryField}
				bind:value={query}
				onkeydown={onQueryKey}
				placeholder="Filter by name"
				aria-label="Filter spaces by name"
			/>
			<select onchange={addPill} aria-label="Filter by tag" disabled={!offered.length}>
				<option value="">{offered.length ? 'Filter by tag…' : 'No more tags'}</option>
				{#each offered as t (t)}<option value={t}>{t}</option>{/each}
			</select>
		</div>

		{#if pills.length}
			<div class="pills">
				{#each pills as p (p)}
					<span class="tag">
						{p}
						<button
							class="remove"
							aria-label="Stop filtering by {p}"
							onclick={() => (pills = pills.filter((x) => x !== p))}>×</button
						>
					</span>
				{/each}
			</div>
		{/if}

		<div class="scroll">
			<table>
				<thead>
					<tr><th>Space</th><th class="num">Cards</th><th class="wide">Tags</th></tr>
				</thead>
				<tbody>
					{#each shown as r (r.id)}
						<tr
							tabindex="0"
							class:current={r.id === current}
							onclick={() => onpick(r.id)}
							onkeydown={(e) => onRowKey(e, r.id)}
						>
							<td class="name">{r.name}</td>
							<td class="num">{r.cards}</td>
							<td class="wide">
								{#each r.tags as t (t)}<span class="tag small">{t}</span>{/each}
							</td>
						</tr>
					{:else}
						<tr class="empty"><td colspan="3">No spaces match.</td></tr>
					{/each}
				</tbody>
			</table>
		</div>
	</div>
</div>

<style>
	.backdrop {
		position: absolute; inset: 0; z-index: 10; display: flex; align-items: flex-start; justify-content: center;
		padding: 4rem 1rem 1rem; background: rgb(0 0 0 / 0.18); cursor: default;
	}
	.picker {
		width: 44rem; max-width: 100%; max-height: 100%; display: flex; flex-direction: column; gap: 0.75rem;
		box-shadow: 0 10px 30px rgb(0 0 0 / 0.2); user-select: text;
	}
	.head { display: flex; align-items: center; justify-content: space-between; }
	h2 { margin: 0; font-size: 1.05rem; }
	.close { padding: 0 0.4rem; border: 0; background: none; color: var(--muted); font-size: 1.3rem; line-height: 1; }
	.close:hover { color: var(--text); }
	.filters { display: flex; gap: 0.5rem; }
	.filters input { flex: 1; }
	.filters select { flex: 0 0 auto; max-width: 14rem; }
	.pills { display: flex; flex-wrap: wrap; gap: 0.35rem; }
	.tag {
		display: inline-flex; align-items: center; gap: 0.2rem; padding: 0.1rem 0.25rem 0.1rem 0.55rem;
		border-radius: 999px; background: color-mix(in srgb, var(--accent) 14%, transparent); font-size: 0.85rem;
	}
	.tag.small { padding: 0.05rem 0.5rem; margin: 0.1rem 0.3rem 0.1rem 0; font-size: 0.8rem; }
	.remove { padding: 0 0.3rem; border: 0; background: none; color: var(--muted); line-height: 1.2; }
	.remove:hover { color: var(--text); }
	.scroll { overflow: auto; min-height: 0; border-top: 1px solid var(--border); }
	table { width: 100%; border-collapse: collapse; }
	th {
		position: sticky; top: 0; background: var(--surface); text-align: left; font-weight: 500;
		font-size: 0.8rem; color: var(--muted); padding: 0.45rem 0.6rem; border-bottom: 1px solid var(--border);
	}
	td { padding: 0.5rem 0.6rem; border-bottom: 1px solid var(--border); vertical-align: middle; }
	.name { font-size: 1.05rem; font-weight: 700; white-space: nowrap; }
	.num { text-align: right; font-variant-numeric: tabular-nums; width: 4rem; }
	.wide { width: 100%; }
	tbody tr:not(.empty) { cursor: pointer; }
	tbody tr:not(.empty):hover, tbody tr:focus-visible { background: color-mix(in srgb, var(--accent) 8%, transparent); outline: none; }
	tr.current .name { color: var(--accent); }
	.empty td { color: var(--muted); text-align: center; }
</style>
