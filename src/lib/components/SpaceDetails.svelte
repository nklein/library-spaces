<script lang="ts">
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
	let tagInput = $state('');
	let duplicating = $state(false);
	let nameField: HTMLInputElement;

	const offered = $derived(
		suggestions.filter((s) => !tags.some((t) => t.toLowerCase() === s.toLowerCase()))
	);

	$effect(() => {
		nameField.focus();
		nameField.select();
	});

	function commitName() {
		const n = draft.trim();
		if (n && n !== name) onrename(n);
		else draft = name;
	}

	function addTags(text: string) {
		const add = text
			.split(',')
			.map((t) => t.trim().replace(/^#+/, '').trim())
			.filter(Boolean);
		const next = [...tags];
		for (const t of add) if (!next.some((x) => x.toLowerCase() === t.toLowerCase())) next.push(t);
		if (next.length !== tags.length) ontags(next);
		tagInput = '';
	}

	function onTagKey(e: KeyboardEvent) {
		if (e.key === 'Enter' || e.key === ',') {
			e.preventDefault();
			addTags(tagInput);
		} else if (e.key === 'Backspace' && !tagInput && tags.length) {
			ontags(tags.slice(0, -1));
		}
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
		<div class="tags">
			{#each tags as tag (tag)}
				<span class="tag">
					{tag}
					<button
						class="remove"
						aria-label="Remove tag {tag}"
						onclick={() => ontags(tags.filter((t) => t !== tag))}>×</button
					>
				</span>
			{/each}
			<input
				id="space-tag-input"
				class="tag-input"
				bind:value={tagInput}
				onkeydown={onTagKey}
				onblur={() => tagInput.trim() && addTags(tagInput)}
				placeholder={tags.length ? 'Add a tag' : 'Add tags, e.g. research'}
				list="space-tag-suggestions"
				maxlength="50"
			/>
			<datalist id="space-tag-suggestions">
				{#each offered as s (s)}<option value={s}></option>{/each}
			</datalist>
		</div>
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
	.tags {
		display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; padding: 0.35rem;
		border: 1px solid var(--border); border-radius: 6px; background: var(--bg);
	}
	.tag {
		display: inline-flex; align-items: center; gap: 0.2rem; padding: 0.1rem 0.25rem 0.1rem 0.55rem;
		border-radius: 999px; background: color-mix(in srgb, var(--accent) 14%, transparent); font-size: 0.85rem;
	}
	.remove { padding: 0 0.3rem; border: 0; background: none; color: var(--muted); line-height: 1.2; }
	.remove:hover { color: var(--text); }
	.tag-input { flex: 1 1 7rem; width: auto; min-width: 7rem; padding: 0.15rem 0.3rem; border: 0; background: transparent; }
	.tag-input:focus { outline: none; }
	/* Half the buttons' corner radius, so it lines up with their rounded edges by eye. */
	.summary { text-align: right; margin-bottom: -0.4rem; padding-right: 3px; }
	.foot { display: flex; align-items: center; gap: 0.75rem; justify-content: space-between; }
	.small { font-size: 0.85rem; }
</style>
