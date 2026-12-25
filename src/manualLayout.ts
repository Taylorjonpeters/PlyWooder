/**
 * Manual layout: moving parts of a packed layout by hand. No DOM in here (see manualView.ts).
 *
 * Every edit returns new groups and leaves the ones it was given alone, so packed layouts kept in
 * the cache are never touched. Anything worked out from placements (the cut network, the used
 * area) is recomputed for each sheet that changed.
 */
import ClipperLib from 'clipper-lib';
import { cutNetwork } from './cutpaths';
import { type BBox, type Poly, type Pt, type Region, type Xform, applyXform, area, bbox, offsetRegions, subtract, thinPath } from './geom';
import type { MaterialGroup } from './layout';
import { gapOf, type NestItem, type NestSettings, type Placement, type RotationRule, type SheetLayout } from './nest';

/** Parts may be this much closer than asked before it counts, mm: the packer's own rounding. */
export const FIT_TOL = 0.05;

/**
 * `keys` is the part at fault, or both parts of a pair. 'gap' is closer than the bit or blade is
 * wide, so cutting one part cuts into the other. One bit apart is fine: the two cuts are then one.
 * By hand the extra safety gap is the user's to use up, so it isn't checked.
 */
export type SheetProblem = { kind: 'overlap' | 'gap' | 'edge' | 'off' | 'grain'; keys: string[] };
export type Problem = SheetProblem & { gi: number; si: number };
/** Whether a problem would spoil a part or the cut. The rest are worth a warning, no more. */
export const blocks = (p: SheetProblem) => p.kind !== 'grain';

type Items = Map<string, NestItem>;
export const itemsOf = (g: MaterialGroup): Items => new Map(g.items.map((it) => [it.key, it]));

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const shapeOf = (it: NestItem, s: NestSettings): Region[] => (s.shape === 'hull' ? [{ outer: it.hull, holes: [] }] : it.regions);
const polysOf = (rs: Region[]) => rs.flatMap((r) => [r.outer, ...r.holes]);

/** Each part's outline grown by the gap, in its own coordinates. Growing curves is the slow step. */
const grownCache = new WeakMap<Region[], Map<string, Poly[]>>();
function grown(it: NestItem, s: NestSettings, gap: number): Poly[] {
  let byGap = grownCache.get(it.regions);
  if (!byGap) grownCache.set(it.regions, (byGap = new Map()));
  const by = Math.max(0, gap - FIT_TOL), key = `${s.shape}:${by}`;
  let polys = byGap.get(key);
  if (!polys) byGap.set(key, (polys = offsetRegions(shapeOf(it, s), by)));
  return polys;
}

/** The part's bounding box on the sheet. */
export const placedBox = (it: NestItem, x: Xform, s: NestSettings): BBox => bbox(shapeOf(it, s).flatMap((r) => applyXform(r.outer, x)));

const boxesMeet = (a: BBox, b: BBox, by: number) =>
  a.minX < b.maxX + by && b.minX < a.maxX + by && a.minY < b.maxY + by && b.minY < a.maxY + by;

/** Area two sets of oriented polygons (outers CCW, holes CW) have in common, mm². */
function commonArea(a: Poly[], b: Poly[]): number {
  const path = (p: Poly) => p.map((q) => ({ X: Math.round(q.x * 1000), Y: Math.round(q.y * 1000) }));
  const c = new ClipperLib.Clipper();
  c.AddPaths(a.map(path), ClipperLib.PolyType.ptSubject, true);
  c.AddPaths(b.map(path), ClipperLib.PolyType.ptClip, true);
  const out: ClipperLib.Paths = [];
  c.Execute(ClipperLib.ClipType.ctIntersection, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
  // Holes come back with the opposite sign, so the plain sum is the area.
  return Math.abs(out.reduce((sum, p) => sum + ClipperLib.Clipper.Area(p), 0)) / 1e6;
}

/** What is wrong with one part where it is, against the sheet and the other parts on it, which must be `gap` away. */
export function checkPart(pl: Placement, others: Placement[], items: Items, s: NestSettings, gap = s.kerf): SheetProblem[] {
  const it = items.get(pl.key)!;
  const out: SheetProblem[] = [];
  const box = placedBox(it, pl.xform, s);
  const past = (m: number) => box.minX < m || box.minY < m || box.maxX > s.sheetW - m || box.maxY > s.sheetH - m;
  if (past(-FIT_TOL)) out.push({ kind: 'off', keys: [pl.key] });
  else if (past(s.edgeMargin - FIT_TOL)) out.push({ kind: 'edge', keys: [pl.key] });
  if (s.rotation === 'grain' && Math.abs(Math.sin(pl.xform.rot)) > 1e-6) out.push({ kind: 'grain', keys: [pl.key] });
  for (const o of others) {
    if (o.key === pl.key) continue;
    const oi = items.get(o.key)!;
    if (!boxesMeet(box, placedBox(oi, o.xform, s), gap)) continue;
    const theirs = polysOf(shapeOf(oi, s)).map((p) => applyXform(p, o.xform));
    if (commonArea(grown(it, s, gap).map((p) => applyXform(p, pl.xform)), theirs) < 1e-4) continue;
    // Touching edges share only slivers of rounding, so an overlap has to be worth more than that.
    const mine = polysOf(shapeOf(it, s)).map((p) => applyXform(p, pl.xform));
    out.push({ kind: commonArea(mine, theirs) > 1 ? 'overlap' : 'gap', keys: [pl.key, o.key] });
  }
  return out;
}

export function checkSheet(placements: Placement[], items: Items, s: NestSettings): SheetProblem[] {
  return placements.flatMap((pl, i) => checkPart(pl, placements.slice(i + 1), items, s));
}

/** `off` are disabled parts: they aren't cut, so nothing has to keep clear of them. */
export function checkGroups(groups: MaterialGroup[], s: NestSettings, off: ReadonlySet<string> = new Set()): Problem[] {
  return groups.flatMap((g, gi) => {
    const items = itemsOf(g);
    return (g.result?.sheets ?? []).flatMap((sh, si) => checkSheet(sh.placements.filter((p) => !off.has(p.key)), items, s).map((p) => ({ ...p, gi, si })));
  });
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

/** A sheet with these placements, and everything worked out from them made fresh. */
export function deriveSheet(placements: Placement[], items: Items, s: NestSettings): SheetLayout {
  const regions = placements.map((pl) => items.get(pl.key)!.regions.map((r) => ({
    outer: applyXform(r.outer, pl.xform), holes: r.holes.map((h) => applyXform(h, pl.xform)),
  })));
  return {
    placements,
    // The packer's own strip cuts no longer describe the sheet.
    cuts: [], steps: [],
    usedArea: placements.reduce((a, pl) => a + items.get(pl.key)!.area, 0),
    network: cutNetwork(regions, s.kerf, s.sheetW, s.sheetH, s.edgeMargin),
  };
}

/** Independent copies of packed groups, with every sheet worked out again for these settings. */
export function deriveGroups(groups: MaterialGroup[], s: NestSettings): MaterialGroup[] {
  return groups.map((g) => {
    if (!g.result) return { ...g };
    const items = itemsOf(g);
    const sheets = g.result.sheets.map((sh) => deriveSheet(sh.placements.map((pl) => ({ ...pl, xform: { ...pl.xform } })), items, s));
    return { ...g, result: { ...g.result, unplaced: [...g.result.unplaced], sheets } };
  });
}

/**
 * The groups as they will be cut: without the disabled parts, and with those sheets' cut paths and
 * areas worked out again. Sheets keep their numbers, so one with every part disabled stays, empty.
 */
export function withoutParts(groups: MaterialGroup[], off: ReadonlySet<string>, s: NestSettings): MaterialGroup[] {
  if (!off.size) return groups;
  return groups.map((g) => {
    if (!g.items.some((it) => off.has(it.key))) return g;
    const items = itemsOf(g);
    const sheets = g.result?.sheets.map((sh) => (sh.placements.some((p) => off.has(p.key))
      ? deriveSheet(sh.placements.filter((p) => !off.has(p.key)), items, s) : sh));
    return { ...g, items: g.items.filter((it) => !off.has(it.key)), result: g.result && { ...g.result, sheets: sheets!, unplaced: g.result.unplaced.filter((k) => !off.has(k)) } };
  });
}

/**
 * A layout packed without the disabled parts, with those parts noted on the first sheet so they can
 * be listed and put back. Where they are noted means nothing: they may lie on top of other parts.
 */
export function noteOff(g: MaterialGroup, off: ReadonlySet<string>, s: NestSettings): MaterialGroup {
  const left = g.items.filter((it) => off.has(it.key));
  if (!left.length || !g.result) return g;
  const placements = left.map((it) => ({ key: it.key, partId: it.partId, xform: { rot: 0, tx: s.edgeMargin, ty: s.edgeMargin } }));
  const [first = { placements: [], cuts: [], steps: [], usedArea: 0 }, ...rest] = g.result.sheets;
  return { ...g, result: { ...g.result, sheets: [{ ...first, placements: [...first.placements, ...placements] }, ...rest] } };
}

export type Spot = { gi: number; si: number; placement: Placement };

export function findPlacement(groups: MaterialGroup[], key: string): Spot | null {
  for (let gi = 0; gi < groups.length; gi++) {
    const sheets = groups[gi].result?.sheets ?? [];
    for (let si = 0; si < sheets.length; si++) {
      const placement = sheets[si].placements.find((p) => p.key === key);
      if (placement) return { gi, si, placement };
    }
  }
  return null;
}

/**
 * Put a part at `xform` on sheet `si` of its own thickness. `si` one past the last sheet adds a
 * sheet, and a sheet left empty is dropped.
 */
export function placePart(groups: MaterialGroup[], key: string, si: number, xform: Xform, s: NestSettings): MaterialGroup[] {
  const at = findPlacement(groups, key);
  if (!at) return groups;
  const g = groups[at.gi], items = itemsOf(g), from = g.result!.sheets;
  if (si < 0 || si > from.length) return groups;
  const moved: Placement = { ...at.placement, xform: { ...xform } };
  const sheets = [...from];
  if (si === at.si) {
    sheets[si] = deriveSheet(from[si].placements.map((p) => (p.key === key ? moved : p)), items, s);
  } else {
    sheets[at.si] = deriveSheet(from[at.si].placements.filter((p) => p.key !== key), items, s);
    sheets[si] = deriveSheet([...(from[si]?.placements ?? []), moved], items, s);
  }
  const next = { ...g, result: { ...g.result!, sheets: sheets.filter((sh) => sh.placements.length) } };
  return groups.map((q, i) => (i === at.gi ? next : q));
}

/** Quarter turns, unless the rotation setting is finer, or keeps the grain (half turns only). */
export const turnStep = (rule: RotationRule) => ({ free90: Math.PI / 2, grain: Math.PI, deg45: Math.PI / 4, deg15: Math.PI / 12 })[rule];

/** Turn a part about the middle of its bounding box. `dir` 1 is counterclockwise on the sheet. */
export function turned(it: NestItem, x: Xform, s: NestSettings, dir: 1 | -1): Xform {
  const before = placedBox(it, x, s);
  const full = 2 * Math.PI, fine = Math.PI / 12;
  let rot = (((x.rot + dir * turnStep(s.rotation)) % full) + full) % full;
  // Keep whole steps exact, so many turns never leave a part a hair off square.
  const steps = Math.round(rot / fine);
  if (Math.abs(rot - steps * fine) < 1e-6) rot = (steps % 24) * fine;
  const after = placedBox(it, { rot, tx: 0, ty: 0 }, s);
  return {
    rot,
    tx: (before.minX + before.maxX - after.minX - after.maxX) / 2,
    ty: (before.minY + before.maxY - after.minY - after.maxY) / 2,
  };
}

/**
 * Pull a dragged part onto a nearby line: the edge margin, exactly one bit or one full gap from a
 * neighbour, or flush with a neighbour's edge. Each axis moves by at most `reach` mm.
 */
export function snapped(it: NestItem, x: Xform, others: Placement[], items: Items, s: NestSettings, reach: number): Xform {
  const b = placedBox(it, x, s), gap = gapOf(s), m = s.edgeMargin;
  const dx = [m - b.minX, s.sheetW - m - b.maxX], dy = [m - b.minY, s.sheetH - m - b.maxY];
  for (const o of others) {
    if (o.key === it.key) continue;
    const q = placedBox(items.get(o.key)!, o.xform, s);
    if (!boxesMeet(b, q, gap + reach)) continue;
    for (const g of [s.kerf, gap]) {
      dx.push(q.maxX + g - b.minX, q.minX - g - b.maxX);
      dy.push(q.maxY + g - b.minY, q.minY - g - b.maxY);
    }
    dx.push(q.minX - b.minX, q.maxX - b.maxX);
    dy.push(q.minY - b.minY, q.maxY - b.maxY);
  }
  const least = (ds: number[]) => ds.reduce((best, d) => (Math.abs(d) <= reach && Math.abs(d) < Math.abs(best) ? d : best), Infinity);
  const or0 = (d: number) => (Number.isFinite(d) ? d : 0);
  return { rot: x.rot, tx: x.tx + or0(least(dx)), ty: x.ty + or0(least(dy)) };
}

/**
 * Where a part fits on a sheet at its present turn with the full gap around it: where it already is
 * if that's clear, else the lowest, leftmost clear spot against the margins or its neighbours. Null
 * when there is none.
 */
export function clearSpot(it: NestItem, x: Xform, others: Placement[], items: Items, s: NestSettings): Xform | null {
  const ok = (t: Xform) => !checkPart({ key: it.key, partId: it.partId, xform: t }, others, items, s, gapOf(s)).some(blocks);
  if (ok(x)) return x;
  const b = placedBox(it, x, s), gap = gapOf(s), m = s.edgeMargin;
  const boxes = others.filter((o) => o.key !== it.key).map((o) => placedBox(items.get(o.key)!, o.xform, s));
  const xs = [m, ...boxes.map((q) => q.maxX + gap)].sort((p, q) => p - q);
  const ys = [m, ...boxes.map((q) => q.maxY + gap)].sort((p, q) => p - q);
  for (const px of xs) for (const py of ys) {
    const t = { rot: x.rot, tx: x.tx + px - b.minX, ty: x.ty + py - b.minY };
    if (ok(t)) return t;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Keeping parts apart. For one part at one turn, every place its origin may go on a sheet is worked
// out as a region; a drag then goes to the nearest point of it, so the part slides along its
// neighbours and hops over them, but never comes closer than the bit is wide.
// ---------------------------------------------------------------------------

/** Contact is drawn this much loose, mm, so a slot exactly as wide as the part doesn't vanish. Well inside FIT_TOL. */
const SLACK = 0.02;
/** Most edge pairs to sweep for two shapes; past it their curves are simplified, erring on the far side. */
const MAX_PAIRS = 3000;

const thinned = (p: Poly, tol: number): Poly => { const q = thinPath([...p, p[0]], tol).slice(0, -1); return q.length >= 3 ? q : p; };
const isConvex = (p: Poly) => p.every((a, i) => {
  const b = p[(i + 1) % p.length], c = p[(i + 2) % p.length];
  return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) >= -1e-9;
});

/** Every sum of a point of `a` and a point of `b`: for convex shapes, their edges in order of direction. */
function convexSum(a: Poly, b: Poly): Poly {
  const fromLowest = (p: Poly) => {
    let k = 0;
    p.forEach((q, i) => { if (q.y < p[k].y || (q.y === p[k].y && q.x < p[k].x)) k = i; });
    return [...p.slice(k), ...p.slice(0, k)];
  };
  const p = fromLowest(a), q = fromLowest(b), out: Poly = [];
  for (let i = 0, j = 0; i < p.length || j < q.length;) {
    const u = p[i % p.length], v = q[j % q.length];
    out.push({ x: u.x + v.x, y: u.y + v.y });
    const un = p[(i + 1) % p.length], vn = q[(j + 1) % q.length];
    const turn = (un.x - u.x) * (vn.y - v.y) - (un.y - u.y) * (vn.x - v.x);
    if (j >= q.length || (i < p.length && turn > 0)) i++;
    else if (i >= p.length || turn < 0) j++;
    else { i++; j++; }
  }
  return out;
}

/** The same for any two regions: every edge swept along every edge, and each region set on the other. */
function regionSum(a: Region, b: Region): Poly[] {
  if (!a.holes.length && !b.holes.length && isConvex(a.outer) && isConvex(b.outer)) return [convexSum(a.outer, b.outer)];
  const out: Poly[] = [];
  const shift = (p: Poly, by: Pt) => p.map((q) => ({ x: q.x + by.x, y: q.y + by.y }));
  out.push(...polysOf([a]).map((p) => shift(p, b.outer[0])), ...polysOf([b]).map((p) => shift(p, a.outer[0])));
  for (const p of polysOf([a])) for (const q of polysOf([b])) {
    for (let i = 0; i < p.length; i++) for (let j = 0; j < q.length; j++) {
      const u = p[i], un = p[(i + 1) % p.length], v = q[j], vn = q[(j + 1) % q.length];
      const quad = [{ x: u.x + v.x, y: u.y + v.y }, { x: un.x + v.x, y: un.y + v.y }, { x: un.x + vn.x, y: un.y + vn.y }, { x: u.x + vn.x, y: u.y + vn.y }];
      out.push(area(quad) < 0 ? quad.reverse() : quad);
    }
  }
  return out;
}

/** The places a part's origin (tx, ty) may go, at one turn, beside these other parts. */
export type Room = { rot: number; free: Region[] };

export function roomFor(it: NestItem, rot: number, others: Placement[], items: Items, s: NestSettings): Room {
  const b = placedBox(it, { rot, tx: 0, ty: 0 }, s), m = s.edgeMargin - SLACK;
  const x0 = m - b.minX, x1 = s.sheetW - m - b.maxX, y0 = m - b.minY, y1 = s.sheetH - m - b.maxY;
  if (x1 <= x0 || y1 <= y0) return { rot, free: [] };
  // The part turned half round about its origin: set on a neighbour, it covers the origins that would hit it.
  const turnRound = (r: Region, tol: number): Region => {
    const f = (p: Poly) => thinned(applyXform(p, { rot: rot + Math.PI, tx: 0, ty: 0 }), tol);
    return { outer: f(r.outer), holes: r.holes.map(f) };
  };
  const taken: Poly[] = [];
  for (const o of others) {
    if (o.key === it.key) continue;
    const oi = items.get(o.key)!;
    for (let tol = 0.01; ; tol *= 2) {
      const mine = shapeOf(it, s).map((r) => turnRound(r, tol));
      // Simplified curves cut corners, so past the finest setting stand off by as much again.
      const by = Math.max(0, s.kerf - SLACK + (tol > 0.01 ? 2 * tol : 0));
      // Taken from nothing: sorts the outlines into regions with their openings kept.
      const theirs = subtract(offsetRegions(shapeOf(oi, s), by).map((p) => applyXform(p, o.xform)), [])
        .map((r) => ({ outer: thinned(r.outer, tol), holes: r.holes.map((h) => thinned(h, tol)) }));
      const n = (rs: Region[]) => polysOf(rs).reduce((sum, p) => sum + p.length, 0);
      const simple = [...mine, ...theirs].every((r) => !r.holes.length && isConvex(r.outer));
      if (!simple && n(mine) * n(theirs) > MAX_PAIRS && tol < 1) continue;
      for (const p of mine) for (const q of theirs) taken.push(...regionSum(p, q));
      break;
    }
  }
  return { rot, free: subtract([[{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }]], taken) };
}

/** The allowed place nearest to `x`, or null when the part doesn't fit on the sheet at this turn. */
export function nearestIn(room: Room, x: Xform): Xform | null {
  const inside = (p: Poly) => {
    let odd = false;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      if ((p[i].y > x.ty) !== (p[j].y > x.ty) && x.tx < ((p[j].x - p[i].x) * (x.ty - p[i].y)) / (p[j].y - p[i].y) + p[i].x) odd = !odd;
    }
    return odd;
  };
  if (room.free.some((r) => inside(r.outer) && !r.holes.some(inside))) return x;
  let best: Xform | null = null, bestD = Infinity;
  for (const p of polysOf(room.free)) for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length], dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((x.tx - a.x) * dx + (x.ty - a.y) * dy) / (dx * dx + dy * dy || 1)));
    const q = { x: a.x + dx * t, y: a.y + dy * t }, d = Math.hypot(q.x - x.tx, q.y - x.ty);
    if (d < bestD) { bestD = d; best = { rot: x.rot, tx: q.x, ty: q.y }; }
  }
  return best;
}

/**
 * Where a part goes when it is asked to go to `x`: there, snapped to a nearby line within `reach`,
 * or as near as it may. Null when it doesn't fit on the sheet at all.
 */
export function settle(it: NestItem, x: Xform, room: Room, others: Placement[], items: Items, s: NestSettings, reach = 0): Xform | null {
  const ok = (t: Xform) => !checkPart({ key: it.key, partId: it.partId, xform: t }, others, items, s).some(blocks);
  const want = reach > 0 ? snapped(it, x, others, items, s, reach) : x;
  if (ok(want)) return want;
  const near = nearestIn(room, x);
  if (!near) return null;
  // Resting against something: take up the slack by stepping back off it, then snap, so that
  // straight edges end up exactly one bit apart. A slot too tight for the step still snaps.
  const d = Math.hypot(near.tx - x.tx, near.ty - x.ty) || 1;
  const back = { ...near, tx: near.tx + ((near.tx - x.tx) / d) * SLACK, ty: near.ty + ((near.ty - x.ty) / d) * SLACK };
  const rest = ok(back) ? back : near;
  for (const r of [Math.max(reach, 0.5), 0.5]) {
    const exact = snapped(it, rest, others, items, s, r);
    if (ok(exact)) return exact;
  }
  return ok(rest) ? rest : null;
}

/** Move a part straight by (dx, dy), stopping where it meets something. */
export function slide(it: NestItem, x: Xform, dx: number, dy: number, others: Placement[], items: Items, s: NestSettings): Xform {
  const at = (f: number): Xform => ({ rot: x.rot, tx: x.tx + dx * f, ty: x.ty + dy * f });
  const ok = (t: Xform) => !checkPart({ key: it.key, partId: it.partId, xform: t }, others, items, s).some(blocks);
  if (ok(at(1))) return at(1);
  // Already in the way of something, after a settings change say: go to the nearest place that isn't.
  if (!ok(x)) return settle(it, at(1), roomFor(it, x.rot, others, items, s), others, items, s) ?? x;
  let lo = 0, hi = 1;
  for (let i = 0; i < 14; i++) { const mid = (lo + hi) / 2; if (ok(at(mid))) lo = mid; else hi = mid; }
  // The checks allow FIT_TOL; end on the exact line instead when there is one, moving only this way.
  const end = at(lo), exact = snapped(it, end, others, items, s, 0.1);
  const along = dx ? { ...end, tx: exact.tx } : { ...end, ty: exact.ty };
  return ok(along) ? along : end;
}

// ---------------------------------------------------------------------------
// Saving with the project: only where the parts are; the rest is worked out again.
// ---------------------------------------------------------------------------

export type SavedGroup = { sheets: Placement[][]; unplaced: string[] };

export const saveGroups = (groups: MaterialGroup[]): SavedGroup[] =>
  groups.map((g) => ({ sheets: g.result?.sheets.map((sh) => sh.placements) ?? [], unplaced: g.result?.unplaced ?? [] }));

/**
 * Saved placements on freshly made groups. Null unless they hold exactly the parts the groups do,
 * each once, since a layout with a part missing or doubled must never be cut.
 */
export function restoreGroups(saved: unknown, groups: MaterialGroup[], s: NestSettings): MaterialGroup[] | null {
  if (!Array.isArray(saved) || saved.length !== groups.length) return null;
  const out: MaterialGroup[] = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i], items = itemsOf(g), raw = saved[i] as Partial<SavedGroup> | null;
    if (!Array.isArray(raw?.sheets) || !raw.sheets.every(Array.isArray) || !Array.isArray(raw.unplaced)) return null;
    const placed = raw.sheets.flat();
    const keys = [...placed.map((p) => p?.key), ...raw.unplaced];
    if (keys.length !== items.size || new Set(keys).size !== keys.length || !keys.every((k) => items.has(k))) return null;
    if (!placed.every((p) => p.xform && [p.xform.rot, p.xform.tx, p.xform.ty].every(Number.isFinite))) return null;
    const sheets = raw.sheets.filter((ps) => ps.length).map((ps) => deriveSheet(
      ps.map(({ key, xform }) => ({ key, partId: items.get(key)!.partId, xform: { rot: xform.rot, tx: xform.tx, ty: xform.ty } })), items, s));
    out.push({ ...g, result: { sheets, unplaced: [...raw.unplaced], ms: 0 } });
  }
  return out;
}
