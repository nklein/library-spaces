/** Item types, in the order By type lists them. A 'space' item is a .space file: a space's name, tags and description. */
// 'file': a file the library can't read (a video, an archive): shown, and put on spaces, but not indexed.
export const KINDS = ['space', 'link', 'text', 'markdown', 'pdf', 'latex', 'code', 'image', 'file'] as const;
/**
 * 'folder' isn't among KINDS (the type filters): a folder item stands for a folder of the library,
 * so it can exist while empty and go on spaces as a card. See folderPathOf in browse.ts.
 */
export type ItemKind = (typeof KINDS)[number] | 'folder';

/** Which of the library's two folders a file is in (see paths.ts). */
export type Tree = 'managed' | 'unmanaged';

export interface Item {
	id: number;
	kind: ItemKind;
	title: string;
	source: string | null;
	mime: string | null;
	/** Its file's path, relative to its tree; null for folder items (and old links with no file). */
	file_path: string | null;
	/** The tree its file is in. */
	tree: Tree | null;
	content: string;
	/** Its tags: added on the item page, or from a Markdown file's front matter. */
	tags: string[];
	created_at: string;
	/** SHA-256 (hex) of the bytes that were indexed; the file may have changed since. */
	sha256: string | null;
	indexed_at: string | null;
	/** The first ~400 characters of the indexed text. */
	preview: string | null;
	/**
	 * For an item with no file (a folder item), the folder it appears in; '' is the top level.
	 * Items with files appear where their files are.
	 */
	folder: string | null;
	/**
	 * Set when removed from the library: it's out of the index and hidden, but kept (with its
	 * places on spaces and its folder) so it can be restored from the Controls page.
	 */
	removed_at: string | null;
	/**
	 * Set on a link whose page couldn't be fetched (say it needs a password): why not, e.g. "401
	 * Unauthorized". It has a card but no text in the index.
	 */
	unindexed?: string | null;
	/**
	 * Set when indexing the item's file failed: why. A new file gets an item anyway, with no text
	 * in the index; a changed one keeps its earlier text. The Re-index button tries again.
	 */
	index_error?: string | null;
	/**
	 * 1 if the failure was the model server's (unreachable, key refused, out of credit), so
	 * trying again later could work: these are counted on the Controls page, with Retry all.
	 */
	index_retry?: number | null;
	/** The file's size and modification time (ms) when last indexed or checked. */
	file_size?: number | null;
	file_mtime?: number | null;
	/**
	 * An image shown on the item's card instead of its excerpt: the front matter `cover` of a
	 * Markdown or .link file, a URL, a path relative to the file's folder, or one from the top of
	 * its tree starting with "/" (served from /item/<id>/<cover>, with `?root` for the last).
	 */
	cover?: string | null;
	/** For a space's item (a .space file): the space it opens, and that space's slug (its address). */
	space_id?: number | null;
	space_slug?: string | null;
}

/** Whether a file-backed item's file still matches what was indexed. */
export type FileStatus = 'current' | 'changed' | 'missing';

export interface SearchHit {
	item_id: number;
	kind: ItemKind;
	title: string;
	text: string;
	/** Cosine distance from the question (0 = same meaning). */
	distance: number;
	/** 'exact': lines containing a term from the question; 'meaning': a chunk close in meaning. */
	match: 'exact' | 'meaning';
	/** For exact matches: the file and the line numbers shown (1-based, inclusive). */
	path?: string;
	lines?: { start: number; end: number };
	/** For PDFs: the pages the excerpt comes from (1-based, inclusive), instead of lines. */
	pages?: { start: number; end: number };
	/** Set when the excerpt may not match what was indexed (the file changed or is missing). */
	note?: string;
}

/** Events streamed as newline-delimited JSON by POST /search/ask. */
export type AskEvent =
	| { type: 'sources'; sources: SearchHit[] }
	| { type: 'token'; text: string }
	| {
			type: 'done';
			/** Prompt tokens the model actually processed (Ollama skips a cached prefix). */
			promptTokens?: number;
			answerTokens?: number;
			/** Time spent reading the prompt, then generating, in seconds. */
			readSeconds?: number;
			writeSeconds?: number;
	  }
	| { type: 'error'; message: string };

/** Arrow looks: line style, and arrowheads at neither end, the end, or both ends. */
export const ARROW_STYLES = ['line', 'dashed', 'arrow', 'dashed-arrow', 'double', 'dashed-double'] as const;
export type ArrowStyle = (typeof ARROW_STYLES)[number];

/**
 * An infinite canvas of cards. The view is saved as the world point at the center of the canvas
 * plus the scale, so it comes back centered on a different-sized window.
 */
export interface Space {
	id: number;
	/** Its item: the .space file that names, tags and describes it. */
	item_id: number;
	/** Its id in its file's front matter (`space: <slug>`), which follows the file when it's moved. */
	slug: string;
	/** The item's title. */
	name: string;
	/** All its tags: those from its file's front matter and those added in the app. */
	tags: string[];
	/** The tags from its file's front matter: they can only be changed in the file. */
	fileTags: string[];
	/** Whether its file is in data/managed, so the app can rename it there (never in data/unmanaged). */
	editable: boolean;
	/** Its description (the file's body) as HTML, when the page shows it. */
	description?: string;
	scale: number;
	center_x: number;
	center_y: number;
}

/** An item's card on a space: the world position of its top-left corner, and its stacking order. */
export interface SpaceCard {
	item_id: number;
	x: number;
	y: number;
	/** Higher is drawn on top. */
	z: number;
}

export interface SpaceArrow {
	id: number;
	from_item: number;
	to_item: number;
	style: ArrowStyle;
	/** The bend: the curve's control point, relative to the midpoint of the two cards. Null = straight. */
	bend_x: number | null;
	bend_y: number | null;
}

/** Everything needed to show a space. */
export interface SpaceData {
	space: Space;
	cards: SpaceCard[];
	arrows: SpaceArrow[];
}

/** Changes the canvas sends to POST /spaces/:id. */
export type SpaceOp =
	| { op: 'view'; scale: number; center_x: number; center_y: number }
	/**
	 * `panel`: put on with the 📁 panel; the record of this opening of it so far (null for its first
	 * change). Returns the record with these added.
	 */
	| { op: 'place'; cards: SpaceCard[]; panel?: string | null }
	/**
	 * Cards dragged to new places: saved like `place`, and returns the undo record. `after` is the
	 * tab's record of its last move, if moving the same cards again may combine with it.
	 */
	| { op: 'move'; cards: SpaceCard[]; after?: string }
	/** `panel`: as for `place`. */
	| { op: 'remove'; item_ids: number[]; panel?: string | null }
	| { op: 'arrow'; from_item: number; to_item: number; style: ArrowStyle }
	| { op: 'bend'; id: number; bend_x: number | null; bend_y: number | null }
	| { op: 'delete'; item_ids: number[]; arrow_ids: number[] }
	| { op: 'rename'; name: string }
	/** `after`: the tab's last undo record, so a run of tag changes is undone together. */
	| { op: 'tags'; tags: string[]; after?: string }
	/**
	 * A new space (its file in data/managed/spaces), opening at `view`, with these cards, the arrows
	 * between them, and these tags (the selection on the space it's made from). Returns its id.
	 */
	| {
			op: 'newSpace';
			name: string;
			view: { scale: number; center_x: number; center_y: number };
			cards: SpaceCard[];
			arrows: PastedArrow[];
			tags: string[];
	  }
	/** This space was opened (with the dial, which doesn't reload the page): remember it. */
	| { op: 'visited' }
	/**
	 * Cards and arrows pasted from another space (or this one), and tags the space gets if it
	 * hasn't got them. Cards already on the space stay where they are. Returns the new arrows' ids
	 * (null for those not added) and the undo record.
	 */
	| { op: 'paste'; cards: SpaceCard[]; arrows: PastedArrow[]; tags?: string[] };

/** An arrow as copied: between two copied cards, kept with its style and bend. */
export type PastedArrow = Omit<SpaceArrow, 'id'>;
