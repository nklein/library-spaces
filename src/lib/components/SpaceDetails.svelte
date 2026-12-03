<script lang="ts">
	import TagInput from './TagInput.svelte';

	/**
	 * A space's details: rename it, tag it, duplicate it, or switch to another space. Changes are reported through the callbacks
	 * as they happen (there is no Save button).
	 */
	let {
		name,
		tags,
		suggestions,
		summary,
		onrename,
		ontags,
		onduplicate,
		onswitch,
		onclose
	}: {
		name: string;
		tags: string[];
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
		/>
	</label>

	<div class="field">
		<label class="label" for="space-tag-input">Tags</label>
		<TagInput id="space-tag-input" {tags} {suggestions} {ontags} />
	</div>

	<div class="summary muted small">{summary}</div>
	<div class="foot">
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
	.foot { display: flex; align-items: center; gap: 0.75rem; justify-content: space-between; }
	.small { font-size: 0.85rem; }
</style>
