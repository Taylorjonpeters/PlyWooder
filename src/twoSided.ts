import { activePoint, currentTable, gordixFit, pinTool, planPinTable, planSheet, stockSupport, tablePoints, type CamFile, type CamJob, type CamSettings, type CamSheet, type Corner, type Flip, type SideInfo, type ThroughMode } from './cam';
import { pegHoles } from './alignSquare';
import { offsetRegions, type Poly, type Pt, type Region } from './geom';

/**
 * Two-sided machining. Side A is the sheet as the layout shows it. Side B is the same sheet turned
 * over: its shapes are mirrored and its pockets swap faces, after which it is planned and written
 * like any other sheet. Nothing further down has to know about the flip.
 *
 * The datum is one physical corner of the stock. It moves on the machine when the stock turns over,
 * and side B is registered on it, so a sheet that is a little off its nominal size still lines up.
 */

export const CORNERS: Corner[] = ['ll', 'lr', 'ul', 'ur'];
export const CORNER_NAME: Record<Corner, string> = { ll: 'lower-left', lr: 'lower-right', ul: 'upper-left', ur: 'upper-right' };
export const FLIP_NAME: Record<Flip, string> = { x: 'left to right', y: 'bottom to top' };

/** The datum corner as the stock lies for side A. At a zero point it is the corner in the square. */
export const datumOf = (cfg: CamSettings): Corner => (activePoint(cfg) ? 'll' : cfg.datum);

/** Where a corner of the stock lands on the machine once the stock is turned over. */
export const flipCorner = (c: Corner, flip: Flip): Corner =>
  ((flip === 'x' ? c[0] + (c[1] === 'l' ? 'r' : 'l') : (c[0] === 'l' ? 'u' : 'l') + c[1]) as Corner);

/** The corner a corner origin sits on for this side. With pins, X0 Y0 stays where side A had it. */
export const zeroCorner = (side: SideInfo | undefined): Corner | undefined => side?.zero ?? side?.datum;

/** A corner's position in sheet coordinates. */
export const cornerPoint = (c: Corner, w: number, h: number): Pt => ({ x: c[1] === 'l' ? 0 : w, y: c[0] === 'l' ? 0 : h });

/** A point on one side, seen from the other: the same formula both ways. */
export const flipPoint = (p: Pt, flip: Flip, w: number, h: number): Pt => (flip === 'x' ? { x: w - p.x, y: p.y } : { x: p.x, y: h - p.y });

/** The sheet as it lies on the machine after the flip. */
export function flipSheet(sheet: CamSheet, flip: Flip): CamSheet {
  // Mirroring turns every polygon's winding round, so reverse the points to keep outers CCW and holes CW.
  const poly = (p: Poly): Poly => p.map((q) => flipPoint(q, flip, sheet.w, sheet.h)).reverse();
  const region = (r: Region): Region => ({ outer: poly(r.outer), holes: r.holes.map(poly) });
  return {
    ...sheet,
    shapes: sheet.shapes.map((s) => ({
      ...s,
      regions: s.regions.map(region),
      pockets: s.pockets.map((k) => ({ ...k, side: k.side === 'top' ? 'bottom' as const : 'top' as const, regions: k.regions.map(region) })),
      label: { ...s.label, ...flipPoint(s.label, flip, sheet.w, sheet.h) },
    })),
  };
}

/** One side of a sheet, planned. `info` is absent when the sheet is cut from one side only. */
export type SideJob = {
  sheet: CamSheet; job: CamJob; info?: SideInfo;
  /** On side A of a job with pins: the file that drills the table, to run before this side. */
  table?: { file: CamFile; info: SideInfo };
};

/** Lengths dowel pins are commonly sold in, mm. */
const PIN_LENGTHS = [10, 12, 16, 20, 25, 30, 35, 40, 45, 50, 60];
/** The longest pin that still sits at least 2 mm below the top of the stock, and the longest shop size of it. */
export function pinLength(stock: number, cfg: CamSettings) {
  const max = Math.floor(stock + cfg.pinDepth - 2);
  return { max, shop: PIN_LENGTHS.filter((l) => l <= max && l > cfg.pinDepth + 3).at(-1) };
}

/** Wood left between a pin hole and the stock's edge, or the nearest cut, mm. */
const PIN_EDGE = 6;
const PIN_CLEAR = 3;
/** Pins closer together than this don't hold the stock's angle well enough to be worth it, mm. */
const PIN_MIN_APART = 120;
/** How far off the middle the pins sit, so a stock turned the wrong way doesn't fit on them, mm. */
const PIN_KEY = 15;

/** Whether a pin centred at `p` misses every part and every cut that frees one. */
function pinClearance(sheet: CamSheet, cfg: CamSettings, jobs: { job: CamJob; back: boolean }[]) {
  const r = pinTool(cfg).width / 2;
  // Whatever is inside a part's outline is out of bounds, its holes included.
  const solid = sheet.shapes.flatMap((s) => offsetRegions(s.regions.map((q) => ({ outer: q.outer, holes: [] })), r + PIN_CLEAR));
  // Passes repeat the same line at each depth: keep each once.
  const lines = new Map<string, { a: Pt; b: Pt; d: number }>();
  for (const { job, back } of jobs) for (const f of job.files) {
    for (let i = 1; i < f.moves.length; i++) {
      const m = f.moves[i], p = f.moves[i - 1];
      if (m.op !== 'outline' || m.rapid || m.z >= 0) continue;
      const [a, b] = back ? [flipPoint(p, cfg.flip, sheet.w, sheet.h), flipPoint(m, cfg.flip, sheet.w, sheet.h)] : [p, m];
      lines.set([a.x, a.y, b.x, b.y].map((v) => v.toFixed(1)).join(), { a, b, d: f.tool!.diameter / 2 + r + PIN_CLEAR });
    }
  }
  const segs = [...lines.values()];
  const inside = (p: Pt, poly: Poly) => {
    let on = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i], b = poly[j];
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) on = !on;
    }
    return on;
  };
  // Holes already meant for the corner square: a pin beside or in one has nothing to hold it.
  const point = activePoint(cfg);
  const taken = point ? pegHoles(tablePoints(cfg).filter((q) => q.drilled || q.id === point.id)).map((q) => ({ x: q.x - point.x, y: q.y - point.y })) : [];
  return (p: Pt) => {
    if (taken.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 2 * r + PIN_CLEAR)) return false;
    const e = r + PIN_EDGE;
    if (p.x < e || p.y < e || p.x > sheet.w - e || p.y > sheet.h - e) return false;
    if (solid.some((poly) => inside(p, poly))) return false;
    return !segs.some(({ a, b, d }) => {
      const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
      const t = L ? Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)) : 0;
      return (a.x + dx * t - p.x) ** 2 + (a.y + dy * t - p.y) ** 2 < d * d;
    });
  };
}

/**
 * Two pin centres that swap places, or stay put, when the stock turns over: either mirrored about
 * the flip line or both on it. That is what makes the stock's own edges stop mattering. Returned in
 * side A's coordinates, as far apart as the waste allows; null when there's no room.
 */
export function placePins(sheet: CamSheet, cfg: CamSettings, jobs: { job: CamJob; back: boolean }[]): Pt[] | null {
  // Along u the flip mirrors; v is the other way.
  const [U, V] = cfg.flip === 'x' ? [sheet.w, sheet.h] : [sheet.h, sheet.w];
  const at = (u: number, v: number): Pt => (cfg.flip === 'x' ? { x: u, y: v } : { x: v, y: u });
  if (cfg.pinPlace === 'set') return [at(cfg.pinInset, cfg.pinOffset), at(U - cfg.pinInset, cfg.pinOffset)];

  const step = Math.max(4, Math.max(U, V) / 250);
  const steps = (to: number) => Array.from({ length: Math.max(0, Math.floor(to / step)) }, (_, i) => (i + 1) * step);
  const clear = pinClearance(sheet, cfg, jobs);
  const pairs: { pins: Pt[]; apart: number }[] = [];
  for (const v of steps(V)) {
    if (Math.abs(v - V / 2) < PIN_KEY) continue;
    for (const u of steps((U - PIN_MIN_APART) / 2)) pairs.push({ pins: [at(u, v), at(U - u, v)], apart: U - 2 * u });
  }
  const spine = steps(V).filter((v) => clear(at(U / 2, v)));
  for (const a of spine) for (const b of spine) {
    if (b - a >= PIN_MIN_APART && Math.abs(a + b - V) >= PIN_KEY * 2) pairs.push({ pins: [at(U / 2, a), at(U / 2, b)], apart: b - a });
  }
  pairs.sort((a, b) => b.apart - a.apart);

  const reach = cfg.machine === 'gordix' ? gordixFit(currentTable(cfg)) : null;
  const middle = { x: sheet.w / 2, y: sheet.h / 2 }, point = activePoint(cfg);
  // The machine reaches as far either way from the table's centre, wherever the sheet lies.
  const centre = point ? { x: -point.x, y: -point.y } : middle;
  const within = (p: Pt, half: { x: number; y: number } | null, from = middle) =>
    !half || (Math.abs(p.x - from.x) <= half.x - cfg.pinDiameter && Math.abs(p.y - from.y) <= half.y - cfg.pinDiameter);
  const find = (half: { x: number; y: number } | null, min: number) =>
    pairs.find((q) => q.apart >= min && q.pins.every((p) => within(p, half) && within(p, reach, centre)) && q.pins.every(clear))?.pins;
  // Rather a little closer together than have the machine drive off the stock to drill them.
  const support = stockSupport(sheet, cfg);
  return (support && find(support, U * 0.4)) ?? find(null, PIN_MIN_APART) ?? null;
}

const MODES: Record<CamSettings['throughSide'], [ThroughMode, ThroughMode]> = { a: ['full', 'none'], b: ['none', 'full'], both: ['first', 'second'] };

/** Plan a sheet: one job, or side A then side B when two-sided machining is on. */
export function planSides(sheet: CamSheet, cfg: CamSettings): SideJob[] {
  const point = activePoint(cfg);
  const undrilled = point && !point.drilled ? [`Zero point ${point.id} isn't marked as drilled. Drill it with the file under Set up zero points on the Layout step, then tick Drilled there.`] : [];
  if (!cfg.twoSided) {
    const job = planSheet(sheet, cfg);
    job.warnings.push(...undrilled);
    return [{ sheet, job }];
  }
  const datum = datumOf(cfg);
  const [a, b] = MODES[cfg.throughSide];
  const back = flipSheet(sheet, cfg.flip);
  let jobA = planSheet(sheet, cfg, a);
  const jobB = planSheet(back, { ...cfg, labels: false }, b);
  const registered = cfg.pins ? planPins(sheet, cfg, jobA, jobB) : { warnings: [] };
  const { pins } = registered;
  if (pins) jobA = planSheet(sheet, cfg, a, pins);
  jobA.warnings.push(...undrilled, ...registered.warnings);
  if (point && !cfg.pins) jobA.warnings.push(`Zero point ${point.id} only places the stock for side A. Turn on Alignment pins to line it up again after the flip.`);
  if (cfg.throughSide === 'a' && !(cfg.tabs && cfg.tabHeight > 0 && cfg.tabWidth > 0)) {
    jobA.warnings.push('Parts come loose on side A, so nothing holds them for side B. Turn holding tabs on, or cut the parts out on side B.');
  }
  const infoA: SideInfo = { side: 'a', flip: cfg.flip, datum, through: a, pins, zero: pins && datum };
  return [
    { sheet, job: jobA, info: infoA, table: pins && { file: planPinTable(pins, cfg), info: { ...infoA, side: 'table' } } },
    // Names are marked once, on side A.
    {
      sheet: back, job: jobB,
      info: {
        side: 'b', flip: cfg.flip, datum: flipCorner(datum, cfg.flip), through: b,
        pins: pins?.map((p) => flipPoint(p, cfg.flip, sheet.w, sheet.h)), zero: pins && datum,
      },
    },
  ];
}

/** Where the pins go, or why there are none. */
function planPins(sheet: CamSheet, cfg: CamSettings, jobA: CamJob, jobB: CamJob): { pins?: Pt[]; warnings: string[] } {
  const { tool, width } = pinTool(cfg);
  if (tool.diameter > width + 0.01) return { warnings: [`Alignment pins left out: the ${tool.name} is wider than their ${width.toFixed(1)} mm holes. Pick a narrower bit for holes, or thicker pins.`] };
  const jobs = [{ job: jobA, back: false }, { job: jobB, back: true }];
  const pins = placePins(sheet, cfg, jobs);
  if (!pins) return { warnings: ['Alignment pins left out: no clear spot for two of them. Add edge margin on the Layout step, or use a bigger sheet.'] };
  if (cfg.pinPlace === 'set') {
    if (Math.hypot(pins[0].x - pins[1].x, pins[0].y - pins[1].y) < width * 2) return { warnings: ['Alignment pins left out: the two are on top of each other. Move them closer to the edges.'] };
    if (!pins.every(pinClearance(sheet, cfg, jobs))) return { pins, warnings: ["An alignment pin is too close to a part, a cut, the stock's edge or a hole for the corner square. Move it before cutting."] };
  }
  return { pins, warnings: [] };
}
