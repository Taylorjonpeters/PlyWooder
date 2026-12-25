// What the Export G-code dialog lists: npm run test:export
import type { Part } from '../src/parts';
import type { PlacedShape } from '../src/layout';
import type { Poly } from '../src/geom';
import { CAM_DEFAULTS, DEFAULT_TOOLS, type CamSettings, type CamSheet } from '../src/cam';
import { writeGcode } from '../src/gcode';
import { boundsItem, exportGroups, supportShortfall, type CamSheetRef } from '../src/gcodeExport';
import { makitaDial, runSections, runSheetHtml } from '../src/runSheet';
import { planSides } from '../src/twoSided';

let failures = 0;
function test(name: string, fn: () => void) {
  try { fn(); console.log(`  ok    ${name}`); } catch (e) { failures++; console.log(`  FAIL  ${name}\n        ${(e as Error).message}`); }
}
function same(got: unknown, want: unknown) {
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  if (g !== w) throw new Error(`got ${g}, want ${w}`);
}

const rect = (x: number, y: number, w: number, h: number): Poly => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
const panel: PlacedShape = {
  key: 'p#0', part: { name: 'Panel' } as Part, copy: 0, xform: { rot: 0, tx: 0, ty: 0 },
  regions: [{ outer: rect(150, 100, 300, 200), holes: [] }],
  pockets: [
    { regions: [{ outer: rect(170, 120, 40, 30), holes: [] }], depth: 6, side: 'top' },
    { regions: [{ outer: rect(380, 240, 50, 40), holes: [] }], depth: 8, side: 'bottom' },
  ],
  label: { x: 300, y: 200, size: 20 },
};
const sheet: CamSheet = { w: 600, h: 400, thickness: 18, kerf: 6.35, edgeMargin: 10, shapes: [panel], title: 'test' };
const ref: CamSheetRef = { label: '18 mm stock · sheet 1 of 1', name: 'Sheet 1', group: '18 mm stock', folder: 'box_18mm_sheet1', fileSheet: 's1', fileTail: '18mm_box', sheet };
const cfgWith = (over: Partial<CamSettings> = {}): CamSettings => ({ ...CAM_DEFAULTS, tools: DEFAULT_TOOLS, ...over });
const list = (cfg: CamSettings, r = ref) => exportGroups(r, planSides(r.sheet, cfg), cfg);
const ids = (cfg: CamSettings) => list(cfg).map((g) => g.id);

test('one-sided: cutting files, stock placement, air cut', () => same(ids(cfgWith({ twoSided: false })), ['cut', 'place', 'air']));
test('two-sided: a group for each side', () => same(ids(cfgWith({ twoSided: true })), ['a', 'b', 'place', 'air']));
test('the table file leads side A only when pins are on', () => {
  const first = (pins: boolean) => list(cfgWith({ twoSided: true, pins }))[0].items[0].id;
  same([first(true), first(false)], ['table', 'cut-a-0']);
});
test('two-sided placement: one pen file, bounds for each side', () =>
  same(list(cfgWith({ twoSided: true })).find((g) => g.id === 'place')!.items.map((i) => i.id), ['pen', 'bounds-a', 'bounds-b']));
test('ids and file names never repeat', () => {
  const items = list(cfgWith({ twoSided: true, pins: true, labels: true })).flatMap((g) => g.items);
  for (const k of ['id', 'fileName'] as const) same(new Set(items.map((i) => i[k])).size, items.length);
});
test('laser labels are listed for cutting but not for the air cut', () => {
  const g = list(cfgWith({ twoSided: false, labels: true }));
  const lasers = (id: string) => g.find((x) => x.id === id)!.items.filter((i) => i.title.includes('Laser')).length;
  same([lasers('cut'), lasers('air')], [1, 0]);
});
test('cutting files are what the writer produces for that side', () => {
  const cfg = cfgWith({ twoSided: true });
  const b = planSides(sheet, cfg)[1];
  const want = b.job.files.map((f, i) => writeGcode(f, {
    cfg: { ...cfg, airCut: 0 }, sheetW: 600, sheetH: 400, title: `${ref.label} · side B`, index: i + 1, count: b.job.files.length,
    stock: b.job.stock, cutDepth: b.job.cutDepth, side: b.info,
  }));
  same(list(cfg)[1].items.map((i) => i.text()), want);
});
test('air cut files never go below the surface', () => {
  for (const machine of ['gordix', 'grbl'] as const) {
    const air = list(cfgWith({ twoSided: true, machine })).find((g) => g.id === 'air')!.items;
    for (const it of air) for (const m of it.text().matchAll(/^G[01][^;\n]*Z(-?[\d.]+)/gm)) if (Number(m[1]) <= 0) throw new Error(`${it.id}: ${m[0]}`);
  }
});
test('nothing on the sheet lists nothing', () => same(list(cfgWith({ twoSided: true }), { ...ref, sheet: { ...sheet, shapes: [] } }), []));
test('bounds warn about running off the stock; pen and table files do not', () => {
  const cfg = cfgWith({ twoSided: true, pins: true, machine: 'gordix', origin: 'center' });
  const sides = planSides(sheet, cfg);
  const items = exportGroups(ref, sides, cfg).flatMap((g) => g.items);
  same(supportShortfall(sheet, [boundsItem(ref, sides, sides[0], cfg)!], cfg) !== null, true);
  same(supportShortfall(sheet, items.filter((i) => i.id === 'pen' || i.id === 'table'), cfg), null);
});


console.log('run order and run sheet');
const full = (over: Partial<CamSettings>, want: (id: string) => boolean = () => true) => {
  const cfg = cfgWith(over), sides = planSides(sheet, cfg);
  const all = exportGroups(ref, sides, cfg).flatMap((g) => g.items);
  const input = { ref, sides, all, picked: all.filter((i) => want(i.id)), warnings: sides.flatMap((s) => s.job.warnings) };
  return { cfg, input, sections: runSections(input, cfg) };
};
const has = (ok: boolean, msg: string) => { if (!ok) throw new Error(msg); };
const CASES: Partial<CamSettings>[] = [
  { twoSided: false }, { twoSided: false, labels: true }, { twoSided: true }, { twoSided: true, pins: true, labels: true },
  { twoSided: true, throughSide: 'both', pins: true }, { twoSided: true, origin: 'corner', machine: 'grbl' },
];
test('names sorted as a folder sorts them are in the order the run sheet runs them', () => {
  for (const c of CASES) {
    const { input, sections } = full(c);
    const run = sections.flatMap((s) => s.steps).flatMap((s) => s.file ?? []);
    const names = input.picked.map((i) => i.fileName);
    same(run, [...names].sort());
    same(run, [...names].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })));
    // The GORDIX menu may ignore case, which puts letters ahead of `_`, or skip punctuation.
    same(run, [...names].sort((a, b) => (a.toUpperCase() < b.toUpperCase() ? -1 : 1)));
    const bare = (s: string) => s.replace(/[^a-z0-9]/gi, '').toUpperCase();
    same(run, [...names].sort((a, b) => (bare(a) < bare(b) ? -1 : 1)));
  }
});
test('a name starts with its number and what the file is, and its start alone tells it from the others', () => {
  const start: Record<string, RegExp> = {
    cut: /^0[1-9]0_(cut|sideA|sideB|labels[AB]?)_/, table: /^0[1-9]0_table_/, bounds: /^0\d[1-9]_bounds[AB]?_/, pen: /^0\d[1-9]_penA?_/, air: /^0\d[1-9]_air[AB]?_/,
  };
  for (const c of CASES) {
    const { input } = full(c);
    for (const i of input.picked) if (!start[i.kind].test(i.fileName) || !i.fileName.endsWith('_18mm_box.gcode') || !/_s1(_|$)/.test(i.fileName.slice(0, 15))) throw new Error(i.fileName);
    same(new Set(input.picked.map((i) => i.fileName.slice(0, 15))).size, input.picked.length);
    for (const i of input.picked) if (['table', 'cut', 'air'].includes(i.kind) && i.bit !== 'laser' && !i.fileName.slice(0, 15).includes('_6m')) throw new Error(`no bit in ${i.fileName.slice(0, 15)}`);
  }
});
test('the GORDIX run sheet gives a router speed for the bit once, before the first cut, and again only when it changes', () => {
  const speeds = (over: Partial<CamSettings>) => full(over, (id) => id === 'table' || id.startsWith('cut')).sections.flatMap((s) => s.steps).map((s) => s.text.match(/turn the router down towards ([\d,]+) rpm \(dial (\d)/)?.slice(1).join('/')).flatMap((x) => x ?? []);
  same(speeds({ twoSided: true, pins: true }), ['17,000/3']);
  same(full({ twoSided: true, pins: true }).sections[0].steps.findIndex((s) => /turn the router down/.test(s.text)), 0);
  const [a, b] = CAM_DEFAULTS.tools;
  same(speeds({ twoSided: false, tools: [a, { ...b, rpm: 22000 }], outlineTool: b.id }), ['17,000/3', '22,000/4']);
  same(speeds({ twoSided: false, machine: 'grbl' }), []);
  same(speeds({ twoSided: false, tools: [{ ...a, rpm: 0 }] }), []);
  same([10000, 11500, 18000, 30000].map(makitaDial), [1, 2, 3, 6]);
});
test('the usual files count up in tens without gaps', () => {
  const { input } = full({ twoSided: true, pins: true }, (id) => id === 'table' || id.startsWith('cut'));
  same(input.picked.map((i) => i.fileName.split('_')[0]), input.picked.map((_, i) => String((i + 1) * 10).padStart(3, '0')));
});
test('with pins, X and Y are zeroed once, before the table is drilled', () => {
  for (const origin of ['center', 'corner'] as const) {
    const { sections } = full({ twoSided: true, pins: true, origin });
    const at = sections.flatMap((s) => s.steps.filter((x) => /^Zero X and Y/.test(x.text)).map(() => s.title));
    same(at, ['Table']);
  }
});
test('without pins, a corner origin is zeroed again on side B and a centre one is kept', () => {
  const b = (origin: 'center' | 'corner') => full({ twoSided: true, pins: false, origin }).sections.at(-1)!.steps.map((s) => s.text).join(' ');
  has(/Zero X and Y again/.test(b('corner')), 'corner origin must be zeroed again');
  has(/Keep X0 Y0/.test(b('center')) && !/Zero X/.test(b('center')), 'centre origin must be kept');
});
test('Z is zeroed on every side before anything is cut', () => {
  for (const c of CASES) for (const s of full(c, (id) => id.startsWith('cut')).sections) {
    const i = s.steps.findIndex((x) => /Zero Z on the top/.test(x.text)), cut = s.steps.findIndex((x) => x.file && !/_labels/.test(x.file));
    has(i >= 0 && i < cut, `${s.title}: zero Z at ${i}, cut at ${cut}`);
  }
});
test('leaving the table or a side out is said on the run sheet', () => {
  const { cfg, input, sections } = full({ twoSided: true, pins: true }, (id) => id.startsWith('cut-a'));
  has(sections[0].steps.some((s) => /table file is not in this export/.test(s.text)), 'no note about the table');
  const html = runSheetHtml('a <b> & c', [input], cfg);
  has(/Not in this export:.*<code>\d\d\d_sideB_/.test(html), 'side B not listed as missing');
  has(html.includes('a &lt;b&gt; &amp; c') && !html.includes('a <b>'), 'name not escaped');
});

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
