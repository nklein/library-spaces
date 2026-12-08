<script lang="ts">
	import LibraryViews from '#lib/components/LibraryViews.svelte';
	import SpaceView from '#lib/components/SpaceView.svelte';
	import { setPlace } from '#lib/place.svelte.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	// The tab's place follows the library views (the server noted it as the page loaded).
	$effect(() => {
		if (data.view !== 'spaces') setPlace(data.view, data.place);
	});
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
	<LibraryViews
		view={data.view}
		place={data.place}
		items={data.items}
		dirs={data.dirs}
		strayLinks={data.strayLinks}
		onSpaces={data.onSpaces}
		error={form?.folderError}
	/>
{/if}
