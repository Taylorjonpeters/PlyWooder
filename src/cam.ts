import { type Pt, type Poly, type Region, area, bbox, offsetRegions, regionArea, subtract, sweepPaths, thinPath, CURVE_TOL } from './geom';
import { cutNetwork } from './cutpaths';
import type { PlacedShape } from './layout';
import { strokeText, textWidth } from './font';

/**
 * Toolpaths for one sheet, as machine-neutral moves grouped into files (src/gcode.ts writes them
 * out in a machine's dialect).
 *
 * A sheet is cut as a sequence of operations:
 *   labels   part names marked with the laser, while the sheet is whole
 *   pins     registration pin holes, on the first side of a two-sided sheet
 *   pockets  partial-depth clearing, while the parts are still held by the sheet
 *   holes    through holes and slots, before the part around them is freed: a closed loop each,
 *            or cleared out completely when small (clearOffcutsUpTo), so no loose offcut is left
 *   outlines the merged outline network (shared edges cut once), last
 * Consecutive operations on the same bit share a file; a bit change starts a new file, since the
 * GORDIX has no tool changer and Z has to be re-zeroed after a swap.
 *
 * Fit allowance and dogbones change the part shapes before any toolpath is made, so every
 * operation follows them.
 */

export type Tool = {
  id: string;
  name: string;
  diameter: number;
  /** Cutting feed, mm/min. */
  feed: number;
  /** Plunge feed, mm/min. Ramps run at the cutting feed. */
  plungeFeed: number;
  /** Max depth per pass, mm. */
  depthPerPass: number;
  /** Library details, as in a Fusion tool library. All optional. */
  manufacturer?: string;
  /** Manufacturer's part number. */
  partNo?: string;
  kind?: 'flat' | 'vbit';
  flutes?: number;
  /** Cutting (flute) length, mm. */
  fluteLength?: number;
  shank?: number;
  /** Overall length, mm. */
  overall?: number;
  /** Included angle of a V bit, degrees. */
  tipAngle?: number;
  /** Spindle speed to run this bit at, rpm. 0 or absent uses the machine setting. */
  rpm?: number;
  notes?: string;
  /** Chosen from the library, so the job shows it locked. Absent means a custom bit. */
  preset?: boolean;
};

/** A bit stored in the library, filed under a folder ('' is unfiled). */
export type LibraryBit = Tool & { folder: string };
export type BitLibrary = { folders: string[]; bits: LibraryBit[] };

export type MachineId = 'gordix' | 'grbl';

/** A corner of the stock as it lies on the machine: lower or upper, then left or right. */
export type Corner = 'll' | 'lr' | 'ul' | 'ur';
/** How the stock is turned over: 'x' left to right (X mirrors), 'y' bottom to top (Y mirrors). */
export type Flip = 'x' | 'y';
/**
 * What a side does with holes and outlines: cut them right through, leave them to the other side,
 * or cut half: the first side to just past the middle, the second to meet it.
 */
export type ThroughMode = 'full' | 'none' | 'first' | 'second';
/** Which side of a two-sided job a file is for. `datum` is where the datum corner is on this side. */
export type SideInfo = {
  /** 'table' is the file that drills the registration pins' holes in the bare table. */
  side: 'a' | 'b' | 'table';
  flip: Flip; datum: Corner; through: ThroughMode;
  /**
   * Set when pins register the stock: their centres on this side. X0 Y0 then has to stay where side
   * A put it, so `zero` is the corner a corner origin sits on, whichever side is up.
   */
  pins?: Pt[];
  zero?: Corner;
};

/**
 * A place on a GORDIX table where the corner square's pegs fit (src/zeroPoints.ts). X and Y are the
 * square's inside corner, measured from the table's centre, which is always the machine's X0 Y0.
 */
export type ZeroPoint = { id: number; x: number; y: number; /** Goes in the drilling file. */ drill: boolean; /** Its holes are in the table, so it must not move. */ drilled: boolean };

export type CamSettings = {
  machine: MachineId;
  origin: 'center' | 'corner';
  /** The GORDIX's tables, as in GORDIX Studio's table.cfg. The table sets how far the machine reaches. */
  tables: GordixTable[];
  tableId: number;
  /** Name of the table.cfg the tables came from; empty for Studio's defaults. */
  tablesFile: string;
  /** Where the corner square can stand on each GORDIX table, by table id. A table not listed has the suggested points. */
  zeroPoints: Record<string, ZeroPoint[]>;
  /** The zero point the stock's lower-left corner goes to, by id; 0 centres the stock on the table. */
  zeroPoint: number;
  /** Spindle speed for GRBL machines (M3). 0 leaves it out. */
  rpm: number;
  tools: Tool[];
  /** Saved bits, kept between jobs. */
  library: BitLibrary;
  pocketTool: string;
  holeTool: string;
  outlineTool: string;
  /** Measured stock thickness by nominal thickness (key: nominal.toFixed(2)), mm. */
  stockActual: Record<string, number>;
  /** Every slot, hole and pocket gets this much wider; every tab and outline this much narrower. */
  fitAllowance: number;
  dogbones: boolean;
  /** Cut this far below the material so parts come free, mm. */
  throughExtra: number;
  safeZ: number;
  /** Pocket stepover as a fraction of the bit width. */
  stepover: number;
  ramp: boolean;
  /** Ramp angle from horizontal, degrees. */
  rampAngle: number;
  tabs: boolean;
  tabsOnHoles: boolean;
  /**
   * Mill small offcuts away instead of cutting them loose, so no small piece is left to fly
   * around: through holes, and scrap the outline cuts would trap between parts.
   */
  clearOffcuts: boolean;
  /** The largest offcut clearOffcuts mills away, by its longest side, mm. */
  clearOffcutsUpTo: number;
  tabHeight: number;
  tabWidth: number;
  /** Target distance between tabs along a pass, mm. */
  tabSpacing: number;
  labels: boolean;
  labelHeight: number;
  laserFeed: number;
  /** Laser power, percent (GRBL only; the GORDIX laser is on/off). */
  laserPower: number;
  /**
   * How far the "Air cut G-code" download raises the job, mm. The normal files are never raised.
   */
  airLift: number;
  /** How far below Z0 the "Draw bounds with pen" file pushes the pen, mm, so it presses on the material. */
  penDepth: number;
  /** Set-up files the Export step offers: the cutting files run in the air, the corner bounds, the pen outline. */
  dryAir: boolean;
  dryBounds: boolean;
  dryPen: boolean;
  /**
   * The lift writeGcode applies, mm: 0 for the real files, airLift for the air cut download. Set
   * per download by the G-code view, never saved as a standing setting.
   */
  airCut: number;
  /** Machine both faces of the sheet: side A, turn it over, side B (src/twoSided.ts). */
  twoSided: boolean;
  /** The stock corner both sides are registered on, as it lies for side A. */
  datum: Corner;
  flip: Flip;
  /** The side that cuts holes and outlines through, or half from each. */
  throughSide: 'a' | 'b' | 'both';
  /** Register the flip on two pins through the stock into the table, instead of on its corner. */
  pins: boolean;
  pinDiameter: number;
  /** How much wider than the pin its holes are cut, mm. */
  pinClearance: number;
  /** How deep the pins sit in the table, mm. */
  pinDepth: number;
  /** 'auto' finds a clear spot; 'set' uses pinInset and pinOffset, so one set of table pins fits every sheet. */
  pinPlace: 'auto' | 'set';
  /** In from both of the edges that swap places in the flip, mm. */
  pinInset: number;
  /** Up from the lower edge (flip left to right) or across from the left edge (bottom to top), mm. */
  pinOffset: number;
};

export const DEFAULT_TOOLS: Tool[] = ([
  {
    id: 'sed0602-60l', name: 'SED0602 (60L)', diameter: 6, feed: 1000, plungeFeed: 300, depthPerPass: 3,
    kind: 'flat', flutes: 2, fluteLength: 20, shank: 6, overall: 60, rpm: 12000,
    notes: '6 × 20 × 6 × 2T × 60L. Starting feeds: adjust for your wood.',
  },
  {
    id: 'iap0901-zrn', name: 'IAP0901 ZRN', diameter: 3, feed: 800, plungeFeed: 250, depthPerPass: 1.5,
    kind: 'flat', flutes: 1, fluteLength: 8, shank: 6, overall: 50, rpm: 12000,
    notes: '3 × 8 × 6 × 1T × 50L. Starting feeds: adjust for your wood.',
  },
  {
    id: 'icsmc090-0609', name: 'ICSMC090-0609 (V bit)', diameter: 6, feed: 800, plungeFeed: 250, depthPerPass: 2,
    kind: 'vbit', flutes: 3, fluteLength: 8, shank: 6, overall: 50, tipAngle: 60, rpm: 12000,
    notes: '6 × 8 × 6 × 3T × 50L, 60° V bit. Starting feeds: adjust for your wood.',
  },
] as Tool[]).map((t) => ({ ...t, preset: true }));

export const DEFAULT_LIBRARY = (): BitLibrary => ({
  folders: ['End mills', 'V bits'],
  bits: DEFAULT_TOOLS.map(({ preset: _p, ...t }) => ({ ...t, folder: t.kind === 'vbit' ? 'V bits' : 'End mills' })),
});

/**
 * Feeds, safe height and tab size follow GORDIX Studio's defaults; depth per pass follows the GORDIX
 * guide (3–5 mm in wood). Ramping starts off because Studio plunges straight down, and its G-code
 * editor reads the step-down from the two shallowest depths, which a ramp blurs.
 */
export const CAM_DEFAULTS: CamSettings = {
  machine: 'gordix', origin: 'center', tables: [], tableId: 1, tablesFile: '', zeroPoints: {}, zeroPoint: 0, rpm: 12000,
  tools: DEFAULT_TOOLS, library: DEFAULT_LIBRARY(), pocketTool: 'sed0602-60l', holeTool: 'sed0602-60l', outlineTool: 'sed0602-60l',
  stockActual: {}, fitAllowance: 0, dogbones: false,
  throughExtra: 0.5, safeZ: 2, stepover: 0.4, ramp: false, rampAngle: 10,
  clearOffcuts: true, clearOffcutsUpTo: 100,
  tabs: true, tabsOnHoles: true, tabHeight: 3, tabWidth: 5, tabSpacing: 400,
  labels: false, labelHeight: 12, laserFeed: 1000, laserPower: 60, airCut: 0, airLift: 25, penDepth: 1, dryAir: false, dryBounds: false, dryPen: false,
  twoSided: false, datum: 'll', flip: 'x', throughSide: 'b',
  pins: false, pinDiameter: 8, pinClearance: 0.2, pinDepth: 10, pinPlace: 'auto', pinInset: 30, pinOffset: 30,
};

export type OpKind = 'label' | 'pin' | 'pocket' | 'hole' | 'outline';
export const OP_ORDER: OpKind[] = ['label', 'pin', 'pocket', 'hole', 'outline'];

/** One straight move in sheet coordinates (lower-left origin). Laser moves keep z at 0. */
export type Move = { rapid: boolean; x: number; y: number; z: number; f: number; op: OpKind; laser?: boolean; tab?: boolean };

export type CamFile = {
  kind: 'router' | 'laser';
  /** The router bit; absent for laser files. */
  tool?: Tool;
  ops: OpKind[];
  moves: Move[];
};

export type CamSheet = {
  w: number;
  h: number;
  /** Nominal stock thickness, mm. */
  thickness: number;
  /** The bit width the layout was packed for, mm. */
  kerf: number;
  edgeMargin: number;
  /** Placed parts with their true shapes. */
  shapes: PlacedShape[];
  title: string;
};

export type CamJob = {
  files: CamFile[];
  warnings: string[];
  /** Stock thickness used for depths (measured, or nominal), mm. */
  stock: number;
  cutDepth: number;
  /** The part shapes after fit allowance and dogbones, for the preview. */
  parts: Region[][];
};

export const stockKey = (t: number) => t.toFixed(2);

/**
 * One GORDIX table as GORDIX Studio's table setup page stores it (table.cfg): the four measured
 * sides, the diagonal, and the X/Y calibration factors. S runs along the machine's X axis and W
 * along its Y axis.
 */
export type GordixTable = { id: number; E: number; S: number; W: number; N: number; D: number; X: number; Y: number };

/** GORDIX Studio's default tables (table_conf.html). */
/** The names the UI uses for each machine, so the layout sidebar and the G-code sidebar read the same. */
export const MACHINE_LABELS = { gordix: 'GORDIX', grbl: 'Other CNC (GRBL or DXF to CAM)' } as const;

export const STUDIO_TABLES: GordixTable[] = [
  { id: 1, E: 1460, S: 2560, W: 1460, N: 2560, D: 2947, X: 1, Y: 1 },
  { id: 2, E: 1460, S: 1340, W: 1460, N: 1340, D: 1982, X: 1, Y: 1 },
  { id: 3, E: 1440, S: 1320, W: 1440, N: 1320, D: 1953, X: 1, Y: 1 },
  { id: 4, E: 840, S: 1320, W: 840, N: 1320, D: 1565, X: 1, Y: 1 },
  { id: 5, E: 840, S: 720, W: 840, N: 720, D: 1106, X: 1, Y: 1 },
];

/**
 * Read a GORDIX table.cfg (`TABLE<n><E|S|W|N|D|X|Y> <value>` lines). Values are clamped the way
 * Studio clamps them: sides to 600–2600 mm, the diagonal to 2990 mm. Tables the file leaves out
 * keep Studio's defaults.
 */
export function parseTableCfg(text: string): GordixTable[] {
  const tables = STUDIO_TABLES.map((t) => ({ ...t }));
  let found = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^TABLE(\d+)([ESWNDXY])\s+([\d.]+)/i);
    if (!m) continue;
    const t = tables.find((q) => q.id === Number(m[1]));
    if (!t) continue;
    const key = m[2].toUpperCase() as 'E' | 'S' | 'W' | 'N' | 'D' | 'X' | 'Y';
    let v = parseFloat(m[3]);
    if (!Number.isFinite(v)) continue;
    if ('ESWN'.includes(key)) v = Math.min(2600, Math.max(600, v));
    else if (key === 'D') v = Math.min(2990, v);
    t[key] = v;
    found++;
  }
  if (!found) throw new Error("This isn't a GORDIX table.cfg: it has no TABLE lines.");
  return tables;
}

/**
 * The GORDIX firmware's own range check (docs/gordix-firmware-limits.md): a file is refused as
 * "OUT OF RANGE" unless every X and Y it reaches, rounded to 0.1 mm, is strictly inside these
 * half-ranges about X0 Y0. Only the four sides count, not D or the X/Y scale factors. This is not the
 * formula on GORDIX Studio's table page, which allows about 60 mm more Y on a near-square table.
 */
export const FIRMWARE_X_INSET = 140;
export const FIRMWARE_Y_INSET = 200;
/** Z the firmware accepts in a file, travel and retracts included, mm. */
export const FIRMWARE_Z_MIN = -30;
export const FIRMWARE_Z_MAX = 3;

/**
 * How far the GORDIX goes from X0 Y0 on a table, along machine X (sides S and N) and Y (sides E and
 * W): the firmware's limit, rounded down to a whole millimetre so a point on it is still strictly
 * inside, as the firmware requires.
 */
export const tableReach = (t: Pick<GordixTable, 'E' | 'S' | 'W' | 'N'>) => ({
  x: Math.max(0, Math.ceil((t.S + t.N) / 4 - FIRMWARE_X_INSET) - 1),
  y: Math.max(0, Math.ceil((t.E + t.W) / 4 - FIRMWARE_Y_INSET) - 1),
});

/** The selected table, or Studio's first default. */
export const currentTable = (cfg: CamSettings): GordixTable =>
  (cfg.tables.length ? cfg.tables : STUDIO_TABLES).find((t) => t.id === cfg.tableId) ?? (cfg.tables[0] ?? STUDIO_TABLES[0]);

/**
 * How far a table reaches from the sheet's centre, as half-ranges. The sheet always sits with its
 * X along the machine's X (GORDIX north up), so these are the machine's own X and Y reach.
 * `longY` is true when the table reaches further along Y, where a long sheet fits only upright.
 */
export function gordixFit(t: GordixTable) {
  const r = tableReach(t);
  return { x: r.x, y: r.y, longY: r.y > r.x };
}

/**
 * Five zero points to start from: one near the lower-left limit for big sheets, two nearer the middle
 * for small ones, and one each for long pieces along X and along Y.
 */
export function suggestedPoints(t: GordixTable): ZeroPoint[] {
  const { x, y } = tableReach(t);
  const far = { x: 20 - x, y: 20 - y };
  return [far, { x: -x * 0.6, y: -y * 0.6 }, { x: -x * 0.3, y: -y * 0.3 }, { x: far.x, y: -y * 0.2 }, { x: -x * 0.2, y: far.y }]
    .map((p, i) => ({ id: i + 1, x: Math.round(p.x), y: Math.round(p.y), drill: true, drilled: false }));
}

/** The selected table's zero points. */
export const tablePoints = (cfg: CamSettings): ZeroPoint[] => {
  const t = currentTable(cfg);
  return cfg.zeroPoints[t.id] ?? suggestedPoints(t);
};

/** The zero point in use, or null when the stock is centred on the table or the machine has none. */
export const activePoint = (cfg: CamSettings): ZeroPoint | null =>
  (cfg.machine === 'gordix' && cfg.origin === 'center' && cfg.zeroPoint ? tablePoints(cfg).find((p) => p.id === cfg.zeroPoint) ?? null : null);

/** The biggest sheet the GORDIX reaches all of, with its lower-left corner at `p` or centred on the table. */
export function largestSheet(cfg: CamSettings, p: ZeroPoint | null = activePoint(cfg)) {
  const r = tableReach(currentTable(cfg));
  return p ? { w: Math.max(0, r.x - p.x), h: Math.max(0, r.y - p.y) } : { w: r.x * 2, h: r.y * 2 };
}


/**
 * The GORDIX drives on the surface under it. When the stock is smaller than the table's work area,
 * the stock alone is that surface, and the firmware's insets (140 mm along machine X, 200 mm along
 * Y) applied to the stock give how far from its centre the machine can go before it runs off an edge: `x`/`y` are half-ranges along
 * the sheet's own axes, `edge` the distance in from the stock's edges that has to stay clear of
 * toolpaths (the larger of the two sides). Null when this doesn't apply: another machine, or a
 * sheet as big as the table's work area, which means the table is covered.
 */
export function stockSupport(sheet: { w: number; h: number }, cfg: CamSettings) {
  if (cfg.machine !== 'gordix') return null;
  const f = gordixFit(currentTable(cfg));
  if (sheet.w >= f.x * 2 - 1 && sheet.h >= f.y * 2 - 1) return null;
  const inW = FIRMWARE_X_INSET, inH = FIRMWARE_Y_INSET;
  return { x: Math.max(0, sheet.w / 2 - inW), y: Math.max(0, sheet.h / 2 - inH), edge: Math.max(inW, inH) };
}

/** True when any move (travel included: the machine drives there too) leaves the stock's support. */
export function leavesSupport(moves: { x: number; y: number }[], sheet: { w: number; h: number }, s: { x: number; y: number }) {
  return moves.some((m) => Math.abs(m.x - sheet.w / 2) > s.x + 0.01 || Math.abs(m.y - sheet.h / 2) > s.y + 0.01);
}

const toolById = (cfg: CamSettings, id: string): Tool => cfg.tools.find((t) => t.id === id) ?? cfg.tools[0] ?? DEFAULT_TOOLS[0];

const inside = (p: Pt, poly: Poly) => {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
};
const pathLength = (p: Pt[]) => p.slice(1).reduce((s, q, i) => s + Math.hypot(q.x - p[i].x, q.y - p[i].y), 0);
const ccw = (p: Poly) => (area(p) >= 0 ? p : [...p].reverse());
const cw = (p: Poly) => (area(p) <= 0 ? p : [...p].reverse());
const circle = (c: Pt, r: number, n = 32): Poly => Array.from({ length: n }, (_, i) => ({ x: c.x + r * Math.cos((2 * Math.PI * i) / n), y: c.y + r * Math.sin((2 * Math.PI * i) / n) }));

/**
 * Offset rings the other way round. offsetRegions leaves the wood on the bit's right, which with a
 * clockwise spindle is climb milling: the bit pulls itself along and chatters on a light, belt-driven
 * machine. With the wood on its left (conventional milling) it pushes back steadily.
 */
const conventional = (polys: Poly[]): Poly[] => polys.map((p) => [...p].reverse());

/** Turns of at least this much are corners a round bit can't reach; smaller ones are curve facets. */
const CORNER_TURN = (45 * Math.PI) / 180;
/** Extra radius on relief holes so the offset toolpath reaches into them instead of pinching shut. */
const RELIEF_EXTRA = 0.25;

/**
 * Dogbone relief circles for a closed polygon whose material lies on its left. At each corner
 * where the boundary turns right (an inside corner of the material), a round bit leaves a fillet;
 * a circle centred one radius from the corner, on the empty side, lets the bit reach the corner.
 */
function reliefCircles(p: Poly, r: number): Poly[] {
  const out: Poly[] = [];
  const nrm = (a: Pt, b: Pt) => { const l = Math.hypot(b.x - a.x, b.y - a.y) || 1; return { x: (b.y - a.y) / l, y: -(b.x - a.x) / l }; };
  for (let i = 0; i < p.length; i++) {
    const a = p[(i - 1 + p.length) % p.length], v = p[i], b = p[(i + 1) % p.length];
    const d1 = { x: v.x - a.x, y: v.y - a.y }, d2 = { x: b.x - v.x, y: b.y - v.y };
    const l1 = Math.hypot(d1.x, d1.y), l2 = Math.hypot(d2.x, d2.y);
    if (l1 < 1e-6 || l2 < 1e-6) continue;
    const cross = (d1.x * d2.y - d1.y * d2.x) / (l1 * l2);
    const turn = Math.atan2(cross, (d1.x * d2.x + d1.y * d2.y) / (l1 * l2));
    if (turn > -CORNER_TURN) continue; // not a right turn of 45° or more
    // Right-hand normals point to the empty side; their sum bisects the empty wedge.
    const n1 = nrm(a, v), n2 = nrm(v, b);
    const u = { x: n1.x + n2.x, y: n1.y + n2.y };
    const ul = Math.hypot(u.x, u.y) || 1;
    out.push(circle({ x: v.x + (u.x / ul) * r, y: v.y + (u.y / ul) * r }, r + RELIEF_EXTRA));
  }
  return out;
}

/**
 * Regions from oriented polygons (outers counter-clockwise, holes clockwise), as offsetRegions
 * returns them. unionAll can't be used here: it reorients every polygon, which fills the holes.
 */
const rebuild = (polys: Poly[]): Region[] =>
  subtract(polys.filter((p) => p.length >= 3 && area(p) > 0), polys.filter((p) => p.length >= 3 && area(p) < 0).map(ccw));

/** Apply fit allowance and dogbones to one part's material. */
function shapePart(regions: Region[], cfg: CamSettings, rOut: number, rHole: number): Region[] {
  let rs = regions;
  if (Math.abs(cfg.fitAllowance) > 1e-6) rs = rebuild(offsetRegions(rs, -cfg.fitAllowance / 2));
  if (cfg.dogbones) {
    const cuts = rs.flatMap((r) => [
      ...reliefCircles(ccw(r.outer), rOut),
      ...r.holes.flatMap((h) => reliefCircles(cw(h), rHole)),
    ]);
    if (cuts.length) rs = subtract(rs.flatMap((r) => [ccw(r.outer), ...r.holes.map(cw)]), cuts);
  }
  return rs;
}

/** Apply fit allowance and dogbones to a pocket (empty space, so the material is on the right). */
function shapePocket(regions: Region[], cfg: CamSettings, r: number): Region[] {
  let rs = regions;
  if (Math.abs(cfg.fitAllowance) > 1e-6) rs = rebuild(offsetRegions(rs, cfg.fitAllowance / 2));
  if (cfg.dogbones) {
    // Reversing the pocket outline puts its material on the left, so the same rule finds its corners.
    const add = rs.flatMap((q) => reliefCircles(cw(q.outer), r));
    if (add.length) rs = rebuild([...rs.flatMap((q) => [ccw(q.outer), ...q.holes.map(cw)]), ...add.map(ccw)]);
  }
  return rs;
}

/** Points along `path` from its start for distance `d` (the last one interpolated). */
function walk(path: Pt[], d: number): Pt[] {
  const out = [path[0]];
  let s = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const L = Math.hypot(b.x - a.x, b.y - a.y);
    if (s + L >= d) {
      const t = L > 0 ? (d - s) / L : 0;
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      return out;
    }
    out.push(b);
    s += L;
  }
  return out;
}

/** Equal steps down to `depth`, none deeper than `perPass`. */
const levels = (depth: number, perPass: number) => {
  const k = Math.max(1, Math.ceil(depth / Math.max(0.1, perPass) - 1e-9));
  return Array.from({ length: k }, (_, i) => -(depth * (i + 1)) / k);
};

/**
 * Steps of `grid` down to `depth`, ending exactly at it. Pockets use the through cuts' step so the
 * whole file shares one depth grid, which is how Studio's editor reads the step-down.
 */
const gridLevels = (depth: number, grid: number) => {
  const out: number[] = [];
  for (let z = grid; z < depth - 0.05; z += grid) out.push(-z);
  return [...out, -depth];
};

/**
 * Tab intervals [start, end] by distance along a pass, spread evenly between `margin` and
 * L − margin so they stay clear of the ramps at either end.
 */
function tabZones(L: number, cfg: CamSettings, bit: number, margin: number): [number, number][] {
  // The tool centre has to lift a bit-width early, so the material left standing is tabWidth.
  const w = cfg.tabWidth + bit;
  const span = L - 2 * margin;
  if (span < w * 2 || L < w * 4) return [];
  const count = Math.max(1, Math.round(L / Math.max(w * 4, cfg.tabSpacing)));
  return Array.from({ length: count }, (_, i) => {
    const c = margin + (span * (i + 0.5)) / count;
    return [c - w / 2, c + w / 2] as [number, number];
  });
}

/** Builds the move list for one router file. */
function routerWriter(tool: Tool, cfg: CamSettings) {
  const moves: Move[] = [];
  const safe = Math.max(0.5, cfg.safeZ);
  const cur = { x: NaN, y: NaN, z: safe };
  const push = (m: Omit<Move, 'f'> & { f?: number }) => { moves.push({ f: 0, ...m }); cur.x = m.x; cur.y = m.y; cur.z = m.z; };
  const at = (p: Pt) => Math.hypot(p.x - cur.x, p.y - cur.y) < 1e-3;

  const rapidTo = (p: Pt, op: OpKind) => {
    if (at(p)) return;
    if (cur.z < safe - 1e-6) push({ rapid: true, x: cur.x, y: cur.y, z: safe, op });
    push({ rapid: true, x: p.x, y: p.y, z: safe, op });
  };
  const zTo = (z: number, op: OpKind, tab?: boolean) => {
    if (Math.abs(z - cur.z) < 1e-4) return;
    push({ rapid: false, x: cur.x, y: cur.y, z, f: tool.plungeFeed, op, tab });
  };
  const feedTo = (p: Pt, z: number, op: OpKind, tab?: boolean) => {
    if (at(p) && Math.abs(z - cur.z) < 1e-4) return;
    push({ rapid: false, x: p.x, y: p.y, z, f: tool.feed, op, tab });
  };
  /** Longest ramp for one pass of this bit: the step down split over a there-and-back run. */
  const rampLength = (dz: number) => (cfg.ramp ? dz / 2 / Math.tan((Math.max(1, Math.min(45, cfg.rampAngle)) * Math.PI) / 180) : 0);

  /**
   * One pass along `path` at depth `z`, starting from the already-cut level `from`. Ramps in by
   * running forward and back along the path, so no partial-depth stretch is left behind.
   */
  const pass = (path: Pt[], z: number, from: number, op: OpKind, tabs: [number, number][], tabTop: number) => {
    if (!at(path[0])) { rapidTo(path[0], op); }
    if (cur.z > from) zTo(from, op);
    const L = pathLength(path);
    const dz = cur.z - z;
    let ramp = Math.min(rampLength(dz), L * 0.45);
    if (tabs.length) ramp = Math.min(ramp, tabs[0][0]);
    if (dz > 1e-4 && ramp > 0.5) {
      const zMid = cur.z - dz / 2, z0 = cur.z;
      const out = walk(path, ramp);
      let s = 0;
      for (let i = 1; i < out.length; i++) {
        s += Math.hypot(out[i].x - out[i - 1].x, out[i].y - out[i - 1].y);
        push({ rapid: false, x: out[i].x, y: out[i].y, z: z0 - (z0 - zMid) * (s / ramp), f: tool.feed, op });
      }
      const back = [...out].reverse();
      s = 0;
      for (let i = 1; i < back.length; i++) {
        s += Math.hypot(back[i].x - back[i - 1].x, back[i].y - back[i - 1].y);
        push({ rapid: false, x: back[i].x, y: back[i].y, z: zMid - (zMid - z) * (s / ramp), f: tool.feed, op });
      }
    }
    const inTab = (d: number) => z < tabTop && tabs.some(([a, b]) => d > a && d < b);
    const zAt = (d: number) => (inTab(d) ? tabTop : z);
    zTo(zAt(1e-6), op, inTab(1e-6));
    const marks = tabs.flat();
    let s = 0;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1], b = path[i];
      const segL = Math.hypot(b.x - a.x, b.y - a.y);
      // Split at every tab edge so the lift happens exactly there.
      const cuts = marks.filter((m) => m > s + 1e-6 && m < s + segL - 1e-6).sort((p, q) => p - q);
      for (const m of [...cuts, s + segL]) {
        const t = segL > 0 ? (m - s) / segL : 1;
        const mid = m - (segL > 0 ? Math.min(1e-3, (m - s) / 2) : 0);
        feedTo({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, cur.z, op, inTab(mid));
        zTo(zAt(m + 1e-6), op, inTab(m + 1e-6));
      }
      s += segL;
    }
  };

  /**
   * All passes of one path down to `depth`. Open paths zig-zag so the bit never lifts between depths,
   * unless `oneWay` keeps every pass in the path's own direction.
   */
  const cutPath = (route: Pt[], closed: boolean, depth: number, op: OpKind, tabTop: number, withTabs: boolean, grid?: number, oneWay = closed) => {
    if (route.length < 2) return;
    // Offsetting leaves specks of moves along curves, which make the machine stutter.
    const pts = thinPath(route, CURVE_TOL / 2);
    if (pts.length < 2) return;
    const lv = grid ? gridLevels(depth, grid) : levels(depth, tool.depthPerPass);
    const L = pathLength(pts);
    const tabs = withTabs ? tabZones(L, cfg, tool.diameter, rampLength(depth / lv.length)) : [];
    let forward = true, from = 0;
    for (const z of lv) {
      const path = forward ? pts : [...pts].reverse();
      const zones = forward ? tabs : tabs.map(([a, b]) => [L - b, L - a] as [number, number]).reverse();
      pass(path, z, from, op, zones, tabTop);
      from = z;
      if (!oneWay) forward = !forward;
    }
  };

  /** Straight down in pecks, clearing the chips between them: for a hole the bit's own size. */
  const drill = (p: Pt, depth: number, op: OpKind) => {
    rapidTo(p, op);
    let from = 0;
    for (const z of levels(depth, tool.depthPerPass)) {
      zTo(0, op);
      // Back down the hole already drilled at the cutting feed: creeping there only rubs its walls.
      if (from < 0) feedTo(p, from, op);
      zTo(z, op);
      push({ rapid: true, x: p.x, y: p.y, z: safe, op });
      from = z;
    }
  };

  /**
   * Down round a circle in one unbroken spiral, then once round at the bottom to level it. The bit
   * never stands still or lifts out part way, which is what burns a small hole. It sinks no faster
   * than the plunge feed, and no more than a pass a turn.
   */
  const spiral = (c: Pt, r: number, depth: number, op: OpKind) => {
    // Sides within 0.01 mm of the circle: shorter ones only make the machine stutter.
    const n = Math.max(12, Math.ceil(Math.PI / Math.acos(1 - 0.01 / r) / 4) * 4);
    const [ring] = conventional([circle(c, r, n)]);
    const drop = Math.min(tool.depthPerPass, (2 * Math.PI * r * tool.plungeFeed) / tool.feed);
    const down = Math.ceil((depth / drop) * n);
    rapidTo(ring[0], op);
    zTo(0, op);
    for (let i = 1; i <= down + n; i++) feedTo(ring[i % n], -depth * Math.min(1, i / down), op);
  };

  const finish = () => { if (moves.length && cur.z < safe) push({ rapid: true, x: cur.x, y: cur.y, z: safe, op: moves[moves.length - 1].op }); return moves; };
  return { cutPath, drill, spiral, finish, get pos() { return { x: cur.x, y: cur.y }; } };
}

/**
 * An outline cut turned so the part is on the bit's left (conventional milling), and whether to keep
 * every pass that way. A cut shared by two parts has one on each side, so its direction doesn't matter.
 */
function outlineWay(pts: Pt[], parts: Poly[], bit: number): { pts: Pt[]; oneWay: boolean } {
  const reach = bit / 2 + 0.3;
  let left = 0, right = 0, total = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], L = Math.hypot(b.x - a.x, b.y - a.y);
    if (L < 1e-6) continue;
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, nx = (-(b.y - a.y) / L) * reach, ny = ((b.x - a.x) / L) * reach;
    total += L;
    if (parts.some((p) => inside({ x: m.x + nx, y: m.y + ny }, p))) left += L;
    if (parts.some((p) => inside({ x: m.x - nx, y: m.y - ny }, p))) right += L;
  }
  return { pts: right > left ? [...pts].reverse() : pts, oneWay: Math.abs(left - right) > total / 4 };
}

/** Closed loops in nearest-neighbour order from `start`, each starting at its closest vertex. */
function orderLoops(loops: Poly[], start: Pt): Pt[][] {
  const todo = loops.filter((l) => l.length >= 3);
  const out: Pt[][] = [];
  let p = start;
  while (todo.length) {
    let bi = 0, bj = 0, bd = Infinity;
    todo.forEach((l, i) => l.forEach((q, j) => { const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2; if (d < bd) { bd = d; bi = i; bj = j; } }));
    const l = todo.splice(bi, 1)[0];
    const loop = [...l.slice(bj), ...l.slice(0, bj), l[bj]];
    out.push(loop);
    p = loop[loop.length - 1];
  }
  return out;
}

/** The bit that cuts pin holes, and the width it cuts them to. */
export const pinTool = (cfg: CamSettings) => ({ tool: toolById(cfg, cfg.holeTool), width: cfg.pinDiameter + Math.max(0, cfg.pinClearance) });

/** The least room round the bit for spiralling down a pin hole, mm. In a tighter one it drills. */
const PIN_SPIRAL_MIN = 0.3;

/** Cut a pin hole at each centre, `depth` deep, cleared from the middle out. */
function cutPins(w: ReturnType<typeof routerWriter>, pins: Pt[], cfg: CamSettings, depth: number) {
  const { tool, width } = pinTool(cfg);
  const wall = (width - tool.diameter) / 2;
  // Under half the bit, so the first ring leaves no core standing in the middle.
  const step = Math.max(0.05, tool.diameter * Math.min(0.45, Math.max(0.1, cfg.stepover)));
  for (const p of pins) {
    if (wall >= PIN_SPIRAL_MIN) {
      const rings = Math.ceil(wall / step - 1e-9);
      for (let k = 1; k <= rings; k++) w.spiral(p, (wall * k) / rings, depth, 'pin');
      continue;
    }
    w.drill(p, depth, 'pin');
    if (wall < 0.02) continue;
    const rings = Math.ceil(wall / step - 1e-9);
    for (let k = 1; k <= rings; k++) {
      const [ring] = conventional([circle(p, (wall * k) / rings, 48)]);
      w.cutPath([...ring, ring[0]], true, depth, 'pin', -Infinity, false);
    }
  }
}

/** The file that puts the pins' holes in the bare table. Its Z0 is the table's top. */
export function planPinTable(pins: Pt[], cfg: CamSettings): CamFile {
  const { tool } = pinTool(cfg);
  const w = routerWriter(tool, cfg);
  cutPins(w, pins, cfg, cfg.pinDepth);
  return { kind: 'router', tool, ops: ['pin'], moves: w.finish() };
}

/** How far past the middle each side cuts when a through cut is split, so the two halves meet, mm. */
const HALF_OVERLAP = 0.5;

/**
 * `through`: this side's share of the holes and outlines; leave it out for a one-sided job.
 * `pins`: registration pin holes to put through the stock before anything else.
 */
export function planSheet(sheet: CamSheet, cfg: CamSettings, through?: ThroughMode, pins: Pt[] = []): CamJob {
  const warnings: string[] = [];
  const stock = cfg.stockActual[stockKey(sheet.thickness)] || sheet.thickness;
  const half = through === 'first' || through === 'second';
  const cutsThrough = through !== 'none';
  const fullDepth = stock + Math.max(0, cfg.throughExtra);
  const cutDepth = half ? stock / 2 + HALF_OVERLAP : fullDepth;
  // The wood a tab stands on starts at the stock's bottom, or at the floor of the first side's half.
  const floor = through === 'second' ? stock - cutDepth : stock;
  const tabTop = -floor + cfg.tabHeight;
  // The first half leaves the lower half of the stock whole, so only the last cut needs tabs.
  const useTabs = cfg.tabs && cfg.tabHeight > 0 && cfg.tabWidth > 0 && cutsThrough && through !== 'first';
  if (useTabs && cfg.tabHeight >= floor) warnings.push(half ? 'Tabs are as tall as the half of the stock side B cuts. Lower the tab height.' : 'Tabs are as tall as the stock. Lower the tab height.');

  // The largest offcut to mill away, mm; 0 when clearing is off.
  const clearUpTo = cfg.clearOffcuts ? Math.max(0, cfg.clearOffcutsUpTo) : 0;
  const tOut = toolById(cfg, cfg.outlineTool), tHole = toolById(cfg, cfg.holeTool), tPocket = toolById(cfg, cfg.pocketTool);
  if (cutsThrough && tOut.diameter > sheet.kerf + 0.01) {
    warnings.push(`Outline bit (${tOut.diameter} mm) is wider than the layout's gap (${sheet.kerf} mm) and would cut into parts. Re-pack.`);
  }
  const deepest = Math.max(cutsThrough ? cutDepth : 0, pins.length ? fullDepth : 0);
  if (cfg.machine === 'gordix' && deepest > -FIRMWARE_Z_MIN) warnings.push(`Cut depth ${deepest.toFixed(1)} mm is past the ${-FIRMWARE_Z_MIN} mm the GORDIX accepts.`);
  if (cfg.machine === 'gordix' && Math.max(0.5, cfg.safeZ) > FIRMWARE_Z_MAX) warnings.push(`Safe height is above the ${FIRMWARE_Z_MAX} mm the GORDIX accepts.`);

  const parts = sheet.shapes.map((s) => shapePart(s.regions, cfg, tOut.diameter / 2, tHole.diameter / 2));

  // --- operations, in cutting order -------------------------------------------
  type Op = { kind: OpKind; tool?: Tool; run: (w: ReturnType<typeof routerWriter>) => void };
  const ops: Op[] = [];

  // Labels (laser) go first, on the whole sheet.
  const labelMoves: Move[] = [];
  if (cfg.labels) {
    for (const s of sheet.shapes) {
      const bb = bbox(s.regions.flatMap((r) => r.outer));
      const name = s.part.name;
      let h = Math.max(1, cfg.labelHeight);
      const maxW = (bb.maxX - bb.minX) * 0.8, maxH = (bb.maxY - bb.minY) * 0.5;
      h = Math.min(h, maxH, maxW > 0 ? (h * maxW) / Math.max(1e-6, textWidth(name, h)) : h);
      if (h < 3) continue; // too small to read
      for (const run of strokeText(name, s.label.x, s.label.y, h)) {
        labelMoves.push({ rapid: true, x: run[0].x, y: run[0].y, z: 0, f: 0, op: 'label' });
        for (const p of run.slice(1)) labelMoves.push({ rapid: false, x: p.x, y: p.y, z: 0, f: cfg.laserFeed, op: 'label', laser: true });
      }
    }
  }

  // Pin holes come first: everything the other side cuts is lined up on them.
  if (pins.length) ops.push({ kind: 'pin', tool: tHole, run: (w) => cutPins(w, pins, cfg, fullDepth) });

  // Pockets: concentric rings from the wall inward, cut inside-out so the last ring is the clean wall.
  let backPockets = 0, smallPockets = 0;
  const pocketRings: { depth: number; rings: Poly[][] }[] = [];
  const step = Math.max(0.05, tPocket.diameter * Math.min(0.9, Math.max(0.1, cfg.stepover)));
  for (const s of sheet.shapes) {
    for (const pk of s.pockets) {
      if (pk.side === 'bottom') { backPockets++; continue; }
      if (pk.depth >= stock - 0.01) continue;
      const shaped = shapePocket(pk.regions, cfg, tPocket.diameter / 2);
      const rings: Poly[][] = [];
      for (let k = 0; k < 10000; k++) {
        const polys = offsetRegions(shaped, -(tPocket.diameter / 2 + k * step)).filter((p) => p.length >= 3);
        if (!polys.length) break;
        rings.push(conventional(polys));
      }
      if (!rings.length) { smallPockets++; continue; }
      pocketRings.push({ depth: pk.depth, rings: rings.reverse() });
    }
  }
  if (backPockets && !through) warnings.push(`${backPockets} back-face pocket${backPockets > 1 ? 's' : ''} left out. Turn on Two-sided to cut ${backPockets > 1 ? 'them' : 'it'}.`);
  if (smallPockets) warnings.push(`${smallPockets} pocket${smallPockets > 1 ? 's' : ''} narrower than the ${tPocket.name}, left out.`);
  if (pocketRings.length) {
    ops.push({
      kind: 'pocket', tool: tPocket, run: (w) => {
        for (const pk of pocketRings) {
          const grid = cutDepth / levels(cutDepth, tPocket.depthPerPass).length;
          for (const ring of pk.rings) for (const p of ring) w.cutPath([...p, p[0]], true, pk.depth, 'pocket', -Infinity, false, grid);
        }
      },
    });
  }

  // Holes: each through hole as its own closed loop, shrunk by the bit radius. A small hole is
  // cleared instead, in rings from the middle out like a pocket, so its offcut is milled away
  // rather than cut loose. Cleared holes need no tabs: nothing is left to hold.
  let smallHoles = 0;
  const holeJobs: { rings: Poly[]; clear: boolean }[] = [];
  const holeStep = Math.max(0.05, tHole.diameter * Math.min(0.9, Math.max(0.1, cfg.stepover)));
  if (cutsThrough) for (const regions of parts) for (const r of regions) for (const hole of r.holes) {
    const ring = (k: number) => offsetRegions([{ outer: ccw(hole), holes: [] }], -(tHole.diameter / 2 + k * holeStep)).filter((p) => p.length >= 3 && area(p) > 0);
    const loops = ring(0);
    if (!loops.length) { smallHoles++; continue; }
    const bb = bbox(hole);
    if (Math.max(bb.maxX - bb.minX, bb.maxY - bb.minY) > clearUpTo + 1e-6) {
      for (const l of loops) holeJobs.push({ rings: conventional([l]), clear: false });
      continue;
    }
    const rings: Poly[] = [];
    for (let k = 0, polys = loops; polys.length && k < 10000; polys = ring(++k)) rings.unshift(...conventional(polys));
    holeJobs.push({ rings, clear: true });
  }
  if (smallHoles) warnings.push(`${smallHoles} hole${smallHoles > 1 ? 's' : ''} narrower than the ${tHole.name}, left out.`);
  if (holeJobs.length) {
    ops.push({
      kind: 'hole', tool: tHole, run: (w) => {
        let at = Number.isFinite(w.pos.x) ? w.pos : { x: 0, y: 0 };
        const todo = [...holeJobs];
        while (todo.length) {
          // Nearest hole next, by where its first ring starts.
          const dist = (j: (typeof todo)[number]) => Math.min(...j.rings[0].map((q) => (q.x - at.x) ** 2 + (q.y - at.y) ** 2));
          const job = todo.splice(todo.reduce((b, j, i) => (dist(j) < dist(todo[b]) ? i : b), 0), 1)[0];
          // Rings in order, middle out; each starts at its point nearest the bit.
          for (const ring of job.rings) {
            w.cutPath(orderLoops([ring], at)[0], true, cutDepth, 'hole', tabTop, !job.clear && useTabs && cfg.tabsOnHoles);
            at = w.pos;
          }
        }
      },
    });
  }

  // Outlines: the merged network (shared edges once), in the planner's order.
  const net = cutNetwork(cutsThrough ? parts.map((rs) => rs.map((r) => ({ outer: r.outer, holes: [] }))) : [], tOut.diameter, sheet.w, sheet.h, sheet.edgeMargin);

  // Scrap: what is left of the sheet once the parts and the outline bit's paths are taken away
  // falls apart into pieces. A small piece would come loose on the last pass, so it is milled away
  // first, in rings from the middle out, while the sheet still holds everything. Its outer ring
  // runs on the piece's edge, so the bit stays on the outline paths' side of every part.
  if (clearUpTo > 0 && net.strokes.length) {
    const sheetRect = [{ x: 0, y: 0 }, { x: sheet.w, y: 0 }, { x: sheet.w, y: sheet.h }, { x: 0, y: sheet.h }];
    const partOuters = parts.flatMap((rs) => rs.map((r) => ccw(r.outer)));
    const solid = [...partOuters, ...sweepPaths(net.strokes.map((k) => (k.closed ? [...k.pts, k.pts[0]] : k.pts)), tOut.diameter / 2)];
    const outStep = Math.max(0.05, tOut.diameter * Math.min(0.9, Math.max(0.1, cfg.stepover)));
    const scrap: Poly[][] = [];
    for (const piece of subtract([sheetRect], solid)) {
      if (piece.holes.length) continue; // it surrounds parts: the sheet's own offcut
      const bb = bbox(piece.outer);
      if (Math.max(bb.maxX - bb.minX, bb.maxY - bb.minY) > clearUpTo + 1e-6) continue;
      if (!offsetRegions([piece], -0.1).length) continue; // a sliver of rounding, not a piece
      // Loose scrap is bounded by cuts alone. A piece that touches a part is the corner a round
      // bit leaves inside the part's own corner: it stays on the part.
      const grown = offsetRegions([piece], 0.1);
      const free = subtract(grown, partOuters).reduce((a, r) => a + regionArea(r), 0);
      if (free < grown.reduce((a, q) => a + Math.abs(area(q)), 0) - 0.01) continue;
      const rings: Poly[] = [];
      for (let k = 0; k < 10000; k++) {
        const polys = offsetRegions([{ outer: ccw(piece.outer), holes: [] }], -k * outStep).filter((p) => p.length >= 3 && area(p) > 0);
        if (!polys.length) break;
        rings.unshift(...conventional(polys));
      }
      if (rings.length) scrap.push(rings);
    }
    if (scrap.length) {
      ops.push({
        kind: 'outline', tool: tOut, run: (w) => {
          let at = Number.isFinite(w.pos.x) ? w.pos : { x: 0, y: 0 };
          const todo = [...scrap];
          while (todo.length) {
            const dist = (rs: Poly[]) => Math.min(...rs[0].map((q) => (q.x - at.x) ** 2 + (q.y - at.y) ** 2));
            const rings = todo.splice(todo.reduce((b, rs, i) => (dist(rs) < dist(todo[b]) ? i : b), 0), 1)[0];
            for (const ring of rings) {
              w.cutPath(orderLoops([ring], at)[0], true, cutDepth, 'outline', tabTop, false);
              at = w.pos;
            }
          }
        },
      });
    }
  }
  if (net.strokes.length) {
    const outers = parts.flatMap((rs) => rs.map((r) => r.outer));
    ops.push({
      kind: 'outline', tool: tOut, run: (w) => {
        for (const k of net.strokes) {
          const { pts, oneWay } = outlineWay(k.pts, outers, tOut.diameter);
          w.cutPath(pts, k.closed, cutDepth, 'outline', tabTop, useTabs, undefined, k.closed || oneWay);
        }
      },
    });
  }

  // --- files: consecutive ops on the same bit share one ---------------------
  const files: CamFile[] = [];
  if (labelMoves.length) files.push({ kind: 'laser', ops: ['label'], moves: labelMoves });
  let i = 0;
  while (i < ops.length) {
    const tool = ops[i].tool!;
    const w = routerWriter(tool, cfg);
    const kinds: OpKind[] = [];
    while (i < ops.length && ops[i].tool!.id === tool.id) { ops[i].run(w); if (!kinds.includes(ops[i].kind)) kinds.push(ops[i].kind); i++; }
    files.push({ kind: 'router', tool, ops: kinds, moves: w.finish() });
  }

  // --- reach --------------------------------------------------------------------
  if (cfg.machine === 'gordix' && cfg.origin === 'center') {
    const table = currentTable(cfg);
    const r = gordixFit(table);
    const point = activePoint(cfg);
    // The table's centre, in sheet coordinates.
    const cx = point ? -point.x : sheet.w / 2, cy = point ? -point.y : sheet.h / 2;
    // The firmware checks every point the file reaches, travel included.
    const out = files.some((f) => f.moves.some((m) => Math.abs(m.x - cx) > r.x + 1e-6 || Math.abs(m.y - cy) > r.y + 1e-6));
    const most = largestSheet(cfg);
    if (out && point) warnings.push(`Cuts run past what the GORDIX reaches from zero point ${point.id} on table ${table.id}. The sheet can be ${most.w} × ${most.h} mm there. Pick another zero point, or a smaller sheet and re-pack.`);
    else if (out) warnings.push(`Cuts run outside the ${r.x * 2} × ${r.y * 2} mm the GORDIX reaches on table ${table.id}. Use the work area as the sheet and re-pack.`);
  }

  // A side with pockets only goes no deeper than they do.
  return { files, warnings, stock, cutDepth: pocketRings.reduce((d, pk) => Math.max(d, pk.depth), deepest), parts };
}
