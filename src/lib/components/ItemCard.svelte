<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import { folderPathOf } from '#lib/browse.ts';
	import type { Item } from '#lib/types.ts';

	/**
	 * An item's card, as in the grid. A link when `href` is given; otherwise a plain box (on a
	 * space's canvas, where clicks and drags arrange cards). `children` go in the top line.
	 */
	let {
		item,
		href,
		folder = '',
		children,
		class: cls = '',
		...rest
	}: HTMLAttributes<HTMLElement> & {
		item: Item;
		href?: string;
		folder?: string;
		children?: Snippet;
		class?: string;
	} = $props();
</script>

<svelte:element this={href ? 'a' : 'div'} {href} class={['card', 'item', cls]} {...rest}>
	<!-- The name comes first, so it stays readable when cards overlap on a space. -->
	<strong class="title">{item.kind === 'folder' ? `📁 ${item.title}` : item.title}</strong>
	{#if item.kind === 'folder'}
		{#if item.folder}<p class="snippet muted">{folderPathOf(item)}</p>{/if}
	{:else if item.kind === 'image' && item.file_path}
		<img src="/files/{item.id}?thumb" alt={item.title} loading="lazy" draggable="false" />
	{:else if item.kind === 'code' || item.kind === 'latex'}
		<pre class="snippet mono">{item.content.slice(0, 240)}</pre>
	{:else}
		<p class="snippet">{item.content.slice(0, 200)}</p>
	{/if}
	<div class="meta">
		<span class="kind">{item.kind}</span>
		{#if folder}<span class="muted folder">{folder}/</span>{/if}
		{@render children?.()}
	</div>
</svelte:element>

<style>
	.item { display: flex; flex-direction: column; gap: 0.5rem; text-decoration: none; color: var(--text); min-width: 0; }
	a.item:hover { border-color: var(--accent); }
	.title { overflow-wrap: anywhere; }
	img { width: 100%; height: 160px; object-fit: cover; border-radius: 6px; }
	.snippet { margin: 0; color: var(--muted); font-size: 0.85rem; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 6; line-clamp: 6; -webkit-box-orient: vertical; }
	.mono { font-family: ui-monospace, monospace; white-space: pre-wrap; font-size: 0.78rem; }
	.meta { display: flex; gap: 0.5rem; align-items: baseline; min-width: 0; margin-top: auto; }
	.folder { font-size: 0.8rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
