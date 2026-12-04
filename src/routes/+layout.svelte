<script lang="ts">
	import favicon from '#lib/assets/favicon.svg';
	import 'katex/dist/katex.min.css';
	import '../app.css';
	import { page } from '$app/state';
	import type { LayoutProps } from './$types';

	let { children }: LayoutProps = $props();

	const nav = [
		{ href: '/', label: 'Library' },
		{ href: '/search', label: 'Search & ask' },
		{ href: '/add', label: 'Add' },
		{ href: '/controls', label: 'Controls' }
	];
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
	<title>Library-Spaces</title>
</svelte:head>

<header>
	<a class="brand" href="/">Library-Spaces</a>
	<nav>
		{#each nav as n (n.href)}
			<a href={n.href} aria-current={page.url.pathname === n.href ? 'page' : undefined}>{n.label}</a>
		{/each}
	</nav>
</header>

<!-- Spaces fill the window below the header; everything else is a centered column. -->
<main class:full={page.data.fullBleed}>
	{@render children()}
</main>
