// Two-sided machining: npm run test:two-sided
// Mirroring, the datum corner, what each side cuts, and the G-code both sides write.
import type { Part } from '../src/parts';
import type { PlacedShape } from '../src/layout';
import { area, type Poly } from '../src/geom';
import { planSheet, stockSupport, leavesSupport, CAM_DEFAULTS, DEFAULT_TOOLS, type CamSettings, type CamSheet, type Move } from '../src/cam';
import { writeBoundsGcode, writeGcode, writePenBoundsGcode } from '../src/gcode';
import { CutSim, joinNear, stopIn, type SimSide } from '../src/cutSim';
import { exportGroups } from '../src/gcodeExport';
import { listing, windowStart } from '../src/simTimeline';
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
/** Every XY a file reaches below Z0. */
const below = (text: string) => {
  const out = new Set<string>(); let x = '', y = '', z = 0;
  for (const l of text.split('\n')) {
    if (!/^G[01] /.test(l)) continue;
    x = l.match(/ X(\S+)/)?.[1] ?? x; y = l.match(/ Y(\S+)/)?.[1] ?? y; z = Number(l.match(/ Z(\S+)/)?.[1] ?? z);
    if (z < 0) out.add(`${x},${y}`);
  }
  return out;
};
test('the table and the stock are drilled at the same machine XY, from either origin', () => {
  for (const origin of ['center', 'corner'] as const) for (const datum of CORNERS) {
    const cfg = pinCfg({ origin, datum });
    const [a] = planSides(sheet, cfg);
    const t = below(tableText(a, cfg)), s = below(write(a, cfg));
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
test('pin holes are spiralled out: no standing still, no lifting part way, and no core left', () => {
  const small = { ...CAM_DEFAULTS.tools[0], id: 'small', diameter: 3, depthPerPass: 1.5, feed: 800, plungeFeed: 250 };
  for (const over of [{}, { tools: [small], holeTool: 'small' }, { tools: [small], holeTool: 'small', stepover: 0.9 }]) {
    const cfg = pinCfg(over), [a] = planSides(sheet, cfg);
    const { tool, moves: ms } = a.table!.file, c = a.info!.pins![0], t = tool!;
    let lifts = 0, least = Infinity, atBottom = 0;
    ms.forEach((m, i) => {
      const q = ms[i - 1];
      if (!q || Math.hypot(m.x - c.x, m.y - c.y) > 10) return;
      const flat = Math.hypot(m.x - q.x, m.y - q.y), down = q.z - m.z;
      if (m.rapid && q.z < 0) { lifts++; expect(near(q.z, -cfg.pinDepth), `lifts out at Z${q.z}`); }
      if (m.rapid || m.z >= 0) return;
      expect(flat > 0, `stands still at Z${m.z}`);
      expect((down / Math.hypot(flat, down)) * m.f <= t.plungeFeed + 1, 'sinks faster than the plunge feed');
      least = Math.min(least, Math.hypot(m.x - c.x, m.y - c.y));
      if (near(m.z, -cfg.pinDepth) && near(q.z, -cfg.pinDepth)) atBottom += flat;
    });
    expect(least <= t.diameter / 2, `a core ${(2 * (least - t.diameter / 2)).toFixed(2)} mm wide is left`);
    expect(lifts >= 1 && atBottom > 2 * Math.PI * least * 0.95, 'the bottom is not levelled');
  }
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

console.log('Visualize follows the G-code');
{
  // The wood grain is painted on a canvas, which Node hasn't got. Nothing here looks at it.
  const paint = { createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {}, fillRect() {} };
  (globalThis as unknown as { document: unknown }).document = { createElement: () => ({ width: 0, height: 0, getContext: () => paint }) };
  const cfg = pinCfg({ labels: true, pocketTool: DEFAULT_TOOLS[1].id }), sides = planSides(sheet, cfg);
  const files: [SimSide, number][] = [[2, 0], ...sides.flatMap((s, k) => s.job.files.map((_, i): [SimSide, number] => [k as SimSide, i]))];
  const items = exportGroups({ label: 't', name: 't', group: 't', folder: 't', fileSheet: 's1', fileTail: 't', sheet }, sides, cfg).flatMap((g) => g.items);
  const itemOf = ([side, i]: [SimSide, number]) => items.find((it) => it.id === (side === 2 ? 'table' : `cut-${side ? 'b' : 'a'}-${i}`))!;
  const fileOf = ([side, i]: [SimSide, number]) => (side === 2 ? sides[0].table!.file : sides[side].job.files[i]);
  const sim = new CutSim({
    w: sheet.w, h: sheet.h, t: 18, flip: cfg.flip, datum: cfg.datum, sides: [sides[0].job.files, sides[1].job.files],
    pins: { at: sides[0].info!.pins!, diameter: 8, length: 25, depth: 10, table: sides[0].table!.file }, anchors: { x: 400, y: 300 }, centre: { x: 300, y: 200 },
  });
  const played = files.filter((f) => fileOf(f).kind === 'router');
  test('the job has a laser file and a side with several bits, or this proves little', () => {
    expect(played.length === files.length - 1 && sides.some((s) => s.job.files.filter((f) => f.kind === 'router').length > 1), `${played.length} of ${files.length}`);
  });
  test('seeking to a file lands on its first move, with the ones before it done', () => {
    files.forEach((f, n) => {
      const at = sim.fileAt(...f);
      if (fileOf(f).kind === 'laser') { expect(at === null, 'a laser file has no place in the animation'); return; }
      sim.set(at!);
      const s = sim.state!;
      expect(s.kind === 'cut' && s.side === f[0] && s.file === f[1], `${f}: ${s.kind} ${s.side}/${s.file}`);
      files.forEach((g, m) => { const d = s.done[g[0]][g[1]]; expect(m < n ? d === 1 : d < 0.01, `at ${f}, ${g} is ${d}`); });
    });
  });
  test('everything is done at the end, and nothing at the start', () => {
    sim.set(1); expect(files.every(([s, i]) => sim.state!.done[s][i] === 1) && sim.state!.flipped, 'end');
    sim.set(0); expect(files.every(([s, i]) => sim.state!.done[s][i] === 0) && !sim.state!.flipped, 'start');
  });
  test('each move points at the line that goes where it goes', () => {
    for (const f of played) {
      const { lines, at } = listing(itemOf(f)), { moves: ms } = fileOf(f);
      expect(at.length === ms.length, `${at.length} lines for ${ms.length} moves`);
      let x = 0, y = 0, z = NaN, line = 0;
      ms.forEach((m, i) => {
        for (; line <= at[i]; line++) {
          const word = (k: string) => { const v = lines[line].replace(/;.*/, '').match(new RegExp(`${k}(-?[\\d.]+)`)); return v && Number(v[1]); };
          x = word('X') ?? x; y = word('Y') ?? y; z = word('Z') ?? z;
        }
        expect(near(x, m.x - sheet.w / 2, 2e-3) && near(y, m.y - sheet.h / 2, 2e-3) && near(z, m.z, 2e-3), `${f} move ${i}: line ${at[i] + 1} leaves ${x},${y},${z}`);
      });
    }
  });
  test('red stretches are exactly where the machine leaves the stock\'s support, never on the table', () => {
    const support = { x: 120, y: 90 };
    const make = (s: typeof support | null) => new CutSim({
      w: sheet.w, h: sheet.h, t: 18, flip: cfg.flip, datum: cfg.datum, sides: [sides[0].job.files, sides[1].job.files], support: s,
      pins: { at: sides[0].info!.pins!, diameter: 8, length: 25, depth: 10, table: sides[0].table!.file }, anchors: { x: 400, y: 300 }, centre: { x: 300, y: 200 },
    });
    const risky = make(support), zones = risky.riskZones;
    expect(make(null).riskZones.length === 0, 'zones without a limit');
    expect(zones.length > 1 && zones.every((z, i) => z.from < z.to && z.from >= (zones[i - 1]?.to ?? 0) && z.to <= 1), JSON.stringify(zones));
    const seen = { on: 0, off: 0 };
    for (let k = 0; k <= 1; k += 0.0007) {
      if (zones.some((z) => Math.min(Math.abs(k - z.from), Math.abs(k - z.to)) < 1e-6)) continue;
      risky.set(k);
      const want = zones.some((z) => k > z.from && k < z.to);
      expect(risky.state!.risk === want, `at ${k}: machine ${risky.state!.risk}, timeline ${want}`);
      expect(!want || risky.state!.side !== 2, 'red on the table');
      seen[want ? 'on' : 'off']++;
    }
    expect(seen.on > 20 && seen.off > 20, JSON.stringify(seen));
    for (const [side, i] of played) {
      const any = risky.fileRisks(side, i).length > 0;
      expect(any === (side !== 2 && leavesSupport(fileOf([side, i]).moves, sheet, support)), `file ${side}/${i}: ${any}`);
    }
    expect(!!stockSupport(sheet, cfg), 'this small sheet should be limited on the GORDIX');
  });
  test('playing stops once on coming to each red stretch, and goes on from there', () => {
    const zones = joinNear([{ from: 0.2, to: 0.3 }, { from: 0.301, to: 0.35 }, { from: 0.6, to: 0.7 }]);
    expect(zones.length === 2, 'close stretches should be one');
    const stops: number[] = [];
    for (let at = 0; at < 1;) { const next = Math.min(1, at + 0.013), stop = stopIn(zones, at, next); if (stop !== null) stops.push(stop); at = stop ?? next; }
    expect(stops.length === 2 && near(stops[0], 0.2, 1e-5) && near(stops[1], 0.6, 1e-5), JSON.stringify(stops));
    expect(stops.every((s) => zones.some((z) => s > z.from && s <= z.to)), 'a stop has to be inside the stretch, so the machine is red');
    expect(stopIn(zones, 0.25, 0.5) === null, 'starting inside a stretch should play on');
  });
  test('the window of lines stays inside the file', () => {
    expect(windowStart(0, 50) === 0 && windowStart(25, 50) === 22 && windowStart(49, 50) === 43 && windowStart(2, 4) === 0, 'window');
  });
}

console.log(failures ? `\n${failures} failure(s)` : '\nall two-sided checks passed');
process.exit(failures ? 1 : 0);
