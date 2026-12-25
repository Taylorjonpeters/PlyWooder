import { leavesSupport, stockSupport, type CamSettings, type CamSheet, type Move, type OpKind } from './cam';
import { estimateSeconds, originPoint, writeBoundsGcode, writeGcode, writePenBoundsGcode } from './gcode';
import { zeroCorner, type SideJob } from './twoSided';

/**
 * One sheet of the current layout, as the workspace sees it.
 * `label` is the full name (used in file headers); `name` and `group` are what the picker shows:
 * "Sheet 2" under the heading "18 mm stock". `folder` names the sheet's own folder in a bigger export,
 * `fileSheet` (`s1`) says which sheet a file is for, and `fileTail` ends its name.
 */
export type CamSheetRef = { label: string; name: string; group: string; sheet: CamSheet; folder: string; fileSheet: string; fileTail: string };

/** A G-code file that can be exported. The text is only written when it is asked for. */
export type ExportItem = {
  /** Unique within the sheet: `cut-a-0`, `table`, `bounds-b`, `pen`, `air-a-0`. */
  id: string;
  kind: 'cut' | 'table' | 'bounds' | 'pen' | 'air';
  side: 'a' | 'b';
  /** What has to be in the machine: the bit's name and size, or `laser`. Absent for pen and bounds files. */
  bit?: string;
  /** The speed the bit's feeds are meant for, rpm, when it has one. */
  rpm?: number;
  title: string;
  note: string;
  ops: OpKind[];
  /** Estimated run time, for files that run the job. */
  seconds?: number;
  fileName: string;
  /** `moveLines`, when given, is filled with the line each of a router file's moves is written on. */
  text: (moveLines?: number[]) => string;
  /** What the machine has to be carried over: its moves, the stock's edge, or null when it stands on the table. */
  support: Move[] | 'edge' | null;
};

export type ExportGroupId = 'cut' | 'a' | 'b' | 'place' | 'air';
export type ExportGroup = { id: ExportGroupId; title: string; hint: string; items: ExportItem[] };

export const OP_NAME: Record<OpKind, string> = { label: 'Labels', pin: 'Pin holes', pocket: 'Pockets', hole: 'Holes', outline: 'Outlines' };

/** Plain-words duration for the summary and file cards: "1 h 42 min", "6 min", "40 s". */
export const fmtRun = (s: number) => {
  const mins = Math.round(s / 60);
  if (mins < 1) return `${Math.max(1, Math.round(s))} s`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
};
const num = (v: number) => String(Math.round(v * 1000) / 1000);

/** The key of a side in item ids: one-sided jobs count as side A. */
export const sideKey = (s: SideJob) => (s.info?.side === 'b' ? 'b' : 'a');
/** The side's letter in a file name, as in `boundsA`; empty for a one-sided job. */
const sideLetter = (s: SideJob) => (s.info ? sideKey(s).toUpperCase() : '');
/**
 * A file's name: its place in the run, what it is, the sheet, the bit, then the stock and project, as
 * in `20_sideA_s1_6mm_18mm_box.gcode`. The GORDIX's menu shows only the first 15 characters, so
 * whatever tells two files apart has to fit in those.
 */
const fileName = (ref: CamSheetRef, what: string, order: string | undefined, bit?: number) =>
  `${[order, what, ref.fileSheet, ...(bit ? [`${num(bit)}mm`] : []), ref.fileTail].join('_')}.gcode`;
const sideName = (s: SideJob) => (s.info ? `side ${sideKey(s).toUpperCase()}` : '');

/** `ref` as one of its sides sees it. One-sided jobs keep their names. */
export function sideRef(ref: CamSheetRef, s: SideJob): CamSheetRef {
  if (!s.info) return ref;
  const S = sideKey(s).toUpperCase();
  return { ...ref, sheet: s.sheet, label: `${ref.label} · side ${S}` };
}

/**
 * Where each file comes in the run, by item id, so file names sort in the order they are run. The
 * table and cutting files are numbered 10, 20, 30. The optional files that go before one of them
 * take the numbers in between: 11 and 12 run after 10 and before 20, and 01 before 10. Digits only,
 * because the GORDIX menu listed a `01a_` ahead of `01_`. The numbers don't depend on what is being
 * exported, so a file keeps its name from one export to the next.
 */
function runOrder(sides: SideJob[]): Map<string, string> {
  const order = new Map<string, string>();
  let n = 0;
  // Past nine cutting files every number takes a third digit, or 100 would sort ahead of 20.
  const width = sides.reduce((t, s) => t + s.job.files.length + (s.table ? 1 : 0), 0) > 9 ? 3 : 2;
  const number = (after = 0) => String(n * 10 + after).padStart(width, '0');
  for (const s of sides) {
    const k = sideKey(s);
    if (s.table) { n++; order.set('table', number()); }
    const optional = [...(k === 'a' ? ['pen-a'] : []), `bounds-${k}`,
      ...s.job.files.flatMap((f, i) => (f.kind === 'router' ? [`air-${k}-${i}`] : [])), ...(k === 'b' ? ['pen-b'] : [])];
    optional.forEach((id, i) => order.set(id, number(i + 1)));
    s.job.files.forEach((_, i) => { n++; order.set(`cut-${k}-${i}`, number()); });
  }
  return order;
}

/** What every writer needs to know about one side; the job's own files are never raised. */
const context = (ref: CamSheetRef, s: SideJob, saved: CamSettings, airCut = 0) => ({
  cfg: { ...saved, airCut }, sheetW: ref.sheet.w, sheetH: ref.sheet.h, title: ref.label,
  stock: s.job.stock, cutDepth: s.job.cutDepth, side: s.info,
});

/** One side's router and laser files, or its router files raised for a dry run: the laser would still mark. */
function jobItems(sheetRef: CamSheetRef, sides: SideJob[], s: SideJob, cfg: CamSettings, air: boolean): ExportItem[] {
  const ref = sideRef(sheetRef, s);
  const count = s.job.files.length;
  const order = runOrder(sides);
  const start = originPoint(cfg, ref.sheet.w, ref.sheet.h, zeroCorner(s.info));
  return s.job.files.flatMap((f, i) => {
    if (air && f.kind !== 'router') return [];
    const what = air ? 'air' : f.kind === 'laser' ? 'labels' : s.info ? 'side' : 'cut';
    const title = f.kind === 'laser' ? 'Laser module' : `${f.tool!.name} · ${num(f.tool!.diameter)} mm`;
    const kind = air ? 'air' : 'cut';
    const id = `${kind}-${sideKey(s)}-${i}`;
    return [{
      id, kind, side: sideKey(s), bit: f.kind === 'laser' ? 'laser' : title, rpm: f.tool?.rpm || undefined,
      title: air && s.info ? `Side ${sideKey(s).toUpperCase()}: ${title}` : title,
      note: '', ops: f.ops, seconds: estimateSeconds(f.moves, cfg.machine, start),
      fileName: fileName(sheetRef, what + sideLetter(s), order.get(id), f.kind === 'laser' ? undefined : f.tool!.diameter),
      text: (moveLines) => writeGcode(f, { ...context(ref, s, cfg, air ? Math.max(1, cfg.airLift) : 0), index: i + 1, count, moveLines }),
      support: f.moves,
    }];
  });
}

/** The file that drills the table for the pins, when this side has one. */
function tableItem(sheetRef: CamSheetRef, sides: SideJob[], s: SideJob, cfg: CamSettings): ExportItem[] {
  if (!s.table) return [];
  const { file, info } = s.table;
  return [{
    id: 'table', kind: 'table', side: 'a', bit: `${file.tool!.name} · ${num(file.tool!.diameter)} mm`, rpm: file.tool!.rpm || undefined,
    title: 'Table: pin holes', note: 'Run first, on the bare table', ops: file.ops,
    fileName: fileName(sheetRef, 'table', runOrder(sides).get('table'), file.tool!.diameter),
    text: (moveLines) => writeGcode(file, {
      ...context(sheetRef, s, cfg), title: `${sheetRef.label} · table`, cutDepth: cfg.pinDepth, side: info, index: 1, count: 1, moveLines,
    }),
    support: null, // the machine stands on the table here, so there's no stock to run off
  }];
}

/** Moves the bit to the stock's corner and stops. Null when the sheet has nothing to cut. */
export function boundsItem(sheetRef: CamSheetRef, sides: SideJob[], s: SideJob, cfg: CamSettings): ExportItem | null {
  const ref = sideRef(sheetRef, s);
  const text = writeBoundsGcode(sides.flatMap((x) => x.job.files), context(ref, s, cfg));
  return text === null ? null : {
    id: `bounds-${sideKey(s)}`, kind: 'bounds', side: sideKey(s), title: s.info ? `Bounds, ${sideName(s)}` : 'Bounds', ops: [],
    note: `Moves the bit to the stock's ${s.info ? 'datum' : 'lower-left'} corner and stops`,
    fileName: fileName(sheetRef, `bounds${sideLetter(s)}`, runOrder(sides).get(`bounds-${sideKey(s)}`)), text: () => text,
    support: 'edge', // the corner is always past what the stock alone supports
  };
}

/** Draws the stock's edge with a pen. Null when there is nothing to cut, or no edge is in reach. */
export function penItem(sheetRef: CamSheetRef, sides: SideJob[], s: SideJob, cfg: CamSettings): ExportItem | null {
  const ref = sideRef(sheetRef, s);
  const text = writePenBoundsGcode(sides.flatMap((x) => x.job.files), context(ref, s, cfg));
  return text === null ? null : {
    id: 'pen', kind: 'pen', side: sideKey(s), title: 'Stock edge with pen', ops: [],
    note: s.info ? 'Draw once under the stock, before side A' : 'Draw under the stock, to place it against',
    fileName: fileName(sheetRef, `pen${sideLetter(s)}`, runOrder(sides).get(`pen-${sideKey(s)}`)), text: () => text,
    support: null, // the pen marks where the stock goes, so the machine stands on the table
  };
}

/** Every file a planned sheet can export with the settings it has, grouped, each group in run order. */
export function exportGroups(ref: CamSheetRef, sides: SideJob[], cfg: CamSettings): ExportGroup[] {
  if (!sides.some((s) => s.job.files.length)) return [];
  const some = (item: ExportItem | null) => (item ? [item] : []);
  const cutting = sides.map((s): ExportGroup => ({
    id: s.info ? sideKey(s) : 'cut',
    title: s.info ? `Side ${sideKey(s).toUpperCase()}` : 'Cutting files',
    hint: s.job.files.length ? '' : 'Nothing to cut on this side.',
    items: [...tableItem(ref, sides, s, cfg), ...jobItems(ref, sides, s, cfg, false)],
  }));
  return [
    ...cutting,
    {
      id: 'place', title: 'Stock placement', hint: 'Line the stock up. Nothing is cut.',
      items: [
        ...some(penItem(ref, sides, sides[0], cfg)),
        ...sides.filter((s) => s.job.files.length).flatMap((s) => some(boundsItem(ref, sides, s, cfg))),
      ],
    },
    {
      id: 'air', title: 'Air cut', hint: 'The cutting files, run above the material as a rehearsal.',
      items: sides.flatMap((s) => jobItems(ref, sides, s, cfg, true)),
    },
  ].filter((g) => g.items.length || g.id === 'a' || g.id === 'b') as ExportGroup[];
}

/** How far in from the stock's edges parts must stay, when a file runs off what the stock alone supports; otherwise null. */
export function supportShortfall(sheet: CamSheet, items: ExportItem[], cfg: CamSettings): number | null {
  const s = stockSupport(sheet, cfg);
  const crosses = s && items.some(({ support }) => support === 'edge' || (support && leavesSupport(support, sheet, s)));
  return s && crosses ? s.edge : null;
}
