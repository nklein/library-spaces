import type { ArrowStyle, SpaceArrow } from '#lib/types.ts';

/** Arrow geometry on a space, in world coordinates. */

export interface Point {
	x: number;
	y: number;
}
export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export const ARROW_LABELS: Record<ArrowStyle, string> = {
	line: 'Line',
	dashed: 'Dashed line',
	arrow: 'Arrow',
	'dashed-arrow': 'Dashed arrow',
	double: 'Double arrow',
	'dashed-double': 'Dashed double arrow'
};

export const isDashed = (s: ArrowStyle) => s.startsWith('dashed');
export const headAtEnd = (s: ArrowStyle) => s !== 'line' && s !== 'dashed';
export const headAtStart = (s: ArrowStyle) => s.endsWith('double');

const center = (r: Rect): Point => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** Where the ray from the middle of `r` toward `toward` leaves the rectangle (plus `gap`). */
function exitPoint(r: Rect, toward: Point, gap: number): Point {
	const c = center(r);
	const dx = toward.x - c.x;
	const dy = toward.y - c.y;
	if (!dx && !dy) return c;
	const t = Math.min(
		dx ? (r.w / 2 + gap) / Math.abs(dx) : Infinity,
		dy ? (r.h / 2 + gap) / Math.abs(dy) : Infinity
	);
	return { x: c.x + dx * t, y: c.y + dy * t };
}

export interface ArrowGeometry {
	/** SVG path data: a quadratic curve from edge to edge. */
	d: string;
	start: Point;
	end: Point;
	/** The curve's control point. */
	control: Point;
	/** The middle of the curve, where the bend handle sits. */
	handle: Point;
}

/**
 * The curve for an arrow between two cards. Its control point is the midpoint between the card
 * centers plus the arrow's bend, so a bent arrow keeps its shape when the cards move. The ends
 * stop just outside each card's edge, aimed along the curve.
 */
export function arrowGeometry(arrow: SpaceArrow, from: Rect, to: Rect, gap = 6): ArrowGeometry {
	const a = center(from);
	const b = center(to);
	const control = {
		x: (a.x + b.x) / 2 + (arrow.bend_x ?? 0),
		y: (a.y + b.y) / 2 + (arrow.bend_y ?? 0)
	};
	const start = exitPoint(from, control, gap);
	const end = exitPoint(to, control, gap);
	const handle = {
		x: 0.25 * start.x + 0.5 * control.x + 0.25 * end.x,
		y: 0.25 * start.y + 0.5 * control.y + 0.25 * end.y
	};
	return {
		d: `M${start.x},${start.y} Q${control.x},${control.y} ${end.x},${end.y}`,
		start,
		end,
		control,
		handle
	};
}

/** The bend that puts the control point at `control`, for cards `from` and `to`. */
export function bendFor(control: Point, from: Rect, to: Rect): Point {
	const a = center(from);
	const b = center(to);
	return { x: control.x - (a.x + b.x) / 2, y: control.y - (a.y + b.y) / 2 };
}
