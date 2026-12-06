<script lang="ts">
	import { goto } from '$app/navigation';
	import TagInput from './TagInput.svelte';

	/**
	 * A space's details: rename it, tag it, read its description, duplicate it, or switch to another
	 * space. Changes are reported through the callbacks as they happen (there is no Save button).
	 */
	let {
		name,
		tags,
		fixed = [],
		editable = true,
		description = '',
		itemHref,
		suggestions,
		summary,
		onrename,
		ontags,
		onduplicate,
		onswitch,
		onclose
	}: {
		name: string;
		/** The tags added in the app. */
		tags: string[];
		/** Tags from the space's file's front matter: shown, but only changed in the file. */
		fixed?: string[];
		/** Whether the space's file can be written (it's in data/managed): renaming writes its title. */
		editable?: boolean;
		/** The file's description, as HTML. */
		description?: string;
		/** The space's item page: its file, editor, tags and "Remove from library". */
		itemHref: string;
		/** Tags used on other spaces, offered while typing. */
		suggestions: string[];
		/** E.g. "12 cards · 3 arrows". */
		summary: string;
		onrename: (name: string) => void;
		ontags: (tags: string[]) => void;
		onduplicate: () => Promise<void>;
		/** Open the table of all spaces. */
		onswitch: () => void;
		onclose: () => void;
	} = $props();

	// Editable copy of the name; follows the saved name when it changes.
	let draft = $derived(name);
	let duplicating = $state(false);
	let nameField: HTMLInputElement;

	$effect(() => {
		nameField.focus();
		nameField.select();
	});

	function commitName() {
		const n = draft.trim();
		if (n && n !== name) onrename(n);
		else draft = name;
	}

	async function duplicate() {
		duplicating = true;
		try {
			await onduplicate();
		} finally {
			duplicating = false;
		}
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') {
			e.stopPropagation();
			if (e.target === nameField) draft = name;
			onclose();
		}
	}
</script>

<div class="details card" role="dialog" aria-label="Space details" tabindex="-1" {onkeydown}>
	<label class="field">
		<span class="label">Name</span>
		<input
			bind:this={nameField}
			bind:value={draft}
			onblur={commitName}
			onkeydown={(e) => e.key === 'Enter' && (e.preventDefault(), commitName(), nameField.blur())}
			maxlength="200"
			readonly={!editable}
			title={editable ? undefined : 'Its file is in data/unmanaged, which the library never writes to'}
		/>
	</label>

	<div class="field">
		<label class="label" for="space-tag-input">Tags</label>
		<TagInput id="space-tag-input" {tags} {fixed} fixedTitle="From the space’s file: change it there" {suggestions} {ontags} />
	</div>

	{#if description}
		<!-- From the space's own file: trusted, like a note's Markdown. -->
		<div class="description small">{@html description}</div>
	{/if}

	<div class="summary muted small">{summary}</div>
	<div class="foot">
		<button class="secondary" onclick={() => goto(itemHref)} title="Its item page: edit its file (the description), tags, remove it from the library">
			{editable ? 'Edit description…' : 'Its file…'}
		</button>
		<button class="secondary" onclick={duplicate} disabled={duplicating}>
			{duplicating ? 'Duplicating…' : 'Duplicate space'}
		</button>
		<button class="secondary" onclick={onswitch}>Switch spaces</button>
	</div>
</div>

<style>
	.details { width: 22rem; max-width: calc(100vw - 1.5rem); display: flex; flex-direction: column; gap: 0.9rem; box-shadow: 0 6px 20px rgb(0 0 0 / 0.14); cursor: default; user-select: text; }
	.field { display: flex; flex-direction: column; gap: 0.3rem; }
	.label { font-size: 0.8rem; color: var(--muted); }
	/* Half the buttons' corner radius, so it lines up with their rounded edges by eye. */
	.summary { text-align: right; margin-bottom: -0.4rem; padding-right: 3px; }
	.foot { display: flex; align-items: center; gap: 0.5rem; justify-content: space-between; flex-wrap: wrap; }
	/* A long description scrolls inside the dialog. */
	.description { max-height: 14rem; overflow-y: auto; line-height: 1.45; }
	.description :global(:first-child) { margin-top: 0; }
	.description :global(:last-child) { margin-bottom: 0; }
	.small { font-size: 0.85rem; }
</style>
