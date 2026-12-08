import { db, getItem, getMeta, itemTags, setItemTags, setMeta } from './db';
import type { LibraryView, Place } from '#lib/browse.ts';
import { folderOf } from '#lib/browse.ts';
import { locateFileSync } from './paths';
import { createSpace as createSpaceFile, renameSpace } from './spacefiles';
import {
	ARROW_STYLES,
	type Space,
	type SpaceArrow,
	type PastedArrow,
	type SpaceCard,
	type SpaceOp,
	type Tree
} from '#lib/types.ts';
import { cleanTags } from '#lib/tags.ts';
import { recordDelete, recordMove, recordPanelAdd, recordPanelRemove, recordPaste, recordSpaceTags, spaceTagsBefore } from './undo';
import { CARD_WIDTH, DEFAULT_HEIGHT, freeSpot } from '#lib/spots.ts';

type SpaceRow = Omit<Space, 'tags' | 'fileTags' | 'editable'> & { tree: Tree | null; file_path: string | null };

// A space is shown while its item is in the library and its file can be found, like any item.
const SPACE_SQL = `SELECT s.id, s.item_id, s.slug, i.title AS name, i.tree, i.file_path, s.scale, s.center_x, s.center_y
	FROM spaces s JOIN items i ON i.id = s.item_id WHERE i.removed_at IS NULL`;

function fromRow(row: SpaceRow): Space {
	const tags = itemTags(row.item_id);
	const { tree, file_path: _path, ...rest } = row;
	return {
		...rest,
		tags: tags.map((t) => t.tag).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })),
		fileTags: tags.filter((t) => t.fromFile).map((t) => t.tag),
		editable: tree !== 'unmanaged'
	};
}
const shown = (row: SpaceRow) => locateFileSync(row) !== null;

export function listSpaces(): Space[] {
	return (db.prepare(`${SPACE_SQL} ORDER BY s.id`).all() as SpaceRow[]).filter(shown).map(fromRow);
}

export function getSpace(id: number): Space | undefined {
	const row = db.prepare(`${SPACE_SQL} AND s.id = ?`).get(id) as SpaceRow | undefined;
	return row && shown(row) ? fromRow(row) : undefined;
}

/**
 * The space an address names: `?space=shortwave-design`, by slug, or (as addresses used to)
 * `?space=1`, by id.
 */
export function findSpace(param: string): Space | undefined {
	if (/^\d+$/.test(param)) return getSpace(Number(param));
	const id = db.prepare(`SELECT id FROM spaces WHERE slug = ?`).pluck().get(param) as number | undefined;
	return id === undefined ? undefined : getSpace(id);
}

/** A space's address: by its slug. */
export const spaceUrl = (slug: string) => `/?space=${encodeURIComponent(slug)}`;

/** A new, empty space, its file in `folder` of data/managed. */
export function createSpace(name: string, folder = ''): Space {
	return getSpace(createSpaceFile(cleanName(name), folder))!;
}

/** The space last viewed, else the first one (creating one if there are none yet). */
export function defaultSpace(): Space {
	const last = Number(getMeta('last_space'));
	return (last && getSpace(last)) || listSpaces()[0] || createSpace('Home', 'spaces');
}

/**
 * Remember the Library page last viewed (its query string, e.g. "space=shortwave-design" or
 * "view=grid&dir=shortwave"), so the Library link comes back to it, and the space if it's one.
 */
export function rememberLibraryPage(query: string, spaceId?: number) {
	setMeta('last_library', query);
	if (spaceId !== undefined) setMeta('last_space', String(spaceId));
}

/** The Library page last viewed, as a query string, if any. */
export const lastLibraryPage = () => getMeta('last_library');

/**
 * The last place in the library any tab used, with its view (JSON: see parsePlace in browse.ts):
 * where a new tab starts.
 */
/** The items with a card on some space (a removed item keeps its cards, to come back to). */
export const itemsOnSpaces = (): number[] => db.prepare(`SELECT DISTINCT item_id FROM space_cards`).pluck().all() as number[];

export const lastPlace = () => getMeta('last_place') ?? null;
export function rememberPlace(view: LibraryView, place: Place) {
	setMeta('last_place', JSON.stringify({ view, place }));
}

/**
 * Each space with a label that tells it apart: its name, or, when another space has the same name
 * (ignoring case), its name and number, "Home (#3)". The item page picks spaces by label.
 */
export function spaceLabels(): { id: number; slug: string; name: string; label: string }[] {
	const spaces = listSpaces()
		.map((s) => ({ id: s.id, slug: s.slug, name: s.name }))
		.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id - b.id);
	const count = new Map<string, number>();
	for (const s of spaces) count.set(s.name.toLowerCase(), (count.get(s.name.toLowerCase()) ?? 0) + 1);
	return spaces.map((s) => ({ ...s, label: count.get(s.name.toLowerCase())! > 1 ? `${s.name} (#${s.id})` : s.name }));
}

/** The spaces an item is on, with how many arrows it has on each. */
export function itemSpaces(itemId: number): { id: number; arrows: number }[] {
	return db
		.prepare(
			`SELECT c.space_id AS id,
			        (SELECT count(*) FROM space_arrows a
			         WHERE a.space_id = c.space_id AND (a.from_item = c.item_id OR a.to_item = c.item_id)) AS arrows
			 FROM space_cards c WHERE c.item_id = ?`
		)
		.all(itemId) as { id: number; arrows: number }[];
}

/**
 * Put an item on exactly these spaces, given by label (see spaceLabels): it's taken off the others
 * (with its arrows there), and a label that's no space's makes a new space of that name. A card
 * put on a space goes in the free spot nearest the middle of the space's view, on top, and the
 * last space it's put on becomes the one the Spaces button opens. Returns the spaces it made.
 */
export function setItemSpaces(itemId: number, labels: string[]): number[] {
	return db.transaction(() => {
		const made: number[] = [];
		const item = getItem(itemId);
		const byLabel = new Map(spaceLabels().map((s) => [s.label.toLowerCase(), s.id]));
		// Checked before any space is made: a new space's file is written straight away.
		if (item?.space_id && labels.some((l) => byLabel.get(cleanName(l).toLowerCase()) === item.space_id))
			throw new Error('A space can’t be put on itself.');
		// In the order given: the newest label comes last.
		const wanted = new Set<number>();
		for (const label of labels) {
			const name = cleanName(label);
			let id = byLabel.get(name.toLowerCase());
			if (id === undefined) {
				// A new space's file goes beside the item's (in data/managed).
				id = createSpace(name, item ? folderOf(item) : '').id;
				made.push(id);
				byLabel.set(name.toLowerCase(), id);
			}
			wanted.add(id);
		}
		let last: number | undefined;
		const on = new Set(itemSpaces(itemId).map((s) => s.id));
		const remove = db.prepare(`DELETE FROM space_cards WHERE space_id = ? AND item_id = ?`);
		for (const id of on) if (!wanted.has(id)) remove.run(id, itemId);
		const place = db.prepare(`INSERT INTO space_cards (space_id, item_id, x, y, z) VALUES (?, ?, ?, ?, ?)`);
		for (const id of wanted) {
			if (on.has(id)) continue;
			const space = getSpace(id)!;
			const cards = spaceCards(id);
			// Cards on the canvas are as tall as their content; here they're all taken as the default.
			const rects = cards.map((c) => ({ x: c.x, y: c.y, w: CARD_WIDTH, h: DEFAULT_HEIGHT }));
			const { x, y } = freeSpot(rects, space.center_x, space.center_y, CARD_WIDTH, DEFAULT_HEIGHT);
			place.run(id, itemId, x, y, Math.max(0, ...cards.map((c) => c.z)) + 1);
			last = id;
		}
		if (last !== undefined) setMeta('last_space', String(last));
		return made;
	})();
}

export function spaceCards(spaceId: number): SpaceCard[] {
	return db
		.prepare(`SELECT item_id, x, y, z FROM space_cards WHERE space_id = ? ORDER BY z, item_id`)
		.all(spaceId) as SpaceCard[];
}

export function spaceArrows(spaceId: number): SpaceArrow[] {
	return db
		.prepare(
			`SELECT id, from_item, to_item, style, bend_x, bend_y FROM space_arrows WHERE space_id = ?`
		)
		.all(spaceId) as SpaceArrow[];
}

function cleanName(name: unknown): string {
	const n = typeof name === 'string' ? name.trim().slice(0, 200) : '';
	if (!n) throw new Error('A space needs a name.');
	return n;
}

/**
 * A new space in data/managed/spaces, opening at `view`, with `cards` in their places, the arrows
 * among them, and `tags`: "New space" on a space, taking its selection along. Returns its id.
 */
function newSpace(
	name: string,
	view: { scale: number; center_x: number; center_y: number },
	cards: SpaceCard[],
	arrows: PastedArrow[],
	tags: string[]
): number {
	if (!view || !finite(view.scale) || view.scale <= 0 || !finite(view.center_x) || !finite(view.center_y))
		throw new Error('Bad view.');
	// Checked before the space's file is written, so a bad request leaves nothing behind.
	if (!Array.isArray(cards) || !Array.isArray(arrows)) throw new Error('Bad cards.');
	for (const c of cards)
		if (!Number.isInteger(c.item_id) || !finite(c.x) || !finite(c.y) || !Number.isInteger(c.z)) throw new Error('Bad card.');
	const id = createSpace(name, 'spaces').id;
	db.prepare(`UPDATE spaces SET scale = ?, center_x = ?, center_y = ? WHERE id = ?`).run(view.scale, view.center_x, view.center_y, id);
	paste(id, cards, arrows);
	// As tags added in the app (its file has none yet).
	if (tags.length) setItemTags(getSpace(id)!.item_id, tags, false);
	return id;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/**
 * Paste cards and arrows onto a space, in one go. A card already there stays where it is. An
 * arrow is added if both its cards are now on the space and they aren't already joined the same
 * way. Returns the new arrows' ids, in order, null for those not added.
 */
function paste(spaceId: number, cards: SpaceCard[], arrows: PastedArrow[]): (number | null)[] {
	if (!Array.isArray(cards) || !Array.isArray(arrows)) throw new Error('Bad paste.');
	const add = db.prepare(`INSERT OR IGNORE INTO space_cards (space_id, item_id, x, y, z) VALUES (?, ?, ?, ?, ?)`);
	const onSpace = db.prepare(`SELECT 1 FROM space_cards WHERE space_id = ? AND item_id = ?`).pluck();
	const joined = db
		.prepare(`SELECT 1 FROM space_arrows WHERE space_id = ? AND from_item = ? AND to_item = ?`)
		.pluck();
	const arrow = db.prepare(
		`INSERT INTO space_arrows (space_id, from_item, to_item, style, bend_x, bend_y) VALUES (?, ?, ?, ?, ?, ?)`
	);
	return db.transaction(() => {
		for (const c of cards) {
			if (!Number.isInteger(c.item_id) || !finite(c.x) || !finite(c.y) || !Number.isInteger(c.z))
				throw new Error('Bad card.');
			add.run(spaceId, c.item_id, c.x, c.y, c.z);
		}
		return arrows.map((a) => {
			if (!(ARROW_STYLES as readonly string[]).includes(a.style)) throw new Error('Bad arrow style.');
			const bent = finite(a.bend_x) && finite(a.bend_y);
			if (a.from_item === a.to_item || !onSpace.get(spaceId, a.from_item) || !onSpace.get(spaceId, a.to_item)) return null;
			if (joined.get(spaceId, a.from_item, a.to_item)) return null;
			return Number(
				arrow.run(spaceId, a.from_item, a.to_item, a.style, bent ? a.bend_x : null, bent ? a.bend_y : null).lastInsertRowid
			);
		});
	})();
}
/** The items with cards on a space. */
const cardsOn = (spaceId: number) =>
	db.prepare(`SELECT item_id FROM space_cards WHERE space_id = ?`).pluck().all(spaceId) as number[];
const ids = (v: unknown): number[] =>
	Array.isArray(v) && v.every((n) => Number.isInteger(n)) ? (v as number[]) : [];

/** Put cards on a space at these places, or move them there if they're on it already. */
function placeCards(spaceId: number, cards: SpaceCard[] | undefined) {
	const place = db.prepare(
		`INSERT INTO space_cards (space_id, item_id, x, y, z) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT (space_id, item_id) DO UPDATE SET x = excluded.x, y = excluded.y, z = excluded.z`
	);
	db.transaction(() => {
		for (const c of cards ?? []) {
			if (!Number.isInteger(c.item_id) || !finite(c.x) || !finite(c.y) || !Number.isInteger(c.z))
				throw new Error('Bad card.');
			place.run(spaceId, c.item_id, c.x, c.y, c.z);
		}
	})();
}

/**
 * Apply one change from the canvas. Returns the new arrow's id for `arrow`, the new arrows' for
 * `paste`, and for an undoable change, its undo record.
 */
export function applySpaceOp(
	spaceId: number,
	op: SpaceOp
): { id?: number; arrow_ids?: (number | null)[]; undo?: string } {
	switch (op.op) {
		case 'view':
			if (!finite(op.scale) || op.scale <= 0 || !finite(op.center_x) || !finite(op.center_y))
				throw new Error('Bad view.');
			db.prepare(`UPDATE spaces SET scale = ?, center_x = ?, center_y = ? WHERE id = ?`).run(
				op.scale, op.center_x, op.center_y, spaceId
			);
			return {};
		case 'move':
			return db.transaction(() => {
				const undo = recordMove(spaceId, ids((op.cards ?? []).map((c) => c.item_id)), op.after);
				placeCards(spaceId, op.cards);
				return { undo };
			})();
		case 'place':
			return db.transaction(() => {
				const undo =
					op.panel === undefined
						? undefined
						: recordPanelAdd(spaceId, ids((op.cards ?? []).map((c) => c.item_id)), op.panel);
				placeCards(spaceId, op.cards);
				return { undo };
			})();
		case 'remove': {
			const remove = db.prepare(`DELETE FROM space_cards WHERE space_id = ? AND item_id = ?`);
			return db.transaction(() => {
				const undo = op.panel === undefined ? undefined : recordPanelRemove(spaceId, ids(op.item_ids), op.panel);
				ids(op.item_ids).forEach((id) => remove.run(spaceId, id));
				return { undo };
			})();
		}
		case 'arrow': {
			if (!(ARROW_STYLES as readonly string[]).includes(op.style)) throw new Error('Bad arrow style.');
			if (op.from_item === op.to_item) throw new Error('An arrow needs two different cards.');
			const id = db
				.prepare(`INSERT INTO space_arrows (space_id, from_item, to_item, style) VALUES (?, ?, ?, ?)`)
				.run(spaceId, op.from_item, op.to_item, op.style).lastInsertRowid;
			return { id: Number(id) };
		}
		case 'bend': {
			const straight = op.bend_x === null || op.bend_y === null;
			if (!straight && (!finite(op.bend_x) || !finite(op.bend_y))) throw new Error('Bad bend.');
			db.prepare(`UPDATE space_arrows SET bend_x = ?, bend_y = ? WHERE id = ? AND space_id = ?`).run(
				straight ? null : op.bend_x, straight ? null : op.bend_y, op.id, spaceId
			);
			return {};
		}
		case 'delete': {
			// Delete or ⌘X on the canvas: cards (their arrows go with them) and arrows, as one change.
			const items = ids(op.item_ids);
			const arrows = ids(op.arrow_ids);
			const card = db.prepare(`DELETE FROM space_cards WHERE space_id = ? AND item_id = ?`);
			const arrow = db.prepare(`DELETE FROM space_arrows WHERE id = ? AND space_id = ?`);
			return db.transaction(() => {
				const undo = recordDelete(spaceId, items, arrows);
				arrows.forEach((id) => arrow.run(id, spaceId));
				items.forEach((id) => card.run(spaceId, id));
				return { undo };
			})();
		}
		case 'rename':
			renameSpace(spaceId, cleanName(op.name));
			return {};
		case 'tags': {
			// The tags added in the app: those from the file's front matter stay, whatever is sent.
			const space = getSpace(spaceId);
			if (!space) throw new Error('No such space.');
			const fixed = new Set(space.fileTags.map((t) => t.toLowerCase()));
			const tags = cleanTags(op.tags).filter((t) => !fixed.has(t.toLowerCase()));
			const undo = recordSpaceTags(spaceId, op.after);
			setItemTags(space.item_id, tags, false);
			return { undo };
		}
		case 'newSpace':
			return { id: newSpace(cleanName(op.name), op.view, op.cards, op.arrows, cleanTags(op.tags ?? [])) };
		case 'paste':
			return db.transaction(() => {
				const space = getSpace(spaceId);
				if (!space) throw new Error('No such space.');
				// The cards it puts on (not those already here, which stay put): undoing takes these off.
				const before = new Set(cardsOn(spaceId));
				const arrow_ids = paste(spaceId, op.cards, op.arrows);
				const added = (Array.isArray(op.cards) ? op.cards : []).map((c) => c.item_id).filter((id) => !before.has(id));
				// Tags it hasn't got, as tags added in the app.
				const has = new Set(space.tags.map((t) => t.toLowerCase()));
				const newTags = cleanTags(op.tags ?? []).filter((t) => !has.has(t.toLowerCase()));
				let tagsBefore: string[] | undefined;
				if (newTags.length) {
					tagsBefore = spaceTagsBefore(spaceId);
					setItemTags(space.item_id, [...tagsBefore, ...newTags], false);
				}
				const undo = recordPaste(spaceId, [...new Set(added)], arrow_ids.filter((id): id is number => id !== null), tagsBefore);
				return { arrow_ids, undo };
			})();
		case 'visited':
			rememberLibraryPage(`space=${encodeURIComponent(getSpace(spaceId)?.slug ?? String(spaceId))}`, spaceId);
			return {};
		default:
			throw new Error('Unknown change.');
	}
}
