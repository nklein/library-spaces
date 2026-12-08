import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { db, getMeta, itemTags, setItemTags, setMeta } from './db';
import { restoreFolder, restoreItem } from './folders';
import { discardSpace } from './spacefiles';
import type { SpaceArrow, SpaceCard } from '#lib/types.ts';

/**
 * One level of undo. Each undoable change returns a record of what it changed, which the tab
 * keeps (in sessionStorage, so each tab has its own) and sends back for ⌘Z. Records are signed,
 * so the server only ever undoes what it recorded itself.
 */
export type UndoRecord =
	| {
			kind: 'move';
			space: number;
			/** The cards moved, as they were before (their ids tell repeated moves apart). */
			before: SpaceCard[];
	  }
	| {
			/**
			 * Cards put on or taken off a space with the 📁 panel since it was opened. Undoing takes
			 * the space back to the cards it had then.
			 */
			kind: 'panel';
			space: number;
			/** Cards put on that weren't there when the panel opened. */
			added: number[];
			/** Cards that were there when the panel opened and were taken off, as they were. */
			removed: SpaceCard[];
			/** The arrows that went with them. */
			arrows: SpaceArrow[];
	  }
	/** A space's tags before they were changed. */
	| { kind: 'spaceTags'; space: number; tags: string[] }
	/** An item's tags added by hand, before they were changed (those from its file aren't touched). */
	| { kind: 'itemTags'; item: number; tags: string[] }
	| {
			/** The spaces an item was on (from its item page), before a run of changes to them. */
			kind: 'itemSpaces';
			item: number;
			/** Its cards, with the space each was on. */
			cards: (SpaceCard & { space: number })[];
			/** The arrows to and from it there. */
			arrows: (SpaceArrow & { space: number })[];
			/** Spaces made by the run (a name that was no space's): undoing removes them if empty. */
			made: number[];
	  }
	/** An item removed from the library (from its item page). */
	| { kind: 'removeItem'; item: number; title: string }
	/**
	 * A paste (⌘V): the cards it put on the space, the arrows it added, and the space's tags before,
	 * if it added any.
	 */
	| { kind: 'paste'; space: number; cards: number[]; arrows: number[]; tags?: string[] }
	/** Cards and arrows deleted from a space (Delete or ⌘X), as they were. */
	| { kind: 'delete'; space: number; cards: SpaceCard[]; arrows: SpaceArrow[] }
	/** A folder removed from the library; `back` is the library page it was removed from. */
	| { kind: 'removeFolder'; path: string; back: string };
type PanelRecord = Extract<UndoRecord, { kind: 'panel' }>;

// --- Signing ---------------------------------------------------------------------------------

let key: Buffer | undefined;
/** Made the first time it's needed and kept in the database: whoever can read that can change anything anyway. */
function signingKey(): Buffer {
	if (!key) {
		let hex = getMeta('undo_key');
		if (!hex) setMeta('undo_key', (hex = randomBytes(32).toString('hex')));
		key = Buffer.from(hex, 'hex');
	}
	return key;
}
const mac = (payload: string) => createHmac('sha256', signingKey()).update(payload).digest();

/** A record as the tab keeps it: the JSON, then its signature. */
export function seal(record: UndoRecord): string {
	const payload = Buffer.from(JSON.stringify(record)).toString('base64url');
	return `${payload}.${mac(payload).toString('base64url')}`;
}

/** The record in a sealed one, or undefined if it isn't one of ours. */
export function unseal(sealed: unknown): UndoRecord | undefined {
	if (typeof sealed !== 'string') return undefined;
	const [payload, sig] = sealed.split('.');
	if (!payload || !sig) return undefined;
	const want = mac(payload);
	const got = Buffer.from(sig, 'base64url');
	if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
	return JSON.parse(Buffer.from(payload, 'base64url').toString()) as UndoRecord;
}

// --- Recording -------------------------------------------------------------------------------

const cardsNow = (spaceId: number, ids: number[]) =>
	db
		.prepare(
			`SELECT item_id, x, y, z FROM space_cards WHERE space_id = ? AND item_id IN (SELECT value FROM json_each(?))`
		)
		.all(spaceId, JSON.stringify(ids)) as SpaceCard[];

const idSet = (ids: number[]) => [...ids].sort((a, b) => a - b).join(',');

/**
 * Before cards on a space move: the record of where they were. `after` is the tab's record of its
 * last move, sent when it hasn't left the space since: moving exactly the same cards again keeps
 * that record, so ⌘Z takes them back to before both moves.
 */
export function recordMove(spaceId: number, ids: number[], after?: unknown): string | undefined {
	const last = unseal(after);
	if (last?.kind === 'move' && last.space === spaceId && idSet(last.before.map((c) => c.item_id)) === idSet(ids))
		return after as string;
	const before = cardsNow(spaceId, ids);
	return before.length ? seal({ kind: 'move', space: spaceId, before }) : undefined;
}

/** Arrows on a space touching any of these cards. */
const arrowsTouching = (spaceId: number, ids: number[]) =>
	db
		.prepare(
			`SELECT id, from_item, to_item, style, bend_x, bend_y FROM space_arrows WHERE space_id = ?
			 AND (from_item IN (SELECT value FROM json_each(?)) OR to_item IN (SELECT value FROM json_each(?)))`
		)
		.all(spaceId, JSON.stringify(ids), JSON.stringify(ids)) as SpaceArrow[];

/**
 * After a paste: the record to take off the cards it put on and the arrows it added, and to put
 * back the space's tags (`tags`, as they were before) if it changed them.
 */
export function recordPaste(spaceId: number, cards: number[], arrows: number[], tags?: string[]): string | undefined {
	if (!cards.length && !arrows.length && !tags) return undefined;
	return seal({ kind: 'paste', space: spaceId, cards, arrows, ...(tags ? { tags } : {}) });
}

/** A space's tags added in the app, for a record of them before a change. */
export const spaceTagsBefore = (spaceId: number) => spaceTags(spaceId);

/**
 * Before cards and arrows are deleted from a space: the record to put them back, with the arrows
 * that go with the cards.
 */
export function recordDelete(spaceId: number, cardIds: number[], arrowIds: number[]): string | undefined {
	const cards = cardsNow(spaceId, cardIds);
	const byId = db
		.prepare(
			`SELECT id, from_item, to_item, style, bend_x, bend_y FROM space_arrows
			 WHERE space_id = ? AND id IN (SELECT value FROM json_each(?))`
		)
		.all(spaceId, JSON.stringify(arrowIds)) as SpaceArrow[];
	const touching = arrowsTouching(spaceId, cards.map((c) => c.item_id));
	const arrows = [...new Map([...byId, ...touching].map((a) => [a.id, a])).values()];
	if (!cards.length && !arrows.length) return undefined;
	return seal({ kind: 'delete', space: spaceId, cards, arrows });
}

/** The record of this opening of the 📁 panel so far (`sofar`, null for its first change), or a fresh one. */
function panelRecord(spaceId: number, sofar: unknown): PanelRecord {
	const r = unseal(sofar);
	if (r?.kind === 'panel' && r.space === spaceId) return r;
	return { kind: 'panel', space: spaceId, added: [], removed: [], arrows: [] };
}

/** Before the 📁 panel puts cards on a space: the session's record with them added. */
export function recordPanelAdd(spaceId: number, ids: number[], sofar: unknown): string {
	const r = panelRecord(spaceId, sofar);
	const on = new Set(cardsNow(spaceId, ids).map((c) => c.item_id));
	const added = new Set(r.added);
	for (const id of ids) if (!on.has(id)) added.add(id);
	return seal({ ...r, added: [...added] });
}

/** Before the 📁 panel takes cards off a space: the session's record, keeping them and their arrows to put back. */
export function recordPanelRemove(spaceId: number, ids: number[], sofar: unknown): string {
	const r = panelRecord(spaceId, sofar);
	const added = new Set(r.added);
	// Cards put on in this session just come off again: they weren't there to begin with.
	const kept = cardsNow(spaceId, ids.filter((id) => !added.has(id)));
	for (const id of ids) added.delete(id);
	const had = new Set(r.arrows.map((a) => a.id));
	const arrows = [...r.arrows, ...arrowsTouching(spaceId, kept.map((c) => c.item_id)).filter((a) => !had.has(a.id))];
	return seal({ ...r, added: [...added], removed: [...r.removed, ...kept], arrows });
}

const ownTags = (id: number) => itemTags(id).filter((t) => !t.fromFile).map((t) => t.tag);
/** A space's item: its name and tags are the item's. */
const spaceItemId = (id: number) => db.prepare(`SELECT item_id FROM spaces WHERE id = ?`).pluck().get(id) as number | null | undefined;
/** A space's tags added in the app (those from its file's front matter can't be undone here). */
const spaceTags = (id: number) => {
	const item = spaceItemId(id);
	return item ? ownTags(item) : [];
};
const spaceName = (id: number) =>
	(db.prepare(`SELECT i.title FROM spaces s JOIN items i ON i.id = s.item_id WHERE s.id = ?`).pluck().get(id) as string | undefined) ?? '';

/**
 * Before a space's tags change: the record of what they were. `after` is the tab's last record:
 * if that's of this space's tags too, it's kept, so a run of tag changes is undone together, back
 * to the tags before the first.
 */
export function recordSpaceTags(spaceId: number, after?: unknown): string {
	const last = unseal(after);
	if (last?.kind === 'spaceTags' && last.space === spaceId) return after as string;
	return seal({ kind: 'spaceTags', space: spaceId, tags: spaceTags(spaceId) });
}

/** Before an item's own tags change: the record of what they were (a run of changes kept together, as for spaces). */
export function recordItemTags(itemId: number, after?: unknown): string {
	const last = unseal(after);
	if (last?.kind === 'itemTags' && last.item === itemId) return after as string;
	return seal({ kind: 'itemTags', item: itemId, tags: ownTags(itemId) });
}

/**
 * Change the spaces an item is on (`change` does it, returning the spaces it made), with the record
 * of how they were. `after` is the tab's last record: if that's of this item's spaces too, it's
 * kept (with the spaces made added), so a run of changes is undone together.
 */
export function recordItemSpaces(itemId: number, after: unknown, change: () => number[]): string {
	return db.transaction(() => {
		const last = unseal(after);
		const r: Extract<UndoRecord, { kind: 'itemSpaces' }> =
			last?.kind === 'itemSpaces' && last.item === itemId
				? last
				: {
						kind: 'itemSpaces',
						item: itemId,
						cards: db
							.prepare(`SELECT space_id AS space, item_id, x, y, z FROM space_cards WHERE item_id = ?`)
							.all(itemId) as (SpaceCard & { space: number })[],
						arrows: db
							.prepare(
								`SELECT space_id AS space, id, from_item, to_item, style, bend_x, bend_y FROM space_arrows
								 WHERE from_item = ? OR to_item = ?`
							)
							.all(itemId, itemId) as (SpaceArrow & { space: number })[],
						made: []
					};
		const made = change();
		return seal({ ...r, made: [...r.made, ...made] });
	})();
}

/** An item is being removed from the library: the record to bring it back. */
export const recordRemoveItem = (item: { id: number; title: string }) =>
	seal({ kind: 'removeItem', item: item.id, title: item.title });

/** A folder is being removed from the library, from the library page `back`: the record to bring it back. */
export const recordRemoveFolder = (path: string, back: string) => seal({ kind: 'removeFolder', path, back });

// --- Undoing ---------------------------------------------------------------------------------

/** A space as it is after an undo, for the canvas to show. */
export type SpaceNow = { id: number; name: string; tags: string[]; fileTags: string[]; cards: SpaceCard[]; arrows: SpaceArrow[] };

function spaceNow(id: number): SpaceNow {
	const item = spaceItemId(id);
	const tags = item ? itemTags(item) : [];
	return {
		id,
		name: spaceName(id),
		tags: tags.map((t) => t.tag),
		fileTags: tags.filter((t) => t.fromFile).map((t) => t.tag),
		cards: db.prepare(`SELECT item_id, x, y, z FROM space_cards WHERE space_id = ?`).all(id) as SpaceCard[],
		arrows: db
			.prepare(`SELECT id, from_item, to_item, style, bend_x, bend_y FROM space_arrows WHERE space_id = ?`)
			.all(id) as SpaceArrow[]
	};
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Undo a recorded change, as far as it still fits (cards taken off since stay off). */
/**
 * What an undo did: a note saying so, and what changed for the page to show: a space as it is
 * now, or a page to go to (an item brought back).
 */
export type Undone = { message: string; space?: SpaceNow; href?: string };

export async function undo(sealed: unknown): Promise<Undone> {
	const r = unseal(sealed);
	if (!r) return { message: 'Nothing to undo.' };
	switch (r.kind) {
		case 'move':
			return { message: undoMove(r), space: spaceNow(r.space) };
		case 'panel':
			return { message: undoPanel(r), space: spaceNow(r.space) };
		case 'spaceTags':
			return { message: undoSpaceTags(r), space: spaceNow(r.space) };
		case 'itemTags':
			return { message: undoItemTags(r) };
		case 'itemSpaces':
			return { message: undoItemSpaces(r) };
		case 'delete':
			return { message: undoDelete(r), space: spaceNow(r.space) };
		case 'paste':
			return { message: undoPaste(r), space: spaceNow(r.space) };
		case 'removeItem': {
			// Brought back only as it was: not if it's been deleted for good or its file is gone
			// (an empty item with an error wouldn't be what was removed).
			const done = await restoreItem(r.item);
			if (!done.ok) return { message: `“${r.title}” can’t be put back. ${done.message}` };
			return { message: `Put “${r.title}” back in the library.`, href: `/item/${r.item}/` };
		}
		case 'removeFolder': {
			const name = r.path.split('/').at(-1);
			const done = await restoreFolder(r.path);
			if (!done.ok) return { message: `The folder “${name}” can’t be put back. ${done.message}` };
			const message = `Put the folder “${name}” back in the library.`;
			return { message: done.message ? `${message} ${done.message}` : message, href: r.back };
		}
	}
}

/**
 * Put arrows back on a space where both their cards are, unless they're joined that way again
 * already; with their old ids unless other arrows have those now.
 */
function restoreArrows(spaceId: number, arrows: SpaceArrow[]) {
	const on = new Set(cardsNow(spaceId, arrows.flatMap((a) => [a.from_item, a.to_item])).map((c) => c.item_id));
	const joined = db.prepare(`SELECT 1 FROM space_arrows WHERE space_id = ? AND from_item = ? AND to_item = ?`).pluck();
	const taken = db.prepare(`SELECT 1 FROM space_arrows WHERE id = ?`).pluck();
	const arrow = db.prepare(
		`INSERT INTO space_arrows (id, space_id, from_item, to_item, style, bend_x, bend_y) VALUES (?, ?, ?, ?, ?, ?, ?)`
	);
	let n = 0;
	for (const a of arrows) {
		if (!on.has(a.from_item) || !on.has(a.to_item) || joined.get(spaceId, a.from_item, a.to_item)) continue;
		arrow.run(taken.get(a.id) ? null : a.id, spaceId, a.from_item, a.to_item, a.style, a.bend_x, a.bend_y);
		n++;
	}
	return n;
}

/**
 * Which of these items are out of the library now: removed (Remove from library, which a card
 * shouldn't come back for unseen) or deleted for good.
 */
function outOfLibrary(ids: number[]): { removed: Set<number>; gone: Set<number> } {
	const rows = db
		.prepare(`SELECT id, removed_at FROM items WHERE id IN (SELECT value FROM json_each(?))`)
		.all(JSON.stringify(ids)) as { id: number; removed_at: string | null }[];
	const there = new Map(rows.map((r) => [r.id, r.removed_at]));
	return {
		removed: new Set(ids.filter((id) => there.get(id))),
		gone: new Set(ids.filter((id) => !there.has(id)))
	};
}

/** "(1 card’s item has been removed from the library.)", for cards an undo left alone. */
function outNote(removed: number, gone: number): string {
	const say = (n: number, what: string) =>
		n === 1 ? `1 card’s item has been ${what}` : `${n} cards’ items have been ${what}`;
	const parts = [removed && say(removed, 'removed from the library'), gone && say(gone, 'deleted for good')].filter(
		Boolean
	) as string[];
	return parts.length ? ` (${parts.join('; ')}.)` : '';
}

/** What putting tags back did, from the tags before and after. */
function tagsMessage(now: string[], back: string[]): string {
	const has = new Set(now.map((t) => t.toLowerCase()));
	const had = new Set(back.map((t) => t.toLowerCase()));
	const quote = (ts: string[]) => ts.map((t) => `“${t}”`).join(', ');
	const returned = back.filter((t) => !has.has(t.toLowerCase()));
	const dropped = now.filter((t) => !had.has(t.toLowerCase()));
	const parts = [
		returned.length && `put back ${quote(returned)}`,
		dropped.length && `took off ${quote(dropped)}`
	].filter(Boolean) as string[];
	if (!parts.length) return 'The tags were already as they were.';
	const text = parts.join('; ');
	return `${text[0].toUpperCase()}${text.slice(1)}.`;
}

function undoSpaceTags(r: Extract<UndoRecord, { kind: 'spaceTags' }>): string {
	const item = spaceItemId(r.space);
	if (!item) return 'Nothing to undo: that space is gone.';
	const now = ownTags(item);
	setItemTags(item, r.tags, false);
	return tagsMessage(now, r.tags);
}

function undoItemTags(r: Extract<UndoRecord, { kind: 'itemTags' }>): string {
	if (!db.prepare(`SELECT 1 FROM items WHERE id = ?`).get(r.item)) return 'Nothing to undo: that item is gone.';
	const now = ownTags(r.item);
	setItemTags(r.item, r.tags, false);
	return tagsMessage(now, r.tags);
}

function undoMove(r: Extract<UndoRecord, { kind: 'move' }>): string {
	const ids = r.before.map((c) => c.item_id);
	// A removed item's card stays on the space, unseen: it isn't moved, and the note says why.
	const { removed } = outOfLibrary(ids);
	const still = new Set(cardsNow(r.space, ids).map((c) => c.item_id));
	const cards = r.before.filter((c) => still.has(c.item_id) && !removed.has(c.item_id));
	const put = db.prepare(`UPDATE space_cards SET x = ?, y = ?, z = ? WHERE space_id = ? AND item_id = ?`);
	db.transaction(() => cards.forEach((c) => put.run(c.x, c.y, c.z, r.space, c.item_id)))();
	const out = r.before.filter((c) => still.has(c.item_id) && removed.has(c.item_id)).length;
	const gone = r.before.length - cards.length - out;
	const note = (gone ? ` (${plural(gone, 'card')} no longer here.)` : '') + outNote(out, 0);
	if (!cards.length) return `Nothing moved back.${note}`;
	return `Moved ${plural(cards.length, 'card')} back.${note}`;
}

function undoDelete(r: Extract<UndoRecord, { kind: 'delete' }>): string {
	const s = r.space;
	const { removed, gone } = outOfLibrary(r.cards.map((c) => c.item_id));
	let back = 0;
	let arrows = 0;
	db.transaction(() => {
		// Not for items out of the library; a card put on again since (pasted back) stays where it is.
		const put = db.prepare(`INSERT OR IGNORE INTO space_cards (space_id, item_id, x, y, z) VALUES (?, ?, ?, ?, ?)`);
		for (const c of r.cards)
			if (!removed.has(c.item_id) && !gone.has(c.item_id)) back += put.run(s, c.item_id, c.x, c.y, c.z).changes;
		arrows = restoreArrows(s, r.arrows);
	})();
	const parts = [back > 0 && plural(back, 'card'), arrows > 0 && plural(arrows, 'arrow')].filter(Boolean);
	const note = outNote(removed.size, gone.size);
	return parts.length ? `Put back ${parts.join(' and ')}.${note}` : `Nothing to put back.${note}`;
}

function undoPaste(r: Extract<UndoRecord, { kind: 'paste' }>): string {
	const s = r.space;
	let cards = 0;
	let arrows = 0;
	let tags = '';
	db.transaction(() => {
		// Arrows first: those to the cards coming off go with them anyway, and shouldn't count twice.
		const arrow = db.prepare(`DELETE FROM space_arrows WHERE id = ? AND space_id = ?`);
		for (const id of r.arrows) arrows += arrow.run(id, s).changes;
		const card = db.prepare(`DELETE FROM space_cards WHERE space_id = ? AND item_id = ?`);
		for (const id of r.cards) cards += card.run(s, id).changes;
		const arrowsOf = db.prepare(`DELETE FROM space_arrows WHERE space_id = ? AND (from_item = ? OR to_item = ?)`);
		for (const id of r.cards) arrowsOf.run(s, id, id);
		if (r.tags) {
			const item = spaceItemId(s);
			if (item) {
				const now = ownTags(item);
				setItemTags(item, r.tags, false);
				const has = new Set(r.tags.map((t) => t.toLowerCase()));
				const off = now.filter((t) => !has.has(t.toLowerCase()));
				if (off.length) tags = `the ${off.length === 1 ? 'tag' : 'tags'} ${off.map((t) => `“${t}”`).join(', ')}`;
			}
		}
	})();
	const parts = [cards > 0 && plural(cards, 'card'), arrows > 0 && plural(arrows, 'arrow'), tags].filter(Boolean) as string[];
	if (!parts.length) return 'Nothing to take off: the paste was already undone.';
	const list = parts.length > 2 ? `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}` : parts.join(' and ');
	return `Undid the paste: took off ${list}.`;
}

function undoPanel(r: PanelRecord): string {
	const s = r.space;
	let off = 0;
	let back = 0;
	db.transaction(() => {
		// Off first: a card taken off and put on again comes back where it was, with its arrows.
		const remove = db.prepare(`DELETE FROM space_cards WHERE space_id = ? AND item_id = ?`);
		for (const id of r.added) off += remove.run(s, id).changes;
		// Items gone from the library since (deleted for good) can't come back.
		const put = db.prepare(
			`INSERT OR IGNORE INTO space_cards (space_id, item_id, x, y, z) SELECT ?, id, ?, ?, ? FROM items WHERE id = ?`
		);
		for (const c of r.removed) back += put.run(s, c.x, c.y, c.z, c.item_id).changes;
		restoreArrows(s, r.arrows);
	})();
	// A card taken off and put on again counts as put back.
	const removed = new Set(r.removed.map((c) => c.item_id));
	off -= r.added.filter((id) => removed.has(id)).length;
	const parts = [back > 0 && `put back ${plural(back, 'card')}`, off > 0 && `took off ${plural(off, 'card')}`].filter(Boolean);
	return parts.length ? `Undid the 📁 changes: ${parts.join(', ')}.` : 'Undid the 📁 changes.';
}

function undoItemSpaces(r: Extract<UndoRecord, { kind: 'itemSpaces' }>): string {
	if (!db.prepare(`SELECT 1 FROM items WHERE id = ?`).get(r.item)) return 'Nothing to undo: that item is gone.';
	const names = (ids: number[]) => ids.map((id) => `“${spaceName(id)}”`).join(', ');
	const was = new Set(r.cards.map((c) => c.space));
	const back: number[] = [];
	let off: number[] = [];
	const gone: string[] = [];
	db.transaction(() => {
		const now = db.prepare(`SELECT space_id FROM space_cards WHERE item_id = ?`).pluck().all(r.item) as number[];
		off = now.filter((id) => !was.has(id));
		const remove = db.prepare(`DELETE FROM space_cards WHERE space_id = ? AND item_id = ?`);
		for (const id of off) remove.run(id, r.item);
		const put = db.prepare(
			`INSERT INTO space_cards (space_id, item_id, x, y, z) SELECT id, ?, ?, ?, ? FROM spaces WHERE id = ?`
		);
		for (const c of r.cards)
			if (!now.includes(c.space) && put.run(c.item_id, c.x, c.y, c.z, c.space).changes) {
				back.push(c.space);
				restoreArrows(c.space, r.arrows.filter((a) => a.space === c.space));
			}
		// The spaces the run made go again, if nothing else has been put on them since.
		const empty = db.prepare(`SELECT NOT EXISTS (SELECT 1 FROM space_cards WHERE space_id = ?)`).pluck();
		for (const id of r.made) {
			const slug = db.prepare(`SELECT slug FROM spaces WHERE id = ?`).pluck().get(id) as string | null | undefined;
			if (slug === undefined || !empty.get(id)) continue;
			gone.push(`“${spaceName(id)}”`);
			off = off.filter((o) => o !== id); // "removed the new space" says it
			discardSpace(id); // its file and item too
			// The Library link shouldn't lead to it.
			if ([`space=${id}`, `space=${encodeURIComponent(slug ?? '')}`].includes(getMeta('last_library') ?? ''))
				setMeta('last_library', '');
		}
	})();
	const parts = [
		back.length && `put it back on ${names(back)}`,
		off.length && `took it off ${names(off)}`,
		gone.length && `removed the new space${gone.length === 1 ? '' : 's'} ${gone.join(', ')}`
	].filter(Boolean) as string[];
	if (!parts.length) return 'Its spaces were already as they were.';
	const text = parts.join('; ');
	return `${text[0].toUpperCase()}${text.slice(1)}.`;
}
