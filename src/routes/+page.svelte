<script lang="ts">
	import LibraryViews from '#lib/components/LibraryViews.svelte';
	import SpaceView from '#lib/components/SpaceView.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	const views = [
		{ id: 'spaces', label: 'Spaces' },
		{ id: 'grid', label: 'Grid' },
		{ id: 'list', label: 'List' },
		{ id: 'kinds', label: 'By type' }
	];

	/** Switching between Grid, List and By type keeps the type filter and folder. */
	function viewHref(view: string) {
		if (view === 'spaces') return '/?view=spaces'; // the space last viewed
		const p = new URLSearchParams({ view });
		if (data.view !== 'spaces') {
			if (data.kind) p.set('kind', data.kind);
			if (data.dir) p.set('dir', data.dir);
			if (data.flat) p.set('flat', '1');
			for (const t of data.tags) p.append('tag', t);
		}
		return `/?${p}`;
	}
</script>

{#snippet switcher()}
	<div class="seg" role="group" aria-label="View">
		{#each views as v (v.id)}
			<a href={viewHref(v.id)} aria-current={data.view === v.id ? 'true' : undefined}>{v.label}</a>
		{/each}
	</div>
{/snippet}

{#if data.view === 'spaces'}
	{#key data.space.id}
		<SpaceView
			spaces={data.spaces}
			startId={data.space.id}
			items={data.items}
			tagSuggestions={[...new Set(data.spaces.flatMap((s) => s.space.tags))].sort()}
			{switcher}
		/>
	{/key}
{:else}
	<LibraryViews {data} {switcher} error={form?.folderError} />
{/if}

<style>
	.seg { display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; background: var(--surface); }
	.seg a { padding: 0.35rem 0.8rem; text-decoration: none; color: var(--muted); }
	.seg a[aria-current] { background: var(--accent); color: var(--bg); }
</style>
