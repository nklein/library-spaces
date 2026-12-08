/** How wide cards are on a space, and how tall one is taken to be until it's been measured. */
export const CARD_WIDTH = 240;
export const DEFAULT_HEIGHT = 200;

/** A card's rectangle on a space, in space coordinates. */
export type Rect = { x: number; y: number; w: number; h: number };

/** Room left between a new card and those already there. */
const GAP = 24;

/**
 * A free spot for a new card of size w × h, as close to (cx, cy) as possible: grid cells in rings
 * around it, nearest first, starting to the right and going clockwise. Used by the canvas, and by
 * the item page when it puts an item on a space.
 */
export function freeSpot(rects: Rect[], cx: number, cy: number, w: number, h: number): { x: number; y: number } {
	const stepX = w + GAP;
	const stepY = h + GAP;
	const ox = cx - w / 2;
	const oy = cy - h / 2;
	const free = (x: number, y: number) =>
		rects.every((r) => x + w + GAP <= r.x || r.x + r.w + GAP <= x || y + h + GAP <= r.y || r.y + r.h + GAP <= y);
	const angle = (i: number, j: number) => (Math.atan2(j, i) + 2 * Math.PI) % (2 * Math.PI);
	for (let ring = 0; ring < 100; ring++) {
		const cells: [number, number][] = [];
		for (let j = -ring; j <= ring; j++)
			for (let i = -ring; i <= ring; i++) if (Math.max(Math.abs(i), Math.abs(j)) === ring) cells.push([i, j]);
		cells.sort(([a, b], [c, d]) => a * a + b * b - (c * c + d * d) || angle(a, b) - angle(c, d));
		for (const [i, j] of cells) {
			const x = ox + i * stepX;
			const y = oy + j * stepY;
			if (free(x, y)) return { x, y };
		}
	}
	return { x: ox, y: oy };
}
