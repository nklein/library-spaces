import { db } from './db';
import {
	ARROW_STYLES,
	type Space,
	type SpaceArrow,
	type SpaceCard,
	type SpaceOp
} from '#lib/types.ts';

type SpaceRow = Omit<Space, 'tags'>;

const tagsOf = db.prepare(`SELECT tag FROM space_tags WHERE space_id = ? ORDER BY tag`).pluck();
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

/** The first space, creating one if there are none yet. */
export function defaultSpace(): Space {
	return listSpaces()[0] ?? createSpace('Home');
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

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const ids = (v: unknown): number[] =>
	Array.isArray(v) && v.every((n) => Number.isInteger(n)) ? (v as number[]) : [];

/** Apply one change from the canvas. Returns the new arrow's id for `arrow`. */
export function applySpaceOp(spaceId: number, op: SpaceOp): { id?: number } {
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
		default:
			throw new Error('Unknown change.');
	}
}
