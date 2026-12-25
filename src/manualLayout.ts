/**
 * Manual layout: moving parts of a packed layout by hand. No DOM in here (see manualView.ts).
 *
 * Every edit returns new groups and leaves the ones it was given alone, so packed layouts kept in
 * the cache are never touched. Anything worked out from placements (the cut network, the used
 * area) is recomputed for each sheet that changed.
 */
import ClipperLib from 'clipper-lib';
import { cutNetwork } from './cutpaths';
import { type BBox, type Poly, type Region, type Xform, applyXform, bbox, offsetRegions } from './geom';
import type { MaterialGroup } from './layout';
import { gapOf, type NestItem, type NestSettings, type Placement, type RotationRule, type SheetLayout } from './nest';

/** Parts may be this much closer than asked before it counts, mm: the packer's own rounding. */
export const FIT_TOL = 0.05;

/**
 * `keys` is the part at fault, or both parts of a pair. 'gap' is closer than the bit or blade is
 * wide, so cutting one part cuts into the other; 'tight' only eats into the extra safety gap.
 */
export type SheetProblem = { kind: 'overlap' | 'gap' | 'tight' | 'edge' | 'off' | 'grain'; keys: string[] };
export type Problem = SheetProblem & { gi: number; si: number };
/** Whether a problem would spoil a part or the cut. The rest are worth a warning, no more. */
export const blocks = (p: SheetProblem) => p.kind !== 'tight' && p.kind !== 'grain';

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

/** What is wrong with one part where it is, against the sheet and the other parts on it. */
export function checkPart(pl: Placement, others: Placement[], items: Items, s: NestSettings): SheetProblem[] {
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
    if (!boxesMeet(box, placedBox(oi, o.xform, s), gapOf(s))) continue;
    const theirs = polysOf(shapeOf(oi, s)).map((p) => applyXform(p, o.xform));
    const within = (gap: number) => commonArea(grown(it, s, gap).map((p) => applyXform(p, pl.xform)), theirs) >= 1e-4;
    if (!within(gapOf(s))) continue;
    // Touching edges share only slivers of rounding, so an overlap has to be worth more than that.
    const mine = polysOf(shapeOf(it, s)).map((p) => applyXform(p, pl.xform));
    out.push({ kind: commonArea(mine, theirs) > 1 ? 'overlap' : within(s.kerf) ? 'gap' : 'tight', keys: [pl.key, o.key] });
  }
  return out;
}

export function checkSheet(placements: Placement[], items: Items, s: NestSettings): SheetProblem[] {
  return placements.flatMap((pl, i) => checkPart(pl, placements.slice(i + 1), items, s));
}

export function checkGroups(groups: MaterialGroup[], s: NestSettings): Problem[] {
  return groups.flatMap((g, gi) => {
    const items = itemsOf(g);
    return (g.result?.sheets ?? []).flatMap((sh, si) => checkSheet(sh.placements, items, s).map((p) => ({ ...p, gi, si })));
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
 * Pull a dragged part onto a nearby line: the edge margin, exactly one gap from a neighbour, or
 * flush with a neighbour's edge. Each axis moves by at most `reach` mm.
 */
export function snapped(it: NestItem, x: Xform, others: Placement[], items: Items, s: NestSettings, reach: number): Xform {
  const b = placedBox(it, x, s), gap = gapOf(s), m = s.edgeMargin;
  const dx = [m - b.minX, s.sheetW - m - b.maxX], dy = [m - b.minY, s.sheetH - m - b.maxY];
  for (const o of others) {
    if (o.key === it.key) continue;
    const q = placedBox(items.get(o.key)!, o.xform, s);
    if (!boxesMeet(b, q, gap + reach)) continue;
    dx.push(q.maxX + gap - b.minX, q.minX - gap - b.maxX, q.minX - b.minX, q.maxX - b.maxX);
    dy.push(q.maxY + gap - b.minY, q.minY - gap - b.maxY, q.minY - b.minY, q.maxY - b.maxY);
  }
  const least = (ds: number[]) => ds.reduce((best, d) => (Math.abs(d) <= reach && Math.abs(d) < Math.abs(best) ? d : best), Infinity);
  const or0 = (d: number) => (Number.isFinite(d) ? d : 0);
  return { rot: x.rot, tx: x.tx + or0(least(dx)), ty: x.ty + or0(least(dy)) };
}

/**
 * Where a part fits on a sheet at its present turn: where it already is if that's clear, else the
 * lowest, leftmost clear spot against the margins or its neighbours. Null when there is none.
 */
export function clearSpot(it: NestItem, x: Xform, others: Placement[], items: Items, s: NestSettings): Xform | null {
  const ok = (t: Xform) => !checkPart({ key: it.key, partId: it.partId, xform: t }, others, items, s).some((p) => p.kind !== 'grain');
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
