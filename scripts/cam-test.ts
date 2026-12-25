// Toolpath planning and G-code output: npm run test:cam
// Uses small hand-made parts for exact geometry, plus the bundled STEP sample and the hand-made
// DXF from `npm run test:dxf` for realistic sheets. Writes sample files to scripts/out/.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { partsFromStep, type Part } from '../src/parts';
import { partsFromDxf } from '../src/dxfImport';
import { nest, type NestSettings } from '../src/nest';
import { placedShapes, type PlacedShape } from '../src/layout';
import type { Poly, Pt } from '../src/geom';
import { planSheet, tableReach, gordixFit, parseTableCfg, CAM_DEFAULTS, DEFAULT_TOOLS, STUDIO_TABLES, stockKey, type CamSettings, type CamSheet, type Move, type Tool } from '../src/cam';
import { writeGcode, estimateSeconds } from '../src/gcode';

let failures = 0;
/**
 * The bits a job is cut with: the main one for pockets, holes and outlines, and a smaller one for the
 * checks that change bits. Every check runs once with the app's own defaults, exactly as shipped, and
 * once with each set of custom bits, so sizes have to be worked out from `bit()`, never written in.
 */
type Bits = { label: string; main: Tool; small: Tool; cfg: Partial<CamSettings> };
const custom = (label: string, main: Tool, small: Tool): Bits =>
  ({ label, main, small, cfg: { tools: [main, small], pocketTool: main.id, holeTool: main.id, outlineTool: main.id } });
const flat = (id: string, diameter: number, over: Partial<Tool> = {}): Tool =>
  ({ id, name: `Custom ${diameter} mm`, kind: 'flat', diameter, feed: 900, plungeFeed: 280, depthPerPass: 2.5, ...over });
const shipped = (id: string) => DEFAULT_TOOLS.find((t) => t.id === id)!;
const BIT_SETS: Bits[] = [
  { label: 'SED0602 (60L), the default', main: shipped('sed0602-60l'), small: shipped('iap0901-zrn'), cfg: {} },
  custom('custom 1/4" and 1/8"', flat('bit-a', 6.35), flat('bit-b', 3.175)),
  custom('custom 8 and 4 mm', flat('bit-c', 8, { rpm: 16000 }), flat('bit-d', 4)),
];
let bits = BIT_SETS[0];
const bit = () => bits.main.diameter;
const radius = () => bit() / 2;

function test(name: string, fn: () => void) {
  const failed: string[] = [];
  for (bits of BIT_SETS) try { fn(); } catch (e) { failed.push(`${bits.label}: ${(e as Error).message}`); }
  bits = BIT_SETS[0];
  if (failed.length) failures++;
  console.log(failed.length ? `  FAIL  ${name}\n        ${failed.join('\n        ')}` : `  ok    ${name}`);
}
function expect(cond: boolean, msg: string) { if (!cond) throw new Error(msg); }

// --- fixtures -------------------------------------------------------------------
const rect = (x: number, y: number, w: number, h: number): Poly => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
const cwRect = (x: number, y: number, w: number, h: number): Poly => [...rect(x, y, w, h)].reverse();
const fakePart = (name: string) => ({ name }) as Part;
/** A 200 × 120 mm panel at (100, 100) with an 18 × 60 mm slot hole and a 6 mm deep 40 × 30 pocket. */
const slotPanel: PlacedShape = {
  key: 'p#0', part: fakePart('Slot panel'), copy: 0, xform: { rot: 0, tx: 0, ty: 0 },
  regions: [{ outer: rect(100, 100, 200, 120), holes: [cwRect(140, 130, 18, 60)] }],
  pockets: [{ regions: [{ outer: rect(220, 140, 40, 30), holes: [] }], depth: 6, side: 'top' }],
  label: { x: 200, y: 200, size: 20 },
};
const sheetOf = (shapes: PlacedShape[], over: Partial<CamSheet> = {}): CamSheet => ({
  w: 600, h: 400, thickness: 18, kerf: bit(), edgeMargin: 10, shapes, title: 'test', ...over,
});
const cfgWith = (over: Partial<CamSettings> = {}): CamSettings => ({ ...CAM_DEFAULTS, tools: DEFAULT_TOOLS, ...bits.cfg, ...over });
const allMoves = (files: { moves: Move[] }[]) => files.flatMap((f) => f.moves);
const closest = (moves: Move[], p: Pt, op: Move['op']) =>
  Math.min(...moves.filter((m) => m.op === op && !m.rapid).map((m) => Math.hypot(m.x - p.x, m.y - p.y)));
const gcodeOf = (sheet: CamSheet, cfg: CamSettings) => {
  const job = planSheet(sheet, cfg);
  return job.files.map((f, i) => writeGcode(f, { cfg, sheetW: sheet.w, sheetH: sheet.h, title: sheet.title, index: i + 1, count: job.files.length, stock: job.stock, cutDepth: job.cutDepth }));
};
const words = (text: string) => text.split('\n').map((l) => l.replace(/;.*$/, '').trim()).filter(Boolean).map((l) => l.split(/\s+/));

// --- cut direction ----------------------------------------------------------------
console.log('cut direction');
/** Cutting length with wood `reach` mm to the bit's left and right, for level moves of one operation. */
const sides = (moves: Move[], op: Move['op'], reach: number, wood: (p: Pt) => boolean) => {
  let left = 0, right = 0;
  moves.forEach((m, i) => {
    const a = moves[i - 1];
    if (!a || m.rapid || m.op !== op || m.z >= 0 || Math.abs(m.z - a.z) > 1e-6) return;
    const L = Math.hypot(m.x - a.x, m.y - a.y);
    if (L < 1e-6) return;
    const x = (a.x + m.x) / 2, y = (a.y + m.y) / 2, nx = (-(m.y - a.y) / L) * reach, ny = ((m.x - a.x) / L) * reach;
    if (wood({ x: x + nx, y: y + ny })) left += L;
    if (wood({ x: x - nx, y: y - ny })) right += L;
  });
  return { left, right };
};
const inRect = (p: Pt, x: number, y: number, w: number, h: number) => p.x > x && p.x < x + w && p.y > y && p.y < y + h;
test('outlines, holes and pockets keep the wood on the left of the bit', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith()).files), r = bit() / 2 + 0.3;
  const out = sides(moves, 'outline', r, (p) => inRect(p, 100, 100, 200, 120));
  const hole = sides(moves, 'hole', r, (p) => !inRect(p, 140, 130, 18, 60));
  const pocket = sides(moves, 'pocket', r, (p) => !inRect(p, 220, 140, 40, 30));
  for (const [name, s] of Object.entries({ out, hole, pocket })) expect(s.left > 50 && s.right < 1, `${name}: ${s.left.toFixed(0)} mm left, ${s.right.toFixed(0)} mm right`);
});
test('an outline that runs to the sheet edge is cut the same way on every pass', () => {
  // Close enough to the edge for lead-ins, which make it open cuts.
  const near: PlacedShape = { ...slotPanel, regions: [{ outer: rect(bit(), bit(), 200, 120), holes: [] }], pockets: [] };
  const moves = allMoves(planSheet(sheetOf([near], { edgeMargin: bit() }), cfgWith({ clearOffcuts: false })).files);
  const s = sides(moves, 'outline', bit() / 2 + 0.3, (p) => inRect(p, bit(), bit(), 200, 120));
  expect(s.left > 640 * 5 && s.right < 1, `${s.left.toFixed(0)} mm left, ${s.right.toFixed(0)} mm right`);
});

// --- cut order and operations ---------------------------------------------------
console.log('cut order');
test('holes are cut before the outlines around them', () => {
  const job = planSheet(sheetOf([slotPanel]), cfgWith());
  const ops = allMoves(job.files).map((m) => m.op);
  expect(ops.lastIndexOf('hole') >= 0, 'no hole moves');
  expect(ops.lastIndexOf('hole') < ops.indexOf('outline'), `last hole move at ${ops.lastIndexOf('hole')}, first outline move at ${ops.indexOf('outline')}`);
});

test('pockets are cut before holes and outlines', () => {
  const ops = allMoves(planSheet(sheetOf([slotPanel]), cfgWith()).files).map((m) => m.op);
  expect(ops.lastIndexOf('pocket') < ops.indexOf('hole'), 'a pocket move comes after a hole move');
});

test('one bit for everything gives one file', () => {
  const job = planSheet(sheetOf([slotPanel]), cfgWith());
  expect(job.files.length === 1, `got ${job.files.length} files`);
  expect(job.files[0].ops.join() === 'pocket,hole,outline', `ops ${job.files[0].ops.join()}`);
});

test('a different hole bit splits the job into one file per bit change, in cutting order', () => {
  const job = planSheet(sheetOf([slotPanel]), cfgWith({ holeTool: bits.small.id }));
  const desc = job.files.map((f) => `${f.ops.join('+')}@${f.tool?.diameter}`).join(' | ');
  expect(desc === `pocket@${bit()} | hole@${bits.small.diameter} | outline@${bit()}`, desc);
});

// --- depths, ramps, tabs -------------------------------------------------------
console.log('depth and entry');
test('through cuts reach stock + extra and never go deeper', () => {
  const job = planSheet(sheetOf([slotPanel]), cfgWith());
  const zs = allMoves(job.files).map((m) => m.z);
  expect(Math.abs(Math.min(...zs) + 18.5) < 1e-6, `deepest Z ${Math.min(...zs)}, expected -18.5`);
});

test('measured stock thickness sets the cut depth', () => {
  const job = planSheet(sheetOf([slotPanel]), cfgWith({ stockActual: { [stockKey(18)]: 18.6 } }));
  expect(Math.abs(job.cutDepth - 19.1) < 1e-9, `cut depth ${job.cutDepth}, expected 19.1`);
});

test('pockets stop at their own depth', () => {
  const zs = allMoves(planSheet(sheetOf([slotPanel]), cfgWith()).files).filter((m) => m.op === 'pocket').map((m) => m.z);
  expect(Math.abs(Math.min(...zs) + 6) < 1e-6, `deepest pocket Z ${Math.min(...zs)}, expected -6`);
});

test('with ramping on, the bit never plunges straight down into uncut material', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ ramp: true })).files);
  // Deepest Z already cut at each XY (rounded), so a plunge through cut air is allowed.
  const cut = new Map<string, number>();
  const key = (m: Move) => `${m.x.toFixed(2)},${m.y.toFixed(2)}`;
  let prev = moves[0];
  for (const m of moves.slice(1)) {
    const vertical = Math.hypot(m.x - prev.x, m.y - prev.y) < 1e-6;
    // Stepping back down at the end of a tab is a deliberate short plunge, as Studio does it.
    if (vertical && !m.rapid && m.z < prev.z && m.z < -1e-6 && !prev.tab) {
      const done = cut.get(key(m)) ?? 0;
      expect(m.z >= done - 1e-6, `vertical plunge to Z${m.z.toFixed(3)} at ${key(m)}, only cut to Z${done.toFixed(3)} there`);
    }
    cut.set(key(m), Math.min(cut.get(key(m)) ?? 0, m.z));
    prev = m;
  }
});

test('with ramping off, passes plunge straight down', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ ramp: false })).files);
  const ramps = moves.filter((m, i) => i > 0 && !m.rapid && m.z < moves[i - 1].z - 1e-6 && Math.hypot(m.x - moves[i - 1].x, m.y - moves[i - 1].y) > 1e-6);
  expect(ramps.length === 0, `${ramps.length} sloped moves`);
});

test('tabs stand at tab height above the bottom of the stock', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ tabs: true, tabHeight: 3 })).files);
  const tabs = moves.filter((m) => m.tab && m.op === 'outline');
  expect(tabs.length > 0, 'no tab moves on the outline');
  expect(tabs.every((m) => Math.abs(m.z + 15) < 1e-6), `tab moves at Z ${[...new Set(tabs.map((m) => m.z))].join(', ')}, expected -15`);
});

test('tabs on holes can be turned off', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ tabsOnHoles: false })).files);
  expect(!moves.some((m) => m.tab && m.op === 'hole'), 'hole has tabs');
});

/** Distance from p to the nearest cutting move of `op` at full depth, along the path between moves. */
const pathDist = (moves: Move[], p: Pt, op: Move['op'], z: number) => {
  let best = Infinity;
  moves.forEach((m, i) => {
    const a = moves[i - 1];
    if (!a || m.rapid || m.op !== op || m.z > z + 1e-6 || a.z > z + 1e-6) return;
    const dx = m.x - a.x, dy = m.y - a.y, L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2));
    best = Math.min(best, Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y));
  });
  return best;
};

test('a small hole is milled out completely, leaving no loose offcut, with no tabs', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ clearOffcutsUpTo: 100 })).files);
  const z = -18.5;
  // Every point of the 18 x 60 slot, kept a bit radius in from its walls, is under the bit at full depth.
  const inset = radius() + 0.025;
  for (let x = 140 + inset; x <= 158 - inset; x += 1.45) for (let y = 130 + inset; y <= 190 - inset; y += 2) {
    const d = pathDist(moves, { x, y }, 'hole', z);
    expect(d <= radius() + 0.01, `uncut at ${x.toFixed(1)},${y.toFixed(1)}: nearest bit centre ${d.toFixed(2)} mm away`);
  }
  expect(!moves.some((m) => m.tab && m.op === 'hole'), 'a cleared hole has tabs');
});

test('the last ring of a cleared hole is its wall', () => {
  // The edge-only cut is the wall; clearing ends on the same path.
  const holeXs = (c: number) => allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ clearOffcuts: c >= 0, clearOffcutsUpTo: Math.max(c, 0) })).files).filter((m) => m.op === 'hole' && !m.rapid).map((m) => m.x);
  const wall = new Set(holeXs(-1).map((x) => x.toFixed(2)));
  const last = holeXs(100).slice(-6);
  expect(last.every((x) => wall.has(x.toFixed(2))), `last moves at X ${last.map((x) => x.toFixed(2)).join(', ')}, wall at ${[...wall].join(', ')}`);
});

test('with offcut clearing off, a small hole is cut around its edge only', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ clearOffcuts: false })).files);
  // Half the 18 mm slot, less the bit's radius: only the wall path is that far from the middle.
  expect(pathDist(moves, { x: 149, y: 160 }, 'hole', -18.5) > 9 - radius() - 0.01, "the slot's middle is cut");
});

test('a hole bigger than the clearing size is cut around its edge only', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ clearOffcutsUpTo: 59 })).files);
  const d = pathDist(moves, { x: 149, y: 160 }, 'hole', -18.5);
  expect(d > 9 - radius() - 0.01, `the slot's middle is cut (${d.toFixed(2)} mm from a hole move)`);
});

/** A U-shaped part with a bar across its open end: the outline cuts trap a ~50 x 60 mm scrap piece. */
const trapped = (): PlacedShape[] => [
  { ...slotPanel, key: 'u#0', pockets: [], regions: [{ outer: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 200 }, { x: 180, y: 200 }, { x: 180, y: 130 }, { x: 120, y: 130 }, { x: 120, y: 200 }, { x: 100, y: 200 }], holes: [] }] },
  { ...slotPanel, key: 'bar#0', pockets: [], regions: [{ outer: rect(100, 200 + bit(), 100, 30), holes: [] }] },
];

test('scrap trapped between parts is milled away before it can come loose', () => {
  const moves = allMoves(planSheet(sheetOf(trapped()), cfgWith({ clearOffcutsUpTo: 100 })).files);
  for (let x = 128; x <= 172; x += 4) for (let y = 138; y <= 198; y += 4) {
    const d = pathDist(moves, { x, y }, 'outline', -18.5);
    expect(d <= radius() + 0.01, `scrap left at ${x},${y}: nearest bit centre ${d.toFixed(2)} mm away`);
  }
  // The clearing comes before the outline cuts that would free it.
  const ops = moves.filter((m) => !m.rapid && m.z < -18).map((m) => Math.hypot(m.x - 150, m.y - 165) < 10);
  expect(ops.indexOf(true) < ops.length / 2, 'the scrap is cleared late');
});

test('scrap clearing never cuts into a part', () => {
  const moves = allMoves(planSheet(sheetOf(trapped()), cfgWith({ clearOffcutsUpTo: 100 })).files).filter((m) => !m.rapid && m.op === 'outline');
  const r = radius();
  const polys = trapped().map((sh) => sh.regions[0].outer);
  const inPoly = (p: Pt, q: Poly) => q.reduce((c, a, i) => { const b = q[(i + 1) % q.length]; return (a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x ? !c : c; }, false);
  const edgeDist = (p: Pt, q: Poly) => Math.min(...q.map((a, i) => {
    const b = q[(i + 1) % q.length], dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
  }));
  const bad = moves.filter((m) => polys.some((q) => inPoly(m, q) || edgeDist(m, q) < r - 0.05));
  expect(!bad.length, `${bad.length} moves cut into a part, e.g. ${bad[0]?.x.toFixed(2)},${bad[0]?.y.toFixed(2)}`);
});

test('with offcut clearing off, trapped scrap is left to the outline cuts', () => {
  const moves = allMoves(planSheet(sheetOf(trapped()), cfgWith({ clearOffcuts: false })).files);
  expect(pathDist(moves, { x: 150, y: 165 }, 'outline', -18.5) > 10, 'the scrap is cleared');
});

// --- fit -------------------------------------------------------------------------
console.log('fit');
const slotCorners = [{ x: 140, y: 130 }, { x: 158, y: 130 }, { x: 158, y: 190 }, { x: 140, y: 190 }];
test('without dogbones a round bit stays a radius × √2 from slot corners', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ dogbones: false })).files);
  const d = Math.min(...slotCorners.map((c) => closest(moves, c, 'hole')));
  expect(Math.abs(d - radius() * Math.SQRT2) < 0.05, `closest approach ${d.toFixed(3)} mm`);
});

test('dogbones let the bit reach every slot corner', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ dogbones: true })).files);
  for (const c of slotCorners) {
    const d = closest(moves, c, 'hole');
    expect(d <= radius() + 0.3, `bit centre gets ${d.toFixed(3)} mm from corner ${c.x},${c.y}; touching is ${radius()}`);
  }
});

test('dogbones reach the inside corners of an outline notch', () => {
  // U shape: 100 × 80 with a 20 × 40 notch cut down from the top edge.
  const u: PlacedShape = {
    ...slotPanel, pockets: [],
    regions: [{ outer: [{ x: 100, y: 100 }, { x: 200, y: 100 }, { x: 200, y: 180 }, { x: 160, y: 180 }, { x: 160, y: 140 }, { x: 140, y: 140 }, { x: 140, y: 180 }, { x: 100, y: 180 }], holes: [] }],
  };
  const moves = allMoves(planSheet(sheetOf([u]), cfgWith({ dogbones: true })).files);
  for (const c of [{ x: 160, y: 140 }, { x: 140, y: 140 }]) {
    const d = closest(moves, c, 'outline');
    expect(d <= radius() + 0.3, `bit centre gets ${d.toFixed(3)} mm from notch corner ${c.x},${c.y}`);
  }
});

test('fit allowance widens the slot by the allowance', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ fitAllowance: 0.4 })).files).filter((m) => m.op === 'hole' && !m.rapid);
  const width = Math.max(...moves.map((m) => m.x)) - Math.min(...moves.map((m) => m.x)) + bit();
  expect(Math.abs(width - 18.4) < 0.02, `slot cut ${width.toFixed(3)} mm wide, expected 18.4`);
});

test('fit allowance narrows the outline by the allowance', () => {
  const moves = allMoves(planSheet(sheetOf([slotPanel]), cfgWith({ fitAllowance: 0.4 })).files).filter((m) => m.op === 'outline' && !m.rapid);
  const width = Math.max(...moves.map((m) => m.x)) - Math.min(...moves.map((m) => m.x)) - bit();
  expect(Math.abs(width - 199.6) < 0.02, `panel cut ${width.toFixed(3)} mm wide, expected 199.6`);
});

// --- curves ---------------------------------------------------------------------
/** The sharpest bend, degrees, and the shortest move of the last pass round an arc centred at `c`, away from its ends. */
const bends = (moves: Move[], onArc: (p: Pt) => boolean) => {
  const last = Math.min(...moves.map((m) => m.z));
  let worst = 0, shortest = Infinity, n = 0;
  for (let i = 1; i < moves.length - 1; i++) {
    const [a, b, c] = [moves[i - 1], moves[i], moves[i + 1]];
    if (b.rapid || c.rapid || [a, b, c].some((m) => m.z !== last || !onArc(m))) continue;
    const l = Math.hypot(b.x - a.x, b.y - a.y), k = Math.hypot(c.x - b.x, c.y - b.y);
    const t = Math.atan2(c.y - b.y, c.x - b.x) - Math.atan2(b.y - a.y, b.x - a.x);
    worst = Math.max(worst, Math.abs(Math.atan2(Math.sin(t), Math.cos(t))) * 180 / Math.PI); shortest = Math.min(shortest, l, k); n++;
  }
  return { worst, shortest, n };
};
/** A 200 mm square with one corner rounded to 100 mm radius, as a DXF in mm or inches. */
const roundedDxf = (inches: boolean) => {
  const k = inches ? 25.4 : 1, v = (x: number, y: number, b = 0) => `10\n${x / k}\n20\n${y / k}\n42\n${b}\n`;
  return `0\nSECTION\n2\nHEADER\n9\n$INSUNITS\n70\n${inches ? 1 : 4}\n0\nENDSEC\n0\nSECTION\n2\nENTITIES\n0\nLWPOLYLINE\n8\n0\n90\n5\n70\n1\n`
    + v(0, 0) + v(200, 0) + v(200, 100, Math.tan(Math.PI / 8)) + v(100, 200) + v(0, 200) + '0\nENDSEC\n0\nEOF\n';
};
test('curves are cut in slight bends and no specks, in mm and inch drawings', () => {
  for (const inches of [false, true]) {
    const [part] = partsFromDxf(roundedDxf(inches), 18).parts;
    expect(Math.abs(part.w - 200) < 0.05 && Math.abs(part.h - 200) < 0.05, `part is ${part.w} x ${part.h}`);
    const shape: PlacedShape = { ...slotPanel, part, pockets: [], regions: part.regions.map((r) => ({ outer: r.outer.map((p) => ({ x: p.x + 100, y: p.y + 100 })), holes: [] })) };
    const moves = allMoves(planSheet(sheetOf([shape]), cfgWith({ tabs: false })).files).filter((m) => m.op === 'outline');
    // Which corner is round depends on how the part was turned on import, so look round all four.
    const box = { x0: 100, x1: 300, y0: 100, y1: 300 }, R = 100 + radius();
    const arcs = [[box.x0 + 100, box.y0 + 100], [box.x1 - 100, box.y0 + 100], [box.x0 + 100, box.y1 - 100], [box.x1 - 100, box.y1 - 100]]
      .map(([x, y]) => bends(moves, (p) => Math.abs(Math.hypot(p.x - x, p.y - y) - R) < 0.05)).sort((a, b) => b.n - a.n);
    expect(arcs[0].n > 30, `only ${arcs[0].n} bends round the arc`);
    expect(arcs[0].worst < 2 && arcs[0].shortest > 0.3, `bends up to ${arcs[0].worst.toFixed(2)}°, moves down to ${arcs[0].shortest.toFixed(2)} mm (${inches ? 'in' : 'mm'})`);
  }
});
test('a curve near the sheet edge gets no extra cuts out to the edge', () => {
  const [part] = partsFromDxf(roundedDxf(false), 18).parts;
  const shape: PlacedShape = { ...slotPanel, part, pockets: [], regions: part.regions.map((r) => ({ outer: r.outer.map((p) => ({ x: p.x + 5, y: p.y + 5 })), holes: [] })) };
  const sheet = sheetOf([shape], { w: 210, h: 210 });
  const moves = allMoves(planSheet(sheet, cfgWith({ tabs: false, clearOffcuts: false })).files);
  // Square corners may run out to the edge, straight across. A slanted run to the edge comes off the curve.
  const atEdge = (m: Move) => Math.min(m.x, m.y, 210 - m.x, 210 - m.y) < 0.2;
  const slanted = moves.filter((m, i) => {
    const q = moves[i - 1];
    return q && !m.rapid && atEdge(m) !== atEdge(q) && Math.min(Math.abs(m.x - q.x), Math.abs(m.y - q.y)) > 0.05;
  });
  expect(!slanted.length, `${slanted.length} slanted cuts to the sheet's edge`);
});

// --- dialects -------------------------------------------------------------------
console.log('G-code');
test('GORDIX router files use only the commands GORDIX Studio writes', () => {
  for (const text of gcodeOf(sheetOf([slotPanel]), cfgWith())) {
    const bad = words(text).filter((w) => !/^(G0|G1|G21|G90)$/.test(w[0]));
    expect(!bad.length, `unexpected: ${bad.slice(0, 3).map((w) => w.join(' ')).join(' / ')}`);
  }
});

test('GORDIX rapids carry F2000 and plunges use the plunge feed', () => {
  const [text] = gcodeOf(sheetOf([slotPanel]), cfgWith());
  let f = NaN, z = 2;
  for (const w of words(text)) {
    const v = Object.fromEntries(w.slice(1).map((x) => [x[0], Number(x.slice(1))]));
    if (v.F !== undefined) f = v.F;
    if (w[0] === 'G0' && (v.X !== undefined || v.Y !== undefined)) expect(f === 2000, `G0 at F${f}: ${w.join(' ')}`);
    if (w[0] === 'G1' && v.Z !== undefined && v.X === undefined && v.Z < z) expect(f === bits.main.plungeFeed, `plunge at F${f}: ${w.join(' ')}`);
    if (v.Z !== undefined) z = v.Z;
  }
});

test('GORDIX files put X0 Y0 at the sheet centre and end there', () => {
  const [text] = gcodeOf(sheetOf([slotPanel]), cfgWith());
  const xs = words(text).flatMap((w) => w.filter((x) => x[0] === 'X').map((x) => Number(x.slice(1))));
  expect(Math.min(...xs) < 0 && Math.max(...xs) <= 300, `X range ${Math.min(...xs)}..${Math.max(...xs)}`);
  expect(/G0 X0 Y0( F2000)?\s*$/.test(text), 'does not end at X0 Y0');
});

test('laser labels come first, in their own file, with M03 S255 / M05 and no Z', () => {
  const sheet = sheetOf([slotPanel]);
  const cfg = cfgWith({ labels: true });
  const job = planSheet(sheet, cfg);
  expect(job.files[0].kind === 'laser', `first file is ${job.files[0].kind}`);
  const [text] = gcodeOf(sheet, cfg);
  const w = words(text);
  expect(w.some((x) => x.join(' ') === 'M03 S255'), 'no M03 S255');
  expect(w.filter((x) => x[0] === 'M03').length === w.filter((x) => x[0] === 'M05').length, 'M03/M05 unbalanced');
  expect(!w.some((x) => x.some((y) => y[0] === 'Z')), 'laser file moves Z');
});

const zs = (t: string) => words(t).flatMap((w) => w.filter((x) => x[0] === 'Z').map((x) => Number(x.slice(1))));

test('air cut raises every Z by the air-cut height', () => {
  const sheet = sheetOf([slotPanel]);
  const grbl = { machine: 'grbl' as const, origin: 'corner' as const };
  const [real] = gcodeOf(sheet, cfgWith(grbl));
  const [air] = gcodeOf(sheet, cfgWith({ ...grbl, airCut: 25 }));
  const minZ = (t: string) => Math.min(...zs(t));
  expect(Math.abs(minZ(air) - (minZ(real) + 25)) < 1e-6, `air-cut min Z ${minZ(air)}, real ${minZ(real)}`);
});

test('a GORDIX air cut keeps the bit at the safe height, inside the firmware Z limit', () => {
  const [air] = gcodeOf(sheetOf([slotPanel]), cfgWith({ airCut: 25, safeZ: 2 }));
  expect(zs(air).every((z) => Math.abs(z - 2) < 1e-6), `Z values ${[...new Set(zs(air))].join(', ')}`);
  expect(/AIR CUT/.test(air), 'header does not say it is an air cut');
});

test('GRBL files start the spindle, use a corner origin and end with M30', () => {
  const [text] = gcodeOf(sheetOf([slotPanel]), cfgWith({ machine: 'grbl', origin: 'corner', rpm: 18000 }));
  const w = words(text);
  const rpm = bits.main.rpm ?? 18000; // a bit's own speed wins over the machine's
  expect(w.some((x) => x.join(' ') === `M3 S${rpm}`), `no M3 S${rpm}`);
  expect(w[w.length - 1][0] === 'M30', `last line ${w[w.length - 1].join(' ')}`);
  const xs = w.flatMap((x) => x.filter((y) => y[0] === 'X').map((y) => Number(y.slice(1))));
  expect(Math.min(...xs) >= 0, `X goes to ${Math.min(...xs)} with a corner origin`);
});

test('SED0602 (60L) is the bit for pockets, holes and outlines until another is picked', () => {
  for (const k of ['pocketTool', 'holeTool', 'outlineTool'] as const) expect(CAM_DEFAULTS[k] === 'sed0602-60l', `${k} is ${CAM_DEFAULTS[k]}`);
  expect(shipped('sed0602-60l').diameter === 6, 'SED0602 is a 6 mm bit');
});

// --- checks ---------------------------------------------------------------------
console.log('warnings');
test("the GORDIX reach follows its firmware: (S+N)/4 - 140 by (E+W)/4 - 200, just inside", () => {
  // Measured on a real machine: Y 534.9 accepted, Y 541 refused (firmware limits ±535, ±540.5).
  const r = tableReach({ E: 1481, S: 1345, W: 1481, N: 1355 });
  expect(r.x === 534 && r.y === 540, `±${r.x} × ±${r.y}`);
  const d = tableReach(STUDIO_TABLES[1]);
  expect(d.x === 529 && d.y === 529, `table 2 ±${d.x} × ±${d.y}`);
});

test('a safe height above Z+3 or a cut deeper than 30 mm is flagged on the GORDIX', () => {
  const high = planSheet(sheetOf([slotPanel]), cfgWith({ safeZ: 5 }));
  expect(high.warnings.some((w) => /Safe height/.test(w)), high.warnings.join(' | ') || 'no warnings');
  const deep = planSheet(sheetOf([slotPanel], { thickness: 30 }), cfgWith());
  expect(deep.warnings.some((w) => /Cut depth/.test(w)), deep.warnings.join(' | ') || 'no warnings');
});

test('cuts outside the GORDIX work area are flagged', () => {
  const wide: PlacedShape = { ...slotPanel, pockets: [], regions: [{ outer: rect(20, 20, 2400, 100), holes: [] }] };
  const job = planSheet(sheetOf([wide], { w: 2440, h: 1220 }), cfgWith());
  expect(job.warnings.some((w) => /the GORDIX reaches/.test(w)), job.warnings.join(' | ') || 'no warnings');
});

test('an outline bit wider than the layout bit is flagged', () => {
  const job = planSheet(sheetOf([slotPanel], { kerf: bit() / 2 }), cfgWith());
  expect(job.warnings.some((w) => /wider than the layout/.test(w)), job.warnings.join(' | ') || 'no warnings');
});

test('a job has a run time', () => {
  const job = planSheet(sheetOf([slotPanel]), cfgWith());
  const t = estimateSeconds(job.files[0].moves, 'gordix', { x: 300, y: 200 });
  expect(t > 60 && t < 3600, `${t.toFixed(0)} s`);
});

// --- GORDIX tables ----------------------------------------------------------------
console.log('GORDIX tables');
/** A table.cfg as GORDIX Studio exports it: a 4 x 8 ft table first, then Studio's tables 2-5. */
const TABLE_CFG = [
  'TABLE1E 1219', 'TABLE1S 2438', 'TABLE1W 1219', 'TABLE1N 2438', 'TABLE1D 2724.912', 'TABLE1X 1.0000', 'TABLE1Y 1.0000', '',
  'TABLE2E 1460', 'TABLE2S 1340', 'TABLE2W 1460', 'TABLE2N 1340', 'TABLE2D 1982', 'TABLE2X 1.0000', 'TABLE2Y 1.0000', '',
].join('\r\n');

test('table.cfg: reads every value of every table', () => {
  const t = parseTableCfg(TABLE_CFG);
  expect(JSON.stringify(t[0]) === JSON.stringify({ id: 1, E: 1219, S: 2438, W: 1219, N: 2438, D: 2724.912, X: 1, Y: 1 }), JSON.stringify(t[0]));
  expect(t[1].S === 1340 && t[1].W === 1460, `table 2 is ${t[1].S} x ${t[1].W}`);
});

test("table.cfg: tables the file leaves out keep Studio's defaults", () => {
  const t = parseTableCfg(TABLE_CFG);
  expect(t.length === 5 && t[4].S === STUDIO_TABLES[4].S, `${t.length} tables, table 5 S ${t[4]?.S}`);
});

test('table.cfg: sides are clamped to 600-2600 mm as Studio does', () => {
  const t = parseTableCfg('TABLE1S 3000\nTABLE1W 400');
  expect(t[0].S === 2600 && t[0].W === 600, `S ${t[0].S}, W ${t[0].W}`);
});

test('table.cfg: a file with no tables is rejected', () => {
  let msg = '';
  try { parseTableCfg('hello'); } catch (e) { msg = (e as Error).message; }
  expect(/table\.cfg/.test(msg), msg || 'no error');
});

test("Studio's default table 1 (2560 x 1460) reaches 2278 x 1058", () => {
  const f = gordixFit(STUDIO_TABLES[0]);
  expect(f.x * 2 === 2278 && f.y * 2 === 1058 && !f.longY, JSON.stringify(f));
});

test('a 4 x 8 ft table (2438 x 1219) reaches 2156 x 818', () => {
  const f = gordixFit(parseTableCfg(TABLE_CFG)[0]);
  expect(f.x * 2 === 2156 && f.y * 2 === 818, `${f.x * 2} x ${f.y * 2}`);
});

test('an upright sheet on a table that reaches further along Y keeps the machine axes', () => {
  // A near-square table as measured: S 1345, N 1355 (X ±534), E = W = 1481 (Y ±540).
  const tables = parseTableCfg('TABLE2E 1481\nTABLE2S 1345\nTABLE2W 1481\nTABLE2N 1355');
  const f = gordixFit(tables[1]);
  expect(f.longY, 'table 2 should reach further along Y');
  const sheet = sheetOf([{ ...slotPanel, pockets: [], regions: [{ outer: rect(20, 20, 100, f.y * 2 - 40), holes: [] }] }], { w: f.x * 2, h: f.y * 2 });
  const cfg = cfgWith({ tables, tableId: 2 });
  expect(!planSheet(sheet, cfg).warnings.length, planSheet(sheet, cfg).warnings.join(' | '));
  const [text] = gcodeOf(sheet, cfg);
  const vals = (axis: string) => words(text).flatMap((w) => w.filter((x) => x[0] === axis).map((x) => Number(x.slice(1))));
  expect(Math.max(...vals('X').map(Math.abs)) <= f.x + 0.01, `X reaches ${Math.max(...vals('X').map(Math.abs))}, machine X range ±${f.x}`);
  expect(Math.max(...vals('Y').map(Math.abs)) > f.y - 30, `Y should run near ±${f.y}: the sheet's Y is the machine's Y`);
  expect(!/turned/.test(text), 'header should not mention a turn');
});

// --- real sheets ---------------------------------------------------------------
console.log('sample sheets');
const require = createRequire(import.meta.url);
// placedShapes looks parts up by id, which is their index in the full list, so keep the list whole.
// Neither file is in the repository: the STEP sample is git-ignored, and `npm run test:dxf` writes the DXF.
const SAMPLES: [string, string, (file: string) => Promise<Part[]>][] = [
  ['yarn', 'public/samples/RrReid_YarnStorage.step', async (f) => partsFromStep(await require('occt-import-js')(), new Uint8Array(readFileSync(f)))],
  ['handmade', 'scripts/out/handmade.dxf', async (f) => partsFromDxf(readFileSync(f, 'utf8'), 18).parts],
];
let skipped = 0;
mkdirSync('scripts/out', { recursive: true });
for (const [name, file, load] of SAMPLES) {
  if (!existsSync(file)) { skipped++; console.log(`  SKIP  ${name}: ${file} is missing`); continue; }
  const parts = await load(file);
  const t = parts.find((p) => p.isPanel)!.thickness;
  const same = parts.filter((p) => p.isPanel && Math.abs(p.thickness - t) < 0.3);
  // The 4 × 8 ft GORDIX work area.
  const s: NestSettings = { sheetW: 2160, sheetH: 830, edgeMargin: 10, kerf: bit(), errorGap: 3, shareCuts: true, mode: 'optimal', shape: 'true', rotation: 'free90', effort: 'quick' };
  const r = nest(same.map((p) => ({ key: `${p.id}`, partId: p.id, regions: p.regions, hull: p.hull, w: p.w, h: p.h, area: p.area })), s);
  const sheet: CamSheet = { w: s.sheetW, h: s.sheetH, thickness: t, kerf: s.kerf, edgeMargin: s.edgeMargin, shapes: placedShapes(parts, r.sheets[0].placements, 'true'), title: `${name} sheet 1` };
  const cfg = cfgWith({ labels: true, dogbones: true, holeTool: bits.small.id });
  test(`${name}: plans on the GORDIX work area without warnings`, () => {
    const job = planSheet(sheet, cfg);
    expect(!job.warnings.length, job.warnings.join(' | '));
    expect(job.files.some((f) => f.ops.includes('outline')), 'no outline file');
  });
  gcodeOf(sheet, cfg).forEach((text, i) => writeFileSync(`scripts/out/${name}-${i + 1}.gcode`, text));
}

console.log(failures ? `\n${failures} failure(s)` : `\nall CAM checks passed${skipped ? `, ${skipped} sample sheet(s) skipped` : ''}; sample files in scripts/out/`);
process.exit(failures ? 1 : 0);
