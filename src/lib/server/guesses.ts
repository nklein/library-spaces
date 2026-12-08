import { db, hasVectorTable } from './db';

/**
 * Guessed tags: tags an item probably should have, going by the items nearest it in meaning. An
 * item's meaning is the average of its chunks' vectors (already in the index: nothing is asked of
 * a model), and a tag is guessed when enough of its nearest items have it. Only items of the same
 * type count as near (a link to a page about an author isn't a book), and tags most items of that
 * type have (`book` on books) aren't guessed: they say nothing. Only tags already in use are
 * guessed. Guesses are only offered: accepting one adds it as a tag added in the app, and
 * one turned down (tag_dismissals) isn't offered for that item again.
 */

/** How many nearest items vote... */
const K = 12;
/**
 * ...of those at least this close (cosine similarity). Without a floor, a type with few items
 * (a dozen links) has every other item among the nearest, however unalike.
 */
const MIN_SIM = 0.45;
/** A tag is guessed when the nearest items having it hold this share of the votes (by closeness)... */
const MIN_SHARE = 0.34;
/** ...and at least this many of them have it. */
const MIN_VOTERS = 3;
/** Neighbours are worked out again at most this often while the index keeps changing. */
const STALE_MS = 10 * 60_000;

interface Neighbours {
	/** What the index looked like (chunk count and last id): changes mean working them out again. */
	sig: string;
	at: number;
	/** item id -> its nearest items and how close each is (cosine similarity). */
	near: Map<number, { id: number; sim: number }[]>;
	/** item id -> its type. */
	kinds: Map<number, string>;
}

let cache: Neighbours | null = null;

const signature = () => {
	const r = db.prepare(`SELECT count(*) AS n, max(id) AS last FROM chunks`).get() as { n: number; last: number | null };
	return `${r.n}:${r.last ?? 0}`;
};

/**
 * Each item's nearest items. Worked out over every item at once (a few seconds for a few thousand
 * items) and kept; again when the index has changed, but not more than every few minutes.
 */
function neighbours(): Neighbours {
	const sig = signature();
	if (cache && (cache.sig === sig || Date.now() - cache.at < STALE_MS)) return cache;
	const near = new Map<number, { id: number; sim: number }[]>();
	const kinds = new Map<number, string>();
	if (!hasVectorTable()) return { sig, at: Date.now(), near, kinds };

	// Folders have no chunks; spaces keep their tags in their files, so they aren't guessed for.
	const rows = db
		.prepare(
			`SELECT c.item_id AS id, i.kind, v.embedding AS e FROM vec_chunks v
			 JOIN chunks c ON c.id = v.chunk_id JOIN items i ON i.id = c.item_id
			 WHERE i.removed_at IS NULL AND i.kind != 'space'`
		)
		.all() as { id: number; kind: string; e: Buffer }[];
	const sums = new Map<number, Float32Array>();
	for (const r of rows) {
		kinds.set(r.id, r.kind);
		const v = new Float32Array(r.e.buffer, r.e.byteOffset, r.e.byteLength / 4);
		const sum = sums.get(r.id) ?? new Float32Array(v.length);
		for (let d = 0; d < v.length; d++) sum[d] += v[d];
		sums.set(r.id, sum);
	}
	const ids = [...sums.keys()];
	const vecs = ids.map((id) => {
		const v = sums.get(id)!;
		let n = 0;
		for (let d = 0; d < v.length; d++) n += v[d] * v[d];
		n = Math.sqrt(n) || 1;
		for (let d = 0; d < v.length; d++) v[d] /= n;
		return v;
	});
	// The K closest of each, kept sorted as pairs are compared (each pair once).
	const best = ids.map(() => [] as { i: number; sim: number }[]);
	const offer = (list: { i: number; sim: number }[], i: number, sim: number) => {
		if (list.length === K && sim <= list[K - 1].sim) return;
		let at = list.length;
		while (at > 0 && list[at - 1].sim < sim) at--;
		list.splice(at, 0, { i, sim });
		if (list.length > K) list.pop();
	};
	const dims = vecs[0]?.length ?? 0;
	const kindOf = ids.map((id) => kinds.get(id));
	for (let a = 0; a < vecs.length; a++) {
		const va = vecs[a];
		for (let b = a + 1; b < vecs.length; b++) {
			if (kindOf[a] !== kindOf[b]) continue;
			const vb = vecs[b];
			let sim = 0;
			for (let d = 0; d < dims; d++) sim += va[d] * vb[d];
			if (sim < MIN_SIM) continue;
			offer(best[a], b, sim);
			offer(best[b], a, sim);
		}
	}
	ids.forEach((id, a) => near.set(id, best[a].map((n) => ({ id: ids[n.i], sim: n.sim }))));
	cache = { sig, at: Date.now(), near, kinds };
	return cache;
}

/**
 * Every item's tags (by lower-cased tag), the guesses turned down, and per type the tags most of
 * its items have (not worth guessing).
 */
function tagSets(kinds: Map<number, string>) {
	const tags = new Map<number, Map<string, string>>();
	for (const r of db.prepare(`SELECT item_id, tag FROM item_tags`).all() as { item_id: number; tag: string }[]) {
		if (!tags.has(r.item_id)) tags.set(r.item_id, new Map());
		tags.get(r.item_id)!.set(r.tag.toLowerCase(), r.tag);
	}
	const dismissed = new Set(
		(db.prepare(`SELECT item_id, tag FROM tag_dismissals`).all() as { item_id: number; tag: string }[]).map(
			(r) => `${r.item_id}\n${r.tag.toLowerCase()}`
		)
	);
	const perKind = new Map<string, { items: number; tags: Map<string, number> }>();
	for (const [id, kind] of kinds) {
		const k = perKind.get(kind) ?? { items: 0, tags: new Map() };
		k.items++;
		for (const key of tags.get(id)?.keys() ?? []) k.tags.set(key, (k.tags.get(key) ?? 0) + 1);
		perKind.set(kind, k);
	}
	const common = new Map<string, Set<string>>();
	for (const [kind, k] of perKind)
		common.set(kind, new Set([...k.tags].filter(([, n]) => n > k.items / 2).map(([key]) => key)));
	return { tags, dismissed, common };
}

/** The tags the nearest items vote for, with their share of the votes. */
function votes(id: number, n: Neighbours, tags: Map<number, Map<string, string>>, common: Map<string, Set<string>>) {
	const list = n.near.get(id) ?? [];
	const skip = common.get(n.kinds.get(id) ?? '') ?? new Set();
	const total = list.reduce((s, n) => s + Math.max(n.sim, 0), 0) || 1;
	const by = new Map<string, { tag: string; share: number; voters: number }>();
	for (const n of list)
		for (const [key, tag] of tags.get(n.id) ?? []) {
			if (skip.has(key)) continue;
			const v = by.get(key) ?? { tag, share: 0, voters: 0 };
			v.share += Math.max(n.sim, 0) / total;
			v.voters++;
			by.set(key, v);
		}
	return by;
}

export interface Guess {
	tag: string;
	/** The share of the nearest items' votes, 0 to 1. */
	share: number;
}

/** Tags guessed for one item, best first. */
export function guessTags(id: number, max = 5): Guess[] {
	const n = neighbours();
	const { tags, dismissed, common } = tagSets(n.kinds);
	const has = tags.get(id) ?? new Map();
	return [...votes(id, n, tags, common)]
		.filter(([key, v]) => !has.has(key) && !dismissed.has(`${id}\n${key}`) && v.share >= MIN_SHARE && v.voters >= MIN_VOTERS)
		.map(([, v]) => ({ tag: v.tag, share: v.share }))
		.sort((a, b) => b.share - a.share)
		.slice(0, max);
}

/**
 * For a tag filter: items that have all but one of `filter`'s tags and look like they should
 * have the missing one too, best first.
 */
export function guessForFilter(filter: string[]): (Guess & { id: number })[] {
	if (!filter.length) return [];
	const n = neighbours();
	const { tags, dismissed, common } = tagSets(n.kinds);
	const wanted = filter.map((t) => t.toLowerCase());
	const out: (Guess & { id: number })[] = [];
	for (const id of n.near.keys()) {
		const has = tags.get(id) ?? new Map();
		const missing = wanted.filter((t) => !has.has(t));
		if (missing.length !== 1 || dismissed.has(`${id}\n${missing[0]}`)) continue;
		const v = votes(id, n, tags, common).get(missing[0]);
		if (v && v.share >= MIN_SHARE && v.voters >= MIN_VOTERS) out.push({ id, tag: v.tag, share: v.share });
	}
	return out.sort((a, b) => b.share - a.share);
}

/** Accept a guess (it becomes a tag added in the app) or turn it down. */
export function answerGuess(id: number, tag: string, accept: boolean) {
	if (accept) db.prepare(`INSERT OR IGNORE INTO item_tags (item_id, tag, from_file) VALUES (?, ?, 0)`).run(id, tag);
	else db.prepare(`INSERT OR IGNORE INTO tag_dismissals (item_id, tag) VALUES (?, ?)`).run(id, tag);
}
