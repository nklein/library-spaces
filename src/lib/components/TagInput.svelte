<script lang="ts">
	/**
	 * Tags as pills, with a field to add more: Enter or a comma adds what's typed, picking one of
	 * the suggestions adds it at once, Backspace in the empty field takes the last one off. Changes are reported through `ontags` as they happen.
	 * With `whole`, what's typed is one name as it is (commas and leading # kept), for names such as
	 * spaces'.
	 */
	let {
		id,
		tags,
		fixed = [],
		fixedTitle,
		suggestions,
		ontags,
		href,
		placeholder = 'Add tags, e.g. research',
		placeholderMore = 'Add a tag',
		maxlength = 50,
		whole = false
	}: {
		/** The field's id, for a label's `for`. */
		id: string;
		tags: string[];
		/** Tags shown first that can't be taken off here (e.g. from a file's front matter). */
		fixed?: string[];
		/** What a fixed tag's tooltip says about it. */
		fixedTitle?: string;
		/** Tags used elsewhere, offered while typing. */
		suggestions: string[];
		ontags: (tags: string[]) => void;
		/** Makes each tag a link. */
		href?: (tag: string) => string;
		placeholder?: string;
		/** The field's placeholder once there are some. */
		placeholderMore?: string;
		maxlength?: number;
		/** Take what's typed as one name: no splitting at commas, no stripping of a leading #. */
		whole?: boolean;
	} = $props();

	let input = $state('');
	const has = (t: string) => [...fixed, ...tags].some((x) => x.toLowerCase() === t.toLowerCase());
	const offered = $derived(suggestions.filter((s) => !has(s)));

	function add(text: string) {
		const next = [...tags];
		for (const t of whole ? [text.trim()] : text.split(',').map((t) => t.trim().replace(/^#+/, '').trim()))
			if (t && !has(t) && !next.some((x) => x.toLowerCase() === t.toLowerCase())) next.push(t);
		if (next.length !== tags.length) ontags(next);
		input = '';
	}

	/**
	 * Picking a suggestion from the list puts it in the field without a key being typed (an input
	 * event that isn't typing: "insertReplacementText", or no InputEvent at all in Firefox). That's
	 * already a choice, so it's added. Typing a suggestion out in full isn't: it waits for Enter.
	 */
	function oninput(e: Event) {
		const value = (e.currentTarget as HTMLInputElement).value;
		const picked = !(e instanceof InputEvent) || e.inputType === 'insertReplacementText';
		if (picked && offered.includes(value)) add(value);
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === 'Enter' || (e.key === ',' && !whole)) {
			e.preventDefault();
			add(input);
		} else if (e.key === 'Backspace' && !input && tags.length) {
			ontags(tags.slice(0, -1));
		}
	}
</script>

{#snippet label(tag: string)}
	{#if href}<a href={href(tag)}>{tag}</a>{:else}{tag}{/if}
{/snippet}

<div class="tags">
	{#each fixed as tag (tag)}
		<span class="tag fixed" title={fixedTitle}>{@render label(tag)}</span>
	{/each}
	{#each tags as tag (tag)}
		<span class="tag">
			{@render label(tag)}
			<button class="remove" type="button" aria-label="Remove tag {tag}" onclick={() => ontags(tags.filter((t) => t !== tag))}
				>×</button
			>
		</span>
	{/each}
	<input
		{id}
		class="tag-input"
		bind:value={input}
		{oninput}
		{onkeydown}
		onblur={() => input.trim() && add(input)}
		placeholder={tags.length || fixed.length ? placeholderMore : placeholder}
		list="{id}-suggestions"
		{maxlength}
		autocomplete="off"
	/>
	<datalist id="{id}-suggestions">
		{#each offered as s (s)}<option value={s}></option>{/each}
	</datalist>
</div>

<style>
	.tags {
		display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; padding: 0.35rem;
		border: 1px solid var(--border); border-radius: 6px; background: var(--bg);
	}
	.tag {
		display: inline-flex; align-items: center; gap: 0.2rem; padding: 0.1rem 0.25rem 0.1rem 0.55rem;
		border-radius: 999px; background: color-mix(in srgb, var(--accent) 14%, transparent); font-size: 0.85rem;
	}
	.tag a { color: inherit; text-decoration: none; }
	.tag a:hover { text-decoration: underline; }
	/* From the file: outlined rather than filled, and no × to take it off. */
	.tag.fixed { padding-right: 0.55rem; background: none; border: 1px dashed color-mix(in srgb, var(--accent) 45%, transparent); }
	.remove { padding: 0 0.3rem; border: 0; background: none; color: var(--muted); line-height: 1.2; }
	.remove:hover { color: var(--text); }
	.tag-input { flex: 1 1 7rem; width: auto; min-width: 7rem; padding: 0.15rem 0.3rem; border: 0; background: transparent; }
	.tag-input:focus { outline: none; }
</style>
