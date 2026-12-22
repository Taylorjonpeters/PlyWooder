// Two-sided machining: npm run test:two-sided
// Mirroring, the datum corner, what each side cuts, and the G-code both sides write.
import type { Part } from '../src/parts';
import type { PlacedShape } from '../src/layout';
import { area, type Poly } from '../src/geom';
import { planSheet, CAM_DEFAULTS, DEFAULT_TOOLS, type CamSettings, type CamSheet, type Move } from '../src/cam';
import { writeBoundsGcode, writeGcode, writePenBoundsGcode } from '../src/gcode';
import { CORNERS, cornerPoint, flipCorner, flipPoint, flipSheet, pinLength, planSides, type SideJob } from '../src/twoSided';

let failures = 0;
function test(name: string, fn: () => void) {
  try { fn(); console.log(`  ok    ${name}`); } catch (e) { failures++; console.log(`  FAIL  ${name}\n        ${(e as Error).message}`); }
}
function expect(cond: boolean, msg: string) { if (!cond) throw new Error(msg); }
const near = (a: number, b: number, tol = 1e-6) => Math.abs(a - b) <= tol;

const rect = (x: number, y: number, w: number, h: number): Poly => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
/** Off-centre on purpose, so a missed or doubled mirror can't pass: a top pocket low left, a bottom one high right. */
const panel: PlacedShape = {
  key: 'p#0', part: { name: 'Panel' } as Part, copy: 0, xform: { rot: 0, tx: 0, ty: 0 },
  regions: [{ outer: rect(50, 40, 300, 200), holes: [[...rect(80, 150, 150, 30)].reverse()] }],
  pockets: [
    { regions: [{ outer: rect(70, 60, 40, 30), holes: [] }], depth: 6, side: 'top' },
    { regions: [{ outer: rect(280, 180, 50, 40), holes: [] }], depth: 8, side: 'bottom' },
  ],
  label: { x: 200, y: 100, size: 20 },
};
const sheet: CamSheet = { w: 600, h: 400, thickness: 18, kerf: 6.35, edgeMargin: 10, shapes: [panel], title: 'test' };
const cfgWith = (over: Partial<CamSettings> = {}): CamSettings => ({ ...CAM_DEFAULTS, tools: DEFAULT_TOOLS, twoSided: true, ...over });
const moves = (s: SideJob) => s.job.files.flatMap((f) => f.moves);
const cuts = (s: SideJob, op: Move['op']) => moves(s).filter((m) => m.op === op && !m.rapid && m.z < 0);
const minZ = (ms: Move[]) => Math.min(...ms.map((m) => m.z));
const ctx = (s: SideJob, cfg: CamSettings) => ({ cfg, sheetW: s.sheet.w, sheetH: s.sheet.h, title: 'test', stock: s.job.stock, cutDepth: s.job.cutDepth, side: s.info });
const write = (s: SideJob, cfg: CamSettings) => s.job.files.map((f, i) => writeGcode(f, { ...ctx(s, cfg), index: i + 1, count: s.job.files.length })).join('');
/** The last X/Y a file goes to. */
const lastXY = (text: string) => { const m = [...text.matchAll(/^G0 X(\S+) Y(\S+)/gm)].at(-1)!; return { x: Number(m[1]), y: Number(m[2]) }; };

console.log('flip');
test('flipping twice gives the sheet back', () => {
  for (const f of ['x', 'y'] as const) expect(JSON.stringify(flipSheet(flipSheet(sheet, f), f)) === JSON.stringify(sheet), `flip ${f}`);
});
test('the datum corner is the same physical corner on both sides', () => {
  for (const f of ['x', 'y'] as const) for (const c of CORNERS) {
    const moved = flipPoint(cornerPoint(c, 600, 400), f, 600, 400), named = cornerPoint(flipCorner(c, f), 600, 400);
    expect(moved.x === named.x && moved.y === named.y, `${c} flipped ${f}: ${JSON.stringify(moved)} vs ${JSON.stringify(named)}`);
  }
});
test('winding survives the mirror and pockets swap faces', () => {
  const s = flipSheet(sheet, 'x').shapes[0];
  expect(area(s.regions[0].outer) > 0 && area(s.regions[0].holes[0]) < 0, 'winding turned round');
  expect(s.pockets.map((p) => p.side).join() === 'bottom,top', s.pockets.map((p) => p.side).join());
});

console.log('what each side cuts');
test('one-sided jobs are unchanged', () => {
  const cfg = cfgWith({ twoSided: false });
  const r = planSides(sheet, cfg);
  expect(r.length === 1 && !r[0].info, `${r.length} sides`);
  expect(JSON.stringify(r[0].job) === JSON.stringify(planSheet(sheet, cfg)), 'job differs');
  expect(r[0].job.warnings.some((w) => /back-face pocket/.test(w)), 'no back-face warning');
});
test('each face gets its own pocket, at its own depth and place', () => {
  for (const flip of ['x', 'y'] as const) {
    const [a, b] = planSides(sheet, cfgWith({ flip }));
    expect(near(minZ(cuts(a, 'pocket')), -6) && near(minZ(cuts(b, 'pocket')), -8), 'pocket depths');
    expect(cuts(a, 'pocket').every((m) => m.x > 70 && m.x < 110 && m.y > 60 && m.y < 90), 'side A pocket out of place');
    const back = cuts(b, 'pocket').map((m) => flipPoint(m, flip, 600, 400));
    expect(back.length > 0 && back.every((m) => m.x > 280 && m.x < 330 && m.y > 180 && m.y < 220), `flip ${flip}: side B pocket out of place`);
  }
});
test('nothing is reported as left out', () => {
  for (const s of planSides(sheet, cfgWith())) expect(!s.job.warnings.length, s.job.warnings.join(' | '));
});
test('cutting out on side B leaves side A whole, and the other way round', () => {
  const [a, b] = planSides(sheet, cfgWith({ throughSide: 'b' }));
  expect(!cuts(a, 'outline').length && !cuts(a, 'hole').length, 'side A cuts through');
  expect(near(minZ(cuts(b, 'outline')), -18.5) && near(minZ(cuts(b, 'hole')), -18.5), 'side B does not cut through');
  expect(a.job.cutDepth === 6, `side A cut depth ${a.job.cutDepth}`);
  const [a2, b2] = planSides(sheet, cfgWith({ throughSide: 'a' }));
  expect(near(minZ(cuts(a2, 'outline')), -18.5) && !cuts(b2, 'outline').length, 'side A should cut through');
});
test('half from each side: the cuts meet past the middle, on the same lines', () => {
  const [a, b] = planSides(sheet, cfgWith({ throughSide: 'both' }));
  const za = minZ(cuts(a, 'outline')), zb = minZ(cuts(b, 'outline'));
  expect(near(za, -9.5) && near(zb, -9.5) && -za - zb > 18, `A ${za}, B ${zb}`);
  const box = (ms: { x: number; y: number }[]) => [Math.min(...ms.map((m) => m.x)), Math.max(...ms.map((m) => m.x)), Math.min(...ms.map((m) => m.y)), Math.max(...ms.map((m) => m.y))];
  const ba = box(cuts(a, 'outline')), bb = box(cuts(b, 'outline').map((m) => flipPoint(m, 'x', 600, 400)));
  expect(ba.every((v, i) => near(v, bb[i], 0.01)), `${ba} vs ${bb}`);
});
test('half from each side: tabs only on side B, tabHeight above the floor of side A\'s cut', () => {
  const [a, b] = planSides(sheet, cfgWith({ throughSide: 'both' }));
  expect(!moves(a).some((m) => m.tab), 'side A has tabs');
  const z = Math.max(...moves(b).filter((m) => m.tab).map((m) => m.z));
  expect(near(z, -(18 - 9.5) + 3), `tab top at ${z}`); // A's floor is 8.5 down from side B
});
test('cutting out on side A without tabs is flagged', () => {
  const [a] = planSides(sheet, cfgWith({ throughSide: 'a', tabs: false }));
  expect(a.job.warnings.some((w) => /nothing holds them/.test(w)), 'no warning');
});
test('names are marked on side A only', () => {
  const [a, b] = planSides(sheet, cfgWith({ labels: true }));
  expect(a.job.files.some((f) => f.kind === 'laser') && !b.job.files.some((f) => f.kind === 'laser'), 'labels on the wrong side');
});

console.log('G-code');
test('a corner origin is the datum corner on both sides', () => {
  for (const datum of CORNERS) for (const flip of ['x', 'y'] as const) {
    const cfg = cfgWith({ machine: 'grbl', origin: 'corner', datum, flip });
    for (const s of planSides(sheet, cfg)) {
      const xs = [...write(s, cfg).matchAll(/ X(-?[\d.]+)/g)].map((m) => Number(m[1])).filter((v) => v);
      const left = s.info!.datum[1] === 'l';
      expect(xs.every((v) => (left ? v > 0 : v < 0)), `${datum}/${flip}/${s.info!.side}: X should run ${left ? 'right' : 'left'} of the datum`);
    }
  }
});
test('Bounds G-code goes to the datum corner on each side', () => {
  const cfg = cfgWith({ datum: 'ul' });
  const [a, b] = planSides(sheet, cfg).map((s) => lastXY(writeBoundsGcode(s.job.files, ctx(s, cfg))!));
  expect(a.x === -300 && a.y === 200 && b.x === 300 && b.y === 200, JSON.stringify([a, b]));
});
test('the pen outline is closed and the same on both sides', () => {
  const cfg = cfgWith();
  const [a, b] = planSides(sheet, cfg).map((s) => writePenBoundsGcode(s.job.files, ctx(s, cfg))!.split('\n').filter((l) => /^G/.test(l)).join('\n'));
  expect(a === b, 'outlines differ');
  expect((a.match(/^G1 X/gm) ?? []).length === 4, `${a}`);
});
test('headers say which side it is and where the datum is', () => {
  const cfg = cfgWith();
  const [a, b] = planSides(sheet, cfg).map((s) => write(s, cfg));
  expect(/SIDE A/.test(a) && /lower-left corner/.test(a), a.slice(0, 300));
  expect(/SIDE B/.test(b) && /left to right/.test(b) && /now lower-right/.test(b), b.slice(0, 400));
});

console.log('alignment pins');
const pinCfg = (over: Partial<CamSettings> = {}) => cfgWith({ pins: true, ...over });
type P = { x: number; y: number };
const same = (a: P[], b: P[]) => a.length === b.length && a.every((p) => b.some((q) => Math.hypot(p.x - q.x, p.y - q.y) < 1e-6));
const tableText = (s: SideJob, cfg: CamSettings) => writeGcode(s.table!.file, { ...ctx(s, cfg), side: s.table!.info, cutDepth: cfg.pinDepth, index: 1, count: 1 });
/** Where the bit goes down below Z0, in machine coordinates, rounded. */
const plunges = (text: string) => {
  let x = 0, y = 0; const out = new Set<string>();
  for (const l of text.split('\n')) {
    if (!/^G[01]/.test(l)) continue;
    const X = l.match(/ X(\S+)/), Y = l.match(/ Y(\S+)/), Z = l.match(/ Z(\S+)/);
    if (X) x = Number(X[1]);
    if (Y) y = Number(Y[1]);
    if (Z && Number(Z[1]) < 0 && !X && !Y) out.add(`${x.toFixed(2)},${y.toFixed(2)}`);
  }
  return out;
};
test('the holes land on the same two pins after the flip, but not after a wrong one', () => {
  for (const flip of ['x', 'y'] as const) {
    const [a, b] = planSides(sheet, pinCfg({ flip }));
    const pa = a.info!.pins!, pb = b.info!.pins!;
    expect(!!pa && same(pa, pb), `flip ${flip}: ${JSON.stringify([pa, pb])}`);
    expect(!same(pa, pa.map((p) => flipPoint(p, flip === 'x' ? 'y' : 'x', 600, 400))), 'fits when flipped the wrong way');
    expect(!same(pa, pa.map((p) => ({ x: 600 - p.x, y: 400 - p.y }))), 'fits when spun round');
  }
});
test('pins stay clear of every part and every cut, on both sides', () => {
  for (const flip of ['x', 'y'] as const) for (const throughSide of ['a', 'b', 'both'] as const) {
    const sides = planSides(sheet, pinCfg({ flip, throughSide }));
    for (const s of sides) for (const p of s.info!.pins!) {
      const near = Math.min(...s.job.files.flatMap((f) => f.moves.slice(1).flatMap((m, i) => {
        if (m.rapid || m.z >= 0 || m.op === 'pin') return [];
        const q = f.moves[i], dx = m.x - q.x, dy = m.y - q.y, L = dx * dx + dy * dy;
        const t = L ? Math.min(1, Math.max(0, ((p.x - q.x) * dx + (p.y - q.y) * dy) / L)) : 0;
        return [Math.hypot(q.x + dx * t - p.x, q.y + dy * t - p.y) - f.tool!.diameter / 2];
      })));
      expect(near >= 4.1 + 2.99, `${flip}/${throughSide}/${s.info!.side}: a cut comes within ${near.toFixed(2)} mm of a pin's centre`);
    }
  }
});
test('the table and the stock are drilled at the same machine XY, from either origin', () => {
  for (const origin of ['center', 'corner'] as const) for (const datum of CORNERS) {
    const cfg = pinCfg({ origin, datum });
    const [a] = planSides(sheet, cfg);
    const t = plunges(tableText(a, cfg)), s = plunges(write(a, cfg));
    expect(t.size >= 2 && [...t].every((p) => s.has(p)), `${origin}/${datum}: table ${[...t]} vs stock`);
  }
});
test('X0 Y0 is the same spot on the table for both sides', () => {
  const cfg = pinCfg({ machine: 'grbl', origin: 'corner', datum: 'll' });
  const xs = [...write(planSides(sheet, cfg)[1], cfg).matchAll(/ X(-?[\d.]+)/g)].map((m) => Number(m[1]));
  expect(xs.every((x) => x >= 0), 'side B is zeroed on the moved corner');
});
test('table holes go to their depth, stock holes right through and before anything else', () => {
  const [a, b] = planSides(sheet, pinCfg());
  expect(near(minZ(a.table!.file.moves), -10), `table ${minZ(a.table!.file.moves)}`);
  expect(near(minZ(cuts(a, 'pin')), -18.5) && near(a.job.cutDepth, 18.5), `stock ${minZ(cuts(a, 'pin'))}`);
  const ops = moves(a).map((m) => m.op);
  expect(ops.lastIndexOf('pin') < ops.findIndex((o) => o !== 'pin'), 'pins are not first');
  expect(!cuts(b, 'pin').length && !b.table, 'side B drills pins');
});
test('holes come out at pin diameter + extra width, and a pin the bit\'s size is drilled', () => {
  const [a] = planSides(sheet, pinCfg());
  const c = a.info!.pins![0];
  const r = Math.max(...cuts(a, 'pin').map((m) => Math.hypot(m.x - c.x, m.y - c.y)).filter((d) => d < 20));
  expect(near(r * 2 + 6, 8.2, 0.01), `hole ${(r * 2 + 6).toFixed(3)} mm`);
  const [d] = planSides(sheet, pinCfg({ pinDiameter: 6, pinClearance: 0 }));
  expect(new Set(cuts(d, 'pin').map((m) => `${m.x},${m.y}`)).size === 2, 'expected two plain plunges');
});
test('a bit too wide, or no room, leaves the pins out and says so', () => {
  const wide = planSides(sheet, pinCfg({ pinDiameter: 4 }))[0];
  expect(!wide.table && wide.job.warnings.some((w) => /wider than their/.test(w)), wide.job.warnings.join());
  const full: CamSheet = { ...sheet, shapes: [{ ...panel, pockets: [], regions: [{ outer: rect(10, 10, 580, 380), holes: [] }] }] };
  const tight = planSides(full, pinCfg())[0];
  expect(!tight.table && tight.job.warnings.some((w) => /no clear spot/.test(w)), tight.job.warnings.join());
});
test('hand-set pins go where they are put, with a warning when they hit a part', () => {
  const [a] = planSides(sheet, pinCfg({ pinPlace: 'set', pinInset: 20, pinOffset: 380 }));
  expect(same(a.info!.pins!, [{ x: 20, y: 380 }, { x: 580, y: 380 }]) && !a.job.warnings.length, a.job.warnings.join() || JSON.stringify(a.info!.pins));
  const [bad] = planSides(sheet, pinCfg({ pinPlace: 'set', pinInset: 150, pinOffset: 100 }));
  expect(bad.job.warnings.some((w) => /too close/.test(w)), 'no warning');
});
test('8 x 25 mm pins suit 18 mm stock', () => {
  const l = pinLength(18, pinCfg());
  expect(l.shop === 25 && l.max === 26, JSON.stringify(l));
});

console.log(failures ? `\n${failures} failure(s)` : '\nall two-sided checks passed');
process.exit(failures ? 1 : 0);
