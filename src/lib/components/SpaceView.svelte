<script lang="ts">
	import { CARD_WIDTH, DEFAULT_HEIGHT, freeSpot as findFreeSpot } from '#lib/spots.ts';
	import { goto } from '$app/navigation';
	import { SvelteSet } from 'svelte/reactivity';
	import {
		ARROW_LABELS,
		arrowGeometry,
		bendFor,
		headAtEnd,
		headAtStart,
		isDashed,
		type Point
	} from '#lib/arrows.ts';
	import {
		ARROW_STYLES,
		type ArrowStyle,
		type Item,
		type PastedArrow,
		type SpaceArrow,
		type SpaceCard,
		type SpaceData,
		type SpaceOp
	} from '#lib/types.ts';
	import { folderPathOf } from '#lib/browse.ts';
	import { arriveAt, keepUndo, keptUndo, textUndo, undoAt, type SpaceNow } from '#lib/undo.ts';
	import { browser } from '$app/env';
	import { setPlace, tab, viewHref } from '#lib/place.svelte.ts';
	import ItemCard from './ItemCard.svelte';
	import LibraryViews from './LibraryViews.svelte';
	import SpaceDetails from './SpaceDetails.svelte';
	import SpacePicker from './SpacePicker.svelte';

	/**
	 * Spaces: infinite canvases of cards, one shown at a time, with a dial on the right edge to move
	 * between them. World coordinates are canvas pixels at scale 1; a space's view is the world
	 * point shown at the canvas center plus the scale, so a smaller window still opens centered on
	 * the same spot. Mount it inside {#key} on the requested space so a reload starts fresh.
	 */
	let {
		spaces,
		startId,
		items,
		dirs = [],
		tagSuggestions = []
	}: {
		spaces: SpaceData[];
		/** The space to show first. */
		startId: number;
		items: Item[];
		/** Folders on disk, for the 📁 panel (empty ones too). */
		dirs?: string[];
		/** Tags used on other spaces. */
		tagSuggestions?: string[];
	} = $props();

	type Tool = 'folder' | 'grab' | 'select' | 'arrow';
	const MIN_SCALE = 0.05;
	const MAX_SCALE = 4;
	/** World distance between the backdrop's dots. Shift while dragging snaps to half of it. */
	const GRID_SPACING = 24;
	const SNAP = GRID_SPACING / 2;

	type View = { scale: number; cx: number; cy: number };
	type Positions = Record<number, { x: number; y: number; z: number }>;
	/** Everything about one space that can change while it's open. */
	interface SpaceState {
		id: number;
		/** Its address: `?space=<slug>`. */
		slug: string;
		view: View;
		positions: Positions;
		arrows: SpaceArrow[];
		/** Name and tags, as edited in the details dialog, and what else it shows. */
		info: SpaceInfo;
	}

	/**
	 * What the details dialog shows of a space: its name, all its tags (fileTags are those from its
	 * file's front matter, which can't be removed here), its item (the .space file), whether that
	 * file can be written (it's in data/managed), and its description as HTML.
	 */
	interface SpaceInfo {
		name: string;
		tags: string[];
		fileTags: string[];
		itemId: number;
		editable: boolean;
		description: string;
	}

	// Starting state, read once (this component is remounted when the page reloads).
	function initial() {
		const store: Record<number, SpaceState> = {};
		for (const { space, cards, arrows } of spaces) {
			store[space.id] = {
				id: space.id,
				slug: space.slug,
				view: { scale: space.scale, cx: space.center_x, cy: space.center_y },
				positions: Object.fromEntries(cards.map((c) => [c.item_id, { x: c.x, y: c.y, z: c.z }])),
				arrows: arrows.map((a) => ({ ...a })),
				info: {
					name: space.name,
					tags: [...space.tags],
					fileTags: [...space.fileTags],
					itemId: space.item_id,
					editable: space.editable,
					description: space.description ?? ''
				}
			};
		}
		return { store, current: startId };
	}
	const start = initial();
	/** All spaces' state. The open space's is also in the variables below, which the tools use. */
	const store = $state(start.store);
	/** The open space. */
	let current = $state(start.current);

	let tool = $state<Tool>('grab');
	let info = $state(store[start.current].info);
	let detailsOpen = $state(false);
	/** The table of all spaces, opened from the details dialog. */
	let pickerOpen = $state(false);
	let view = $state(store[start.current].view);
	let positions = $state<Positions>(store[start.current].positions);
	let heights = $state<Record<number, number>>({});
	/** Selected cards (item ids). */
	const selected = new SvelteSet<number>();
	let arrows = $state<SpaceArrow[]>(store[start.current].arrows);
	/** Selected arrows (arrow ids). */
	const selectedArrows = new SvelteSet<number>();
	/** Selected tags, lowercased. With selected cards, they limit the dial to spaces having them all. */
	const selectedTags = new SvelteSet<string>();
	/** Style for new arrows, chosen from the arrow tool's menu. */
	let arrowStyle = $state<ArrowStyle>('arrow');
	let arrowMenu = $state(false);
	/** Arrow tool: the card clicked first, waiting for the card the arrow goes to. */
	let pending = $state<number | null>(null);
	/** Arrow tool: the pointer, in world coordinates, for the line to the pointer while pending. */
	let hover = $state<Point | null>(null);
	let width = $state(0);
	let height = $state(0);
	let canvas: HTMLDivElement;

	/** Folder items made here (putting a folder on the space) until the page's data has them. */
	let madeFolders = $state<Item[]>([]);
	const allItems = $derived([...items, ...madeFolders.filter((f) => !items.some((i) => i.id === f.id))]);
	const itemById = $derived(new Map(allItems.map((i) => [i.id, i])));
	const placed = $derived(
		Object.keys(positions)
			.map(Number)
			.filter((id) => itemById.has(id))
	);
	const inSpace = $derived(new Set(placed));
	/** Cards in drawing order: bottom first. */
	const stacked = $derived([...placed].sort((a, b) => positions[a].z - positions[b].z || a - b));
	const topZ = () => Math.max(0, ...placed.map((id) => positions[id].z));

	/** Put cards on top of all others, keeping their order among themselves. */
	function raise(ids: number[]) {
		const inOrder = stacked.filter((id) => ids.includes(id));
		const others = placed.filter((id) => !ids.includes(id));
		const highestOther = Math.max(-Infinity, ...others.map((id) => positions[id].z));
		// Already strictly above every other card, in increasing order? (Ties don't count: cards
		// placed before stacking was saved all have z = 0.)
		const onTop = inOrder.every(
			(id, i) => positions[id].z > highestOther && (i === 0 || positions[id].z > positions[inOrder[i - 1]].z)
		);
		if (onTop) return;
		let z = topZ();
		for (const id of inOrder) positions[id].z = ++z;
	}

	// --- World <-> canvas (screen) coordinates -----------------------------------------------------

	/**
	 * The hyperbolic view fits the whole plane in a disc of radius alpha (half the canvas's shorter
	 * side) around the view's center. A world point at distance r from the center is drawn at
	 * alpha·tanh(r/b) in the same direction, with b = alpha/scale, so the middle is drawn at the
	 * view's scale as in the flat view and zooming changes how soon things crowd toward the rim.
	 * Cards keep their shape: each is drawn at one scale, taken at its center, and never smaller
	 * than MIN_SIDE, so far-off cards still show which way to pan.
	 */
	let hyperbolic = $state(false);
	const MIN_SIDE = 8;
	/**
	 * In the hyperbolic view, cards drawn narrower than this are plain markers: too small to read,
	 * and many more of them than of readable cards. (Width, as all cards have the same one.)
	 */
	const MARKER_BELOW = 24;
	/** How near the rim the pointer reaches into the plane; at the rim itself, atanh is infinite. */
	const RIM = 0.999999;
	const alpha = () => Math.min(width, height) / 2;

	// The choice is the browser's, not the space's: read it once on load.
	$effect(() => {
		hyperbolic = localStorage.getItem('spaces.hyperbolic') === '1';
	});
	function toggleHyperbolic() {
		hyperbolic = !hyperbolic;
		localStorage.setItem('spaces.hyperbolic', hyperbolic ? '1' : '0');
	}

	/** The canvas point where world point (x, y) is drawn under view `v`. */
	function toScreenIn(v: View, x: number, y: number): Point {
		const dx = x - v.cx;
		const dy = y - v.cy;
		let f = v.scale;
		if (hyperbolic) {
			const a = alpha();
			const r = Math.hypot(dx, dy);
			if (r && a) f = (a * Math.tanh((r * v.scale) / a)) / r;
		}
		return { x: width / 2 + dx * f, y: height / 2 + dy * f };
	}
	/** The world point drawn at canvas point (sx, sy) under view `v`. */
	function toWorldIn(v: View, sx: number, sy: number): Point {
		const dx = sx - width / 2;
		const dy = sy - height / 2;
		let f = 1 / v.scale;
		if (hyperbolic) {
			const a = alpha();
			const R = Math.hypot(dx, dy);
			if (R && a) f = ((a / v.scale) * Math.atanh(Math.min(R / a, RIM))) / R;
		}
		return { x: v.cx + dx * f, y: v.cy + dy * f };
	}
	const toWorld = (sx: number, sy: number) => toWorldIn(view, sx, sy);
	/** Is canvas point `p` inside the hyperbolic disc (always, in the flat view)? */
	const inDisc = (p: Point) => !hyperbolic || Math.hypot(p.x - width / 2, p.y - height / 2) < alpha() * RIM;
	const toScreen = (p: Point) => toScreenIn(view, p.x, p.y);

	/**
	 * The scale of a card `h` tall centered at world point (x, y). In the hyperbolic view the plane
	 * is squeezed more along the radius (sech²) than around it (tanh(t)/t); a card takes the
	 * geometric mean, so its area shrinks as the plane's does.
	 */
	function cardScale(v: View, x: number, y: number, h: number): number {
		if (!hyperbolic) return v.scale;
		const a = alpha();
		const t = a ? (Math.hypot(x - v.cx, y - v.cy) * v.scale) / a : 0;
		const k = t ? v.scale * Math.sqrt(Math.tanh(t) / t) / Math.cosh(t) : v.scale;
		return Math.max(k, MIN_SIDE / Math.min(CARD_WIDTH, h));
	}

	/** Where a card at `p` (its top-left corner, `h` tall) is drawn: its corner and scale. */
	function placeIn(v: View, p: Point, h: number): { x: number; y: number; k: number } {
		if (!hyperbolic) return { ...toScreenIn(v, p.x, p.y), k: v.scale };
		const cx = p.x + CARD_WIDTH / 2;
		const cy = p.y + h / 2;
		const c = toScreenIn(v, cx, cy);
		const k = cardScale(v, cx, cy, h);
		return { x: c.x - (k * CARD_WIDTH) / 2, y: c.y - (k * h) / 2, k };
	}

	const originX = $derived(width / 2 - view.cx * view.scale);
	const originY = $derived(height / 2 - view.cy * view.scale);

	function local(e: { clientX: number; clientY: number }) {
		const r = canvas.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	}

	const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

	/** The view at `scale` that draws world point `anchor` at canvas point (sx, sy). */
	function viewWith(scale: number, anchor: Point, sx: number, sy: number): View {
		const off = toWorldIn({ scale, cx: 0, cy: 0 }, sx, sy);
		return { scale, cx: anchor.x - off.x, cy: anchor.y - off.y };
	}

	/** Zoom to `scale`, keeping the world point under canvas point (sx, sy) where it is. */
	function zoomAt(scale: number, sx: number, sy: number, from = view) {
		view = viewWith(clampScale(scale), toWorldIn(from, sx, sy), sx, sy);
	}

	// --- Saving -------------------------------------------------------------------------------

	let saveError = $state('');
	// Saves on their way: catching up with the server waits for them (see refreshSpace).
	const inflight = new Set<Promise<unknown>>();
	function send(op: SpaceOp, spaceId = current): Promise<{ id?: number; arrow_ids?: (number | null)[]; undo?: string }> {
		const p = post(op, spaceId);
		inflight.add(p);
		void p.finally(() => inflight.delete(p));
		return p;
	}
	async function post(op: SpaceOp, spaceId: number): Promise<{ id?: number; arrow_ids?: (number | null)[]; undo?: string }> {
		try {
			const res = await fetch(`/spaces/${spaceId}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(op)
			});
			if (!res.ok) throw new Error((await res.text()) || res.statusText);
			saveError = '';
			return await res.json();
		} catch (e) {
			saveError = `Couldn't save: ${e instanceof Error ? e.message : e}`;
			return {};
		}
	}

	// Pans and zooms are saved a moment after they stop, for the space they happened on.
	let viewTimer: ReturnType<typeof setTimeout> | undefined;
	let unsavedView: { id: number; view: View } | null = null;
	function saveViewSoon() {
		unsavedView = { id: current, view: { ...view } };
		clearTimeout(viewTimer);
		viewTimer = setTimeout(saveView, 400);
	}
	function saveView(): Promise<unknown> {
		clearTimeout(viewTimer);
		viewTimer = undefined;
		if (!unsavedView) return Promise.resolve();
		const { id, view: v } = unsavedView;
		unsavedView = null;
		return send({ op: 'view', scale: v.scale, center_x: v.cx, center_y: v.cy }, id);
	}
	// Don't lose the last pan or zoom when leaving the page.
	$effect(() => () => {
		void saveView();
	});

	function savePositions(ids: number[]) {
		void send({ op: 'place', cards: ids.map((id) => ({ item_id: id, ...positions[id] })) });
	}

	// --- Undo ------------------------------------------------------------------------------------
	//
	// An undoable change comes back with its record, which the tab keeps (see #lib/undo.ts) and ⌘Z
	// sends back. They go one at a time: a change that may combine with the last one sends its
	// record, so it has to have arrived.

	let undoQueue: Promise<unknown> = Promise.resolve();
	function sendUndoable(make: (last: string | undefined) => SpaceOp, spaceId = current) {
		const where = `space:${spaceId}`;
		undoQueue = undoQueue.then(async () => {
			const { undo } = await send(make(keptUndo(where)), spaceId);
			keepUndo(where, undo);
		});
	}

	// True after a move until the canvas leaves the space: moving the same cards again then
	// combines with it, so ⌘Z puts them back where they were before both.
	let moveChain = false;
	function saveMove(ids: number[]) {
		const cards = ids.map((id) => ({ item_id: id, ...positions[id] }));
		const combine = moveChain;
		moveChain = true;
		sendUndoable((last) => ({ op: 'move', cards, after: combine ? last : undefined }));
	}

	/** A space's cards and arrows as the server has them now (after an undo, or catching up). */
	function showSpace(now: { id: number; cards: SpaceCard[]; arrows: SpaceArrow[] }) {
		const st = store[now.id];
		if (!st) return;
		// The open space's positions are the same object as the store's, so change it in place.
		const kept = new Set(now.cards.map((c) => c.item_id));
		for (const id of Object.keys(st.positions).map(Number))
			if (!kept.has(id)) {
				delete st.positions[id];
				if (now.id === current) selected.delete(id);
			}
		for (const c of now.cards) st.positions[c.item_id] = { x: c.x, y: c.y, z: c.z };
		st.arrows = now.arrows;
		if (now.id === current) {
			arrows = st.arrows;
			const ids = new Set(arrows.map((a) => a.id));
			for (const id of selectedArrows) if (!ids.has(id)) selectedArrows.delete(id);
		}
	}

	// --- Catching up with other tabs ---------------------------------------------------------------
	//
	// The page brings every space along, so the dial can blend between them without waiting; but
	// that copy is as old as the page. A space is fetched again on arriving at it with the dial,
	// and when the tab comes back into view, to show changes made in other tabs since.

	/** A space as the server has it: its cards and arrows, name and tags. */
	function applySpace(now: SpaceNow, undone = false) {
		if (!store[now.id]) return;
		showSpace(now);
		// Catching up leaves the name and tags alone while they're being edited; an undo doesn't.
		if (undone || !(detailsOpen && now.id === current)) {
			store[now.id].info = { ...store[now.id].info, name: now.name, tags: now.tags, fileTags: now.fileTags };
			if (now.id === current) {
				info = store[now.id].info;
				// Tags taken off (undoing a paste, say) aren't selected any more.
				const tags = new Set(now.tags.map((t) => t.toLowerCase()));
				for (const t of selectedTags) if (!tags.has(t)) selectedTags.delete(t);
			}
		}
	}

	async function refreshSpace(id: number) {
		// Our own changes first, or the copy fetched could be from before them.
		await Promise.all([undoQueue, ...inflight]);
		let now: SpaceNow;
		try {
			const res = await fetch(`/spaces/${id}`);
			if (!res.ok) return;
			now = await res.json();
		} catch {
			return; // the copy we have will do
		}
		// Not in the middle of a change here (a drag, or a save started meanwhile): the next refresh catches up.
		if (drag || inflight.size) return;
		applySpace(now);
	}

	$effect(() => {
		const visible = () => {
			if (document.visibilityState === 'visible' && !nav) void refreshSpace(current);
		};
		document.addEventListener('visibilitychange', visible);
		return () => document.removeEventListener('visibilitychange', visible);
	});

	/** ⌘Z: undo the last change, if it was made on this space. */
	async function undoLast() {
		await undoQueue;
		const r = await undoAt(`space:${current}`);
		if (!r) return;
		moveChain = false;
		if (r.href) await goto(r.href); // an item brought back: its page
		else if (r.space) applySpace(r.space, true);
	}

	// --- Adding and removing cards ---------------------------------------------------------------

	const rectOf = (id: number) => ({
		x: positions[id].x,
		y: positions[id].y,
		w: CARD_WIDTH,
		h: heights[id] ?? DEFAULT_HEIGHT
	});

	/** Arrows whose cards are both on the space, with their curves. */
	const arrowShapes = $derived(
		arrows
			.filter((a) => inSpace.has(a.from_item) && inSpace.has(a.to_item))
			.map((arrow) => ({ arrow, g: arrowGeometry(arrow, rectOf(arrow.from_item), rectOf(arrow.to_item)) }))
	);
	const centerOf = (id: number): Point => {
		const r = rectOf(id);
		return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
	};

	/** Where a card is drawn on the canvas, in either view. */
	function screenRectOf(id: number) {
		const h = heights[id] ?? DEFAULT_HEIGHT;
		const q = placeIn(view, positions[id], h);
		return { ...q, w: CARD_WIDTH * q.k, h: h * q.k };
	}

	/** Hyperbolic view: every card's place on the canvas, and whether it's small enough to be a marker. */
	const hyper = $derived(
		hyperbolic
			? new Map(
					stacked.map((id) => {
						const r = screenRectOf(id);
						return [id, { ...r, marker: r.w < MARKER_BELOW }];
					})
				)
			: null
	);
	/**
	 * Hyperbolic view: arrows between the cards as drawn. Only the ends and the control point are
	 * mapped (the curve between them is left to SVG), which is close enough and cheap.
	 */
	const hyperArrows = $derived(
		hyper
			? arrowShapes.map(({ arrow, g }) => {
					const rf = hyper.get(arrow.from_item)!;
					const rt = hyper.get(arrow.to_item)!;
					const k = (rf.k + rt.k) / 2;
					const bend = bendFor(toScreen(g.control), rf, rt);
					return { arrow, k, g: arrowGeometry({ ...arrow, bend_x: bend.x, bend_y: bend.y }, rf, rt, 6 * k) };
				})
			: []
	);

	/** A free spot for a new card, as close to the middle of the view as possible. */
	const freeSpot = () => findFreeSpot(placed.map(rectOf), view.cx, view.cy, CARD_WIDTH, DEFAULT_HEIGHT);

	/** Take cards off the canvas here (the items stay in the library), and their arrows. */
	function dropCards(ids: number[]) {
		for (const id of ids) {
			delete positions[id];
			selected.delete(id);
		}
		// Their arrows go too (the database does the same).
		const gone = new Set(ids);
		arrows = arrows.filter((a) => !gone.has(a.from_item) && !gone.has(a.to_item));
	}

	/** The 📁 panel takes cards off this space: undone with the panel's other changes. */
	function removeCards(ids: number[]) {
		if (!ids.length) return;
		dropCards(ids);
		const sofar = panelSoFar();
		sendUndoable((last) => ({ op: 'remove', item_ids: ids, panel: sofar(last) }));
	}

	/** Delete or ⌘X: cards and arrows off this space, as one change ⌘Z puts back. */
	function deleteSelected(cardIds: number[], arrowIds: number[]) {
		if (!cardIds.length && !arrowIds.length) return;
		const gone = new Set(arrowIds);
		arrows = arrows.filter((a) => !gone.has(a.id));
		for (const id of arrowIds) selectedArrows.delete(id);
		dropCards(cardIds);
		// Arrows just drawn have no id yet (negative); they can't be deleted here before they have one.
		const arrow_ids = arrowIds.filter((id) => id > 0);
		sendUndoable(() => ({ op: 'delete', item_ids: cardIds, arrow_ids }));
	}

	let tempId = -1;
	async function addArrow(from: number, to: number) {
		const arrow: SpaceArrow = {
			id: tempId--, from_item: from, to_item: to, style: arrowStyle, bend_x: null, bend_y: null
		};
		arrows.push(arrow);
		const { id } = await send({ op: 'arrow', from_item: from, to_item: to, style: arrow.style });
		const a = arrows.find((x) => x.id === arrow.id);
		if (!a) return;
		if (id === undefined) arrows = arrows.filter((x) => x !== a); // not saved
		else a.id = id;
	}

	function setBend(arrow: SpaceArrow, bend: Point | null) {
		arrow.bend_x = bend?.x ?? null;
		arrow.bend_y = bend?.y ?? null;
	}
	function saveBend(arrow: SpaceArrow) {
		if (arrow.id < 0) return; // still being created
		void send({ op: 'bend', id: arrow.id, bend_x: arrow.bend_x, bend_y: arrow.bend_y });
	}

	// What the 📁 panel puts on and takes off from opening to closing is undone together, back to
	// the cards the space had when it opened: each change sends the record so far, but the first.
	let panelOpened = false;
	/** For a change made with the panel now: what to send as the record so far, given the kept one. */
	function panelSoFar(): (last: string | undefined) => string | null {
		const first = panelOpened;
		panelOpened = false;
		return (last) => (first ? null : (last ?? null));
	}
	function panelPlace(ids: number[]) {
		const cards = ids.map((id) => ({ item_id: id, ...positions[id] }));
		const sofar = panelSoFar();
		sendUndoable((last) => ({ op: 'place', cards, panel: sofar(last) }));
	}
	function toggleItem(item: Item, add: boolean) {
		if (add) {
			positions[item.id] = { ...freeSpot(), z: topZ() + 1 };
			panelPlace([item.id]);
		} else {
			removeCards([item.id]);
		}
	}

	/** Put items on the space (those not on it yet), each in the next free spot, saved together. */
	function addItems(list: Item[]) {
		const ids: number[] = [];
		for (const item of list) {
			if (item.id in positions) continue;
			positions[item.id] = { ...freeSpot(), z: topZ() + 1 };
			ids.push(item.id);
		}
		if (ids.length) panelPlace(ids);
	}

	/** Put a folder on the space as a card (its folder item is made if needed), or take it off. */
	async function toggleFolder(path: string, add: boolean) {
		let item = allItems.find((i) => i.kind === 'folder' && folderPathOf(i) === path);
		if (!item && add) {
			const res = await fetch('/folders', { method: 'POST', body: JSON.stringify({ path }) });
			if (!res.ok) return;
			item = (await res.json()) as Item;
			madeFolders.push(item);
		}
		if (item) toggleItem(item, add);
	}

	// --- Copy and paste ------------------------------------------------------------------------------
	//
	// ⌘C (or ⌘X) copies the selected cards, with their layout and the arrows between them, and the
	// selected tags; ⌘V on any space puts the cards near the middle of the view and adds the tags.
	// (⌘X takes off only the cards, as Delete does: tags come off in the details panel.) The copy event carries them in a type of our
	// own (plus their titles and links as text, for pasting elsewhere). Safari sends no paste event
	// outside text fields, so the copy is also kept in localStorage, used when ⌘V brings none.

	const CLIP_TYPE = 'application/x-library-spaces+json';
	const CLIP_KEY = 'library-spaces:clipboard';
	interface Clip {
		/** The space copied from. */
		space?: number;
		cards: { item_id: number; x: number; y: number; h: number }[];
		arrows: PastedArrow[];
		/** The selected tags, as the space has them. */
		tags?: string[];
	}

	/** The selected tags, as the space has them (the selection keeps them in lower case). */
	const selectedTagNames = () => info.tags.filter((t) => selectedTags.has(t.toLowerCase()));

	/** The selected cards and tags as a clip, or null with nothing selected. */
	function clipOfSelection(): Clip | null {
		const ids = stacked.filter((id) => selected.has(id)); // bottom first, to keep their order
		const tags = selectedTagNames();
		if (!ids.length && !tags.length) return null;
		const chosen = new Set(ids);
		return {
			space: current,
			cards: ids.map((id) => ({ item_id: id, x: positions[id].x, y: positions[id].y, h: heights[id] ?? DEFAULT_HEIGHT })),
			arrows: arrows
				.filter((a) => a.id > 0 && chosen.has(a.from_item) && chosen.has(a.to_item))
				.map(({ from_item, to_item, style, bend_x, bend_y }) => ({ from_item, to_item, style, bend_x, bend_y })),
			tags
		};
	}

	/** The clip as text: a line per card, with its link. */
	const clipText = (clip: Clip) =>
		[
			...clip.cards.map((c) => `${itemById.get(c.item_id)?.title ?? 'Item'} ${location.origin}/item/${c.item_id}/`),
			...(clip.tags?.length ? [`Tags: ${clip.tags.join(', ')}`] : [])
		].join('\n');

	/** Whether a key or clipboard event is for the canvas rather than a field, a dialog or the page's text. */
	function forCanvas(e: Event) {
		if ((e.target as Element).closest?.('input, textarea, select, [role=dialog], .dial') || nav) return false;
		if (tool === 'folder') return false;
		const sel = getSelection();
		return !sel || sel.isCollapsed;
	}

	/** Copied by ⌘C or ⌘X for the clipboard event that follows (⌘X has removed the cards by then). */
	let keyedClip: Clip | null = null;
	/** ⌘C, ⌘X: keep the copy for that event, and for the fallback. */
	function keepClip(): Clip | null {
		const clip = clipOfSelection();
		keyedClip = clip;
		setTimeout(() => (keyedClip = null));
		if (clip) {
			try {
				localStorage.setItem(CLIP_KEY, JSON.stringify(clip));
			} catch {
				// No storage (private mode): the clipboard event still carries it.
			}
		}
		return clip;
	}

	function oncopy(e: ClipboardEvent) {
		if (!forCanvas(e) || !e.clipboardData) return;
		const clip = keyedClip ?? clipOfSelection();
		keyedClip = null;
		if (!clip) return;
		e.preventDefault();
		e.clipboardData.setData(CLIP_TYPE, JSON.stringify(clip));
		e.clipboardData.setData('text/plain', clipText(clip));
	}

	/** Set by ⌘V, cleared by the paste event: still set afterwards means there was none (Safari). */
	let pasteKey = false;
	function onpaste(e: ClipboardEvent) {
		pasteKey = false;
		if (!forCanvas(e)) return;
		const data = e.clipboardData?.getData(CLIP_TYPE);
		if (!data) return; // something else was copied since: not ours to paste
		e.preventDefault();
		pasteClip(JSON.parse(data) as Clip);
	}
	function pasteSoon() {
		pasteKey = true;
		setTimeout(() => {
			if (!pasteKey) return;
			pasteKey = false;
			const kept = localStorage.getItem(CLIP_KEY);
			if (kept) pasteClip(JSON.parse(kept) as Clip);
		});
	}

	/**
	 * Put a clip's cards on this space, keeping their layout, on top, and selected. They go back
	 * where they were on the space they came from; on another space, there too if that's clear and
	 * near its other cards, else near the middle of the view, clear of the cards already here (on
	 * an empty space, always the middle of the view: where they were elsewhere means nothing here). Cards already here stay put (they're selected
	 * too). Arrows come along where both their cards are now here and aren't joined that way yet.
	 */
	async function pasteClip(clip: Clip) {
		// Tags the space hasn't got yet become its tags: saved with the paste, so ⌘Z undoes both.
		const have = new Set(info.tags.map((t) => t.toLowerCase()));
		const newTags = (clip.tags ?? []).filter((t) => !have.has(t.toLowerCase()));
		if (newTags.length)
			info.tags = [...info.tags, ...newTags].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
		const pastedTags = () => (clip.tags ?? []).forEach((t) => selectedTags.add(t.toLowerCase()));
		const cards = clip.cards.filter((c) => itemById.has(c.item_id));
		if (!cards.length) {
			if (clip.tags?.length) {
				select([], false);
				pastedTags();
			}
			if (newTags.length) savePaste([], [], newTags);
			return;
		}
		const fresh = cards.filter((c) => !inSpace.has(c.item_id));
		let made: SpaceCard[] = [];
		if (fresh.length) {
			const gap = 24;
			const left = Math.min(...fresh.map((c) => c.x));
			const top = Math.min(...fresh.map((c) => c.y));
			const w = Math.max(...fresh.map((c) => c.x + CARD_WIDTH)) - left;
			const h = Math.max(...fresh.map((c) => c.y + c.h)) - top;
			const rects = placed.map(rectOf);
			const clear = (dx: number, dy: number, gap: number) =>
				fresh.every((c) =>
					rects.every(
						(r) =>
							c.x + dx + CARD_WIDTH + gap <= r.x || r.x + r.w + gap <= c.x + dx || c.y + dy + c.h + gap <= r.y || r.y + r.h + gap <= c.y + dy
					)
				);
			// Near the other cards: within three card widths of the box around them.
			const near = () => {
				if (!rects.length) return false;
				const m = 3 * CARD_WIDTH;
				const l = Math.min(...rects.map((r) => r.x)) - m;
				const t = Math.min(...rects.map((r) => r.y)) - m;
				const rr = Math.max(...rects.map((r) => r.x + r.w)) + m;
				const b = Math.max(...rects.map((r) => r.y + r.h)) + m;
				return left < rr && left + w > l && top < b && top + h > t;
			};
			const at = clip.space === current || (clear(0, 0, 0) && near()) ? { dx: 0, dy: 0 } : spotFor();
			function spotFor() {
				// The group centred on the view, else moved out in card-sized steps, nearest first, until clear.
				const ox = view.cx - w / 2 - left;
				const oy = view.cy - h / 2 - top;
				const sx = CARD_WIDTH + gap;
				const sy = DEFAULT_HEIGHT + gap;
				const steps: [number, number][] = [];
				for (let j = -40; j <= 40; j++) for (let i = -40; i <= 40; i++) steps.push([i, j]);
				steps.sort(([a, b], [c, d]) => (a * sx) ** 2 + (b * sy) ** 2 - ((c * sx) ** 2 + (d * sy) ** 2));
				const [i, j] = steps.find(([i, j]) => clear(ox + i * sx, oy + j * sy, gap)) ?? [0, 0];
				return { dx: ox + i * sx, dy: oy + j * sy };
			}
			// Crowded spaces push the group away from the middle: bring it into view if it isn't. The
			// hyperbolic view draws the whole plane, so there "in view" means near the middle of the
			// disc, where cards are drawn at a readable size.
			const corner = toScreen({ x: left + at.dx, y: top + at.dy });
			const far = toScreen({ x: left + at.dx + w, y: top + at.dy + h });
			const offCentre = (p: Point) => Math.hypot(p.x - width / 2, p.y - height / 2) > alpha() * 0.6;
			if (
				corner.x < 0 || corner.y < 0 || far.x > width || far.y > height ||
				(hyperbolic && (offCentre(corner) || offCentre(far)))
			) {
				view = { ...view, cx: left + at.dx + w / 2, cy: top + at.dy + h / 2 };
				saveViewSoon();
			}
			const z = topZ();
			made = fresh.map((c, n) => ({ item_id: c.item_id, x: c.x + at.dx, y: c.y + at.dy, z: z + 1 + n }));
			for (const c of made) positions[c.item_id] = { x: c.x, y: c.y, z: c.z };
		}
		const here = new Set([...placed, ...made.map((c) => c.item_id)]);
		const joined = new Set(arrows.map((a) => `${a.from_item}>${a.to_item}`));
		const newArrows = clip.arrows.filter(
			(a) => here.has(a.from_item) && here.has(a.to_item) && !joined.has(`${a.from_item}>${a.to_item}`)
		);
		const shown: SpaceArrow[] = newArrows.map((a) => ({ ...a, id: tempId-- }));
		arrows.push(...shown);
		select(cards.map((c) => c.item_id), false);
		pastedTags();
		if (!made.length && !shown.length && !newTags.length) return;
		const arrow_ids = await savePaste(made, newArrows, newTags);
		// Give the arrows their saved ids, and drop any the server didn't add.
		const ids = new Map(shown.map((a, n) => [a.id, arrow_ids?.[n] ?? null]));
		arrows = arrows.flatMap((a) => {
			if (!ids.has(a.id)) return [a];
			const id = ids.get(a.id);
			return id ? [{ ...a, id }] : [];
		});
	}

	/** Save a paste, keeping its record for ⌘Z; the new arrows' ids. */
	async function savePaste(cards: SpaceCard[], pasted: PastedArrow[], tags: string[]) {
		const where = `space:${current}`;
		let got: (number | null)[] | undefined;
		undoQueue = undoQueue.then(async () => {
			const { arrow_ids, undo } = await send({ op: 'paste', cards, arrows: pasted, tags });
			keepUndo(where, undo);
			got = arrow_ids;
		});
		await undoQueue;
		return got;
	}

	/** Cards drawn overlapping the canvas rectangle between two corners. */
	function cardsIn(a: { x: number; y: number }, b: { x: number; y: number }): number[] {
		const left = Math.min(a.x, b.x);
		const right = Math.max(a.x, b.x);
		const top = Math.min(a.y, b.y);
		const bottom = Math.max(a.y, b.y);
		return placed.filter((id) => {
			const r = screenRectOf(id);
			return r.x < right && r.x + r.w > left && r.y < bottom && r.y + r.h > top;
		});
	}

	/** Select cards; without `append`, this replaces the selection (arrows included). */
	function select(ids: Iterable<number>, append: boolean) {
		if (!append) {
			selected.clear();
			selectedArrows.clear();
			selectedTags.clear();
		}
		for (const id of ids) selected.add(id);
	}

	/** Click a tag: select just it; shift-click adds it to (or drops it from) the selection. */
	function clickTag(tag: string, e: MouseEvent) {
		const key = tag.toLowerCase();
		if (e.shiftKey) {
			if (selectedTags.has(key)) selectedTags.delete(key);
			else selectedTags.add(key);
		} else {
			const only = selectedTags.size === 1 && selectedTags.has(key) && !selected.size && !selectedArrows.size;
			select([], false);
			if (!only) selectedTags.add(key); // clicking the only selected thing again deselects it
		}
	}

	function setTool(t: Tool) {
		if (t === 'folder' && tool !== 'folder') panelOpened = true;
		tool = t;
		tab.panelOpen = t === 'folder';
		pending = null;
		hover = null;
		if (t !== 'arrow') arrowMenu = false;
	}

	// The header's Spaces button closes the panel (its other views switch the panel's view).
	$effect(() => {
		tab.closePanel = () => setTool('grab');
		return () => {
			tab.closePanel = null;
			tab.panelOpen = false;
		};
	});

	// --- Pointer gestures ---------------------------------------------------------------------

	type Drag =
		// `held` is false while a pan that started outside the hyperbolic disc waits to come inside.
		| { kind: 'pan'; sx: number; sy: number; from: typeof view; moved: boolean; held: boolean }
		| { kind: 'zoom'; sx: number; sy: number; from: typeof view; moved: boolean }
		| { kind: 'bend'; sx: number; sy: number; arrow: SpaceArrow; from: Point; moved: boolean }
		| {
				kind: 'sweep';
				sx: number;
				sy: number;
				x: number; // current corner, canvas coordinates
				y: number;
				base: number[]; // selection to add to (shift) or nothing
				moved: boolean;
		  }
		| {
				kind: 'cards';
				sx: number;
				sy: number;
				ids: number[];
				from: Record<number, { x: number; y: number; z: number }>;
				moved: boolean;
				anchor: number; // the card under the pointer; it's the one that snaps to the grid
				last: { x: number; y: number }; // latest pointer position, to re-snap when Shift changes
				grip: { u: number; v: number }; // where on the anchor card it was grabbed, as fractions
		  };
	let drag = $state<Drag | null>(null);

	const isMac = browser && /Mac|iPhone|iPad/.test(navigator.platform);

	function onpointerdown(e: PointerEvent) {
		const target = e.target as Element;
		if (!target.closest('.arrow-tool')) arrowMenu = false;
		if (!target.closest('.status-area')) detailsOpen = false;
		if (e.button !== 0 || tool === 'folder' || nav) return; // no editing mid-move between spaces
		// On a Mac, Ctrl-click opens the context menu, as a right click does: not a click or a drag.
		if (e.ctrlKey && isMac) return;
		if (target.closest('[data-ui]')) return;
		// Canvas clicks don't move focus by themselves (drags prevent it), so a tag or tool button
		// clicked earlier would keep it, and show a focus ring once a key like Shift is pressed.
		const focused = document.activeElement;
		if (focused instanceof HTMLElement && focused !== document.body && !focused.closest('input, textarea, select')) focused.blur();
		const p = local(e);
		const cardEl = target.closest<HTMLElement>('[data-card]');
		const cardId = cardEl ? Number(cardEl.dataset.card) : null;
		const arrowEl = target.closest<SVGElement>('[data-arrow]');
		const arrow = arrowEl ? arrows.find((a) => a.id === Number(arrowEl.dataset.arrow)) : undefined;
		if (tool === 'grab') {
			if (e.shiftKey) {
				// Shift: zoom by dragging; on a card or arrow, also toggles it in the selection right away.
				const set = arrow ? selectedArrows : cardId !== null ? selected : null;
				const id = arrow ? arrow.id : cardId;
				if (set && id !== null) {
					if (set.has(id)) set.delete(id);
					else set.add(id);
				}
				drag = { kind: 'zoom', sx: p.x, sy: p.y, from: { ...view }, moved: false };
			} else if (arrow) {
				// Grabbing an arrow selects it and bends it: the curve's middle follows the pointer.
				if (!selectedArrows.has(arrow.id)) {
					select([], false);
					selectedArrows.add(arrow.id);
				}
				const g = arrowGeometry(arrow, rectOf(arrow.from_item), rectOf(arrow.to_item));
				drag = { kind: 'bend', sx: p.x, sy: p.y, arrow, from: g.control, moved: false };
			} else if (cardId !== null) {
				// Dragging a selected card moves the whole selection; any other card is selected first.
				if (!selected.has(cardId)) select([cardId], false);
				const ids = [...selected];
				const from = Object.fromEntries(ids.map((id) => [id, { ...positions[id] }]));
				// Grabbed cards come to the front; saved with their positions when let go.
				raise(ids);
				const r = screenRectOf(cardId);
				const grip = { u: (p.x - r.x) / r.w, v: (p.y - r.y) / r.h };
				drag = { kind: 'cards', sx: p.x, sy: p.y, ids, moved: false, from, anchor: cardId, last: p, grip };
			} else {
				drag = { kind: 'pan', sx: p.x, sy: p.y, from: { ...view }, moved: false, held: inDisc(p) };
			}
		} else if (tool === 'select') {
			if (arrow) {
				if (!e.shiftKey) select([], false);
				selectedArrows.add(arrow.id);
			} else if (cardId !== null) select([cardId], e.shiftKey);
			else
				drag = {
					kind: 'sweep', sx: p.x, sy: p.y, x: p.x, y: p.y, moved: false,
					base: e.shiftKey ? [...selected] : []
				};
		} else if (tool === 'arrow') {
			if (arrow && pending === null) {
				// Arrows can be bent while making them, without switching to grab.
				select([], false);
				selectedArrows.add(arrow.id);
				const g = arrowGeometry(arrow, rectOf(arrow.from_item), rectOf(arrow.to_item));
				drag = { kind: 'bend', sx: p.x, sy: p.y, arrow, from: g.control, moved: false };
			} else if (cardId === null) {
				// Empty canvas: drag to pan; a click cancels a half-made arrow.
				drag = { kind: 'pan', sx: p.x, sy: p.y, from: { ...view }, moved: false, held: inDisc(p) };
			} else if (pending === null) {
				selectedArrows.clear();
				pending = cardId;
				hover = toWorld(p.x, p.y);
			} else if (pending === cardId) {
				pending = null;
			} else {
				void addArrow(pending, cardId);
				pending = null;
			}
		}
		if (drag) {
			canvas.setPointerCapture(e.pointerId);
			e.preventDefault();
		}
	}

	function onpointermove(e: PointerEvent) {
		const p = local(e);
		if (tool === 'arrow' && pending !== null) hover = toWorld(p.x, p.y);
		if (!drag) return;
		const dx = p.x - drag.sx;
		const dy = p.y - drag.sy;
		if (!drag.moved && Math.hypot(dx, dy) < 3) return;
		drag.moved = true;
		if (drag.kind === 'pan') {
			// Outside the disc there's no world point to hold on to (they'd all be at the rim, far
			// away), so the pan takes hold where the pointer first comes inside.
			if (!drag.held) {
				if (!inDisc(p)) return;
				Object.assign(drag, { held: true, sx: p.x, sy: p.y, from: { ...view } });
				return;
			}
			// The world point grabbed stays under the pointer (near the hyperbolic rim, that's a long way).
			view = viewWith(drag.from.scale, toWorldIn(drag.from, drag.sx, drag.sy), p.x, p.y);
		} else if (drag.kind === 'sweep') {
			drag.x = p.x;
			drag.y = p.y;
			select([...drag.base, ...cardsIn({ x: drag.sx, y: drag.sy }, p)], false);
		} else if (drag.kind === 'bend') {
			// The curve's middle moves half as far as its control point, so move that twice as far
			// (on the canvas: in the hyperbolic view, world distances depend on where you are).
			const a = drag.arrow;
			const from = toScreen(drag.from);
			const control = toWorld(from.x + 2 * dx, from.y + 2 * dy);
			setBend(a, bendFor(control, rectOf(a.from_item), rectOf(a.to_item)));
		} else if (drag.kind === 'zoom') {
			// Drag up to zoom in, down to zoom out, around where the drag started.
			zoomAt(drag.from.scale * Math.exp(-dy / 150), drag.sx, drag.sy, drag.from);
		} else {
			drag.last = p;
			moveCards(e.shiftKey);
		}
	}

	/**
	 * Move the dragged cards to follow the pointer. With `snap` (Shift pressed after the drag
	 * started), the grabbed card's corner lands on a multiple of SNAP and the others keep their
	 * places relative to it.
	 */
	function moveCards(snap: boolean) {
		if (drag?.kind !== 'cards') return;
		let dx = (drag.last.x - drag.sx) / view.scale;
		let dy = (drag.last.y - drag.sy) / view.scale;
		if (hyperbolic) {
			// The grabbed card changes size as it moves, so keep the pointer on the same spot of it:
			// find where its center goes. Its scale depends on that place, but slowly, so repeating
			// "place it for the scale it has, then take the scale it has there" settles it.
			const a = drag.from[drag.anchor];
			const h = heights[drag.anchor] ?? DEFAULT_HEIGHT;
			const start = { x: a.x + CARD_WIDTH / 2, y: a.y + h / 2 };
			let c = start;
			let k = cardScale(view, c.x, c.y, h);
			for (let i = 0; i < 30; i++) {
				c = toWorld(
					drag.last.x - (drag.grip.u - 0.5) * CARD_WIDTH * k,
					drag.last.y - (drag.grip.v - 0.5) * h * k
				);
				const next = cardScale(view, c.x, c.y, h);
				if (Math.abs(next - k) < 1e-4 * k) break;
				k = next;
			}
			dx = c.x - start.x;
			dy = c.y - start.y;
		}
		if (snap) {
			const a = drag.from[drag.anchor];
			dx = Math.round((a.x + dx) / SNAP) * SNAP - a.x;
			dy = Math.round((a.y + dy) / SNAP) * SNAP - a.y;
		}
		for (const id of drag.ids) {
			positions[id].x = drag.from[id].x + dx;
			positions[id].y = drag.from[id].y + dy;
		}
	}

	/** Pressing or letting go of Shift mid-drag snaps or unsnaps without waiting for the mouse. */
	function onShift(e: KeyboardEvent) {
		if (e.key === 'Shift' && drag?.kind === 'cards' && drag.moved) moveCards(e.type === 'keydown');
	}

	/**
	 * A context menu takes the pointer-up for itself, so anything begun by the press that opened it
	 * (a drag on a long press, say) ends here instead of following the pointer once it's closed.
	 */
	function oncontextmenu() {
		onpointerup();
	}

	/**
	 * Cards are links to their item pages, so the browser's own context menu can open one in a new
	 * tab (and a middle click does). A plain click arranges cards instead of following the link.
	 */
	function onclick(e: MouseEvent) {
		if ((e.target as Element).closest('[data-card] a')) e.preventDefault();
	}
	// Added here rather than in the markup: the canvas takes clicks by pointer, not keys, and says so.
	$effect(() => {
		canvas.addEventListener('click', onclick);
		return () => canvas.removeEventListener('click', onclick);
	});

	function onpointerup() {
		if (!drag) return;
		if (drag.kind === 'cards') {
			const d = drag;
			if (d.moved) saveMove(d.ids);
			else {
				// Only brought to the front: not something to undo.
				const raised = d.ids.filter((id) => positions[id].z !== d.from[id].z);
				if (raised.length) savePositions(raised);
			}
		} else if (drag.kind === 'bend') {
			if (drag.moved) saveBend(drag.arrow);
		} else if (drag.moved) {
			if (drag.kind !== 'sweep') saveViewSoon();
		} else if (drag.kind === 'pan' && tool === 'arrow') {
			// A click on empty canvas cancels a half-made arrow and lets go of a bent one.
			pending = null;
			selectedArrows.clear();
		} else if (drag.kind === 'pan' || drag.kind === 'sweep') {
			// A click on empty canvas: clear the selection (shift-click keeps it).
			select(drag.kind === 'sweep' ? drag.base : [], false);
		}
		drag = null;
	}

	/** Trackpad: two-finger scroll pans; pinch (ctrl+wheel in Chrome and Firefox) zooms. */
	function onwheel(e: WheelEvent) {
		// The folder panel and the spaces table scroll as pages do.
		if (tool === 'folder' || (e.target as Element).closest('.backdrop')) return;
		e.preventDefault();
		const p = local(e);
		if (e.ctrlKey) zoomAt(view.scale * Math.exp(-e.deltaY / 100), p.x, p.y);
		else view = { ...view, cx: view.cx + e.deltaX / view.scale, cy: view.cy + e.deltaY / view.scale };
		saveViewSoon();
	}

	// Safari reports pinches as gesture events instead of ctrl+wheel.
	let gestureFrom: { scale: number; x: number; y: number; view: typeof view } | null = null;
	type GestureEvent = UIEvent & { scale: number; clientX: number; clientY: number };

	$effect(() => {
		const wheel = (e: WheelEvent) => onwheel(e);
		const gstart = (e: Event) => {
			e.preventDefault();
			const g = e as GestureEvent;
			const p = local(g);
			gestureFrom = { scale: g.scale, x: p.x, y: p.y, view: { ...view } };
		};
		const gchange = (e: Event) => {
			e.preventDefault();
			if (!gestureFrom || tool === 'folder') return;
			const g = e as GestureEvent;
			zoomAt(gestureFrom.view.scale * (g.scale / gestureFrom.scale), gestureFrom.x, gestureFrom.y, gestureFrom.view);
		};
		const gend = (e: Event) => {
			e.preventDefault();
			gestureFrom = null;
			saveViewSoon();
		};
		canvas.addEventListener('wheel', wheel, { passive: false });
		canvas.addEventListener('gesturestart', gstart);
		canvas.addEventListener('gesturechange', gchange);
		canvas.addEventListener('gestureend', gend);
		return () => {
			canvas.removeEventListener('wheel', wheel);
			canvas.removeEventListener('gesturestart', gstart);
			canvas.removeEventListener('gesturechange', gchange);
			canvas.removeEventListener('gestureend', gend);
		};
	});

	function onkeydown(e: KeyboardEvent) {
		onShift(e);
		const mod = e.metaKey || e.ctrlKey;
		const key = e.key.toLowerCase();
		// ⌘Z works in the details dialog and the 📁 panel too (just not on text being typed).
		if (mod && key === 'z' && !e.shiftKey && !textUndo(e.target) && !nav) {
			e.preventDefault();
			void undoLast();
			return;
		}
		// Typing in a field or the details dialog isn't a canvas shortcut, nor is the dial's own keys.
		if ((e.target as Element).closest('input, textarea, select, [role=dialog], .dial') || nav) return;
		if (detailsOpen && e.key === 'Escape') {
			detailsOpen = false;
			return;
		}
		// The 📁 panel covers the canvas: no other canvas shortcuts (nothing pasted behind it).
		if (tool === 'folder') {
			if (e.key === 'Escape') setTool('grab');
			return;
		}
		if (mod && (key === 'c' || key === 'x')) {
			if (!getSelection()?.isCollapsed) return; // copying the page's text
			// Browsers send no cut event with nothing editable or selected (and Safari no copy event
			// either), so ask for a copy: its event fills the clipboard.
			if (keepClip()) {
				e.preventDefault();
				document.execCommand('copy');
			}
			if (key === 'c') return;
		}
		if (mod && key === 'v') {
			pasteSoon();
			return;
		}
		const cut = mod && key === 'x';
		if (e.key === 'Delete' || e.key === 'Backspace' || cut) {
			if (!selected.size && !selectedArrows.size) return;
			e.preventDefault();
			// Only cards shown here: a selected card can be hidden (its item's file missing), and
			// shouldn't go without being seen. It stays selected.
			const shown = new Set(placed);
			deleteSelected(
				[...selected].filter((id) => shown.has(id)),
				[...selectedArrows]
			);
		} else if (e.key === 'Escape') {
			if (arrowMenu) arrowMenu = false;
			else if (pending !== null) pending = null;
			else select([], false);
		} else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
			e.preventDefault();
			select(placed, false);
		}
	}

	const tools: { id: Tool; label: string; ready: boolean }[] = [
		{ id: 'folder', label: 'Library: add or remove cards', ready: true },
		{ id: 'grab', label: 'Grab: drag cards, drag the canvas to pan, shift-drag to zoom, shift-click a card to add or drop it from the selection', ready: true },
		{ id: 'select', label: 'Select: click cards or sweep a rectangle; shift adds to the selection', ready: true },
		{ id: 'arrow', label: 'Arrows: click one card, then another', ready: true }
	];

	// --- Space details ---------------------------------------------------------------------------

	function rename(name: string) {
		info.name = name;
		void send({ op: 'rename', name });
	}
	/** The tags added here (those from the file's front matter stay as they are). */
	function setTags(tags: string[]) {
		info.tags = [...info.fileTags, ...tags].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
		sendUndoable((last) => ({ op: 'tags', tags, after: last }));
	}
	const ownTags = $derived(info.tags.filter((t) => !info.fileTags.some((f) => f.toLowerCase() === t.toLowerCase())));
	/**
	 * A new space named `name`, with the selected cards in the same places and the arrows between
	 * them, and the selected tags, opening at this view so the cards are where they were on screen;
	 * then go to it.
	 */
	async function newSpace(name: string) {
		await saveView();
		const clip = clipOfSelection();
		const { id } = await send({
			op: 'newSpace',
			name,
			view: { scale: view.scale, center_x: view.cx, center_y: view.cy },
			cards: (clip?.cards ?? []).map(({ item_id, x, y }) => ({ item_id, x, y, z: positions[item_id].z })),
			arrows: clip?.arrows ?? [],
			tags: clip?.tags ?? []
		});
		if (id !== undefined) await goto(`/?space=${id}`); // the server answers with its slug's address
	}
	const summary = $derived(
		`${placed.length} card${placed.length === 1 ? '' : 's'} · ${arrowShapes.length} arrow${arrowShapes.length === 1 ? '' : 's'}`
	);

	// --- Moving between spaces -----------------------------------------------------------------------

	const allSpaces = $derived(
		Object.keys(store)
			.map(Number)
			.sort((a, b) => a - b)
	);
	/** Does space `st` have every selected card and tag? */
	const hasSelection = (st: SpaceState) =>
		[...selected].every((id) => id in st.positions) &&
		[...selectedTags].every((t) => st.info.tags.some((x) => x.toLowerCase() === t));
	const filtering = $derived(selected.size > 0 || selectedTags.size > 0);
	/**
	 * Spaces in the navigator's circular list: all of them, or with a selection, those that have
	 * everything selected (the open space always stays in).
	 */
	const order = $derived(
		filtering ? allSpaces.filter((id) => id === current || hasSelection(store[id])) : allSpaces
	);
	const index = $derived(order.indexOf(current));
	const mod = (n: number, m: number) => ((n % m) + m) % m;
	const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
	/** Smootherstep: eased 0..1, flat at both ends. */
	const ease = (x: number) => (10 - 15 * x + 6 * x * x) * x * x * x;
	/** Dragging this fraction of the dial's height moves one space. */
	const STEP = 0.25;

	/**
	 * While the dial is in use: `pos` is a position in `order` (2.3 = 30% of the way from the third
	 * space to the fourth, wrapping around). Null when a single space is simply shown.
	 */
	let nav = $state<{ pos: number; base: number; startY: number; dragging: boolean } | null>(null);
	let settling = 0; // animation frame
	let dialHeight = $state(0);

	/** The two spaces being blended and how far (eased) from the first to the second. */
	/**
	 * Going to a space from its card (double-click): the same blend as the dial's, from this space
	 * straight to that one (wherever it is in the dial's order), at an unhurried pace.
	 */
	let jump = $state<{ from: number; to: number; t: number } | null>(null);
	const JUMP_MS = 900;
	function jumpTo(id: number) {
		if (id === current || nav || jump) return;
		// A space made since this page loaded isn't in the store: just open it.
		if (!store[id]) return void goto(`/?space=${id}`);
		cancelAnimationFrame(settling);
		syncBack();
		void saveView();
		const from = current;
		const t0 = performance.now();
		jump = { from, to: id, t: 0 };
		const frame = (now: number) => {
			if (!jump) return;
			jump.t = Math.min(1, (now - t0) / JUMP_MS);
			if (jump.t < 1) settling = requestAnimationFrame(frame);
			else {
				jump = null;
				switchTo(id);
			}
		};
		settling = requestAnimationFrame(frame);
	}

	const scene = $derived.by(() => {
		if (jump) return { A: jump.from, B: jump.to, s: ease(jump.t) };
		if (!nav || order.length < 2) return null;
		const a = Math.floor(nav.pos);
		return { A: order[mod(a, order.length)], B: order[mod(a + 1, order.length)], s: ease(nav.pos - a) };
	});

	/** Put the open space's state back into the store (some of it is reassigned, not mutated). */
	function syncBack() {
		store[current].view = view;
		store[current].arrows = arrows;
		store[current].info = info;
	}

	function switchTo(id: number) {
		if (id === current) return;
		syncBack();
		void saveView();
		current = id;
		moveChain = false;
		arriveAt(`space:${id}`);
		view = store[id].view;
		positions = store[id].positions;
		arrows = store[id].arrows;
		info = store[id].info;
		selectedArrows.clear();
		pending = null;
		hover = null;
		detailsOpen = false;
		pickerOpen = false;
		drag = null;
		// Update the address (so a reload comes back here) without reloading the page, and tell the
		// server, so the Library link and the Spaces view come back to this space.
		void goto(`/?space=${encodeURIComponent(store[id].slug)}`, { shallow: true, replace: true });
		void send({ op: 'visited' }, id);
		void refreshSpace(id);
	}

	function dialDown(e: PointerEvent) {
		if (e.button !== 0 || order.length < 2) return;
		cancelAnimationFrame(settling);
		if (!nav) {
			syncBack();
			void saveView();
		}
		const pos = nav?.pos ?? index;
		nav = { pos, base: pos, startY: e.clientY, dragging: true };
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		e.preventDefault();
	}
	function dialMove(e: PointerEvent) {
		if (!nav?.dragging || !dialHeight) return;
		// Down goes forward through the list, up goes back; only the distance dragged matters.
		nav.pos = nav.base + (e.clientY - nav.startY) / (STEP * dialHeight);
	}
	function dialUp() {
		if (!nav?.dragging) return;
		nav.dragging = false;
		settleTo(Math.round(nav.pos));
	}
	function dialKey(e: KeyboardEvent) {
		const step = e.key === 'ArrowDown' || e.key === 'PageDown' ? 1 : e.key === 'ArrowUp' || e.key === 'PageUp' ? -1 : 0;
		if (!step || order.length < 2) return;
		e.preventDefault();
		cancelAnimationFrame(settling);
		if (!nav) {
			syncBack();
			void saveView();
		}
		const pos = nav?.pos ?? index;
		nav = { pos, base: pos, startY: 0, dragging: false };
		settleTo(Math.round(pos) + step);
	}

	/** Glide quickly to a whole position, then open that space. */
	function settleTo(target: number) {
		if (!nav) return;
		const from = nav.pos;
		const duration = Math.min(320, 140 + 220 * Math.abs(target - from));
		const t0 = performance.now();
		const frame = (now: number) => {
			if (!nav) return;
			const t = Math.min(1, (now - t0) / duration);
			nav.pos = lerp(from, target, 1 - (1 - t) ** 3);
			if (t < 1) settling = requestAnimationFrame(frame);
			else {
				nav = null;
				switchTo(order[mod(target, order.length)]);
			}
		};
		settling = requestAnimationFrame(frame);
	}
	$effect(() => () => cancelAnimationFrame(settling));

	/** Where a card on space `st` appears on screen, and at what scale. */
	function screenOf(st: SpaceState, id: number) {
		return placeIn(st.view, st.positions[id], heights[id] ?? DEFAULT_HEIGHT);
	}

	/** Stacking rank of each card on a space, 0 = bottom. */
	function ranks(st: SpaceState) {
		const ids = Object.keys(st.positions)
			.map(Number)
			.sort((a, b) => st.positions[a].z - st.positions[b].z || a - b);
		return new Map(ids.map((id, i) => [id, i]));
	}

	const TAG_ROW = 28; // px between tags in the list in the corner

	/**
	 * The blended picture between spaces A and B at eased fraction s: cards on both move between
	 * their two screen positions; cards on only one fade; arrows morph or fade; tags likewise.
	 */
	const blend = $derived.by(() => {
		if (!scene) return null;
		const { A, B, s } = scene;
		// Fading uses the square of the eased amount, so things stay faint longer before showing up.
		const fadeIn = s * s;
		const fadeOut = (1 - s) * (1 - s);
		const a = store[A];
		const b = store[B];
		const rankA = ranks(a);
		const rankB = ranks(b);
		const ids = new Set(
			[...Object.keys(a.positions), ...Object.keys(b.positions)].map(Number).filter((id) => itemById.has(id))
		);

		const cards = [...ids].map((id) => {
			const inA = id in a.positions;
			const inB = id in b.positions;
			const ra = inA ? screenOf(a, id) : null;
			const rb = inB ? screenOf(b, id) : null;
			const r =
				ra && rb ? { x: lerp(ra.x, rb.x, s), y: lerp(ra.y, rb.y, s), k: lerp(ra.k, rb.k, s) } : (ra ?? rb)!;
			const opacity = inA && inB ? 1 : inA ? fadeOut : fadeIn;
			const z = inA && inB ? lerp(rankA.get(id)!, rankB.get(id)!, s) : inA ? rankA.get(id)! : rankB.get(id)!;
			const marker = hyperbolic && CARD_WIDTH * r.k < MARKER_BELOW;
			return { id, ...r, opacity, z, marker };
		});
		cards.sort((p, q) => p.z - q.z);
		const rect = new Map(
			cards.map((c) => [c.id, { x: c.x, y: c.y, w: CARD_WIDTH * c.k, h: (heights[c.id] ?? DEFAULT_HEIGHT) * c.k, k: c.k }])
		);

		// Arrows: pair up arrows joining the same two cards on both spaces, preferring the same style
		// and direction; pairs morph, the rest fade.
		const valid = (st: SpaceState) =>
			st.arrows.filter((x) => x.from_item in st.positions && x.to_item in st.positions && rect.has(x.from_item) && rect.has(x.to_item));
		const key = (x: SpaceArrow) => [x.from_item, x.to_item].sort((p, q) => p - q).join('-');
		const listA = valid(a);
		const listB = valid(b);
		const unmatchedB = new Set(listB);
		const pairs: [SpaceArrow, SpaceArrow][] = [];
		const passes = [
			(x: SpaceArrow, y: SpaceArrow) => x.style === y.style && x.from_item === y.from_item,
			(x: SpaceArrow, y: SpaceArrow) => x.style === y.style,
			() => true
		];
		const matchedA = new Set<SpaceArrow>();
		for (const pass of passes) {
			for (const x of listA) {
				if (matchedA.has(x)) continue;
				const y = [...unmatchedB].find((y) => key(y) === key(x) && pass(x, y));
				if (!y) continue;
				matchedA.add(x);
				unmatchedB.delete(y);
				pairs.push([x, y]);
			}
		}
		const screenRect = (st: SpaceState, id: number) => {
			const r = screenOf(st, id);
			return { x: r.x, y: r.y, w: CARD_WIDTH * r.k, h: (heights[id] ?? DEFAULT_HEIGHT) * r.k };
		};
		/**
		 * An arrow with its bend as drawn on space `st`: the world bend scaled, or in the hyperbolic
		 * view, wherever its control point is drawn.
		 */
		const scaled = (x: SpaceArrow, st: SpaceState): SpaceArrow => {
			if (!hyperbolic) {
				const k = st.view.scale;
				return { ...x, bend_x: x.bend_x === null ? null : x.bend_x * k, bend_y: x.bend_y === null ? null : x.bend_y * k };
			}
			const worldRect = (id: number) => ({ ...st.positions[id], w: CARD_WIDTH, h: heights[id] ?? DEFAULT_HEIGHT });
			const g = arrowGeometry(x, worldRect(x.from_item), worldRect(x.to_item));
			const c = toScreenIn(st.view, g.control.x, g.control.y);
			const b = bendFor(c, screenRect(st, x.from_item), screenRect(st, x.to_item));
			return { ...x, bend_x: b.x, bend_y: b.y };
		};
		type Drawn = { key: string; d: string; style: ArrowStyle; reversed: boolean; opacity: number; k: number; sel?: boolean };
		// Selected arrows belong to the space being left (A); they stay highlighted while they go.
		const sel = (x: SpaceArrow) => A === current && selectedArrows.has(x.id);
		const drawn: Drawn[] = [];
		for (const [x, y] of pairs) {
			const rf = rect.get(x.from_item)!;
			const rt = rect.get(x.to_item)!;
			const k = (rf.k + rt.k) / 2;
			const ca = arrowGeometry(scaled(x, a), screenRect(a, x.from_item), screenRect(a, x.to_item), 6 * a.view.scale).control;
			const cb = arrowGeometry(scaled(y, b), screenRect(b, y.from_item), screenRect(b, y.to_item), 6 * b.view.scale).control;
			const control = { x: lerp(ca.x, cb.x, s), y: lerp(ca.y, cb.y, s) };
			const bend = bendFor(control, rf, rt);
			const g = arrowGeometry({ ...x, bend_x: bend.x, bend_y: bend.y }, rf, rt, 6 * k);
			const reversed = y.from_item !== x.from_item;
			if (x.style === y.style && !reversed) drawn.push({ key: `p${x.id}`, d: g.d, style: x.style, reversed: false, opacity: 1, k, sel: sel(x) });
			else {
				drawn.push({ key: `p${x.id}a`, d: g.d, style: x.style, reversed: false, opacity: fadeOut, k, sel: sel(x) });
				drawn.push({ key: `p${x.id}b`, d: g.d, style: y.style, reversed, opacity: fadeIn, k, sel: sel(x) });
			}
		}
		const lone = (x: SpaceArrow, st: SpaceState, opacity: number, tag: string) => {
			const rf = rect.get(x.from_item)!;
			const rt = rect.get(x.to_item)!;
			const k = (rf.k + rt.k) / 2;
			const g = arrowGeometry(scaled(x, st), rf, rt, 6 * k);
			drawn.push({ key: `${tag}${x.id}`, d: g.d, style: x.style, reversed: false, opacity, k, sel: st === a && sel(x) });
		};
		for (const x of listA) if (!matchedA.has(x)) lone(x, a, fadeOut, 'a');
		for (const y of unmatchedB) lone(y, b, fadeIn, 'b');

		// Tags: shared ones slide between their places in the two lists; the rest fade.
		const tags = new Map<string, { tag: string; y: number; opacity: number }>();
		const lower = (t: string) => t.toLowerCase();
		a.info.tags.forEach((tag, i) => {
			const j = b.info.tags.findIndex((t) => lower(t) === lower(tag));
			tags.set(lower(tag), j < 0 ? { tag, y: i * TAG_ROW, opacity: fadeOut } : { tag, y: lerp(i, j, s) * TAG_ROW, opacity: 1 });
		});
		b.info.tags.forEach((tag, j) => {
			if (!tags.has(lower(tag))) tags.set(lower(tag), { tag, y: j * TAG_ROW, opacity: fadeIn });
		});

		// Dots: blend the two views.
		const k = lerp(a.view.scale, b.view.scale, s);
		const ox = lerp(width / 2 - a.view.cx * a.view.scale, width / 2 - b.view.cx * b.view.scale, s);
		const oy = lerp(height / 2 - a.view.cy * a.view.scale, height / 2 - b.view.cy * b.view.scale, s);

		return {
			A, B, s, cards, arrows: drawn, tags: [...tags.values()],
			tagRows: Math.max(a.info.tags.length, b.info.tags.length), bg: { k, ox, oy }
		};
	});

	/** The tag list in the corner: this space's, or the blend while moving. */
	const tagRows = $derived(blend ? blend.tags : info.tags.map((tag, i) => ({ tag, y: i * TAG_ROW, opacity: 1 })));
	const tagListHeight = $derived((blend ? blend.tagRows : info.tags.length) * TAG_ROW);
	/** Dot backdrop: the open space's view, or the blend. */
	const bg = $derived(blend ? blend.bg : { k: view.scale, ox: originX, oy: originY });

	// --- Hyperbolic backdrop -------------------------------------------------------------------------

	/**
	 * In the hyperbolic view the dots don't move together, so they can't be a repeating CSS
	 * background: they're drawn on a canvas whenever the view changes. A level of dots gives way where
	 * it would be closer than DOT_GAP (fading from DOT_FULL down); beyond that every 4th row and
	 * column stays, then every 16th, and so on, so there's still something moving near the rim.
	 * Each dot is drawn once, for its coarsest level. That's a few thousand dots at most.
	 */
	const DOT_GAP = 5;
	const DOT_FULL = 12;
	const DOT_SHADES = 6; // dots are drawn in this many opacities, one fill each
	let dotCanvas = $state<HTMLCanvasElement>();
	let dotColor = '';

	// The theme follows the system's; pick up the dot color again when that changes.
	$effect(() => {
		const dark = matchMedia('(prefers-color-scheme: dark)');
		const reset = () => {
			dotColor = '';
			if (dotCanvas && hyperbolic) drawDots(dotCanvas, bgView());
		};
		dark.addEventListener('change', reset);
		return () => dark.removeEventListener('change', reset);
	});

	/** The view the backdrop shows: the open space's, or the blend between two. */
	const bgView = (): View => ({ scale: bg.k, cx: (width / 2 - bg.ox) / bg.k, cy: (height / 2 - bg.oy) / bg.k });

	$effect(() => {
		if (dotCanvas && hyperbolic) drawDots(dotCanvas, bgView());
	});

	function drawDots(cv: HTMLCanvasElement, v: View) {
		const dpr = devicePixelRatio || 1;
		const w = Math.round(width * dpr);
		const h = Math.round(height * dpr);
		if (cv.width !== w || cv.height !== h) {
			cv.width = w;
			cv.height = h;
		}
		const ctx = cv.getContext('2d');
		const a = alpha();
		if (!ctx || !a) return;
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, width, height);
		dotColor ||= getComputedStyle(cv).getPropertyValue('--border').trim() || '#ccc';

		// Levels of dots, finest first, out to where each is DOT_GAP apart along the radius (where
		// the plane is squeezed most): L·scale/cosh²(r·scale/a) = DOT_GAP. Levels too dense even in
		// the middle are skipped (zoomed far out); the last is the first that reaches no farther
		// than its own spacing.
		const levels: { L: number; rMax: number }[] = [];
		for (let L = GRID_SPACING, m = 0; m < 12; L *= 4, m++) {
			const c2 = (L * v.scale) / DOT_GAP;
			if (c2 <= 1) continue;
			const rMax = (Math.acosh(Math.sqrt(c2)) * a) / v.scale;
			levels.push({ L, rMax });
			if (rMax < L) break;
		}

		const shades = Array.from({ length: DOT_SHADES }, () => new Path2D());
		levels.forEach(({ L, rMax }, n) => {
			const coarser = n < levels.length - 1 ? levels[n + 1].L / L : 0;
			for (let i = Math.ceil((v.cx - rMax) / L); i * L <= v.cx + rMax; i++) {
				for (let j = Math.ceil((v.cy - rMax) / L); j * L <= v.cy + rMax; j++) {
					if (coarser && i % coarser === 0 && j % coarser === 0) continue; // drawn with that level
					const dx = i * L - v.cx;
					const dy = j * L - v.cy;
					const r = Math.hypot(dx, dy);
					if (r > rMax) continue;
					const t = (r * v.scale) / a;
					const gap = (L * v.scale) / Math.cosh(t) ** 2;
					const shown = Math.min(1, (gap - DOT_GAP) / (DOT_FULL - DOT_GAP));
					if (shown <= 0) continue;
					const f = r ? (a * Math.tanh(t)) / r : v.scale;
					const x = width / 2 + dx * f;
					const y = height / 2 + dy * f;
					const path = shades[Math.ceil(shown * DOT_SHADES) - 1];
					path.moveTo(x + 1, y);
					path.arc(x, y, 1, 0, 2 * Math.PI);
				}
			}
		});
		ctx.fillStyle = dotColor;
		shades.forEach((path, b) => {
			ctx.globalAlpha = (b + 1) / DOT_SHADES;
			ctx.fill(path);
		});
	}

	/** "Name 12 cards" lines for the name button, which rolls from one space's to the next. */
	const cardCount = (st: SpaceState) => Object.keys(st.positions).filter((id) => itemById.has(Number(id))).length;
	let lineWidths = $state<Record<number, number>>({});
	const nameLines = $derived(
		blend ? [blend.A, blend.B].map((id) => ({ id, st: store[id] })) : [{ id: current, st: store[current] }]
	);

	/**
	 * Double-click a card to open it, or an arrow (in grab or arrow mode) to straighten it.
	 * Shift-double-click a card to select it and the cards its arrows lead to or come from, in place
	 * of the selection (its two shift-clicks toggled it in and out again). Handled here rather than
	 * on the card: grabbing captures the pointer on the canvas, so the browser sends the
	 * double-click to the canvas, not to what's under the pointer.
	 */
	function ondblclick(e: MouseEvent) {
		if (nav || tool === 'folder') return;
		const under = document.elementFromPoint(e.clientX, e.clientY);
		if (!under || under.closest('[data-ui]')) return;
		const arrowEl = under.closest<SVGElement>('[data-arrow]');
		const arrow = arrowEl && arrows.find((a) => a.id === Number(arrowEl.dataset.arrow));
		if (arrow) return straighten(arrow);
		const cardEl = under.closest<HTMLElement>('[data-card]');
		if (!cardEl) return;
		const id = Number(cardEl.dataset.card);
		if (e.shiftKey) {
			const linked = arrows.flatMap((a) => (a.from_item === id ? [a.to_item] : a.to_item === id ? [a.from_item] : []));
			return select([id, ...linked], false);
		}
		const item = itemById.get(id);
		// A space's card goes to that space, blending over to it.
		if (item?.kind === 'space' && item.space_id) return jumpTo(item.space_id);
		// A folder's card opens the folder, in this tab's view of the library.
		void goto(item?.kind === 'folder' ? viewHref(tab.view, { ...tab.place, dir: folderPathOf(item) }) : `/item/${cardEl.dataset.card}/`);
	}

	function straighten(arrow: SpaceArrow) {
		if (tool !== 'grab' && tool !== 'arrow') return;
		setBend(arrow, null);
		saveBend(arrow);
	}

	const status = $derived.by(() => {
		const parts = [];
		if (selected.size) parts.push(`${selected.size} card${selected.size === 1 ? '' : 's'}`);
		if (selectedArrows.size) parts.push(`${selectedArrows.size} arrow${selectedArrows.size === 1 ? '' : 's'}`);
		if (selectedTags.size) parts.push(`${selectedTags.size} tag${selectedTags.size === 1 ? '' : 's'}`);
		if (!parts.length) return '';
		return `${parts.join(', ')} selected`;
	});
</script>

{#snippet arrowIcon(style: ArrowStyle)}
	<path d="M5 19L19 5" stroke-dasharray={isDashed(style) ? '3 3' : undefined} />
	{#if headAtEnd(style)}<path d="M12 5h7v7" />{/if}
	{#if headAtStart(style)}<path d="M12 19H5v-7" />{/if}
{/snippet}

<svelte:window {onkeydown} onkeyup={onShift} {oncopy} {onpaste} />

<!-- The dial sits beside the canvas, not over it, so it hides neither the disc's edge nor a scrollbar. -->
<div class="space-view">
<div
	class="canvas tool-{tool}"
	class:dragging={drag?.moved}
	class:panning={drag?.kind === 'pan'}
	class:making={tool === 'arrow' && pending !== null}
	class:hyperbolic
	bind:this={canvas}
	bind:clientWidth={width}
	bind:clientHeight={height}
	{onpointerdown}
	{onpointermove}
	{onpointerup}
	onpointercancel={onpointerup}
	{oncontextmenu}
	{ondblclick}
	style:background-size="{GRID_SPACING * bg.k}px {GRID_SPACING * bg.k}px"
	style:background-position="{bg.ox - SNAP * bg.k}px {bg.oy - SNAP * bg.k}px"
	role="application"
	aria-label="Space {info.name}"
>
	{#if hyperbolic}
		<canvas class="dots" bind:this={dotCanvas} style:width="{width}px" style:height="{height}px" aria-hidden="true"></canvas>
	{/if}
	{#if blend}
		<!-- Between two spaces: everything in screen coordinates, blended. -->
		<div class="blend" aria-hidden="true">
			{#each blend.cards as c (c.id)}
				{#if c.marker}
					<div
						class="placed marker"
						class:selected={selected.has(c.id)}
						style:transform="translate({c.x}px, {c.y}px)"
						style:opacity={c.opacity}
						style:width="{CARD_WIDTH * c.k}px"
						style:height="{(heights[c.id] ?? DEFAULT_HEIGHT) * c.k}px"
					></div>
				{:else}
					<div
						class="placed"
						class:selected={selected.has(c.id)}
						style:transform="translate({c.x}px, {c.y}px) scale({c.k})"
						style:opacity={c.opacity}
						style:width="{CARD_WIDTH}px"
						bind:offsetHeight={heights[c.id]}
					>
						<ItemCard item={itemById.get(c.id)!} />
					</div>
				{/if}
			{/each}
			<svg class="arrows" width="1" height="1">
				<defs>
					{#each ['head', 'head-sel'] as m (m)}
						<marker id="{m}-blend" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
							<path d="M0,0 L10,5 L0,10 z" class={m} />
						</marker>
					{/each}
				</defs>
				{#each blend.arrows as a (a.key)}
					{@const end = a.reversed ? headAtStart(a.style) : headAtEnd(a.style)}
					{@const begin = a.reversed ? headAtEnd(a.style) : headAtStart(a.style)}
					{@const head = a.sel ? 'url(#head-sel-blend)' : 'url(#head-blend)'}
					<g class="arrow" class:sel={a.sel} opacity={a.opacity}>
						<path
							class="line"
							d={a.d}
							stroke-width={2 * a.k}
							stroke-dasharray={isDashed(a.style) ? `${8 * a.k} ${6 * a.k}` : undefined}
							marker-end={end ? head : undefined}
							marker-start={begin ? head : undefined}
						/>
					</g>
				{/each}
			</svg>
		</div>
	{:else if hyper}
		<!-- Hyperbolic view: each card placed and sized on the canvas by itself. -->
		<div class="hyper">
			<div class="rim" style:width="{2 * alpha()}px" style:height="{2 * alpha()}px"></div>
			{#each stacked as id (id)}
				{@const item = itemById.get(id)!}
				{@const q = hyper.get(id)!}
				{#if q.marker}
					<div
						class="placed marker"
						class:selected={selected.has(id)}
						class:pending={pending === id}
						data-card={id}
						style:transform="translate({q.x}px, {q.y}px)"
						style:width="{q.w}px"
						style:height="{q.h}px"
						role="group"
						aria-label={item.title}
						title={item.title}
					></div>
				{:else}
					<div
						class="placed"
						class:selected={selected.has(id)}
						class:pending={pending === id}
						data-card={id}
						style:transform="translate({q.x}px, {q.y}px) scale({q.k})"
						style:width="{CARD_WIDTH}px"
						bind:offsetHeight={heights[id]}
						role="group"
						aria-label={item.title}
					>
						<ItemCard {item} href="/item/{id}/" draggable="false" tabindex={-1} title="Double-click to open" />
					</div>
				{/if}
			{/each}

			<!-- Arrows, in canvas pixels: line widths follow the cards they join. -->
			<svg class="arrows" width="1" height="1" aria-hidden="true">
				<defs>
					{#each ['head', 'head-sel'] as m (m)}
						<marker id="{m}-h{current}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
							<path d="M0,0 L10,5 L0,10 z" class={m} />
						</marker>
					{/each}
				</defs>
				{#each hyperArrows as { arrow, g, k } (arrow.id)}
					{@const sel = selectedArrows.has(arrow.id)}
					{@const head = `url(#${sel ? 'head-sel' : 'head'}-h${current})`}
					<g class="arrow" class:sel data-arrow={arrow.id}>
						<path class="hit" d={g.d} stroke-width={14} />
						<path
							class="line"
							d={g.d}
							style:stroke-width="{2 * k}px"
							stroke-dasharray={isDashed(arrow.style) ? `${8 * k} ${6 * k}` : undefined}
							marker-end={headAtEnd(arrow.style) ? head : undefined}
							marker-start={headAtStart(arrow.style) ? head : undefined}
						/>
						{#if sel && (tool === 'grab' || tool === 'arrow')}
							<circle class="handle" cx={g.handle.x} cy={g.handle.y} r={6} stroke-width={2}>
								<title>Drag to bend; double-click to straighten</title>
							</circle>
						{/if}
					</g>
				{/each}
				{#if tool === 'arrow' && pending !== null && hover && hyper.has(pending)}
					{@const r = hyper.get(pending)!}
					{@const h = toScreen(hover)}
					<line class="rubber" x1={r.x + r.w / 2} y1={r.y + r.h / 2} x2={h.x} y2={h.y} />
				{/if}
			</svg>
		</div>
	{:else}
	<div class="world" style:transform="translate({originX}px, {originY}px) scale({view.scale})">
		{#each stacked as id (id)}
			{@const item = itemById.get(id)!}
			<div
				class="placed"
				class:selected={selected.has(id)}
				class:pending={pending === id}
				data-card={id}
				style:left="{positions[id].x}px"
				style:top="{positions[id].y}px"
				style:width="{CARD_WIDTH}px"
				bind:offsetHeight={heights[id]}
				role="group"
				aria-label={item.title}
			>
				<ItemCard {item} href="/item/{id}/" draggable="false" tabindex={-1} title="Double-click to open" />
			</div>
		{/each}

		<!-- Arrows, drawn over the cards. Sizes are in world units, so they zoom with the cards. -->
		<svg class="arrows" width="1" height="1" aria-hidden="true">
			<defs>
				{#each ['head', 'head-sel'] as m (m)}
					<marker
						id="{m}-{current}"
						viewBox="0 0 10 10"
						refX="8"
						refY="5"
						markerWidth="5"
						markerHeight="5"
						orient="auto-start-reverse"
					>
						<path d="M0,0 L10,5 L0,10 z" class={m} />
					</marker>
				{/each}
			</defs>
			{#each arrowShapes as { arrow, g } (arrow.id)}
				{@const sel = selectedArrows.has(arrow.id)}
				{@const head = `url(#${sel ? 'head-sel' : 'head'}-${current})`}
				<g class="arrow" class:sel data-arrow={arrow.id}>
					<path class="hit" d={g.d} stroke-width={14 / view.scale} />
					<path
						class="line"
						d={g.d}
						stroke-dasharray={isDashed(arrow.style) ? '8 6' : undefined}
						marker-end={headAtEnd(arrow.style) ? head : undefined}
						marker-start={headAtStart(arrow.style) ? head : undefined}
					/>
					{#if sel && (tool === 'grab' || tool === 'arrow')}
						<circle class="handle" cx={g.handle.x} cy={g.handle.y} r={6 / view.scale} stroke-width={2 / view.scale}>
							<title>Drag to bend; double-click to straighten</title>
						</circle>
					{/if}
				</g>
			{/each}
			{#if tool === 'arrow' && pending !== null && hover && inSpace.has(pending)}
				{@const c = centerOf(pending)}
				<line class="rubber" x1={c.x} y1={c.y} x2={hover.x} y2={hover.y} />
			{/if}
		</svg>
	</div>
	{/if}

	{#if drag?.kind === 'sweep' && drag.moved}
		<div
			class="sweep"
			style:left="{Math.min(drag.sx, drag.x)}px"
			style:top="{Math.min(drag.sy, drag.y)}px"
			style:width="{Math.abs(drag.x - drag.sx)}px"
			style:height="{Math.abs(drag.y - drag.sy)}px"
		></div>
	{/if}

	{#if tool === 'folder'}
		<div class="panel" data-ui>
			<!-- The library's own views, at this tab's place, putting items on the space instead of opening them. -->
			<div class="panel-views">
				<LibraryViews
					mode="select"
					view={tab.view}
					place={tab.place}
					items={allItems}
					{dirs}
					onplace={(p) => setPlace(tab.view, p, true)}
					self={info.itemId}
					{inSpace}
					ontoggle={toggleItem}
					onaddall={addItems}
					onfolder={toggleFolder}
				/>
			</div>
		</div>
	{:else if !placed.length}
		<p class="hint" data-ui>
			This space is empty. Use the 📁 tool to put items on it.
		</p>
	{/if}

	<div class="palette" data-ui role="toolbar" aria-label="Tools">
		{#each tools as t (t.id)}
			<div class="slot">
				<button
					class="tool"
					aria-pressed={tool === t.id}
					title={t.label}
					aria-label={t.label}
					disabled={!t.ready}
					class:arrow-tool={t.id === 'arrow'}
					aria-haspopup={t.id === 'arrow' ? 'menu' : undefined}
					aria-expanded={t.id === 'arrow' ? arrowMenu : undefined}
					onclick={() => {
						if (t.id === 'arrow') arrowMenu = tool === 'arrow' ? !arrowMenu : true;
						setTool(t.id);
					}}
				>
					<svg viewBox="0 0 24 24" aria-hidden="true">
						{#if t.id === 'folder'}
							<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
						{:else if t.id === 'grab'}
							<path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8" />
							<path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-6-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15" />
						{:else if t.id === 'select'}
							<rect x="3" y="3" width="14" height="14" rx="1" stroke-dasharray="3 2.5" />
							<path d="M13 13l8 3-3.5 1.5L16 21z" />
						{:else}
							{@render arrowIcon(arrowStyle)}
						{/if}
					</svg>
				</button>
				{#if t.id === 'arrow' && arrowMenu}
				<div class="menu arrow-tool" role="menu" aria-label="Arrow style">
					{#each ARROW_STYLES as st (st)}
						<button
							role="menuitemradio"
							aria-checked={arrowStyle === st}
							onclick={() => {
								arrowStyle = st;
								arrowMenu = false;
							}}
						>
							<svg viewBox="0 0 24 24" aria-hidden="true">{@render arrowIcon(st)}</svg>
							{ARROW_LABELS[st]}
						</button>
					{/each}
				</div>
				{/if}
			</div>
		{/each}
		<div class="sep"></div>
		<button
			class="tool"
			aria-pressed={hyperbolic}
			title="Hyperbolic view: the whole space fits in a disc; cards shrink toward its rim the farther they are from the middle"
			aria-label="Hyperbolic view"
			onclick={toggleHyperbolic}
		>
			<svg viewBox="0 0 24 24" aria-hidden="true">
				<circle cx="12" cy="12" r="9" />
				<path d="M12 3v18M3 12h18M6 5.5c3 3.5 3 9.5 0 13M18 5.5c-3 3.5-3 9.5 0 13" />
			</svg>
		</button>
	</div>

	<div class="corner" data-ui>
		<!-- This space's tags (blending while moving between spaces). -->
		<ul class="space-tags" aria-label="Tags" style:height="{tagListHeight}px">
			{#each tagRows as t (t.tag.toLowerCase())}
				<li class="space-tag-row" style:transform="translateY({t.y}px)" style:opacity={t.opacity}>
					<button
						class="space-tag"
						aria-pressed={selectedTags.has(t.tag.toLowerCase())}
						disabled={!!nav}
						title="Select this tag (shift-click to add it): the dial then shows only spaces with everything selected"
						onclick={(e) => clickTag(t.tag, e)}>{t.tag}</button
					>
				</li>
			{/each}
		</ul>
	</div>

	{#if pickerOpen}
		<SpacePicker
			rows={allSpaces.map((id) => ({ id, name: store[id].info.name, cards: cardCount(store[id]), tags: store[id].info.tags }))}
			{current}
			onpick={(id) => {
				pickerOpen = false;
				switchTo(id);
			}}
			onclose={() => (pickerOpen = false)}
		/>
	{/if}

	<div class="status-area" data-ui>
		{#if detailsOpen}
			<SpaceDetails
				name={info.name}
				tags={ownTags}
				fixed={info.fileTags}
				editable={info.editable}
				description={info.description}
				itemHref="/item/{info.itemId}/"
				suggestions={tagSuggestions}
				summary={summary}
				onrename={rename}
				ontags={setTags}
				onnew={newSpace}
				selectedCount={placed.filter((id) => selected.has(id)).length}
				selectedTagCount={selectedTags.size}
				onswitch={() => {
					detailsOpen = false;
					pickerOpen = true;
				}}
				onclose={() => (detailsOpen = false)}
			/>
		{/if}
		<button
			class="status"
			aria-expanded={detailsOpen}
			title="Rename, tag, make a new space or switch spaces"
			onclick={() => (detailsOpen = !detailsOpen)}
		>
			<!-- While moving between spaces, the line rolls up from one space's name to the next and
			     the button resizes between their widths. -->
			<span
				class="roll"
				style:width={blend ? `${lerp(lineWidths[blend.A] ?? 0, lineWidths[blend.B] ?? 0, blend.s)}px` : undefined}
			>
				<span class="lines" style:transform={blend ? `translateY(${-blend.s * 1.5}em)` : undefined}>
					{#each nameLines as l (l.id)}
						<span class="line" bind:offsetWidth={lineWidths[l.id]}>
							<strong>{l.st.info.name}</strong>
							<span class="muted">
								{cardCount(l.st)} card{cardCount(l.st) === 1 ? '' : 's'}{#if !blend && status}{' · '}{status}{/if}
							</span>
						</span>
					{/each}
				</span>
			</span>
			{#if saveError}<span class="error">{saveError}</span>{/if}
		</button>
	</div>
</div>

	<!-- The navigator: drag down for the next space, up for the previous (the list wraps around). -->
	<div
		class="dial"
		class:active={nav?.dragging}
		class:single={order.length < 2}
		data-ui
		bind:clientHeight={dialHeight}
		onpointerdown={dialDown}
		onpointermove={dialMove}
		onpointerup={dialUp}
		onpointercancel={dialUp}
		onkeydown={dialKey}
		role="slider"
		tabindex="0"
		aria-label="Spaces: drag down for the next, up for the previous"
		aria-orientation="vertical"
		aria-valuemin={1}
		aria-valuemax={order.length}
		aria-valuenow={index + 1}
		aria-valuetext="{info.name} ({order.length} space{order.length === 1 ? '' : 's'}{filtering ? ' with the selection' : ''})"
		title="Drag down for the next space, up for the previous"
	>
		<span
			class="dial-count"
			class:filtered={filtering}
			title={filtering
				? `${order.length} of ${allSpaces.length} spaces have everything selected`
				: `${order.length} space${order.length === 1 ? '' : 's'}`}>{order.length}</span
		>
		<div
			class="ridges"
			style:background-position-y="{(nav ? nav.pos : index) * STEP * dialHeight}px"
		></div>
	</div>
</div>

<style>
	.space-view { --dial: 1.6rem; position: absolute; inset: 0; }
	.canvas {
		position: absolute;
		inset: 0 var(--dial) 0 0;
		overflow: hidden;
		user-select: none;
		touch-action: none;
		background-color: var(--bg);
		background-image: radial-gradient(circle, var(--border) 1px, transparent 1.2px);
		cursor: grab;
	}
	.canvas.panning.dragging { cursor: grabbing; }
	.world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
	.placed { position: absolute; }
	.tool-grab .placed { cursor: move; }
	.tool-select { cursor: crosshair; }
	.tool-select .placed { cursor: pointer; }
	.placed.selected :global(.item) { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent); }
	.placed.pending :global(.item) { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent); border-style: dashed; }
	.tool-arrow .placed { cursor: crosshair; }

	.arrows { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
	.arrow .hit { fill: none; stroke: transparent; pointer-events: stroke; cursor: pointer; }
	/* While an arrow is half-made, clicks are for picking its card, not for the arrows nearby. */
	.tool-arrow.making .arrow .hit, .tool-arrow.making .handle { pointer-events: none; }
	.arrow .line { fill: none; stroke: var(--muted); stroke-width: 2; }
	.arrow.sel .line { stroke: var(--accent); }
	.head { fill: var(--muted); }
	.head-sel { fill: var(--accent); }
	.handle { fill: var(--surface); stroke: var(--accent); pointer-events: all; cursor: grab; }
	.rubber { stroke: var(--accent); stroke-width: 2; stroke-dasharray: 6 5; }

	.slot { position: relative; }
	.menu {
		position: absolute; left: calc(100% + 0.7rem); top: -0.3rem; z-index: 3; display: flex; flex-direction: column;
		padding: 0.3rem; min-width: 12rem; background: var(--surface); border: 1px solid var(--border);
		border-radius: 10px; box-shadow: 0 4px 14px rgb(0 0 0 / 0.12);
	}
	.menu button {
		display: flex; align-items: center; gap: 0.6rem; padding: 0.35rem 0.6rem; border: 0; border-radius: 6px;
		background: transparent; color: var(--text); text-align: left; white-space: nowrap;
	}
	.menu button:hover { background: var(--bg); }
	.menu button[aria-checked='true'] { color: var(--accent); font-weight: 600; }
	.menu svg { width: 1.4rem; height: 1.4rem; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

	.sweep {
		position: absolute; pointer-events: none; border: 1px solid var(--accent);
		background: color-mix(in srgb, var(--accent) 12%, transparent); z-index: 1;
	}
	.placed :global(.item) { box-shadow: 0 1px 3px rgb(0 0 0 / 0.08); }
	/* Cards are links (for the context menu), but they don't light up like links on hover. */
	.placed:not(.selected):not(.pending) :global(a.item:hover) { border-color: var(--card-border); }

	.panel { position: absolute; inset: 0; overflow: auto; background: var(--bg); cursor: default; user-select: text; }
	/* Clear of the tool palette on the left. */
	.panel-views { padding: 1rem 1.25rem 3rem 5rem; max-width: 1200px; }
	.hint { position: absolute; left: 50%; top: 40%; transform: translateX(-50%); margin: 0; color: var(--muted); }

	.palette {
		position: absolute; left: 0.75rem; top: 0.75rem; display: flex; flex-direction: column; gap: 0.25rem;
		padding: 0.3rem; background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
		box-shadow: 0 2px 8px rgb(0 0 0 / 0.08); z-index: 2;
	}
	.tool {
		width: 2.4rem; height: 2.4rem; padding: 0.45rem; display: grid; place-items: center;
		background: transparent; border: 0; border-radius: 7px; color: var(--text);
	}
	.tool:hover:not(:disabled, [aria-pressed='true']) { background: var(--bg); }
	.tool[aria-pressed='true'] { background: var(--accent); color: var(--bg); }
	.tool:disabled { opacity: 0.35; cursor: not-allowed; }
	.tool svg { width: 100%; height: 100%; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

	.corner {
		position: absolute; right: 0.75rem; top: 0.75rem; z-index: 2; cursor: default;
		display: flex; flex-direction: column; align-items: flex-end; gap: 0.6rem;
	}
	.space-tags { list-style: none; margin: 0; padding: 0; position: relative; width: 100%; }
	.space-tag-row { position: absolute; right: 0; top: 0; }
	.space-tag {
		white-space: nowrap; color: var(--text); cursor: pointer; font: inherit; line-height: 1.5;
		font-size: 0.8rem; padding: 0.1rem 0.6rem; border-radius: 999px; background: var(--surface);
		border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border)); box-shadow: 0 1px 3px rgb(0 0 0 / 0.06);
	}
	.space-tag:hover { border-color: var(--accent); }
	.space-tag[aria-pressed='true'] { background: var(--accent); border-color: var(--accent); color: var(--bg); }
	.space-tag:disabled { opacity: 1; cursor: default; }
	.blend { position: absolute; inset: 0; pointer-events: none; }
	.blend .placed, .hyper .placed { left: 0; top: 0; transform-origin: 0 0; }
	.hyper { position: absolute; inset: 0; }
	.canvas.hyperbolic { background-image: none; }
	.dots { position: absolute; left: 0; top: 0; pointer-events: none; }
	/* The disc everything in the hyperbolic view is drawn in. */
	.rim {
		position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); border-radius: 50%;
		border: 1px dashed var(--border); pointer-events: none;
	}
	.placed.marker {
		background: var(--surface); border: 1px solid var(--card-border, var(--border)); border-radius: 3px;
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.1);
	}
	.placed.marker.selected, .placed.marker.pending { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
	.sep { height: 1px; margin: 0.15rem 0.3rem; background: var(--border); }

	.dial {
		position: absolute; top: 0; right: 0; bottom: 0; width: var(--dial); z-index: 3;
		background: var(--surface); border-left: 1px solid var(--border); cursor: ns-resize; touch-action: none;
	}
	.dial:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
	.dial.active { cursor: grabbing; }
	.ridges {
		position: absolute; inset: 2.2rem 0.3rem 0.5rem;
		background-image: repeating-linear-gradient(to bottom, var(--card-border) 0 1px, transparent 1px 10px);
		border-radius: 4px;
	}
	.dial.single { cursor: default; }
	.dial.single .ridges { opacity: 0.4; }
	.dial-count.filtered { color: var(--accent); font-weight: 700; }
	.dial-count {
		position: absolute; top: 0.5rem; left: 0; right: 0; text-align: center; font-size: 0.72rem;
		font-variant-numeric: tabular-nums; line-height: 1.1;
	}
	.roll { display: block; height: 1.5em; overflow: hidden; }
	.lines { display: flex; flex-direction: column; }
	.line { display: flex; gap: 0.6rem; align-items: baseline; height: 1.5em; width: max-content; white-space: nowrap; }

	.status-area {
		position: absolute; left: 0.75rem; bottom: 0.75rem; z-index: 2; display: flex; flex-direction: column;
		align-items: flex-start; gap: 0.5rem; max-width: calc(100% - 1.5rem);
	}
	.status {
		display: flex; gap: 0.6rem; align-items: center; flex-wrap: wrap; text-align: left; line-height: 1.5;
		padding: 0.3rem 0.7rem; font-size: 0.85rem; color: var(--text); background: var(--surface);
		border: 1px solid var(--border); border-radius: 8px;
	}
	.status:hover, .status[aria-expanded='true'] { border-color: var(--accent); }

</style>
