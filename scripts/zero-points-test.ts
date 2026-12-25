// Zero points and the corner square's peg holes: npm run test:zero
import type { Part } from '../src/parts';
import type { PlacedShape } from '../src/layout';
import type { Poly } from '../src/geom';
import { CAM_DEFAULTS, DEFAULT_TOOLS, STUDIO_TABLES, activePoint, largestSheet, suggestedPoints, tablePoints, tableReach, type CamSettings, type CamSheet } from '../src/cam';
import { PEG_CENTRES, alignSquareTriangles, pegHoles } from '../src/alignSquare';
import { stockEdgeReach } from '../src/gcode';
import { exportGroups, type CamSheetRef } from '../src/gcodeExport';
import { runSections } from '../src/runSheet';
import { planSides } from '../src/twoSided';
import { checkFile, drillFile, editPoint, onTable, ownPoints, pegProblem, pointProblem, pointsToDrill } from '../src/zeroPoints';

let failures = 0;
function test(name: string, fn: () => void) {
  try { fn(); console.log(`  ok    ${name}`); } catch (e) { failures++; console.log(`  FAIL  ${name}\n        ${(e as Error).message}`); }
}
const has = (ok: boolean, msg: string) => { if (!ok) throw new Error(msg); };
const same = (got: unknown, want: unknown) => has(JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);

const rect = (x: number, y: number, w: number, h: number): Poly => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
const panel: PlacedShape = {
  key: 'p#0', part: { name: 'Panel' } as Part, copy: 0, xform: { rot: 0, tx: 0, ty: 0 },
  regions: [{ outer: rect(150, 100, 300, 200), holes: [] }], pockets: [{ regions: [{ outer: rect(380, 240, 50, 40), holes: [] }], depth: 8, side: 'bottom' }],
  label: { x: 300, y: 200, size: 20 },
};
const sheet: CamSheet = { w: 600, h: 400, thickness: 18, kerf: 6.35, edgeMargin: 10, shapes: [panel], title: 'test' };
const ref: CamSheetRef = { label: 'sheet 1', name: 'Sheet 1', group: '18 mm stock', folder: 'f', fileSheet: 's1', fileTail: 'box', sheet };
const USER = { id: 1, E: 1481, S: 1345, W: 1481, N: 1355, D: 1982, X: 1, Y: 1 };
const cfgWith = (over: Partial<CamSettings> = {}): CamSettings => ({ ...CAM_DEFAULTS, tools: DEFAULT_TOOLS, tables: [USER], ...over });
const drilled = (over: Partial<CamSettings> = {}) => cfgWith({ zeroPoints: { 1: suggestedPoints(USER).map((p) => ({ ...p, drilled: true })) }, ...over });
/** X and Y of every move in a file, carried on from the line before where one is left out. */
const path = (text: string) => {
  let x = 0, y = 0;
  return text.split('\n').filter((l) => /^G[01] /.test(l)).map((l) => {
    x = Number(l.match(/X(-?[\d.]+)/)?.[1] ?? x); y = Number(l.match(/Y(-?[\d.]+)/)?.[1] ?? y);
    return { x, y };
  });
};
const items = (cfg: CamSettings) => exportGroups(ref, planSides(sheet, cfg), cfg).flatMap((g) => g.items);

test('every suggested point can be drilled on every table', () => {
  for (const t of [USER, ...STUDIO_TABLES]) {
    const cfg = cfgWith({ tables: [t], tableId: t.id }), points = tablePoints(cfg);
    same(points.length, 5);
    for (const p of points) same([t.id, p.id, pointProblem(cfg, p, points)], [t.id, p.id, '']);
  }
});
test('the cuts are the centred ones, moved to the point', () => {
  const at = (cfg: CamSettings) => items(cfg).filter((i) => i.kind === 'cut').map((i) => path(i.text()));
  const [centre] = at(cfgWith()), p = suggestedPoints(USER)[1];
  const [moved] = at(drilled({ zeroPoint: 2 }));
  same(moved.length, centre.length);
  // The first and last moves are X0 Y0, the table's centre, either way.
  for (const k of [0, moved.length - 1]) same(moved[k], { x: 0, y: 0 });
  moved.slice(2, -1).forEach((m, i) => {
    const c = centre[i + 2];
    has(Math.abs(m.x - (c.x + 300 + p.x)) < 0.0011 && Math.abs(m.y - (c.y + 200 + p.y)) < 0.0011, `move ${i}: ${JSON.stringify([m, c])}`);
  });
});
test('two-sided: table, side A and side B holes are all in one place', () => {
  const cfg = drilled({ zeroPoint: 2, twoSided: true, pins: true, datum: 'ur' });
  const sides = planSides(sheet, cfg), p = activePoint(cfg)!;
  same(sides[0].info!.datum, 'll');
  const [a, b] = sides.map((s) => s.info!.pins!.map((q) => `${Math.round(q.x)},${Math.round(q.y)}`).sort());
  same(a, b);
  const table = path(items(cfg).find((i) => i.kind === 'table')!.text());
  for (const q of sides[0].info!.pins!) has(table.some((m) => Math.hypot(m.x - q.x - p.x, m.y - q.y - p.y) < 2), `no hole at ${q.x}, ${q.y}`);
});
test('alignment pins keep clear of the drilled peg holes', () => {
  const cfg = drilled({ zeroPoint: 1, twoSided: true, pins: true }), p = activePoint(cfg)!;
  for (const q of planSides(sheet, cfg)[0].info!.pins!) for (const h of pegHoles(tablePoints(cfg))) has(Math.hypot(q.x + p.x - h.x, q.y + p.y - h.y) >= 11, 'a pin runs into a peg hole');
});
test('a zero point without pins warns on a two-sided job, and an undrilled one always does', () => {
  const warn = (cfg: CamSettings) => planSides(sheet, cfg).flatMap((s) => s.job.warnings).join(' ');
  has(/only places the stock for side A/.test(warn(drilled({ zeroPoint: 2, twoSided: true }))), 'no pin warning');
  has(!/side A/.test(warn(drilled({ zeroPoint: 2, twoSided: true, pins: true }))), 'needless pin warning');
  has(/isn't marked as drilled/.test(warn(cfgWith({ zeroPoint: 2 }))), 'no drilling warning');
  has(!/[Zz]ero point/.test(warn(drilled({ zeroPoint: 2 }))), 'needless warning');
});
test('a sheet that runs past the reach is flagged, and the biggest one fits', () => {
  for (const p of tablePoints(drilled())) {
    const cfg = drilled({ zeroPoint: p.id }), most = largestSheet(cfg);
    same([stockEdgeReach(cfg, most.w, most.h), stockEdgeReach(cfg, most.w + 1, most.h) === null], [null, false]);
  }
  const far = { ...CAM_DEFAULTS.zeroPoints, 1: [{ id: 1, x: 200, y: 0, drill: true, drilled: true }] };
  has(/reaches from zero point 1/.test(planSides(sheet, cfgWith({ zeroPoints: far, zeroPoint: 1 }))[0].job.warnings.join()), 'not flagged');
});
test('the drilling file puts two holes at each point, in reach, no deeper than set', () => {
  const cfg = cfgWith(), points = tablePoints(cfg), text = drillFile(cfg, points).text, moves = path(text), r = tableReach(USER);
  for (const h of pegHoles(points)) {
    const near = moves.filter((m) => Math.hypot(m.x - h.x, m.y - h.y) < 5);
    const xs = near.map((m) => m.x);
    has(near.length > 20 && Math.abs((Math.min(...xs) + Math.max(...xs)) / 2 - h.x) < 0.01, `hole at ${h.x}, ${h.y}`);
    has(Math.abs(Math.max(...xs) - Math.min(...xs) + 6 - 8.2) < 0.01, `hole is ${Math.max(...xs) - Math.min(...xs) + 6} mm wide`);
  }
  has(moves.every((m) => Math.abs(m.x) <= r.x && Math.abs(m.y) <= r.y), 'out of reach');
  same(Math.min(...[...text.matchAll(/^G1.* Z(-?[\d.]+)/gm)].map((m) => Number(m[1]))), -10);
  has(!/0 x 0 mm/.test(text) && /centre of the table/.test(text) && !/side B/.test(text), text.slice(0, 600));
});
test('drilled points are left out of the next drilling file', () => {
  const points = suggestedPoints(USER); points[0].drilled = true; points[1].drill = false;
  same(pointsToDrill(points).map((p) => p.id), [3, 4, 5]);
});
test('the check file stops over a peg hole and never goes below safe height', () => {
  const cfg = drilled({ zeroPoint: 3 }), p = activePoint(cfg)!, text = checkFile(cfg, p).text;
  same(path(text).at(-1), { x: p.x + 62.5, y: p.y - 12.5 });
  has([...text.matchAll(/^G[01].* Z(-?[\d.]+)/gm)].every((m) => Number(m[1]) === 2), 'Z moves');
});
test('editing one table leaves the job and the other tables alone, and survives saving', () => {
  const cfg = { ...cfgWith({ tables: [], tableId: 1, zeroPoint: 2 }), zeroPoints: {} };
  editPoint(cfg, 2, 3, { x: -111 });
  editPoint(cfg, 4, 3, { y: -77 });
  same([cfg.tableId, cfg.zeroPoint, Object.keys(cfg.zeroPoints)], [1, 2, ['2', '4']]);
  same(tablePoints(cfg), suggestedPoints(STUDIO_TABLES[0]));
  const back = JSON.parse(JSON.stringify(cfg)) as CamSettings, [t2, t4] = [2, 4].map((id) => tablePoints(onTable(back, id))[2]);
  const was = (id: number) => suggestedPoints(STUDIO_TABLES.find((t) => t.id === id)!)[2];
  same([t2, t4], [{ ...was(2), x: -111 }, { ...was(4), y: -77 }]);
});
test("a drilled point's position is locked until Drilled is taken off", () => {
  const cfg = drilled(), { x, y } = ownPoints(cfg, 1)[1];
  editPoint(cfg, 1, 2, { x: 5, y: 6 });
  same([ownPoints(cfg, 1)[1].x, ownPoints(cfg, 1)[1].y], [x, y]);
  editPoint(cfg, 1, 2, { drilled: false });
  editPoint(cfg, 1, 2, { x: 5, y: NaN });
  same([ownPoints(cfg, 1)[1].x, ownPoints(cfg, 1)[1].y], [5, y]);
});
test('files for a table being looked at are for that table, not the job\'s', () => {
  const small = { ...USER, id: 2, E: 1200, W: 1200 };
  const cfg = { ...cfgWith({ tables: [USER, small], zeroPoint: 1 }), zeroPoints: {} }, on = onTable(cfg, 2), points = ownPoints(cfg, 2);
  same(points, suggestedPoints(small));
  const drill = drillFile(on, points), check = checkFile(on, points[0]);
  same([drill.name.includes('_t2_'), check.name], [true, 'zero_check_p1_t2.gcode']);
  has(/GORDIX table 2 /.test(drill.text) && /on table 2$/m.test(check.text), 'wrong table named');
  const holes = pegHoles(points), r = tableReach(small);
  for (const h of holes) has(path(drill.text).some((m) => Math.hypot(m.x - h.x, m.y - h.y) < 5), `no hole at ${h.x}, ${h.y}`);
  has(path(drill.text).every((m) => Math.abs(m.x) <= r.x && Math.abs(m.y) <= r.y), 'out of reach');
});
test('a bit too wide for the holes, a V bit and points that collide are refused', () => {
  has(!!pegProblem(cfgWith({ pinDiameter: 5 })) && !!pegProblem(cfgWith({ holeTool: 'icsmc090-0609' })) && !!pegProblem(cfgWith({ pinDiameter: 20 })) && !pegProblem(cfgWith()), 'bit');
  const points = suggestedPoints(USER); points[1].x = points[0].x + 5; points[1].y = points[0].y;
  has(/run into/.test(pointProblem(cfgWith(), points[1], points)), 'collision');
});
test('GRBL and corner origins ignore the zero point', () => {
  same([activePoint(cfgWith({ zeroPoint: 2, machine: 'grbl' })), activePoint(cfgWith({ zeroPoint: 2, origin: 'corner' }))], [null, null]);
});
test('run sheet: the square goes on for side A, off before the flip, and X and Y are never zeroed on the stock', () => {
  const cfg = drilled({ zeroPoint: 2, twoSided: true, pins: true }), sides = planSides(sheet, cfg), all = items(cfg);
  const sections = runSections({ ref, sides, all, picked: all.filter((i) => i.kind === 'cut' || i.kind === 'table'), warnings: [] }, cfg);
  const text = sections.map((s) => s.steps.map((x) => x.text).join('\n'));
  same(sections.map((s) => s.title), ['Table', 'Side A', 'Side B']);
  has(/no stock or corner square/.test(text[0]) && /Stand the corner square/.test(text[1]) && /^Lift the corner square/.test(text[2]), text.join('\n'));
  has(!/Zero X and Y/.test(text.join()), 'X and Y zeroed');
});
test('the pegged square is a closed solid with both peg holes open', () => {
  const t = alignSquareTriangles(12, 8.2), edges = new Map<string, number>();
  const key = (i: number) => [0, 1, 2].map((k) => t[i + k].toFixed(4)).join();
  for (let i = 0; i < t.length; i += 9) for (let k = 0; k < 3; k++) {
    const a = key(i + k * 3), b = key(i + ((k + 1) % 3) * 3);
    edges.set(`${a}|${b}`, (edges.get(`${a}|${b}`) ?? 0) + 1);
  }
  for (const [e, n] of edges) { const [a, b] = e.split('|'); has(n === 1 && edges.get(`${b}|${a}`) === 1, `open edge ${e}`); }
  for (const c of PEG_CENTRES) for (let i = 0; i < t.length; i += 9) {
    const p = [0, 3, 6].map((k) => ({ x: t[i + k], y: t[i + k + 1] }));
    const s = p.map((a, k) => { const b = p[(k + 1) % 3]; return (b.x - a.x) * (c.y + 0.02 - a.y) - (b.y - a.y) * (c.x + 0.01 - a.x); });
    has(!(s.every((v) => v > 1e-9) || s.every((v) => v < -1e-9)), 'peg hole is blocked');
  }
});

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
