<script lang="ts">
	import LibraryViews from '#lib/components/LibraryViews.svelte';
	import SpaceView from '#lib/components/SpaceView.svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
</script>

{#if data.view === 'spaces'}
	{#key data.space.id}
		<SpaceView
			spaces={data.spaces}
			startId={data.space.id}
			items={data.items}
			dirs={data.dirs}
			tagSuggestions={[...new Set(data.spaces.flatMap((s) => s.space.tags))].sort()}
		/>
	{/key}
{:else}
	<LibraryViews {data} error={form?.folderError} />
{/if}
