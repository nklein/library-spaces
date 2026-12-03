import { db, getMeta, setMeta } from './db';
import {
	ARROW_STYLES,
	type Space,
	type SpaceArrow,
	type PastedArrow,
	type SpaceCard,
	type SpaceOp
} from '#lib/types.ts';

type SpaceRow = Omit<Space, 'tags'>;

const tagsOf = db.prepare(`SELECT tag FROM space_tags WHERE space_id = ? ORDER BY tag COLLATE NOCASE`).pluck();
const withTags = (row: SpaceRow): Space => ({ ...row, tags: tagsOf.all(row.id) as string[] });

export function listSpaces(): Space[] {
	const rows = db
		.prepare(`SELECT id, name, scale, center_x, center_y FROM spaces ORDER BY id`)
		.all() as SpaceRow[];
	return rows.map(withTags);
}

export function getSpace(id: number): Space | undefined {
	const row = db
		.prepare(`SELECT id, name, scale, center_x, center_y FROM spaces WHERE id = ?`)
		.get(id) as SpaceRow | undefined;
	return row && withTags(row);
}

export function createSpace(name: string, tags: string[] = []): Space {
	const id = db.transaction(() => {
		const id = Number(db.prepare(`INSERT INTO spaces (name) VALUES (?)`).run(name).lastInsertRowid);
		const addTag = db.prepare(`INSERT OR IGNORE INTO space_tags (space_id, tag) VALUES (?, ?)`);
		for (const tag of tags) addTag.run(id, tag);
		return id;
	})();
	return getSpace(id)!;
}

/** The space last viewed, else the first one (creating one if there are none yet). */
export function defaultSpace(): Space {
	const last = Number(getMeta('last_space'));
	return (last && getSpace(last)) || listSpaces()[0] || createSpace('Home');
}

/**
 * Remember the Library page last viewed (its query string, e.g. "space=3" or
 * "view=grid&dir=shortwave"), so the Library link comes back to it, and the space if it's one.
 */
export function rememberLibraryPage(query: string, spaceId?: number) {
	setMeta('last_library', query);
	if (spaceId !== undefined) setMeta('last_space', String(spaceId));
}

/** The Library page last viewed, as a query string, if any. */
export const lastLibraryPage = () => getMeta('last_library');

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

/** Tidy tags: trimmed, no leading #, no duplicates (ignoring case), at most 50 of 50 chars. */
export function cleanTags(tags: unknown): string[] {
	if (!Array.isArray(tags)) throw new Error('Bad tags.');
	const seen = new Map<string, string>();
	for (const t of tags) {
		if (typeof t !== 'string') throw new Error('Bad tags.');
		const tag = t.trim().replace(/^#+/, '').trim().slice(0, 50);
		if (tag && !seen.has(tag.toLowerCase())) seen.set(tag.toLowerCase(), tag);
	}
	return [...seen.values()].slice(0, 50);
}

function cleanName(name: unknown): string {
	const n = typeof name === 'string' ? name.trim().slice(0, 200) : '';
	if (!n) throw new Error('A space needs a name.');
	return n;
}

/** "Home copy", or "Home copy 2" etc. if that name is taken. */
function copyName(name: string): string {
	const taken = new Set(db.prepare(`SELECT name FROM spaces`).pluck().all() as string[]);
	const base = `${name} copy`;
	for (let n = 1; ; n++) {
		const candidate = n === 1 ? base : `${base} ${n}`;
		if (!taken.has(candidate)) return candidate;
	}
}

/** A copy of a space: same cards in the same places, arrows, tags and view. */
export function duplicateSpace(id: number): number {
	return db.transaction(() => {
		const src = getSpace(id);
		if (!src) throw new Error('No such space.');
		const copy = Number(
			db
				.prepare(`INSERT INTO spaces (name, scale, center_x, center_y) VALUES (?, ?, ?, ?)`)
				.run(copyName(src.name), src.scale, src.center_x, src.center_y).lastInsertRowid
		);
		db.prepare(`INSERT INTO space_tags (space_id, tag) SELECT ?, tag FROM space_tags WHERE space_id = ?`).run(copy, id);
		db.prepare(
			`INSERT INTO space_cards (space_id, item_id, x, y, z) SELECT ?, item_id, x, y, z FROM space_cards WHERE space_id = ?`
		).run(copy, id);
		db.prepare(
			`INSERT INTO space_arrows (space_id, from_item, to_item, style, bend_x, bend_y)
			 SELECT ?, from_item, to_item, style, bend_x, bend_y FROM space_arrows WHERE space_id = ?`
		).run(copy, id);
		return copy;
	})();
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
const ids = (v: unknown): number[] =>
	Array.isArray(v) && v.every((n) => Number.isInteger(n)) ? (v as number[]) : [];

/** Apply one change from the canvas. Returns the new arrow's id for `arrow`, the new arrows' for `paste`. */
export function applySpaceOp(spaceId: number, op: SpaceOp): { id?: number; arrow_ids?: (number | null)[] } {
	switch (op.op) {
		case 'view':
			if (!finite(op.scale) || op.scale <= 0 || !finite(op.center_x) || !finite(op.center_y))
				throw new Error('Bad view.');
			db.prepare(`UPDATE spaces SET scale = ?, center_x = ?, center_y = ? WHERE id = ?`).run(
				op.scale, op.center_x, op.center_y, spaceId
			);
			return {};
		case 'place': {
			const place = db.prepare(
				`INSERT INTO space_cards (space_id, item_id, x, y, z) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT (space_id, item_id) DO UPDATE SET x = excluded.x, y = excluded.y, z = excluded.z`
			);
			db.transaction(() => {
				for (const c of op.cards ?? []) {
					if (!Number.isInteger(c.item_id) || !finite(c.x) || !finite(c.y) || !Number.isInteger(c.z))
						throw new Error('Bad card.');
					place.run(spaceId, c.item_id, c.x, c.y, c.z);
				}
			})();
			return {};
		}
		case 'remove': {
			const remove = db.prepare(`DELETE FROM space_cards WHERE space_id = ? AND item_id = ?`);
			db.transaction(() => ids(op.item_ids).forEach((id) => remove.run(spaceId, id)))();
			return {};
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
		case 'unarrow': {
			const remove = db.prepare(`DELETE FROM space_arrows WHERE id = ? AND space_id = ?`);
			db.transaction(() => ids(op.ids).forEach((id) => remove.run(id, spaceId)))();
			return {};
		}
		case 'rename':
			db.prepare(`UPDATE spaces SET name = ? WHERE id = ?`).run(cleanName(op.name), spaceId);
			return {};
		case 'tags': {
			const tags = cleanTags(op.tags);
			db.transaction(() => {
				db.prepare(`DELETE FROM space_tags WHERE space_id = ?`).run(spaceId);
				const add = db.prepare(`INSERT INTO space_tags (space_id, tag) VALUES (?, ?)`);
				for (const tag of tags) add.run(spaceId, tag);
			})();
			return {};
		}
		case 'duplicate':
			return { id: duplicateSpace(spaceId) };
		case 'paste':
			return { arrow_ids: paste(spaceId, op.cards, op.arrows) };
		case 'visited':
			rememberLibraryPage(`space=${spaceId}`, spaceId);
			return {};
		default:
			throw new Error('Unknown change.');
	}
}
