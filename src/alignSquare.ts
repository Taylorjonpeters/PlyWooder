import { ShapeUtils, Vector2 } from 'three';
import type { Poly, Pt } from './geom';

/**
 * A printable, screw-down corner square that registers a sheet's corner on the spoilboard, so the
 * sheet can be flipped for the second side and land on the same datum.
 *
 * mm, Z up, bottom at z = 0. The origin is the inside corner and the stock occupies x > 0, y > 0, so
 * the reference faces are exactly y = 0 (bottom arm) and x = 0 (side arm). The L reaches from -25 to
 * 75 in both axes. The round relief at the origin lets a splintered stock corner, or the rounding a
 * printer leaves in an inside corner, sit clear instead of holding the stock off the faces.
 */
export const ALIGN_SQUARE = {
  arm: 100,
  width: 25,
  relief: 3,
  hole: 4.5,
  countersink: 9,
  /** Screw centres: two on each arm's centre line. */
  holes: [{ x: 15, y: -12.5 }, { x: 62.5, y: -12.5 }, { x: -12.5, y: 15 }, { x: -12.5, y: 62.5 }],
};

/** Segments in a screw hole, and in the relief's three-quarter arc. */
const HOLE_SEGS = 48;
const RELIEF_SEGS = 36;

/**
 * Height to print for a sheet `stock` mm thick: 2 mm under its top, so a machine that drives on the
 * stock (the GORDIX) passes over the square, kept within 4..12 mm and rounded down to 0.5 mm. Stock
 * too thin for a 4 mm square gets 0.5 mm under its top, but never less than 2 mm, the least that
 * still prints and holds a screw.
 */
export function alignSquareHeight(stock: number): number {
  const h = stock < 4.5 ? Math.max(2, stock - 0.5) : Math.max(4, Math.min(12, stock - 2));
  return Math.floor(h * 2) / 2;
}

/** The L with its corner relief, counter-clockwise. */
function outline(): Poly {
  const { arm, width: w, relief: r } = ALIGN_SQUARE;
  const end = arm - w;
  // The arc runs clockwise from (r, 0) to (0, r) the long way round, through the L. Its end points are
  // written out so they lie exactly on the reference faces.
  const arc: Pt[] = [];
  for (let i = 1; i < RELIEF_SEGS; i++) {
    const a = (-1.5 * Math.PI * i) / RELIEF_SEGS;
    arc.push({ x: r * Math.cos(a), y: r * Math.sin(a) });
  }
  return [
    { x: -w, y: -w }, { x: end, y: -w }, { x: end, y: 0 },
    { x: r, y: 0 }, ...arc, { x: 0, y: r },
    { x: 0, y: end }, { x: -w, y: end },
  ];
}

/** A circle wound clockwise, as a hole in the outline. */
const circle = (c: Pt, r: number): Poly =>
  Array.from({ length: HOLE_SEGS }, (_, i) => {
    const a = (-2 * Math.PI * i) / HOLE_SEGS;
    return { x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) };
  });

/** The solid as triangles, 9 numbers each, counter-clockwise seen from outside. */
export function alignSquareTriangles(height: number): Float32Array {
  const r = ALIGN_SQUARE.hole / 2;
  // A 90° countersink is as deep as it is wider in radius. Low squares get a smaller one, so at least
  // 1 mm of straight hole stays under it.
  const sink = Math.max(0, Math.min(ALIGN_SQUARE.countersink / 2 - r, height - 1));
  const rim = outline();
  const bores = ALIGN_SQUARE.holes.map((c) => circle(c, r));
  const mouths = ALIGN_SQUARE.holes.map((c) => circle(c, r + sink));
  const out: number[] = [];
  const tri = (...v: [Pt, number][]) => { for (const [p, z] of v) out.push(p.x, p.y, z); };

  const cap = (holes: Poly[], z: number, up: boolean) => {
    const v2 = (l: Poly) => l.map((p) => new Vector2(p.x, p.y));
    const pts = [rim, ...holes].flat();
    for (const [i, j, k] of ShapeUtils.triangulateShape(v2(rim), holes.map(v2))) {
      const [a, b, c] = [pts[i], pts[j], pts[k]];
      const ccw = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 0;
      if (ccw === up) tri([a, z], [b, z], [c, z]);
      else tri([a, z], [c, z], [b, z]);
    }
  };
  // Loops keep the solid on their left, so each wall faces right of travel.
  const wall = (low: Poly, z0: number, high: Poly, z1: number) => {
    low.forEach((a, i) => {
      const j = (i + 1) % low.length;
      tri([a, z0], [low[j], z0], [high[j], z1]);
      tri([a, z0], [high[j], z1], [high[i], z1]);
    });
  };

  cap(bores, 0, false);
  cap(mouths, height, true);
  wall(rim, 0, rim, height);
  bores.forEach((b, i) => {
    wall(b, 0, b, height - sink);
    wall(b, height - sink, mouths[i], height);
  });
  return new Float32Array(out);
}

/** The same solid as ASCII STL, for slicers. */
export function alignSquareStl(height: number): string {
  const t = alignSquareTriangles(height);
  const num = (v: number) => String(+v.toFixed(5));
  const lines = ['solid align_square'];
  for (let i = 0; i < t.length; i += 9) {
    const [ax, ay, az, bx, by, bz, cx, cy, cz] = t.subarray(i, i + 9);
    const u = [bx - ax, by - ay, bz - az];
    const v = [cx - ax, cy - ay, cz - az];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const len = Math.hypot(...n) || 1;
    lines.push(`facet normal ${n.map((q) => num(q / len)).join(' ')}`, ' outer loop');
    for (let k = 0; k < 9; k += 3) lines.push(`  vertex ${num(t[i + k])} ${num(t[i + k + 1])} ${num(t[i + k + 2])}`);
    lines.push(' endloop', 'endfacet');
  }
  lines.push('endsolid align_square', '');
  return lines.join('\n');
}
