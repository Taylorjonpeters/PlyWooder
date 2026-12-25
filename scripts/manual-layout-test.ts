// Manual layout checks: moving, turning, snapping, overlap, gap and edge checks, and that a moved
// part's G-code goes where the part does. Self-contained.
import { CAM_DEFAULTS, planSheet } from '../src/cam';
import { applyXform, bbox, type Region, type Xform } from '../src/geom';
import { placedShapes, type MaterialGroup } from '../src/layout';
import {
  blocks, checkGroups, noteOff, checkPart, clearSpot, deriveGroups, findPlacement, itemsOf, placePart, placedBox, restoreGroups, roomFor,
  saveGroups, settle, slide, snapped, turned, withoutParts,
} from '../src/manualLayout';
import { nest, type NestItem, type NestSettings, type Placement } from '../src/nest';
import type { Part } from '../src/parts';

let failed = 0;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? '  ok  ' : '  FAIL'}  ${msg}`); if (!ok) failed++; };
const near = (a: number, b: number, tol = 1e-6) => Math.abs(a - b) < tol;

const rect = (x0: number, y0: number, x1: number, y1: number) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];
const item = (id: number, regions: Region[], copy = 0): NestItem => {
  const b = bbox(regions[0].outer);
  return { key: `${id}#${copy}`, partId: id, regions, hull: regions[0].outer, w: b.maxX, h: b.maxY, area: b.maxX * b.maxY };
};
// A 300 x 200 plate, a 100 x 60 block, and a 400 x 400 frame with a 300 x 300 opening (holes run clockwise).
const plate = item(0, [{ outer: rect(0, 0, 300, 200), holes: [] }]);
const block = item(1, [{ outer: rect(0, 0, 100, 60), holes: [] }]);
const frame = item(2, [{ outer: rect(0, 0, 400, 400), holes: [rect(50, 50, 350, 350).reverse()] }]);
const all = [plate, block, frame];
const s: NestSettings = {
  sheetW: 1200, sheetH: 800, edgeMargin: 10, kerf: 6, errorGap: 2, shareCuts: false,
  mode: 'optimal', shape: 'true', rotation: 'free90', effort: 'quick',
};
const at = (tx: number, ty: number, rot = 0): Xform => ({ rot, tx, ty });
const group = (sheets: [NestItem, Xform][][]): MaterialGroup => ({
  thickness: 18, items: all,
  result: { unplaced: [], ms: 0, sheets: sheets.map((ps) => ({ placements: ps.map(([it, xform]) => ({ key: it.key, partId: it.partId, xform })), cuts: [], steps: [], usedArea: 0 })) },
});
const start = deriveGroups([group([[[plate, at(10, 10)], [block, at(400, 10)]], [[frame, at(10, 10)]]])], s);
const kinds = (gs: MaterialGroup[], set = s) => checkGroups(gs, set).map((p) => p.kind).join(',');

console.log('Checks');
check(kinds(start) === '', 'a clear layout has no problems');
const blockAt = (x: Xform, set = s) => kinds(placePart(start, block.key, 0, x, set), set);
check(blockAt(at(318, 10)) === '', 'exactly the gap (8 mm) apart is allowed');
check(blockAt(at(317.5, 10)) === '', 'closer than the full gap is fine by hand');
check(blockAt(at(316, 10)) === '', 'exactly one bit apart is fine: the cuts lie on each other');
check(blockAt(at(315.5, 10)) === 'gap', 'closer than the bit is wide is a gap problem');
check(blockAt(at(315.5, 10), { ...s, shareCuts: true }) === 'gap', 'also with shared cuts');
check(blockAt(at(310, 100)) === 'gap', 'exactly touching is a gap problem, not an overlap');
check(blockAt(at(290, 10)) === 'overlap', 'overlapping parts are flagged');
check(blockAt(at(100, 50)) === 'overlap', 'a part wholly inside another is an overlap');
check(blockAt(at(400, 5)) === 'edge', 'past the edge margin is flagged');
check(blockAt(at(1150, 10)) === 'off', 'off the sheet is flagged');
check(blockAt(at(1090, 730)) === '', 'the far corner, exactly on the margin, is allowed');
check(blockAt(at(316, 10), { ...s, shareCuts: true }) === '', 'with shared cuts the gap is one bit');
check(blockAt(at(500, 10, Math.PI / 2), { ...s, rotation: 'grain' }) === 'grain', 'a part turned across the grain is flagged');
const inFrame = placePart(start, block.key, 1, at(100, 100), s);
check(kinds(inFrame) === '', "a part inside another's opening is allowed");
check(kinds(inFrame, { ...s, shape: 'hull' }) === 'overlap', 'but not when packing by hull');
check(kinds(placePart(start, block.key, 1, at(62, 100), s)) === 'gap', "too close to the opening's edge is flagged");

console.log('Moving');
const before = JSON.stringify(start);
const moved = placePart(start, block.key, 0, at(500, 300), s);
check(JSON.stringify(start) === before, 'an edit leaves the layout it started from alone');
check(moved[0].result!.sheets[1] === start[0].result!.sheets[1], 'a sheet nothing moved on is kept as it is');
check(JSON.stringify(moved[0].result!.sheets[0].network) !== JSON.stringify(start[0].result!.sheets[0].network), 'the cut paths are worked out again');
const two = inFrame[0].result!.sheets;
check(two[0].usedArea === plate.area && two[1].usedArea === frame.area + block.area, 'used area follows a part to another sheet');
const third = placePart(start, block.key, 2, at(10, 10), s);
check(third[0].result!.sheets.length === 3 && findPlacement(third, block.key)!.si === 2, 'one past the last sheet adds a sheet');
check(placePart(third, block.key, 0, at(400, 10), s)[0].result!.sheets.length === 2, 'an emptied sheet is dropped');
check(placePart(start, block.key, 7, at(0, 0), s) === start, 'a sheet that does not exist is refused');

console.log('Turning');
const mid = (it: NestItem, x: Xform) => { const b = placedBox(it, x, s); return [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, b.maxX - b.minX, b.maxY - b.minY]; };
const t1 = turned(plate, at(10, 10), s, 1);
const [cx, cy, w, h] = mid(plate, t1);
check(near(cx, 160) && near(cy, 110) && near(w, 200) && near(h, 300), 'a quarter turn keeps the middle and swaps the sides');
const corner = applyXform([{ x: 300, y: 0 }], t1)[0];
check(near(corner.x, 260) && near(corner.y, 260), 'dir 1 turns counterclockwise');
let x = at(10, 10);
for (let i = 0; i < 4; i++) x = turned(plate, x, s, 1);
check(x.rot === 0 && near(x.tx, 10) && near(x.ty, 10), 'four quarter turns come back exactly');
x = turned(plate, turned(plate, at(10, 10), s, 1), s, -1);
check(x.rot === 0 && near(x.tx, 10) && near(x.ty, 10), 'turning back undoes a turn');
check(near(turned(plate, at(0, 0), { ...s, rotation: 'grain' }, 1).rot, Math.PI), 'keeping the grain turns by half turns');
check(near(turned(plate, at(0, 0), { ...s, rotation: 'deg15' }, 1).rot, Math.PI / 12), '15 degree steps when the setting allows them');

console.log('Snapping and clear spots');
const items = itemsOf(start[0]), on0 = start[0].result!.sheets[0].placements;
const sn = snapped(block, at(321, 13), on0, items, s, 5);
check(near(sn.tx, 318) && near(sn.ty, 10), 'snaps to exactly one gap from a neighbour and to the margin');
const sb = snapped(block, at(315, 13), on0, items, s, 5);
check(near(sb.tx, 316), 'and to exactly one bit');
check(checkPart({ key: block.key, partId: 1, xform: sn }, on0, items, s).length === 0, 'a snapped part is clear');
const far = snapped(block, at(700, 400), on0, items, s, 5);
check(far.tx === 700 && far.ty === 400, 'nothing in reach leaves it alone');
const spot = clearSpot(block, at(20, 20), on0, items, s)!;
check(checkPart({ key: block.key, partId: 1, xform: spot }, on0, items, s).length === 0, 'finds a clear spot when the wanted one is taken');
check(clearSpot(frame, at(10, 10), on0, items, { ...s, sheetW: 420, sheetH: 420 }) === null, 'says so when there is none');

console.log('Keeping parts apart');
{
  // Plate at 10..310 x 10..210. Dropping the block on it lands one bit (6 mm) off its nearest side.
  const go = (it: NestItem, x: Xform, others = on0, set = s) => settle(it, x, roomFor(it, x.rot, others, items, set), others, items, set);
  const right = go(block, at(290, 100))!;
  check(near(right.tx, 316) && near(right.ty, 100), 'pushed against a part, it stops exactly one bit away');
  const top = go(block, at(100, 190))!;
  check(near(top.tx, 100) && near(top.ty, 216), 'and slides along the nearest side');
  const wall = go(block, at(700, -500))!;
  check(near(wall.tx, 700) && near(wall.ty, 10), 'dragged off the sheet, it stops at the edge margin');
  const onFrame = start[0].result!.sheets[1].placements;
  const hole = go(block, at(40, 200), onFrame)!;
  check(near(hole.tx, 66) && near(hole.ty, 200), "it can sit inside another part's opening, one bit from the side");
  check(go(frame, at(0, 0), on0, { ...s, sheetW: 430, sheetH: 430 }) === null, 'no room at all says so');
  // A slot exactly as wide as the part plus a bit either side must stay usable.
  const slot = [{ key: plate.key, partId: 0, xform: at(10, 10) }, { key: frame.key, partId: 2, xform: at(422, 10) }];
  const inSlot = go(block, at(330, 60), slot)!;
  check(near(inSlot.tx, 316) && near(inSlot.ty, 60), 'an exact-fit slot can be dropped into');
  const nudged = slide(block, at(320, 100), -10, 0, on0, items, s);
  check(near(nudged.tx, 316) && nudged.ty === 100, 'a nudge stops one bit away');
  check(slide(block, at(316, 100), -1, 0, on0, items, s).tx === 316, 'and goes no further');
  check(slide(block, at(400, 100), -10, 0, on0, items, s).tx === 390, 'a clear nudge goes the whole way');

  // Random drops among awkward shapes: always allowed, and about as near as a brute-force search finds.
  const disc = item(3, [{ outer: Array.from({ length: 120 }, (_, i) => ({ x: 90 + 90 * Math.cos((i * Math.PI) / 60), y: 90 + 90 * Math.sin((i * Math.PI) / 60) })), holes: [] }]);
  const ell = item(4, [{ outer: [{ x: 0, y: 0 }, { x: 250, y: 0 }, { x: 250, y: 70 }, { x: 80, y: 70 }, { x: 80, y: 220 }, { x: 0, y: 220 }], holes: [] }]);
  const mix = new Map([plate, block, frame, disc, ell].map((i) => [i.key, i]));
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const beside: Placement[] = [[frame, at(30, 40)], [disc, at(480, 80)], [plate, at(720, 60, Math.PI / 12)]].map(([i, x]) => ({ key: (i as NestItem).key, partId: (i as NestItem).partId, xform: x as Xform }));
  let bad = 0, longer = 0, most = 0;
  for (const it of [block, ell]) for (const rot of [0, Math.PI / 4]) {
    const t0 = performance.now(), room = roomFor(it, rot, beside, mix, s);
    most = Math.max(most, performance.now() - t0);
    const clear = (x: Xform) => !checkPart({ key: it.key, partId: it.partId, xform: x }, beside, mix, s).some(blocks);
    for (let n = 0; n < 25; n++) {
      const want = at(rnd() * 1100, rnd() * 700, rot), got = settle(it, want, room, beside, mix, s);
      if (!got || !clear(got)) { bad++; continue; }
      const d = Math.hypot(got.tx - want.tx, got.ty - want.ty);
      // Is there anything allowed clearly nearer?
      for (let k = 0; k < 24 && d > 2; k++) if (clear(at(want.tx + (d - 1.5) * Math.cos((k * Math.PI) / 12), want.ty + (d - 1.5) * Math.sin((k * Math.PI) / 12), rot))) { longer++; break; }
    }
  }
  check(!bad, `100 random drops all end up clear${bad ? ` (${bad} didn't)` : ''}`);
  check(!longer, `and none has a clearly nearer place${longer ? ` (${longer} did)` : ''}`);
  console.log(`        slowest room worked out in ${most.toFixed(0)} ms`);
}

console.log('Disabled parts');
const off = new Set([block.key]), snapshot = JSON.stringify(start), cutOnly = withoutParts(start, off, s);
check(!findPlacement(cutOnly, block.key) && !!findPlacement(cutOnly, plate.key) && cutOnly[0].items.length === 2, 'a disabled part is not cut or counted; the rest are');
check(cutOnly[0].result!.sheets[0].usedArea === plate.area, 'its area is not counted as used');
check(cutOnly[0].result!.sheets[0].network!.length < start[0].result!.sheets[0].network!.length, 'its cuts are gone from the cut paths');
check(JSON.stringify(start) === snapshot && withoutParts(start, new Set(), s) === start, 'the layout itself is left alone');
const none = withoutParts(start, new Set([frame.key]), s)[0].result!.sheets;
check(none.length === 2 && none[1].placements.length === 0, 'sheets keep their numbers when one is emptied');
const onTop = placePart(start, plate.key, 0, at(380, 5 + 5), s);
check(kinds(onTop) === 'overlap' && checkGroups(onTop, s, off).length === 0, "parts needn't keep clear of a disabled one");

{
  const packed: MaterialGroup = { thickness: 18, items: all, result: nest([plate, frame], s) };
  const noted = noteOff(packed, off, s);
  check(!!findPlacement([noted], block.key) && !findPlacement(withoutParts([noted], off, s), block.key), 'a part left out of the packing is noted, and never cut');
  check(JSON.stringify(withoutParts([noted], off, s)[0].result!.sheets.map((q) => q.placements)) === JSON.stringify(packed.result!.sheets.map((q) => q.placements)), 'the packed parts stay where the packer put them');
  const empty = noteOff({ thickness: 18, items: [block], result: nest([], s) }, off, s);
  check(empty.result!.sheets.length === 1 && !withoutParts([empty], off, s)[0].result!.sheets[0].placements.length, 'with every part disabled there is still a sheet to list them by');
}

console.log('Saving');
const saved = JSON.parse(JSON.stringify(saveGroups(moved)));
const back = restoreGroups(saved, [{ thickness: 18, items: all }], s);
check(!!back && JSON.stringify(saveGroups(back)) === JSON.stringify(saveGroups(moved)), 'placements survive a save');
check(restoreGroups(saved, [{ thickness: 18, items: [plate, block] }], s) === null, 'refused when the parts differ');
const doubled = JSON.parse(JSON.stringify(saved));
doubled[0].sheets[0][1].key = plate.key;
check(restoreGroups(doubled, [{ thickness: 18, items: all }], s) === null, 'refused when a part is there twice');
saved[0].sheets[0][0].xform.tx = null;
check(restoreGroups(saved, [{ thickness: 18, items: all }], s) === null, 'refused when a position is missing');

console.log('Packed layouts');
const many = [plate, frame, ...Array.from({ length: 12 }, (_, i) => item(1, block.regions, i))];
const round = item(3, [{ outer: Array.from({ length: 90 }, (_, i) => ({ x: 80 + 80 * Math.cos((i * Math.PI) / 45), y: 80 + 80 * Math.sin((i * Math.PI) / 45) })), holes: [] }]);
for (const set of [s, { ...s, shareCuts: true }, { ...s, rotation: 'deg45' as const, centerLayout: true }, { ...s, shape: 'hull' as const }, { ...s, mode: 'easy' as const }]) {
  const g: MaterialGroup = { thickness: 18, items: [...many, round], result: nest([...many, round], set) };
  const found = checkGroups([g], set).filter(blocks).map((p) => p.kind).join(',');
  check(!found, `the packer's own layout passes (${set.mode}, ${set.shape}, ${set.rotation}, share ${set.shareCuts})${found && `: ${found}`}`);
}

console.log('G-code');
const part = (it: NestItem, name: string) => ({ id: it.partId, name, w: it.w, h: it.h, thickness: 18, regions: it.regions, hull: it.hull, area: it.area, pockets: [], isPanel: true }) as unknown as Part;
const parts = [part(plate, 'Plate'), part(block, 'Block'), part(frame, 'Frame')];
/** The box the tool's centre covers while cutting, in sheet coordinates (corner origin). */
const cutBox = (x: Xform) => {
  const cfg = { ...CAM_DEFAULTS, machine: 'grbl' as const, origin: 'corner' as const };
  const job = planSheet({ w: s.sheetW, h: s.sheetH, thickness: 18, kerf: s.kerf, edgeMargin: s.edgeMargin, title: '', shapes: placedShapes(parts, [{ key: block.key, partId: 1, xform: x }], 'true') }, cfg);
  return bbox(job.files.flatMap((f) => f.moves).filter((m) => m.z !== undefined && m.z < 0).map((m) => ({ x: m.x!, y: m.y! })));
};
const p0 = at(200, 100), p1 = at(537.25, 412.5);
const c0 = cutBox(p0), c1 = cutBox(p1);
check(near(c1.minX - c0.minX, 337.25, 0.02) && near(c1.minY - c0.minY, 312.5, 0.02), 'moving a part moves its toolpath by the same amount');
const b1 = placedBox(block, p1, s);
check(near((c1.minX + c1.maxX) / 2, (b1.minX + b1.maxX) / 2, 0.05) && near((c1.minY + c1.maxY) / 2, (b1.minY + b1.maxY) / 2, 0.05), 'the toolpath is centred on the part');
const c2 = cutBox(turned(block, p1, s, 1));
check(near(c2.maxX - c2.minX, c1.maxY - c1.minY, 0.05) && near(c2.maxY - c2.minY, c1.maxX - c1.minX, 0.05), 'turning a part turns its toolpath');

if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('all passed');
