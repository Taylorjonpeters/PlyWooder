import { currentTable, largestSheet, pinTool, planPinTable, tablePoints, tableReach, type CamSettings, type ZeroPoint } from './cam';
import { PEG_MAX, alignSquareHeight, alignSquareStl, pegHoles } from './alignSquare';
import { MACHINES, writeGcode } from './gcode';

/**
 * Zero points: places on a GORDIX table where the corner square stands on two dowels, so stock can be
 * pushed into it instead of being centred by eye. The machine's X0 Y0 stays at the table's centre;
 * the cuts are shifted so the sheet's lower-left corner is at the chosen point.
 */

/** Wood left between two peg holes in the table, mm. */
const HOLE_GAP = 4;
/** The least sheet a point is any use for, mm. */
const LEAST_SHEET = 50;

const num = (v: number) => String(Math.round(v * 100) / 100);

/** The settings as they would be with another table picked, to look at that table without changing the job. */
export const onTable = (cfg: CamSettings, tableId: number): CamSettings => ({ ...cfg, tableId });

/** A table's own saved points in `cfg`. The first call saves the suggested ones, so they stop following the table's size. */
export const ownPoints = (cfg: CamSettings, tableId: number): ZeroPoint[] => (cfg.zeroPoints[tableId] ??= tablePoints(onTable(cfg, tableId)));

/** Changes one point of one table. A drilled point keeps its X and Y, because its holes are in the table. */
export function editPoint(cfg: CamSettings, tableId: number, id: number, change: Partial<Omit<ZeroPoint, 'id'>>) {
  const p = ownPoints(cfg, tableId).find((q) => q.id === id);
  if (!p) return;
  const { x, y, ...flags } = change;
  if (!p.drilled) {
    if (Number.isFinite(x)) p.x = x!;
    if (Number.isFinite(y)) p.y = y!;
  }
  Object.assign(p, flags);
}

/** What stops a point from being drilled, in words, or ''. */
export function pointProblem(cfg: CamSettings, p: ZeroPoint, points: ZeroPoint[]): string {
  const r = tableReach(currentTable(cfg)), { width } = pinTool(cfg);
  const mine = pegHoles([p]);
  if (mine.some((h) => Math.abs(h.x) > r.x - width / 2 || Math.abs(h.y) > r.y - width / 2)) return 'Peg holes are out of reach';
  const most = largestSheet(cfg, p);
  if (Math.min(most.w, most.h) < LEAST_SHEET) return 'No room left for a sheet';
  const near = points.find((q) => q.id !== p.id && (q.drill || q.drilled)
    && pegHoles([q]).some((a) => mine.some((b) => Math.hypot(a.x - b.x, a.y - b.y) < width + HOLE_GAP)));
  return near ? `Peg holes run into those of point ${near.id}` : '';
}

/** What stops any hole from being drilled with these settings, or ''. */
export function pegProblem(cfg: CamSettings): string {
  const { tool, width } = pinTool(cfg);
  if (width > PEG_MAX) return `The square takes dowels up to ${Math.floor(PEG_MAX - cfg.pinClearance)} mm.`;
  if (tool.kind === 'vbit') return `The ${tool.name} is a V bit. Pick a straight bit for holes on the G-code step.`;
  return tool.diameter > width + 0.01 ? `The ${tool.name} is wider than the ${num(width)} mm peg holes. Pick a narrower bit for holes on the G-code step.` : '';
}

/** The points the next drilling file covers. */
export const pointsToDrill = (points: ZeroPoint[]) => points.filter((p) => p.drill && !p.drilled);

/** Drills the peg holes of these points in the bare table. */
export function drillFile(cfg: CamSettings, points: ZeroPoint[]) {
  const file = planPinTable(pegHoles(points), cfg);
  const table = currentTable(cfg);
  return {
    name: `zero_drill_t${table.id}_${num(file.tool!.diameter)}mm.gcode`,
    text: writeGcode(file, {
      cfg: { ...cfg, airCut: 0 }, sheetW: 0, sheetH: 0, title: `table ${table.id} zero points`, index: 1, count: 1, stock: 0, cutDepth: cfg.pinDepth,
      bare: [
        `; ZERO POINTS: peg holes for the corner square at ${points.map((p) => `${p.id} (X${num(p.x)} Y${num(p.y)})`).join(', ')}.`,
        '; Run this once, on the bare table, with no stock or square on it. Leave X0 Y0 at the centre of the table.',
      ],
    }),
  };
}

/**
 * Moves the bit over one of a point's peg holes and stops, to see that the machine still finds the same
 * place after it was switched off. It uses the hole far along X, where a turned position shows most.
 */
export function checkFile(cfg: CamSettings, p: ZeroPoint) {
  const [h] = pegHoles([p]);
  const m = MACHINES.gordix, c = (v: number) => v.toFixed(3), table = currentTable(cfg);
  return {
    name: `zero_check_p${p.id}_t${table.id}.gcode`,
    text: [
      `; PlyWooder: check zero point ${p.id} on table ${table.id}`,
      '; Moves the bit over the lower-right peg hole of the corner square, at safe height, and stops. Nothing is cut.',
      '; Take the square off, leave X0 Y0 at the centre of the table, and zero Z with the bit just touching the table.',
      "; If the bit isn't over the middle of the hole, don't cut from this zero point.",
      'G21', 'G90', `G0 X0 Y0 F${m.rapidF}`, `G0 Z${c(Math.max(0.5, cfg.safeZ))}`, `G0 X${c(h.x)} Y${c(h.y)} F${m.rapidF}`, '',
    ].join('\n'),
  };
}

/** The square to print, low enough for stock `stock` mm thick, and the longest dowels that stay inside it. */
export function pointSquare(cfg: CamSettings, stock: number) {
  const height = alignSquareHeight(stock), peg = pinTool(cfg).width;
  return {
    height, dowel: Math.floor(height + cfg.pinDepth),
    name: `zero-point-square_${num(cfg.pinDiameter)}mm-pegs_${num(height)}mm.stl`, text: () => alignSquareStl(height, peg),
  };
}
