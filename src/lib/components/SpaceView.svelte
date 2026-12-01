<script lang="ts">
	import type { Snippet } from 'svelte';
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
		type Space,
		type SpaceArrow,
		type SpaceCard,
		type SpaceOp
	} from '#lib/types.ts';
	import FolderPicker from './FolderPicker.svelte';
	import ItemCard from './ItemCard.svelte';
	import SpaceDetails from './SpaceDetails.svelte';

	/**
	 * One space: an infinite canvas of cards. World coordinates are canvas pixels at scale 1; the
	 * view is the world point shown at the canvas center plus the scale, so a smaller window still
	 * opens centered on the same spot. Mount it inside {#key space.id} so switching spaces starts fresh.
	 */
	let {
		space,
		cards,
		arrows: initialArrows,
		items,
		tagSuggestions = [],
		switcher
	}: {
		space: Space;
		cards: SpaceCard[];
		arrows: SpaceArrow[];
		items: Item[];
		/** Tags used on other spaces. */
		tagSuggestions?: string[];
		switcher?: Snippet;
	} = $props();

	type Tool = 'folder' | 'grab' | 'select' | 'arrow';
	const CARD_WIDTH = 240;
	const DEFAULT_HEIGHT = 200; // until a card has been measured
	const MIN_SCALE = 0.05;
	const MAX_SCALE = 4;
	/** World distance between the backdrop's dots. Shift while dragging snaps to half of it. */
	const GRID_SPACING = 24;
	const SNAP = GRID_SPACING / 2;

	// Starting state, read once (this component is remounted for another space).
	function initial() {
		return {
			view: { scale: space.scale, cx: space.center_x, cy: space.center_y },
			positions: Object.fromEntries(cards.map((c) => [c.item_id, { x: c.x, y: c.y, z: c.z }])),
			arrows: initialArrows.map((a) => ({ ...a })),
			info: { name: space.name, tags: [...space.tags] }
		};
	}
	const start = initial();

	let tool = $state<Tool>('grab');
	/** The space's name and tags, as edited in the details dialog. */
	let info = $state(start.info);
	let detailsOpen = $state(false);
	let view = $state(start.view);
	let positions = $state<Record<number, { x: number; y: number; z: number }>>(start.positions);
	let heights = $state<Record<number, number>>({});
	/** Selected cards (item ids). */
	const selected = new SvelteSet<number>();
	let arrows = $state<SpaceArrow[]>(start.arrows);
	/** Selected arrows (arrow ids). */
	const selectedArrows = new SvelteSet<number>();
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

	const itemById = $derived(new Map(items.map((i) => [i.id, i])));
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

	// World <-> canvas (screen) coordinates.
	const toWorld = (sx: number, sy: number) => ({
		x: view.cx + (sx - width / 2) / view.scale,
		y: view.cy + (sy - height / 2) / view.scale
	});
	const originX = $derived(width / 2 - view.cx * view.scale);
	const originY = $derived(height / 2 - view.cy * view.scale);

	function local(e: { clientX: number; clientY: number }) {
		const r = canvas.getBoundingClientRect();
		return { x: e.clientX - r.left, y: e.clientY - r.top };
	}

	const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));

	/** Zoom to `scale`, keeping the world point under canvas point (sx, sy) where it is. */
	function zoomAt(scale: number, sx: number, sy: number, from = view) {
		const anchor = {
			x: from.cx + (sx - width / 2) / from.scale,
			y: from.cy + (sy - height / 2) / from.scale
		};
		const s = clampScale(scale);
		view = { scale: s, cx: anchor.x - (sx - width / 2) / s, cy: anchor.y - (sy - height / 2) / s };
	}

	// --- Saving -------------------------------------------------------------------------------

	let saveError = $state('');
	async function send(op: SpaceOp): Promise<{ id?: number }> {
		try {
			const res = await fetch(`/spaces/${space.id}`, {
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

	let viewTimer: ReturnType<typeof setTimeout> | undefined;
	function saveViewSoon() {
		clearTimeout(viewTimer);
		viewTimer = setTimeout(saveView, 400);
	}
	function saveView() {
		clearTimeout(viewTimer);
		viewTimer = undefined;
		void send({ op: 'view', scale: view.scale, center_x: view.cx, center_y: view.cy });
	}
	// Don't lose the last pan or zoom when leaving the page.
	$effect(() => () => {
		if (viewTimer) saveView();
	});

	function savePositions(ids: number[]) {
		void send({ op: 'place', cards: ids.map((id) => ({ item_id: id, ...positions[id] })) });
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

	/** A free spot for a new card, as close to the middle of the view as possible. */
	function freeSpot(): { x: number; y: number } {
		const gap = 24;
		const stepX = CARD_WIDTH + gap;
		const stepY = DEFAULT_HEIGHT + gap;
		const ox = view.cx - CARD_WIDTH / 2;
		const oy = view.cy - DEFAULT_HEIGHT / 2;
		const rects = placed.map(rectOf);
		const free = (x: number, y: number) =>
			rects.every(
				(r) => x + CARD_WIDTH + gap <= r.x || r.x + r.w + gap <= x || y + DEFAULT_HEIGHT + gap <= r.y || r.y + r.h + gap <= y
			);
		// Grid cells in rings around the middle, nearest first, starting to the right and going clockwise.
		const angle = (i: number, j: number) => (Math.atan2(j, i) + 2 * Math.PI) % (2 * Math.PI);
		for (let ring = 0; ring < 100; ring++) {
			const cells: [number, number][] = [];
			for (let j = -ring; j <= ring; j++)
				for (let i = -ring; i <= ring; i++)
					if (Math.max(Math.abs(i), Math.abs(j)) === ring) cells.push([i, j]);
			cells.sort(([a, b], [c, d]) => a * a + b * b - (c * c + d * d) || angle(a, b) - angle(c, d));
			for (const [i, j] of cells) {
				const x = ox + i * stepX;
				const y = oy + j * stepY;
				if (free(x, y)) return { x, y };
			}
		}
		return { x: ox, y: oy };
	}

	/** Take cards off this space (the items stay in the library). */
	function removeCards(ids: number[]) {
		if (!ids.length) return;
		for (const id of ids) {
			delete positions[id];
			selected.delete(id);
		}
		// Their arrows go too (the database does the same).
		const gone = new Set(ids);
		arrows = arrows.filter((a) => !gone.has(a.from_item) && !gone.has(a.to_item));
		void send({ op: 'remove', item_ids: ids });
	}

	function removeArrows(ids: number[]) {
		if (!ids.length) return;
		const gone = new Set(ids);
		arrows = arrows.filter((a) => !gone.has(a.id));
		for (const id of ids) selectedArrows.delete(id);
		void send({ op: 'unarrow', ids });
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

	function toggleItem(item: Item, add: boolean) {
		if (add) {
			positions[item.id] = { ...freeSpot(), z: topZ() + 1 };
			savePositions([item.id]);
		} else {
			removeCards([item.id]);
		}
	}

	/** Cards whose rectangles overlap the world-space rectangle between two corners. */
	function cardsIn(a: { x: number; y: number }, b: { x: number; y: number }): number[] {
		const left = Math.min(a.x, b.x);
		const right = Math.max(a.x, b.x);
		const top = Math.min(a.y, b.y);
		const bottom = Math.max(a.y, b.y);
		return placed.filter((id) => {
			const r = rectOf(id);
			return r.x < right && r.x + r.w > left && r.y < bottom && r.y + r.h > top;
		});
	}

	/** Select cards; without `append`, this replaces the selection (arrows included). */
	function select(ids: Iterable<number>, append: boolean) {
		if (!append) {
			selected.clear();
			selectedArrows.clear();
		}
		for (const id of ids) selected.add(id);
	}

	function setTool(t: Tool) {
		tool = t;
		pending = null;
		hover = null;
		if (t !== 'arrow') arrowMenu = false;
	}

	// --- Pointer gestures ---------------------------------------------------------------------

	type Drag =
		| { kind: 'pan'; sx: number; sy: number; from: typeof view; moved: boolean }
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
		  };
	let drag = $state<Drag | null>(null);

	function onpointerdown(e: PointerEvent) {
		const target = e.target as Element;
		if (!target.closest('.arrow-tool')) arrowMenu = false;
		if (!target.closest('.status-area')) detailsOpen = false;
		if (e.button !== 0 || tool === 'folder') return;
		if (target.closest('[data-ui]')) return;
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
				drag = { kind: 'cards', sx: p.x, sy: p.y, ids, moved: false, from, anchor: cardId, last: p };
			} else {
				drag = { kind: 'pan', sx: p.x, sy: p.y, from: { ...view }, moved: false };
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
			if (cardId === null) {
				// Empty canvas: drag to pan; a click cancels a half-made arrow.
				drag = { kind: 'pan', sx: p.x, sy: p.y, from: { ...view }, moved: false };
			} else if (pending === null) {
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
			view = { ...drag.from, cx: drag.from.cx - dx / drag.from.scale, cy: drag.from.cy - dy / drag.from.scale };
		} else if (drag.kind === 'sweep') {
			drag.x = p.x;
			drag.y = p.y;
			select([...drag.base, ...cardsIn(toWorld(drag.sx, drag.sy), toWorld(p.x, p.y))], false);
		} else if (drag.kind === 'bend') {
			// The curve's middle moves half as far as its control point, so move that twice as far.
			const a = drag.arrow;
			const control = { x: drag.from.x + (2 * dx) / view.scale, y: drag.from.y + (2 * dy) / view.scale };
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

	function onpointerup() {
		if (!drag) return;
		if (drag.kind === 'cards') {
			const d = drag;
			const changed = d.ids.filter((id) => d.moved || positions[id].z !== d.from[id].z);
			if (changed.length) savePositions(changed);
		} else if (drag.kind === 'bend') {
			if (drag.moved) saveBend(drag.arrow);
		} else if (drag.moved) {
			if (drag.kind !== 'sweep') saveViewSoon();
		} else if (drag.kind === 'pan' && tool === 'arrow') {
			pending = null; // a click on empty canvas cancels a half-made arrow
		} else if (drag.kind === 'pan' || drag.kind === 'sweep') {
			// A click on empty canvas: clear the selection (shift-click keeps it).
			select(drag.kind === 'sweep' ? drag.base : [], false);
		}
		drag = null;
	}

	/** Trackpad: two-finger scroll pans; pinch (ctrl+wheel in Chrome and Firefox) zooms. */
	function onwheel(e: WheelEvent) {
		if (tool === 'folder') return;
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
		// Typing in a field or the details dialog isn't a canvas shortcut.
		if ((e.target as Element).closest('input, textarea, select, [role=dialog]')) return;
		if (detailsOpen && e.key === 'Escape') {
			detailsOpen = false;
			return;
		}
		if (tool === 'folder') {
			if (e.key === 'Escape') setTool('grab');
			return;
		}
		const cut = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'x';
		if (e.key === 'Delete' || e.key === 'Backspace' || cut) {
			if (!selected.size && !selectedArrows.size) return;
			e.preventDefault();
			removeArrows([...selectedArrows]);
			removeCards([...selected]);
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
	function setTags(tags: string[]) {
		info.tags = [...tags].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
		void send({ op: 'tags', tags });
	}
	/** Copy this space (saving the current view first, so the copy opens the same way) and go to it. */
	async function duplicate() {
		if (viewTimer) {
			clearTimeout(viewTimer);
			viewTimer = undefined;
		}
		await send({ op: 'view', scale: view.scale, center_x: view.cx, center_y: view.cy });
		const { id } = await send({ op: 'duplicate' });
		if (id !== undefined) await goto(`/?space=${id}`);
	}
	const summary = $derived(
		`${placed.length} card${placed.length === 1 ? '' : 's'} · ${arrowShapes.length} arrow${arrowShapes.length === 1 ? '' : 's'}`
	);

	function straighten(arrow: SpaceArrow) {
		if (tool !== 'grab') return;
		setBend(arrow, null);
		saveBend(arrow);
	}

	const status = $derived.by(() => {
		if (tool === 'arrow')
			return pending === null
				? `Click the first card for a new ${ARROW_LABELS[arrowStyle].toLowerCase()}`
				: 'Now click the card it goes to — Escape cancels';
		const parts = [];
		if (selected.size) parts.push(`${selected.size} card${selected.size === 1 ? '' : 's'}`);
		if (selectedArrows.size) parts.push(`${selectedArrows.size} arrow${selectedArrows.size === 1 ? '' : 's'}`);
		if (!parts.length) return '';
		const what = selected.size + selectedArrows.size === 1 ? 'it' : 'them';
		return `${parts.join(' and ')} selected — Delete or ⌘X takes ${what} off this space`;
	});
</script>

{#snippet arrowIcon(style: ArrowStyle)}
	<path d="M5 19L19 5" stroke-dasharray={isDashed(style) ? '3 3' : undefined} />
	{#if headAtEnd(style)}<path d="M12 5h7v7" />{/if}
	{#if headAtStart(style)}<path d="M12 19H5v-7" />{/if}
{/snippet}

<svelte:window {onkeydown} onkeyup={onShift} />

<div
	class="canvas tool-{tool}"
	class:dragging={drag?.moved}
	class:panning={drag?.kind === 'pan'}
	bind:this={canvas}
	bind:clientWidth={width}
	bind:clientHeight={height}
	{onpointerdown}
	{onpointermove}
	{onpointerup}
	onpointercancel={onpointerup}
	style:background-size="{GRID_SPACING * view.scale}px {GRID_SPACING * view.scale}px"
	style:background-position="{originX - SNAP * view.scale}px {originY - SNAP * view.scale}px"
	role="application"
	aria-label="Space {info.name}"
>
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
				ondblclick={() => goto(`/item/${id}`)}
				role="group"
				aria-label={item.title}
			>
				<ItemCard {item} title="Double-click to open" />
			</div>
		{/each}

		<!-- Arrows, drawn over the cards. Sizes are in world units, so they zoom with the cards. -->
		<svg class="arrows" width="1" height="1" aria-hidden="true">
			<defs>
				{#each ['head', 'head-sel'] as m (m)}
					<marker
						id="{m}-{space.id}"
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
				{@const head = `url(#${sel ? 'head-sel' : 'head'}-${space.id})`}
				<g class="arrow" class:sel data-arrow={arrow.id} ondblclick={() => straighten(arrow)} role="none">
					<path class="hit" d={g.d} stroke-width={14 / view.scale} />
					<path
						class="line"
						d={g.d}
						stroke-dasharray={isDashed(arrow.style) ? '8 6' : undefined}
						marker-end={headAtEnd(arrow.style) ? head : undefined}
						marker-start={headAtStart(arrow.style) ? head : undefined}
					/>
					{#if sel && tool === 'grab'}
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
			<FolderPicker {items} {inSpace} ontoggle={toggleItem} />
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
	</div>

	<div class="corner" data-ui>
		{@render switcher?.()}
		<!-- This space's tags; navigation will let you pick them to find related spaces. -->
		{#if info.tags.length}
			<ul class="space-tags" aria-label="Tags">
				{#each info.tags as tag (tag)}<li class="space-tag">{tag}</li>{/each}
			</ul>
		{/if}
	</div>

	<div class="status-area" data-ui>
		{#if detailsOpen}
			<SpaceDetails
				name={info.name}
				tags={info.tags}
				suggestions={tagSuggestions}
				summary={summary}
				onrename={rename}
				ontags={setTags}
				onduplicate={duplicate}
				onclose={() => (detailsOpen = false)}
			/>
		{/if}
		<button
			class="status"
			aria-expanded={detailsOpen}
			title="Rename, tag or duplicate this space"
			onclick={() => (detailsOpen = !detailsOpen)}
		>
			<strong>{info.name}</strong>
			<span class="muted">
				{placed.length} card{placed.length === 1 ? '' : 's'}{#if status}{' · '}{status}{/if}
			</span>
			{#if saveError}<span class="error">{saveError}</span>{/if}
		</button>
	</div>
</div>

<style>
	.canvas {
		position: absolute;
		inset: 0;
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
	.tool-arrow .arrow .hit { pointer-events: none; }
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

	.panel { position: absolute; inset: 0; overflow: auto; background: var(--bg); cursor: default; user-select: text; }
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
	.space-tags { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; align-items: flex-end; gap: 0.3rem; }
	.space-tag {
		font-size: 0.8rem; padding: 0.1rem 0.6rem; border-radius: 999px; background: var(--surface);
		border: 1px solid color-mix(in srgb, var(--accent) 35%, var(--border)); box-shadow: 0 1px 3px rgb(0 0 0 / 0.06);
	}
	.status-area {
		position: absolute; left: 0.75rem; bottom: 0.75rem; z-index: 2; display: flex; flex-direction: column;
		align-items: flex-start; gap: 0.5rem; max-width: calc(100% - 1.5rem);
	}
	.status {
		display: flex; gap: 0.6rem; align-items: baseline; flex-wrap: wrap; text-align: left;
		padding: 0.3rem 0.7rem; font-size: 0.85rem; color: var(--text); background: var(--surface);
		border: 1px solid var(--border); border-radius: 8px;
	}
	.status:hover, .status[aria-expanded='true'] { border-color: var(--accent); }

</style>
