import '@fontsource-variable/space-grotesk';
import '@fontsource-variable/schibsted-grotesk';
import occtimportjs from 'occt-import-js';
import occtWasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url';
import { partsFromStep, type Part, type Occt } from './parts';
import { partsFromDxf, type DxfUnits } from './dxfImport';
import { groupItems, placedShapes, type MaterialGroup, type PartChoice, type PlacedShape } from './layout';
import { gapOf, type NestResult, type NestSettings } from './nest';
import { throughCuts, type ThroughCut, type ThroughPlan } from './through';
import type { NestRequest, SuggestJob } from './nest.worker';
import type { SuggestResult } from './suggest';
import { toDxf, toSvg, type DxfSheet } from './dxf';
import { activePoint, largestSheet, tablePoints, CAM_DEFAULTS, DEFAULT_LIBRARY, DEFAULT_TOOLS, MACHINE_LABELS, STUDIO_TABLES, currentTable, parseTableCfg, gordixFit, stockKey, stockSupport, type CamSettings } from './cam';
import { CamWorkspace, type CamSheetRef } from './camView';
import { FLIP_NAME, datumOf, pinLength, planSides } from './twoSided';
import { originPoint } from './gcode';
import { openZeroPoints } from './zeroPointsView';
import { initTips } from './tip';
import { setPlayState } from './icons';
import { exportGroups } from './gcodeExport';
import { ExportView, type ExportOptions, type ExportSheet, type LayoutFile } from './exportView';
import { SimTimeline, riskMarks, type TimelineFile } from './simTimeline';
import { View3D, type Sheet3D, type SheetPlacement } from './view3d';
import { fmtLen, toUnits, fromUnits, type Units } from './units';
import { axesSvg } from './axesSvg';
import { saveFiles } from './save';
import { showWhatsNew, versionLabel, whatsNewOnUpdate } from './whatsNew';
import { gordixBadge } from './gordixBadge';
import { ManualView } from './manualView';
import { noteOff, withoutParts } from './manualLayout';
import { openPartMenu } from './partMenu';
import { PartTray, trayHtml } from './partTray';
import { bbox, offsetRegions, subtract, type Poly, type Pt } from './geom';
import type { CutNetwork } from './cutpaths';
import { PROJECT_EXT, autosaveSource, autosaveView, clearAutosave, decodeProject, encodeProject, readAutosave, type Project, type ProjectSource } from './project';

type Settings = NestSettings & {
  units: Units;
  /** DXF export units: DXF files here are mm or inches; cm display exports as mm. */
  dxfUnits: 'mm' | 'in';
  /** DXF units follow the display units until the user picks them. */
  dxfUnitsExplicit: boolean;
  preset: string; showCuts: boolean; showThrough: boolean;
  /** Export: whether the layout's DXF and SVG are listed. A saw works from the DXF, so each way of cutting keeps its own. */
  exportDxf: Record<Workflow, boolean>; exportSvg: boolean;
  /** Simulate: turn the machine and the timeline red where it may tip. */
  showRisk: boolean;
  /** Simulate: stop playing on coming to each of those stretches. Only while they are shown. */
  pauseOnRisk: boolean;
  /** Layout sheets: 'fit' sizes each drawing to the visible pane, 'width' fills the pane's width. */
  sheetZoom: 'fit' | 'width';
  /** DXF import: drawings are flat, so the stock thickness comes from here. */
  importThickness: number; importUnits: DxfUnits;
  /** How the sheets will be cut; null until chosen, which shows the chooser (Saw applies until then). */
  workflow: Workflow | null;
  /**
   * The CNC sheet size (mm). "Use table work area" fills it from the GORDIX table. In CNC mode the
   * sheet and the gap between parts come from here and from the outline bit, not the saw settings.
   * `sheet` is only read from older saved settings, where 'table' meant "use the work area".
   */
  cnc: { sheet?: 'table' | 'custom'; sheetW: number; sheetH: number; stock: string;
    /** Extra stock Suggest size leaves around the parts on every side, mm; unset means the default. */
    suggestMargin?: number };
  /** Machine, tables, bits and G-code settings, shared by the sidebar and the G-code tab (mm, mm/min). */
  cam: CamSettings;
};
type Workflow = 'saw' | 'cnc';
/** Suggest size's margin, mm: generous by default (2" in inches), so the piece is easy to line up. */
const suggestMarginMm = (s: { units: Units; cnc: { suggestMargin?: number } }) =>
  s.cnc.suggestMargin ?? (s.units === 'in' ? 50.8 : 50);

const DEFAULTS: Settings = {
  sheetW: 2438.4, sheetH: 1219.2, preset: '2438.4x1219.2',
  edgeMargin: 12.7, kerf: 6.35, errorGap: 3.2, shareCuts: true, centerLayout: false,
  mode: 'easy', shape: 'true', rotation: 'free90', effort: 'normal',
  units: 'mm', dxfUnits: 'mm', dxfUnitsExplicit: false, showCuts: false, showThrough: true, exportDxf: { saw: true, cnc: false }, exportSvg: false, showRisk: true, pauseOnRisk: false, sheetZoom: 'fit', importThickness: 18, importUnits: 'auto',
  workflow: null,
  cnc: { sheet: 'table', sheetW: 2438.4, sheetH: 1219.2, stock: '2438.4x1219.2' }, // 'table': filled from the work area on load
  cam: CAM_DEFAULTS,
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const STORE = 'plywooder.settings.v1';

/** `leftOut`: parts that were disabled when it was packed, so it has no place for them. */
type Packed = { settings: NestSettings; groups: MaterialGroup[]; leftOut?: Set<string> };
type Tab = 'sheets' | '3d' | 'gcode' | 'simulate' | 'export';

/** Saved CAM settings over the defaults, with fresh copies of the nested lists. */
function camSettings(saved?: Partial<CamSettings>): CamSettings {
  const tools = saved?.tools?.length ? saved.tools : DEFAULT_TOOLS;
  // Air cut used to be a saved toggle that raised every file; it is now its own download.
  const airLift = saved?.airLift ?? (saved?.airCut && saved.airCut > 0 ? saved.airCut : CAM_DEFAULTS.airLift);
  return {
    ...CAM_DEFAULTS, ...saved, airCut: 0, airLift, tools: tools.map((t) => ({ ...t })), stockActual: { ...saved?.stockActual },
    tables: (saved?.tables ?? []).map((t) => ({ ...t })),
    zeroPoints: Object.fromEntries(Object.entries(saved?.zeroPoints ?? {}).map(([id, points]) => [id, points.map((p) => ({ ...p }))])),
    library: saved?.library?.bits
      ? { folders: [...(saved.library.folders ?? [])], bits: saved.library.bits.map((b) => ({ ...b })) }
      : DEFAULT_LIBRARY(),
  };
}

const loadSettings = (): Settings => {
  try { return mergeSettings(JSON.parse(localStorage.getItem(STORE) ?? '{}')); } catch { return mergeSettings({}); }
};

/** Saved settings (from this browser or a project file) over the defaults, upgraded from older shapes. */
function mergeSettings(saved: any): Settings {
  try {
    const merged = { ...DEFAULTS, ...saved, cnc: { ...DEFAULTS.cnc, ...saved.cnc }, cam: camSettings(saved.cam),
      exportDxf: { ...DEFAULTS.exportDxf, ...saved.exportDxf } };
    // Settings saved before DXF units followed the display units: a differing choice was deliberate.
    if (saved.dxfUnitsExplicit === undefined && saved.dxfUnits && saved.dxfUnits !== saved.units) merged.dxfUnitsExplicit = true;
    // The sheet used to be "the table's work area" or a custom size; now it is always the size fields.
    // Only settings saved that way, or a first visit, start from the work area. Reading it from the
    // merged defaults instead would reset every saved size to the work area on each load.
    const savedSheet = saved.cnc ? saved.cnc.sheet : DEFAULTS.cnc.sheet;
    if (savedSheet === 'table' && merged.cam.machine === 'gordix') {
      const f = gordixFit(currentTable(merged.cam));
      merged.cnc.sheetW = f.x * 2;
      merged.cnc.sheetH = f.y * 2;
    }
    delete merged.cnc.sheet;
    // The margin was briefly a named choice; keep its size.
    const named = { generous: 50, some: 25, tight: 0 } as Record<string, number>;
    if (typeof merged.cnc.suggestMargin === 'string') merged.cnc.suggestMargin = named[merged.cnc.suggestMargin];
    return merged;
  } catch { return { ...DEFAULTS, cnc: { ...DEFAULTS.cnc }, cam: camSettings() }; }
}

const state = {
  settings: loadSettings(),
  fileName: '',
  parts: [] as Part[],
  choices: new Map<number, PartChoice>(),
  /** The layout on screen and the packing settings it was made with. */
  shown: null as Packed | null,
  /** Packed layouts by settings, so flipping between modes or back to old settings is instant. */
  cache: new Map<string, Packed>(),
  /** Parts disabled on their sheets, by placement key: they keep their place but aren't cut. */
  off: new Set<string>(),
  /** Back in Auto from Manual, and not packed since: offer to pack again. */
  backToAuto: false,
  busy: false,
  tab: 'sheets' as Tab,
  autoplayPending: false,
  /** Nothing packs for a newly opened file until the user presses Pack on the Layout step. */
  packRequested: false,
};

// ---------------------------------------------------------------------------
// STEP loading
// ---------------------------------------------------------------------------

let occtPromise: Promise<Occt> | null = null;
const getOcct = () => (occtPromise ??= occtimportjs({ locateFile: () => occtWasmUrl }) as Promise<Occt>);

/** The open DXF's text, kept so thickness or units can be changed without reopening it. */
let dxfText: string | null = null;
/** The open file's contents, for autosave and project files. */
let source: ProjectSource | null = null;

// A scrim with the animated logo for work slow enough to notice (same as fuzzyspiral). It appears
// only after a short delay, so quick updates never flash it. "stage" covers the main area and
// leaves clicks through; "screen" covers everything while a file is read.
type Work = { label: string; scope: 'stage' | 'screen'; shown: boolean };
const works = new Set<Work>();
function startWork(label: string, scope: Work['scope']) {
  const work: Work = { label, scope, shown: false };
  works.add(work);
  setTimeout(() => { if (works.has(work)) { work.shown = true; renderScrim(); } }, scope === 'screen' ? 150 : 300);
  return () => { works.delete(work); renderScrim(); };
}
function renderScrim() {
  const shown = [...works].filter((w) => w.shown);
  const top = shown.find((w) => w.scope === 'screen') ?? shown[0];
  const scrim = $('scrim');
  scrim.hidden = !top;
  if (!top) return;
  $('scrimLabel').textContent = top.label;
  scrim.classList.toggle('screen', top.scope === 'screen');
  if (top.scope === 'stage') {
    const r = document.querySelector('.main')!.getBoundingClientRect();
    Object.assign(scrim.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  } else {
    Object.assign(scrim.style, { left: '', top: '', width: '', height: '' });
  }
}
let packWork: (() => void) | null = null;

async function openFile(file: File) {
  setStatus(`Reading ${file.name}…`, true);
  const endRead = startWork(`Reading ${file.name}…`, 'screen');
  // A file that fails to open must leave the previous one working.
  const prev = { text: dxfText, name: state.fileName, source };
  try {
    if (file.name.toLowerCase().endsWith(PROJECT_EXT)) {
      await applyProject(decodeProject(await file.text()));
    } else {
      const src: ProjectSource = /\.dxf$/i.test(file.name)
        ? { name: file.name, kind: 'dxf', data: await file.text() }
        : { name: file.name, kind: 'step', data: new Uint8Array(await file.arrayBuffer()) };
      await loadSource(src);
    }
    if (source) { autosaveSource(source); autosaveView(currentView()); }
  } catch (err) {
    console.error(err);
    dxfText = prev.text;
    state.fileName = prev.name;
    source = prev.source;
    showError(`Couldn't open ${file.name}. ${(err as Error).message}`);
    setEmpty(!!state.parts.length);
    updateRepack();
    if (!state.parts.length) setStatus('');
  } finally {
    endRead();
  }
}

/** Parse a STEP or DXF and show its parts. */
async function loadSource(src: ProjectSource) {
  if (src.name !== source?.name) exportView.reset();
  if (src.kind === 'dxf') {
    dxfText = src.data as string;
    state.fileName = src.name;
    loadDxf();
  } else {
    const occt = await getOcct();
    dxfText = null;
    state.fileName = src.name;
    // occt reads from its own copy, but keep the saved bytes untouched regardless.
    loadParts(partsFromStep(occt, (src.data as Uint8Array).slice()));
  }
  source = src;
}

/** Open a saved or autosaved project: its settings, file, part choices, layout and tab. */
async function applyProject(p: Project) {
  if (p.settings) {
    // Zero points are holes in this workshop's tables, so an older project must not move them.
    const { zeroPoints } = state.settings.cam;
    Object.assign(state.settings, mergeSettings(p.settings));
    Object.assign(state.settings.cam.zeroPoints, zeroPoints);
    saveSettings();
  }
  await loadSource(p.source);
  for (const [id, c] of p.choices) {
    if (state.choices.has(id)) state.choices.set(id, { include: !!c.include, qty: Math.max(0, Math.min(99, Math.round(Number(c.qty) || 0))) });
  }
  syncControls();
  renderParts();
  // Only copies that exist: with fewer copies, a leftover key would come back to life later.
  const keys = new Set(groupItems(state.parts, state.choices).flatMap((g) => g.items.map((it) => it.key)));
  state.off = new Set((p.off ?? []).filter((k) => keys.has(k)));
  if (p.manual && !manual.restore(p.manual)) showError("The parts placed by hand couldn't be read back, so this is the automatic layout.");
  if (p.packRequested) { state.packRequested = true; repack(); }
  // Projects saved before the Simulate step was renamed call it 'visualize'.
  const tab = (p.tab === 'visualize' ? 'simulate' : p.tab) as Tab;
  showTab((['3d', 'sheets', 'gcode', 'simulate', 'export'] as Tab[]).includes(tab) ? tab : '3d');
  updateRepack();
}

const currentView = () => ({ choices: [...state.choices], packRequested: state.packRequested, tab: state.tab, manual: manual.save(), off: [...state.off] });

let autosaveTimer = 0;
/** Save the part choices, layout step and tab shortly after they change, so a reload keeps them. */
function scheduleAutosave() {
  if (restoring || !source) return;
  clearTimeout(autosaveTimer);
  autosaveTimer = window.setTimeout(() => autosaveView(currentView()), 300);
}

/** True while the autosave is being read back, so half-restored state isn't saved over it. */
let restoring = false;
async function restoreAutosave() {
  restoring = true;
  const saved = await readAutosave();
  if (!saved) { restoring = false; return; }
  const endRead = startWork(`Opening ${saved.source.name}…`, 'screen');
  try {
    await applyProject(saved);
  } catch (err) {
    console.error('Autosaved project could not be restored', err);
    clearAutosave();
  } finally {
    restoring = false;
    endRead();
  }
}

/** Download the whole project (settings, the file, part choices) as one file to reopen later. */
function saveProject() {
  if (!source) return;
  const text = encodeProject({ ...currentView(), source, settings: state.settings });
  download(`${baseName()}${PROJECT_EXT}`, text, 'application/json');
}

/** A message under the tabs, visible on every tab, until the next file opens or it is dismissed. */
function showError(text: string) {
  $('errorText').textContent = text;
  $('errorBar').hidden = false;
}
const clearError = () => { $('errorBar').hidden = true; };

function loadDxf() {
  if (dxfText === null) return;
  const s = state.settings;
  const r = partsFromDxf(dxfText, s.importThickness, s.importUnits);
  const notes = [
    `Units: ${r.units}${s.importUnits === 'auto' ? (r.unitsFromFile ? ' (from file)' : ' (file has none; assumed)') : ''}.`,
    r.borders ? `Skipped ${r.borders} sheet border${r.borders > 1 ? 's' : ''}.` : '',
    r.openShapes ? `${r.openShapes} open shape${r.openShapes > 1 ? 's' : ''} didn't close and ${r.openShapes > 1 ? 'were' : 'was'} left out.` : '',
  ];
  $('dxfHint').textContent = notes.filter(Boolean).join(' ');
  if (!r.parts.length) throw new Error('No closed outlines found. Each part must be a closed shape; lines that never join up are left out.');
  loadParts(r.parts);
}

function loadParts(parts: Part[]) {
  state.parts = parts;
  state.choices = new Map(parts.map((p) => [p.id, { include: p.isPanel, qty: 1 }]));
  state.cache.clear();
  manual.clear();
  state.backToAuto = false;
  state.off = new Set();
  state.shown = null;
  $('fileName').textContent = state.fileName;
  $('fileHint').textContent = `${parts.length} ${parts.length === 1 ? 'part' : 'parts'} · click to open another`;
  $<HTMLButtonElement>('saveProject').disabled = false;
  $('dxfOpts').hidden = dxfText === null;
  syncControls();
  renderParts();
  setEmpty(true);
  clearError();
  state.autoplayPending = true;
  view3d.setScene(parts, [], []);
  has3dSheets = false; // the new scene has no sheets until it is packed
  state.packRequested = false;
  showTab('3d');
  updateRepack();
  render();
}

/** The "open a file" prompt shows on the Parts and Layout steps until parts are loaded. */
function setEmpty(hidden: boolean) {
  for (const el of document.querySelectorAll<HTMLElement>('.stepEmpty')) el.hidden = hidden;
  $('toLayoutRow').hidden = !hidden;
}

// ---------------------------------------------------------------------------
// Nesting (in a worker). Results are cached by packing settings; changing a setting
// shows a cached layout if there is one, otherwise offers a Repack.
// ---------------------------------------------------------------------------

let worker: Worker | null = null;
let jobId = 0;

const isCnc = () => state.settings.workflow === 'cnc';
const outlineBit = () => {
  const c = state.settings.cam;
  return c.tools.find((t) => t.id === c.outlineTool) ?? c.tools[0];
};

/** The CNC sheet size, mm: `w` along the machine's X, `h` along its Y. */
function cncSheetSize(): { w: number; h: number } {
  const s = state.settings;
  return { w: s.cnc.sheetW, h: s.cnc.sheetH };
}

/**
 * The settings that affect packing. Saw mode packs in strips and rows on the saw sheet with the
 * blade width; CNC mode nests true shapes on the machine's sheet with the outline bit's width. There
 * parts stay at least one bit in from the stock's edge: a part right on the edge isn't cut there, so a
 * stock that sits a little off would leave it the wrong shape.
 */
function nestSettings(): NestSettings {
  const s = state.settings;
  const base = {
    edgeMargin: s.edgeMargin, errorGap: s.errorGap, shareCuts: s.shareCuts, centerLayout: s.centerLayout,
    shape: s.shape, rotation: s.rotation, effort: s.effort,
  };
  if (isCnc()) {
    const { w, h } = cncSheetSize();
    const kerf = outlineBit().diameter;
    return { ...base, mode: 'optimal', sheetW: w, sheetH: h, kerf, edgeMargin: Math.max(s.edgeMargin, kerf) };
  }
  return { ...base, mode: 'easy', sheetW: s.sheetW, sheetH: s.sheetH, kerf: s.kerf };
}

const choicesKey = () => [...state.choices].map(([id, c]) => (c.include ? `${id}x${c.qty}` : '')).join(',');

function packKey(s: NestSettings): string {
  return JSON.stringify([
    s.mode, s.sheetW, s.sheetH, s.edgeMargin, s.kerf, s.shareCuts, s.shareCuts ? 0 : s.errorGap, s.mode === 'optimal' && s.centerLayout,
    s.shape, s.rotation, s.mode === 'optimal' ? s.effort : '', choicesKey(),
  ]);
}

/** The packed layout for the current settings, unless a part it has no place for is wanted again. */
function cached(): Packed | undefined {
  const hit = state.cache.get(packKey(nestSettings()));
  return hit && [...(hit.leftOut ?? [])].every((k) => state.off.has(k)) ? hit : undefined;
}

/** The chosen parts to pack, by thickness, without the disabled ones. */
const partsToPack = () => groupItems(state.parts, state.choices).map((g) => ({ ...g, items: g.items.filter((it) => !state.off.has(it.key)) }));

/** Called after any change to a packing setting or part choice. */
function settingsChanged() {
  saveSettings();
  if (!state.parts.length) return;
  // Parts placed by hand stay where they are, checked against the new settings.
  const hit = manual.current() ?? cached();
  if (hit) { state.shown = hit; render(); }
  updateRepack();
}

/** True when the layout on screen was packed with different settings from the ones in the sidebar. */
function isOutdated(): boolean {
  if (!state.parts.length || !state.packRequested) return false;
  const byHand = manual.current();
  return byHand ? state.shown !== byHand : !cached();
}

/** True when the layout on screen must not be cut or exported: out of date, or parts placed by hand clash. */
const isStale = (): boolean => isOutdated() || manual.blocked();

/**
 * Keep the screen honest about an out-of-date layout: a banner with a Repack button, the sheets
 * dimmed, and every export and G-code action off until the layout is packed again.
 */
function updateRepack() {
  const stale = isOutdated();
  $('packPrompt').hidden = !state.parts.length || state.packRequested;
  const back = state.backToAuto && !manual.current();
  $('staleBar').hidden = !(stale || back) || state.busy;
  const gaps = [...state.off].filter((k) => !state.shown?.leftOut?.has(k)).length;
  $('repack').textContent = back ? (stale ? 'Pack' : 'Pack again') : 'Repack';
  $('staleText').innerHTML = back && (!stale || manual.owns(state.shown))
    ? `<b>Back to Auto.</b> ${stale ? 'Pack to lay the parts out automatically.'
      : gaps ? `This is the earlier packing. Pack again to close the space left by ${gaps} disabled part${gaps === 1 ? '' : 's'}.` : 'This is the earlier packing. Pack again for a fresh one.'} Your manual layout is kept.`
    : manual.owns(state.shown)
    ? '<b>Parts changed.</b> You placed the old set by hand. Repack lays out the new set automatically; set the parts back to return to your layout.'
    : '<b>Settings changed.</b> The layout below is out of date.';
  applyStale();
  manual.sync();
  if (state.busy) return;
  if (state.parts.length && !state.packRequested) setStatus('Ready to pack');
  else if (stale) setStatus('Layout out of date');
  else if (state.shown) {
    const n = shownGroups().reduce((a, g) => a + g.items.length, 0);
    const sheets = shownGroups().reduce((a, g) => a + usedSheets(g), 0);
    setStatus(n ? `${n} parts on ${sheets} sheet${sheets === 1 ? '' : 's'}` : 'No parts selected');
  }
}

function applyStale() {
  const stale = isStale();
  $('sheets').classList.toggle('stale', isOutdated());
  // Clearing still works while parts placed by hand clash: it is one way to fix that.
  for (const b of document.querySelectorAll<HTMLButtonElement>('#sheets .clearSheet')) b.disabled = isOutdated() || state.busy;
  const actions = document.querySelectorAll<HTMLButtonElement>('#exportAll, #openGcode, #sheets .actions button');
  for (const b of actions) b.disabled = stale;
  if (state.tab === 'export') exportView.render();
}

/** Pack the parts and show the result. A layout placed by hand is kept, and checked again instead. */
function repack() {
  if (state.packRequested && manual.current()) settingsChanged(); else pack();
}

/** Runs once the pack in progress is done; a newer pack replaces it. */
let afterPack: ((groups: MaterialGroup[]) => void) | null = null;

/** Pack the parts with the current settings. Waits for the first Pack press. */
function pack(then: typeof afterPack = null) {
  saveSettings();
  if (!state.packRequested) { updateRepack(); return; }
  afterPack = then;
  state.backToAuto = false;
  const groups = groupItems(state.parts, state.choices), toPack = partsToPack(), leftOut = state.off;
  const jobs = [nestSettings()];
  if (!groups.length) {
    for (const s of jobs) state.cache.set(packKey(s), { settings: s, groups: [] });
    settingsChanged();
    render();
    return;
  }
  worker?.terminate();
  packWork?.();
  worker = new Worker(new URL('./nest.worker.ts', import.meta.url), { type: 'module' });
  const id = ++jobId;
  const n = toPack.reduce((a, g) => a + g.items.length, 0);
  state.busy = true;
  manual.sync();
  $('staleBar').hidden = true;
  packWork = startWork(`Packing ${n} ${n === 1 ? 'part' : 'parts'}…`, 'stage');
  setStatus(`Packing ${n} parts…`, true);
  worker.onmessage = (e: MessageEvent<{ id: number; results: NestResult[][] }>) => {
    if (e.data.id !== id) return;
    state.busy = false;
    packWork?.();
    packWork = null;
    jobs.forEach((s, j) => state.cache.set(packKey(s), {
      settings: s, leftOut, groups: groups.map((g, i) => noteOff({ ...g, result: e.data.results[j][i] }, leftOut, s)),
    }));
    afterPack?.(state.cache.get(packKey(jobs[0]))?.groups ?? []);
    afterPack = null;
    // Show the current settings if they were packed; if they changed mid-pack, show what was packed.
    state.shown = manual.current() ?? cached() ?? state.cache.get(packKey(jobs[0]))!;
    render();
    updateRepack();
  };
  worker.onerror = (e) => { state.busy = false; packWork?.(); packWork = null; setStatus(`Packing failed: ${e.message}`); updateRepack(); };
  const req: NestRequest = { id, jobs: jobs.map((settings) => ({ settings, groups: toPack.map((g) => g.items) })) };
  worker.postMessage(req);
}

/** Display settings with the packed layout's own packing settings (sheet size, mode, …). */
function view(): Settings {
  return { ...state.settings, ...(state.shown?.settings ?? {}) };
}

/** The layout as it will be cut, without disabled parts. Everything shown or exported reads this. */
let cutCache: { from: Packed; off: Set<string>; groups: MaterialGroup[] } | null = null;
function shownGroups(): MaterialGroup[] {
  if (!state.shown) return [];
  if (cutCache?.from !== state.shown || cutCache.off !== state.off) {
    cutCache = { from: state.shown, off: state.off, groups: withoutParts(state.shown.groups, state.off, state.shown.settings) };
  }
  return cutCache.groups;
}
/** Sheets with something to cut. */
const usedSheets = (g: MaterialGroup) => g.result?.sheets.filter((sh) => sh.placements.length).length ?? 0;

function markOff(keys: string[], off: boolean) {
  // A new set each time, so anything worked out from the old one is seen to be out of date.
  state.off = new Set(state.off);
  for (const key of keys) if (off) state.off.add(key); else state.off.delete(key);
}

/** Take parts off their sheet, or put them back, as one step. The other parts stay put. */
function setOff(keys: string[], off: boolean) {
  manual.remember(keys, !off);
  markOff(keys, off);
  settingsChanged();
  if (off) return;
  // The packing on screen may have been made without these parts; then it needs a new one.
  if (!manual.current() && isOutdated()) pack(); else manual.enabled(keys);
}

const manual = new ManualView({
  parts: () => state.parts,
  units: () => state.settings.units,
  settings: nestSettings,
  settingsKey: () => `${packKey(nestSettings())} ${[...state.off]}`,
  off: () => state.off,
  disable: (key) => setOff([key], true),
  markOff,
  choicesKey,
  freshGroups: () => groupItems(state.parts, state.choices),
  shown: () => (state.busy || isOutdated() ? null : state.shown),
  withPacked: (then) => {
    const hit = cached();
    if (hit) then(hit.groups); else pack(then);
  },
  changed: settingsChanged,
  busy: () => state.busy,
  leftManual: () => { state.backToAuto = true; },
  onLayoutStep: () => state.tab === 'sheets',
  openLayoutStep: () => showTab('sheets'),
});

function setStatus(text: string, busy = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('busy', busy);
}

function saveSettings() {
  try { localStorage.setItem(STORE, JSON.stringify(state.settings)); } catch { /* storage unavailable */ }
  scheduleAutosave();
}

// ---------------------------------------------------------------------------
// Sidebar controls
// ---------------------------------------------------------------------------

const lenInputs = ['sheetW', 'sheetH', 'edgeMargin', 'kerf', 'errorGap', 'importThickness'] as const;

/** Put the current unit after each length field's label, e.g. "Length (mm)". */
const unitFields = ['sheetW', 'sheetH', 'edgeMargin', 'kerf', 'errorGap', 'importThickness', 'cncW', 'cncH'];
function labelUnits() {
  const u = state.settings.units;
  for (const id of unitFields) {
    const input = $<HTMLInputElement>(id);
    const el = input.parentElement!.querySelector<HTMLElement>(':scope > .fieldLabel') ?? input.parentElement!;
    const text = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim());
    if (!text) continue;
    el.dataset.base ??= text.textContent!.trim();
    text.textContent = `${el.dataset.base} (${u}) `;
  }
}

function syncControls() {
  const s = state.settings;
  labelUnits();
  for (const k of lenInputs) {
    const el = $<HTMLInputElement>(k);
    if (document.activeElement !== el) el.value = String(toUnits(s[k], s.units));
  }
  $<HTMLSelectElement>('sheetPreset').value = s.preset;
  $<HTMLSelectElement>('rotation').value = s.rotation;
  $<HTMLSelectElement>('importUnits').value = s.importUnits;
  $<HTMLSelectElement>('effort').value = s.effort;
  for (const seg of ['workflow', 'shape', 'units', 'dxfUnits', 'sheetZoom'] as const) {
    for (const b of $(seg).querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === (seg === 'workflow' ? s.workflow ?? 'saw' : s[seg]));
  }
  for (const b of $('chooserUnits').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === s.units);
  $<HTMLInputElement>('shareCuts').checked = s.shareCuts;
  $<HTMLInputElement>('centerLayout').checked = !!s.centerLayout;
  $<HTMLInputElement>('showCuts').checked = s.showCuts;
  $<HTMLInputElement>('showThrough').checked = s.showThrough;
  $<HTMLInputElement>('showRisk').checked = s.showRisk;
  $<HTMLInputElement>('pauseOnRisk').checked = s.pauseOnRisk;
  applyRisk();
  $<HTMLInputElement>('errorGap').disabled = s.shareCuts;
  $('errorGapHint').hidden = !s.shareCuts;
  syncWorkflow();
}

function bindControls() {
  const s = state.settings;
  $<HTMLSelectElement>('sheetPreset').addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value;
    s.preset = v;
    if (v !== 'custom') { const [w, h] = v.split('x').map(Number); s.sheetW = w; s.sheetH = h; }
    syncControls();
    settingsChanged();
  });
  for (const k of lenInputs) {
    $<HTMLInputElement>(k).addEventListener('input', (e) => {
      const v = parseFloat((e.target as HTMLInputElement).value);
      if (!Number.isFinite(v) || v < 0 || ((k === 'sheetW' || k === 'sheetH') && v <= 0)) return;
      s[k] = fromUnits(v, s.units);
      if (k === 'sheetW' || k === 'sheetH') {
        // Keep the long side on x.
        if (s.sheetH > s.sheetW) [s.sheetW, s.sheetH] = [s.sheetH, s.sheetW];
        s.preset = 'custom';
      }
      syncControls();
      if (k === 'importThickness') reloadDxf(); else settingsChanged();
    });
    $<HTMLInputElement>(k).addEventListener('change', () => { $<HTMLInputElement>(k).blur(); syncControls(); });
  }
  $<HTMLSelectElement>('importUnits').addEventListener('change', (e) => { s.importUnits = (e.target as HTMLSelectElement).value as DxfUnits; reloadDxf(); });
  $<HTMLSelectElement>('rotation').addEventListener('change', (e) => { s.rotation = (e.target as HTMLSelectElement).value as Settings['rotation']; settingsChanged(); });
  $<HTMLSelectElement>('effort').addEventListener('change', (e) => { s.effort = (e.target as HTMLSelectElement).value as Settings['effort']; settingsChanged(); });
  const seg = <K extends 'workflow' | 'shape' | 'units' | 'dxfUnits' | 'sheetZoom'>(key: K, after: () => void, id: string = key) =>
    $(id).addEventListener('click', (e) => {
      const v = (e.target as HTMLElement).closest('button')?.dataset.v;
      if (!v || v === s[key]) return;
      if (key === 'workflow') { setWorkflow(v as Workflow); return; }
      (s as Record<K, string>)[key] = v;
      syncControls();
      after();
    });
  seg('workflow', () => {});
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-flow-pick]')) {
    b.addEventListener('click', () => setWorkflow(b.dataset.flowPick as Workflow));
  }
  $('chooserClose').addEventListener('click', skipChooser);
  $('chooser').addEventListener('click', (e) => { if (e.target === $('chooser')) skipChooser(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('chooser').hidden) skipChooser(); });
  bindCnc();
  // Packing with hulls keeps parts out of each other's notches, so a shape change re-nests.
  seg('shape', () => settingsChanged());
  const unitsChanged = () => {
    if (!s.dxfUnitsExplicit) s.dxfUnits = s.units === 'in' ? 'in' : 'mm';
    syncControls(); renderParts(); render(); saveSettings();
  };
  seg('units', unitsChanged);
  seg('units', unitsChanged, 'chooserUnits');
  seg('dxfUnits', () => { s.dxfUnitsExplicit = true; saveSettings(); });
  seg('sheetZoom', () => { fitSheets(); saveSettings(); });
  new ResizeObserver(() => fitSheets()).observe($('sheetsPane'));
  $<HTMLInputElement>('shareCuts').addEventListener('change', (e) => { s.shareCuts = (e.target as HTMLInputElement).checked; syncControls(); settingsChanged(); });
  $<HTMLInputElement>('centerLayout').addEventListener('change', (e) => { s.centerLayout = (e.target as HTMLInputElement).checked; settingsChanged(); });
  $<HTMLInputElement>('showThrough').addEventListener('change', (e) => { s.showThrough = (e.target as HTMLInputElement).checked; saveSettings(); render(); });
  $<HTMLInputElement>('showRisk').addEventListener('change', (e) => { s.showRisk = (e.target as HTMLInputElement).checked; saveSettings(); applyRisk(); });
  $<HTMLInputElement>('pauseOnRisk').addEventListener('change', (e) => { s.pauseOnRisk = (e.target as HTMLInputElement).checked; saveSettings(); applyRisk(); });
  $<HTMLInputElement>('showCuts').addEventListener('change', (e) => { s.showCuts = (e.target as HTMLInputElement).checked; saveSettings(); render(); });

  $<HTMLInputElement>('file').addEventListener('change', (e) => {
    const f = (e.target as HTMLInputElement).files?.[0];
    if (f) openFile(f);
    (e.target as HTMLInputElement).value = '';
  });
  let depth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; $('dropOverlay').classList.add('on'); });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; $('dropOverlay').classList.remove('on'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    $('dropOverlay').classList.remove('on');
    const f = e.dataTransfer?.files[0];
    if (f) openFile(f);
  });

  for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs button[data-tab]')) {
    b.addEventListener('click', () => showTab(b.dataset.tab as Tab));
  }
  $('saveProject').addEventListener('click', saveProject);
  $('openProject').addEventListener('click', () => $<HTMLInputElement>('file').click());
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); saveProject(); }
  });
  $('repack').addEventListener('click', repack);
  $('packBtn').addEventListener('click', () => { state.packRequested = true; repack(); });
  $('errorClose').addEventListener('click', clearError);
  $('openGcode').addEventListener('click', () => showTab('gcode'));
  $('openSimulate').addEventListener('click', () => showTab('simulate'));
  $('toLayout').addEventListener('click', () => showTab('sheets'));
  // Right-click a part to disable it, or one in the disabled list (a plain click does there too) to put it back.
  const partMenu = (e: MouseEvent, within: string) => {
    const el = (e.target as Element).closest<HTMLElement | SVGElement>(within);
    if (!el || state.busy || isOutdated()) return;
    e.preventDefault();
    const off = !!el.dataset.offKey, key = el.dataset.offKey ?? el.dataset.key!;
    const [id, copy] = key.split('#').map(Number);
    const name = `${state.parts[id].name}${copy ? ` #${copy + 1}` : ''}`;
    // The keyboard has no pointer position, so its menu opens on the part.
    const r = el.getBoundingClientRect(), atPart = !e.clientX && !e.clientY;
    openPartMenu(atPart ? r.left + r.width / 2 : e.clientX, atPart ? r.top + r.height / 2 : e.clientY,
      off ? `Put ${name} back` : `Disable ${name}`, () => setOff([key], !off));
  };
  $('sheets').addEventListener('contextmenu', (e) => partMenu(e, '[data-key], [data-off-key]'));
  new PartTray($('sheets'), {
    layout: () => (state.busy || isOutdated() ? null : state.shown),
    off: () => state.off,
    drop: (key, si, xform) => manual.drop(key, si, xform),
  });
  $('sheets').addEventListener('click', (e) => partMenu(e, '[data-off-key]'));
  $('exportAll').addEventListener('click', () => {
    const file = allSheetsDxf();
    download(file.fileName, file.text(), file.type);
  });

  $('play').addEventListener('click', () => {
    if (view3d.isPlaying) view3d.pause(); else view3d.play();
    setPlayState($('play'), view3d.isPlaying);
  });
  $<HTMLSelectElement>('simSheet').addEventListener('change', (e) => { simSheet = Number((e.target as HTMLSelectElement).value); updateMachining(); });
  $('flipMark').addEventListener('click', () => playFrom(view3d.flipAt));
  $<HTMLInputElement>('scrub').addEventListener('input', (e) => {
    view3d.pause();
    setPlayState($('play'), false);
    const at = Number((e.target as HTMLInputElement).value) / 1000;
    view3d.setProgress(at);
    fillScrub(at);
  });
}

// ---------------------------------------------------------------------------
// Saw or CNC
// ---------------------------------------------------------------------------

/** The first-run question was closed without an answer: stay on Saw, and ask again next visit. */
let chooserSkipped = false;
function skipChooser() {
  chooserSkipped = true;
  $('chooser').hidden = true;
}

/** Switch between saw and CNC: the sidebar, tabs and packing all follow. */
function setWorkflow(w: Workflow) {
  const s = state.settings;
  const changed = s.workflow !== w;
  s.workflow = w;
  $('chooser').hidden = true;
  syncControls();
  if (state.tab === 'gcode' && w === 'saw') showTab('sheets');
  if (w === 'cnc') cncDisclaimer();
  if (changed && state.parts.length) repack();
  else saveSettings();
}

const DISCLAIMER_SEEN = 'plywooder-cnc-disclaimer';

/** Once per browser session, say the G-code tools are still being tested before anyone runs them. */
function cncDisclaimer() {
  try { if (sessionStorage.getItem(DISCLAIMER_SEEN)) return; sessionStorage.setItem(DISCLAIMER_SEEN, '1'); } catch { /* storage unavailable */ }
  if (document.getElementById('cncDisclaimer')) return;
  const root = document.createElement('div');
  root.className = 'modal';
  root.id = 'cncDisclaimer';
  root.innerHTML = `<div class="modalBox supportBox" role="alertdialog" aria-modal="true" aria-labelledby="disclaimerTitle" aria-describedby="disclaimerText">
      <header class="modalHead"><h2 id="disclaimerTitle">Still in testing</h2></header>
      <div class="supportBody" id="disclaimerText">
        <p>I started building this for my recently received GORDIX CNC. That said, I'm still testing all the features related to G-code creation, so use at your own discretion!</p>
      </div>
      <footer class="modalFoot"><span></span><button class="primary" type="button">Got it</button></footer>
    </div>`;
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  const close = () => { document.removeEventListener('keydown', onKey); root.remove(); };
  root.addEventListener('mousedown', (e) => { if (e.target === root) close(); });
  root.querySelector('button')!.addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  document.body.appendChild(root);
  root.querySelector('button')!.focus();
}

/** Show the controls for the current workflow, and fill the CNC section from the shared settings. */
function syncWorkflow() {
  const s = state.settings;
  const cnc = isCnc();
  $('chooser').hidden = s.workflow !== null || chooserSkipped;
  for (const el of document.querySelectorAll<HTMLElement>('[data-flow]')) el.hidden = el.dataset.flow !== (cnc ? 'cnc' : 'saw');
  // Number the tabs that are showing, so Simulate is step 3 without the G-code tab.
  let n = 0;
  for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs button[data-tab]')) if (!b.hidden) b.querySelector('.stepNo')!.textContent = String(++n);
  const least = outlineBit().diameter;
  $('edgeMarginHint').hidden = !cnc || s.edgeMargin >= least;
  $('edgeMarginHint').textContent = `Using ${fmtLen(least, s.units)}, the outline bit's width, so every edge gets cut.`;
  if (!cnc) return;
  const c = s.cam;
  const gordix = c.machine === 'gordix';
  $<HTMLSelectElement>('cncMachine').value = c.machine;
  $('cncTableRow').hidden = !gordix;
  $('gordixEdgeHint').hidden = !gordix;
  $('cncTableBtns').hidden = !gordix;
  $('cncZeroRow').hidden = $('cncZeroSetup').hidden = !gordix || c.origin !== 'center';
  $('cncZero').innerHTML = `<option value="0">Table centre</option>` + tablePoints(c).map((p) => {
    const most = largestSheet(c, p);
    return `<option value="${p.id}">${p.id}: up to ${fmtLen(most.w, s.units, false)} × ${fmtLen(most.h, s.units)}${p.drilled ? '' : ' · not drilled'}</option>`;
  }).join('');
  $<HTMLSelectElement>('cncZero').value = String(activePoint(c)?.id ?? 0);
  $<HTMLButtonElement>('cncResetTables').disabled = !c.tablesFile;
  $('cncLoadTables').dataset.tip = c.tablesFile ? `Tables from ${c.tablesFile}` : "From GORDIX Studio's table setup";
  $('cncTable').innerHTML = (c.tables.length ? c.tables : STUDIO_TABLES).map((t) => {
    const f = gordixFit(t);
    return `<option value="${t.id}">${t.id}: ${Math.round(t.S)} × ${Math.round(t.W)} mm · cuts ${f.x * 2} × ${f.y * 2} mm</option>`;
  }).join('');
  $<HTMLSelectElement>('cncTable').value = String(currentTable(c).id);
  const area = gordix ? sheetFit(c) : null;
  const useArea = $<HTMLButtonElement>('cncUseTable');
  useArea.hidden = !area;
  if (area) {
    const { w, h } = cncSheetSize();
    // Selected when the fields hold the table's size, unless Suggest size is the one in use.
    const on = Math.abs(w - area.x * 2) < 0.5 && Math.abs(h - area.y * 2) < 0.5 && $('cncSuggestBox').hidden;
    useArea.classList.toggle('on', on);
    useArea.setAttribute('aria-pressed', String(on));
    const size = `${fmtLen(area.x * 2, s.units, false)} × ${fmtLen(area.y * 2, s.units)}`;
    useArea.dataset.tip = on ? `Using table ${currentTable(c).id}'s max: ${size}` : `Use table ${currentTable(c).id}'s max: ${size}`;
    useArea.setAttribute('aria-label', `Table max, ${size}`);
  }
  for (const k of ['cncW', 'cncH'] as const) {
    const el = $<HTMLInputElement>(k);
    if (document.activeElement !== el) el.value = String(toUnits(k === 'cncW' ? s.cnc.sheetW : s.cnc.sheetH, s.units));
  }
  $('cncBit').innerHTML = c.tools.map((t) => `<option value="${esc(t.id)}">${esc(t.name)} (${Math.round(t.diameter * 1000) / 1000} mm)</option>`).join('');
  $<HTMLSelectElement>('cncBit').value = outlineBit().id;
  $<HTMLSelectElement>('cncStock').value = s.cnc.stock;
  const marginIn = $<HTMLInputElement>('cncSuggestMargin');
  if (document.activeElement !== marginIn) marginIn.value = String(toUnits(suggestMarginMm(s), s.units));
  $('cncSuggestMarginUnit').textContent = `(${s.units})`;
  $<HTMLButtonElement>('cncSuggest').disabled = suggesting || !state.parts.length;
  $('cncSuggestEmpty').hidden = !!state.parts.length;
  const { w, h } = cncSheetSize();
  const fit = gordix ? sheetFit(c) : null;
  const fits = (a: number, b: number) => !fit || (a <= fit.x * 2 + 0.5 && b <= fit.y * 2 + 0.5);
  $('cncHint').innerHTML = `${fmtLen(w, s.units, false)} × ${fmtLen(h, s.units)} sheet`
    + (fits(w, h) ? '' : ` <b class="warnText">· bigger than the ${fit!.x * 2} × ${fit!.y * 2} mm it reaches${activePoint(c) ? ` from zero point ${activePoint(c)!.id}` : ''}${fits(h, w) ? '. Swap X and Y to fit' : ''}</b>`);
}

/** Open or close the Suggest size box. Only one sizing chip shows as selected at a time. */
function setSuggestOpen(open: boolean) {
  $('cncSuggestBox').hidden = !open;
  $('cncSuggestToggle').setAttribute('aria-expanded', String(open));
  $('cncSuggestToggle').classList.toggle('on', open);
  syncControls();
}

/** Half the biggest sheet the table takes, along each axis, for where the stock goes on it. */
function sheetFit(c: CamSettings) {
  const { w, h } = largestSheet(c);
  return { x: w / 2, y: h / 2, longY: h > w };
}

/** With Use table max selected, keeps the sheet at the most the table reaches after another table or zero point is picked. */
function followTableMax() {
  const { cam, cnc } = state.settings, f = sheetFit(cam);
  if (cam.machine !== 'gordix' || !$('cncUseTable').classList.contains('on') || Math.min(f.x, f.y) <= 0) return;
  cnc.sheetW = f.x * 2;
  cnc.sheetH = f.y * 2;
}

/** The CNC section edits the same machine, table and bit settings as the G-code tab. */
function bindCnc() {
  const s = state.settings;
  const changed = () => { $('cncSuggestHint').hidden = true; syncControls(); settingsChanged(); };
  const moved = () => { followTableMax(); changed(); };
  $<HTMLSelectElement>('cncStock').addEventListener('change', (e) => { s.cnc.stock = (e.target as HTMLSelectElement).value; saveSettings(); });
  $<HTMLInputElement>('cncSuggestMargin').addEventListener('input', (e) => {
    const v = parseFloat((e.target as HTMLInputElement).value);
    if (!Number.isFinite(v) || v < 0) return;
    s.cnc.suggestMargin = fromUnits(v, s.units);
    saveSettings();
  });
  $<HTMLInputElement>('cncSuggestMargin').addEventListener('change', () => { $<HTMLInputElement>('cncSuggestMargin').blur(); syncControls(); });
  $('cncSuggest').addEventListener('click', suggestSize);
  $('cncSuggestToggle').addEventListener('click', () => setSuggestOpen($('cncSuggestBox').hidden));
  $<HTMLSelectElement>('cncMachine').addEventListener('change', (e) => {
    s.cam.machine = (e.target as HTMLSelectElement).value as CamSettings['machine'];
    s.cam.origin = s.cam.machine === 'gordix' ? 'center' : 'corner';
    changed();
  });
  $<HTMLSelectElement>('cncTable').addEventListener('change', (e) => { s.cam.tableId = Number((e.target as HTMLSelectElement).value); moved(); });
  $<HTMLSelectElement>('cncZero').addEventListener('change', (e) => { s.cam.zeroPoint = Number((e.target as HTMLSelectElement).value); moved(); });
  $('cncZeroSetup').addEventListener('click', () => openZeroPoints({
    settings: () => s.cam,
    stock: () => Math.min(...(shownGroups().length ? shownGroups().map((g) => s.cam.stockActual[stockKey(g.thickness)] || g.thickness) : [18])),
    changed: moved,
    download: (f) => saveFiles([{ ...f, type: 'text/plain' }]),
  }));
  $('cncLoadTables').addEventListener('click', () => $<HTMLInputElement>('cncTableFile').click());
  $<HTMLInputElement>('cncTableFile').addEventListener('change', async (e) => {
    const input = e.target as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    try {
      s.cam.tables = parseTableCfg(await f.text());
      s.cam.tablesFile = f.name;
      if (!s.cam.tables.some((t) => t.id === s.cam.tableId)) s.cam.tableId = s.cam.tables[0].id;
      changed();
    } catch (err) {
      alert((err as Error).message);
    }
  });
  $('cncResetTables').addEventListener('click', () => {
    s.cam.tables = [];
    s.cam.tablesFile = '';
    if (!STUDIO_TABLES.some((t) => t.id === s.cam.tableId)) s.cam.tableId = 1;
    changed();
  });
  $('cncUseTable').addEventListener('click', () => {
    setSuggestOpen(false);
    const f = sheetFit(s.cam);
    s.cnc.sheetW = f.x * 2;
    s.cnc.sheetH = f.y * 2;
    changed();
  });
  $('cncSwap').addEventListener('click', () => {
    [s.cnc.sheetW, s.cnc.sheetH] = [s.cnc.sheetH, s.cnc.sheetW];
    changed();
  });
  $<HTMLSelectElement>('cncBit').addEventListener('change', (e) => { s.cam.outlineTool = (e.target as HTMLSelectElement).value; changed(); });
  for (const k of ['cncW', 'cncH'] as const) {
    $<HTMLInputElement>(k).addEventListener('input', (e) => {
      const v = parseFloat((e.target as HTMLInputElement).value);
      if (!Number.isFinite(v) || v <= 0) return;
      s.cnc[k === 'cncW' ? 'sheetW' : 'sheetH'] = fromUnits(v, s.units);
      changed();
    });
    $<HTMLInputElement>(k).addEventListener('change', () => { $<HTMLInputElement>(k).blur(); syncControls(); });
  }
}

// ---------------------------------------------------------------------------
// Suggest a CNC sheet size: the smallest piece of the stock sheet (and, on the GORDIX, of what the
// table reaches) that keeps the parts on as few sheets as possible. Runs in its own worker.
// ---------------------------------------------------------------------------

let suggesting = false;
let suggestWorker: Worker | null = null;

function suggestSize() {
  const s = state.settings;
  const groups = partsToPack().filter((g) => g.items.length);
  if (!groups.length || suggesting) return;
  const [sw, sh] = s.cnc.stock.split('x').map(Number);
  let maxW = Math.max(sw, sh), maxH = Math.min(sw, sh);
  const fit = s.cam.machine === 'gordix' ? sheetFit(s.cam) : null;
  // The search runs with the long side across. On a table that reaches further along Y, the result
  // is stood upright so its long side runs along the machine's Y.
  const upright = !!fit?.longY;
  if (fit) { maxW = Math.min(maxW, (upright ? fit.y : fit.x) * 2); maxH = Math.min(maxH, (upright ? fit.x : fit.y) * 2); }
  if (maxH > maxW) [maxW, maxH] = [maxH, maxW];
  const settings = { ...nestSettings(), sheetW: maxW, sheetH: maxH };
  const extra = suggestMarginMm(s);
  const step = s.units === 'in' ? 12.7 : 10;
  const btn = $<HTMLButtonElement>('cncSuggest');
  const hint = $('cncSuggestHint');
  suggesting = true;
  btn.disabled = true;
  btn.classList.add('busy');
  hint.hidden = true;
  // The same loading screen as packing, over the main area; packing the new size follows it.
  const endWork = startWork('Finding the smallest sheet size…', 'stage');
  suggestWorker?.terminate();
  suggestWorker = new Worker(new URL('./nest.worker.ts', import.meta.url), { type: 'module' });
  const done = () => { suggesting = false; btn.classList.remove('busy'); endWork(); suggestWorker?.terminate(); suggestWorker = null; syncControls(); };
  suggestWorker.onmessage = (e: MessageEvent<{ progress?: number; suggestion?: SuggestResult }>) => {
    if (e.data.progress) return;
    const r = e.data.suggestion!;
    done();
    // Grow the tightest size by the margin on every side, as far as the stock and table allow, and
    // centre the parts so the slack is even all round. The sheet count found for the tight size holds.
    const w = Math.min(maxW, r.w + 2 * extra), h = Math.min(maxH, r.h + 2 * extra);
    const capped = w < r.w + 2 * extra - 0.5 || h < r.h + 2 * extra - 0.5;
    s.cnc.sheetW = upright ? h : w;
    s.cnc.sheetH = upright ? w : h;
    if (extra > 0) s.centerLayout = true;
    const n = r.sheets.reduce((a, b) => a + b, 0);
    const lost = r.unplaced.reduce((a, b) => a + b, 0);
    const stockName = $<HTMLSelectElement>('cncStock').selectedOptions[0]?.text ?? 'stock';
    const limit = fit && (maxW < Math.max(sw, sh) - 0.5 || maxH < Math.min(sw, sh) - 0.5) ? `, within the ${fit.x * 2} × ${fit.y * 2} mm the table reaches` : '';
    hint.innerHTML = `Cut ${n === 1 ? 'one piece' : `${n} pieces`}, <b>${fmtLen(s.cnc.sheetW, s.units, false)} × ${fmtLen(s.cnc.sheetH, s.units)}</b>, from ${n === 1 ? 'a ' : ''}${esc(stockName)} stock${limit}`
      + (extra > 0 ? ` · parts centred with ${capped ? 'up to ' : ''}${fmtLen(extra, s.units)} spare all round` : ` · ${(r.fill * 100).toFixed(0)}% used`)
      + (lost ? ` <b class="warnText">· ${lost} part${lost === 1 ? ' is' : 's are'} too big for it</b>` : '');
    hint.hidden = false;
    syncControls();
    if (state.parts.length) repack();
  };
  suggestWorker.onerror = (e) => { done(); hint.hidden = true; setStatus(`Couldn't suggest a size: ${e.message}`); };
  const job: SuggestJob = { id: 0, suggest: { groups: groups.map((g) => g.items), settings, maxW, maxH, step } };
  suggestWorker.postMessage(job);
}

let reloadTimer = 0;
/** Re-read the open DXF after its thickness or units change (debounced while typing). */
function reloadDxf() {
  saveSettings();
  clearTimeout(reloadTimer);
  reloadTimer = window.setTimeout(() => {
    try { loadDxf(); } catch (err) { showError((err as Error).message); }
  }, 400);
}

function showTab(tab: Tab) {
  if (tab === 'gcode' && !isCnc()) tab = 'sheets';
  state.tab = tab;
  for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs button[data-tab]')) b.classList.toggle('on', b.dataset.tab === tab);
  $('sheetsPane').hidden = tab !== 'sheets';
  $('viewPane').hidden = tab !== '3d' && tab !== 'simulate';
  // Parts shows the model as designed; the parts-to-sheets animation belongs to Simulate.
  $('viewPane').classList.toggle('plain', tab === '3d');
  view3d.showSheets(tab !== '3d');
  if (tab === 'simulate') { simSheet = cam.sheetIndex; updateMachining(); markSimulated(); }
  if (tab === '3d') { view3d.pause(); view3d.setProgress(0); setPlayState($('play'), false); }
  autoplay3d();
  $('gcodePane').hidden = tab !== 'gcode';
  $('stepParts').hidden = tab !== '3d';
  $('layoutSettings').hidden = tab !== 'sheets';
  $('camSettings').hidden = tab !== 'gcode';
  $('exportSettings').hidden = tab !== 'export';
  $('simTimeline').hidden = tab !== 'simulate';
  $('exportPane').hidden = tab !== 'export';
  if (tab === 'export') { cam.syncPresets(); exportView.show(cam.sheetIndex); }
  if (tab === 'gcode') cam.render();
  autoplay3d();
  scheduleAutosave();
}

function renderParts() {
  // Unticked parts fade in the 3D view as the boxes change.
  view3d.setDimmed([...state.choices].filter(([, c]) => !c.include).map(([id]) => id));
  const { units } = state.settings;
  $('partsSection').hidden = !state.parts.length;
  const used = state.parts.filter((p) => state.choices.get(p.id)?.include).length;
  $('partsCount').textContent = `· ${used} of ${state.parts.length} on sheets`;
  const notFlat = state.parts.filter((p) => !p.isPanel).length;
  $('partsHint').hidden = !notFlat;
  $('partsHint').textContent = notFlat
    ? `${notFlat} ${notFlat === 1 ? "part isn't" : "parts aren't"} flat stock, so ${notFlat === 1 ? 'it starts' : 'they start'} unticked.`
    : '';
  const host = $('parts');
  host.innerHTML = '';
  for (const p of state.parts) {
    const c = state.choices.get(p.id)!;
    const row = document.createElement('div');
    row.className = `part${c.include ? '' : ' off'}`;
    row.dataset.part = String(p.id);
    row.innerHTML = `
      <input type="checkbox" ${c.include ? 'checked' : ''} aria-label="Include ${esc(p.name)}" />
      <div class="name" data-tip="${esc(p.name)}">${esc(p.name)}
        <span class="dims">${fmtLen(p.w, units, false)} × ${fmtLen(p.h, units, false)} × ${fmtLen(p.thickness, units)}${p.isPanel ? '' : ' · not flat stock'}</span></div>
      <input type="number" min="0" step="1" value="${c.qty}" aria-label="Quantity" data-tip="Quantity" />`;
    const [check, qty] = row.querySelectorAll('input');
    check.addEventListener('change', () => { c.include = check.checked; renderParts(); settingsChanged(); });
    qty.addEventListener('input', () => {
      const v = Math.max(0, Math.min(99, Math.round(Number(qty.value))));
      if (!Number.isFinite(v)) return;
      c.qty = v;
      settingsChanged();
    });
    row.addEventListener('mouseenter', () => highlight(p.id, true));
    row.addEventListener('mouseleave', () => highlight(p.id, false));
    host.appendChild(row);
  }
  renderSkipped();
}

function highlight(partId: number, on: boolean) {
  for (const el of document.querySelectorAll(`[data-part="${partId}"]`)) el.classList.toggle('hot', on);
}

// ---------------------------------------------------------------------------
// Sheet rendering
// ---------------------------------------------------------------------------

function render() {
  const s = view();
  // What the shown layout was packed for, which can lag the workflow until it re-packs.
  const cncView = s.mode === 'optimal';
  setEmpty(!!state.parts.length);
  const hasSheets = shownGroups().some((g) => g.result?.sheets.length);
  $('exportSection').hidden = !hasSheets;
  $('sideActions').hidden = !hasSheets;
  $('sheetsBar').hidden = !hasSheets;
  renderStockNeed(cncView);
  renderSkipped();
  const host = $('sheets');
  host.innerHTML = '';
  shownGroups().forEach((g, gi) => {
    const r = g.result;
    if (!r) return;
    const sec = document.createElement('div');
    sec.className = 'group';
    const used = r.sheets.reduce((a, sh) => a + sh.usedArea, 0) / (r.sheets.length * s.sheetW * s.sheetH || 1);
    sec.innerHTML = `<h3>${fmtLen(g.thickness, s.units)} stock<small>${r.sheets.length} sheet${r.sheets.length === 1 ? '' : 's'} · ${g.items.length} parts · ${(used * 100).toFixed(0)}% material used</small></h3>`;
    if (r.unplaced.length) {
      const names = [...new Set(r.unplaced.map((k) => state.parts[Number(k.split('#')[0])].name))];
      sec.insertAdjacentHTML('beforeend', `<div class="warn">${manual.owns(state.shown) ? 'Not on any sheet, since the automatic layout found no room. Reset to auto to try again:' : 'Too big for this sheet even on its own:'} ${names.map(esc).join(', ')}</div>`);
    }
    r.sheets.forEach((sh, si) => {
      const shapes = placedShapes(state.parts, sh.placements, s.shape);
      const plan = throughPlan(shapes);
      const offHere = state.shown!.groups[gi].result!.sheets[si].placements.filter((p) => state.off.has(p.key));
      const card = document.createElement('div');
      card.className = 'sheetCard';
      Object.assign(card.dataset, { gi, si });
      card.innerHTML = `
        <div class="sheetHead">
          <b>Sheet ${si + 1} of ${r.sheets.length}</b>
          <span class="meta">${sh.placements.length} parts${offHere.length ? ` (${offHere.length} disabled)` : ''} · ${((sh.usedArea / (s.sheetW * s.sheetH)) * 100).toFixed(0)}% used · ${fmtLen(s.sheetW, s.units, false)} × ${fmtLen(s.sheetH, s.units)}</span>
          <button class="ghost clearSheet" type="button">${sh.placements.length ? 'Clear sheet' : 'Put back'}</button>
          <span class="actions" ${sh.placements.length ? '' : 'hidden'}><button class="ghost" data-x="dxf">DXF</button><button class="ghost" data-x="svg">SVG</button>${cncView ? '<button class="ghost" data-x="gcode">G-code</button>' : ''}</span>
        </div>
        ${cncView ? '' : throughStats(plan, shapes)}
        ${cncView && s.showCuts ? cutStats(sh.network) : ''}
        ${sheetSvg(shapes, !cncView && s.showThrough ? plan.cuts : [], cncView && s.showCuts ? sh.network : undefined, cncView && s.cam.machine === 'gordix', placedShapes(state.parts, offHere, s.shape))}
        ${!cncView && plan.cuts.length ? `<details class="steps"><summary>Through-cut order</summary><ol>${plan.cuts.map((c) => `<li>${esc(cutText(c))}</li>`).join('')}</ol></details>` : ''}`;
      // Everything goes to the disabled list; an empty sheet gets its own parts back.
      card.querySelector('.clearSheet')!.addEventListener('click', () => {
        const full = sh.placements.length > 0;
        setOff((full ? sh.placements : offHere).map((p) => p.key), full);
      });
      card.querySelector('[data-x="dxf"]')!.addEventListener('click', () =>
        download(`${baseName()}_${g.thickness}mm_sheet${si + 1}.dxf`, toDxf([dxfSheet(gi, si)], s.dxfUnits), 'application/dxf'));
      card.querySelector('[data-x="svg"]')!.addEventListener('click', () =>
        download(`${baseName()}_${g.thickness}mm_sheet${si + 1}.svg`, toSvg(dxfSheet(gi, si)), 'image/svg+xml'));
      card.querySelector('[data-x="gcode"]')?.addEventListener('click', () => {
        const idx = camSheets().findIndex((c) => c.gi === gi && c.si === si);
        showTab('gcode');
        cam.select(Math.max(0, idx));
      });
      for (const el of card.querySelectorAll<SVGElement>('.piece')) {
        const id = Number(el.dataset.part);
        el.addEventListener('mouseenter', () => highlight(id, true));
        el.addEventListener('mouseleave', () => highlight(id, false));
      }
      sec.appendChild(card);
    });
    host.appendChild(sec);
  });
  manual.decorate();
  fitSheets();
  applyStale();
  if (state.tab === 'gcode') cam.render();
  update3d();
}

/**
 * Fit to view: cap each sheet drawing's height so the whole card (title, stats, drawing) fits in
 * the pane without scrolling. Full width lets the drawing fill the pane's width instead.
 */
function fitSheets() {
  const pane = $('sheetsPane');
  const fit = state.settings.sheetZoom !== 'width';
  $('sheets').classList.toggle('fit', fit);
  const cs = getComputedStyle(pane);
  const cards = pane.querySelectorAll<HTMLElement>('.sheetCard');
  // The headings above the first sheet count too, so a single sheet shows whole without scrolling.
  const above = cards.length ? cards[0].getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop - parseFloat(cs.paddingTop) : 0;
  const room = pane.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - above;
  for (const card of cards) {
    const svg = card.querySelector<SVGSVGElement>(':scope > svg, :scope > .sheetFig > svg');
    if (!svg) continue;
    svg.style.maxHeight = '';
    if (!fit || !pane.clientHeight) continue;
    // Everything in the card but the drawing, measured with the drawing at its natural size.
    const fig: Element = svg.parentElement === card ? svg : svg.parentElement!;
    // The card's bottom margin, which merges with its group's when it is the group's last card.
    const gap = Math.max(parseFloat(getComputedStyle(card).marginBottom), card.nextElementSibling ? 0 : parseFloat(getComputedStyle(card.parentElement!).marginBottom));
    const chrome = card.getBoundingClientRect().height - fig.getBoundingClientRect().height + gap;
    svg.style.maxHeight = `${Math.max(160, room - chrome)}px`;
  }
}

/**
 * Manual Cut: what to buy, at the top of the layout. One entry per thickness, e.g. "2 sheets of
 * 18 mm, 4 × 8 ft (2438 × 1219 mm)". CNC shows its stock on the G-code tab instead.
 */
function renderStockNeed(cncView: boolean) {
  const el = $('stockNeed');
  const s = view();
  const groups = shownGroups().filter(usedSheets);
  const lost = shownGroups().reduce((a, g) => a + (g.result?.unplaced.length ?? 0), 0);
  el.hidden = cncView || !groups.length;
  if (el.hidden) return;
  const dims = `${fmtLen(s.sheetW, s.units, false)} × ${fmtLen(s.sheetH, s.units)}`;
  // A named preset reads better ("4 × 8 ft"), as long as it is the size the layout was packed for.
  const opt = $<HTMLSelectElement>('sheetPreset').selectedOptions[0];
  const [pw, ph] = (opt?.value ?? '').split('x').map(Number);
  const named = !!opt && opt.value !== 'custom' && Math.abs(pw - s.sheetW) < 0.5 && Math.abs(ph - s.sheetH) < 0.5 && /ft/.test(opt.text);
  const size = named ? `${esc(opt.text.split(' (')[0])} (${dims})` : dims;
  el.innerHTML = '<span class="stockNeedLabel">Stock needed</span>' + groups.map((g) => {
    const n = usedSheets(g);
    return `<span><b>${n} sheet${n === 1 ? '' : 's'}</b> of ${fmtLen(g.thickness, s.units)}, ${size}</span>`;
  }).join('<span class="sep">·</span>')
    + (lost ? `<span class="sep">·</span><b class="warnText">${lost} part${lost === 1 ? '' : 's'} too big for this sheet</b>` : '');
}

/** Say which parts are missing from the sheets because they aren't flat stock, and how to add them. */
function renderSkipped() {
  const skipped = state.parts.filter((p) => !p.isPanel && !state.choices.get(p.id)?.include);
  const note = $('skippedNote');
  note.hidden = !skipped.length;
  if (!skipped.length) return;
  const names = [...new Set(skipped.map((p) => p.name))];
  const shown = names.slice(0, 5).map(esc).join(', ');
  note.innerHTML = `<b>Not on the sheets:</b> ${shown}${names.length > 5 ? ` and ${names.length - 5} more` : ''}. `
    + `${skipped.length === 1 ? "It isn't" : "They aren't"} flat stock. Tick ${skipped.length === 1 ? 'it' : 'them'} under Parts on the Import step to include ${skipped.length === 1 ? 'it' : 'them'}.`;
}

function throughPlan(shapes: PlacedShape[]): ThroughPlan {
  const s = view();
  return throughCuts(shapes.map((p) => ({ key: p.key, regions: p.regions })), s.sheetW, s.sheetH, s.kerf);
}

function throughStats(plan: ThroughPlan, shapes: PlacedShape[]): string {
  const total = shapes.length;
  const lockedNames = [...new Set(plan.locked.map((k) => shapes.find((p) => p.key === k)!.part.name))];
  return `<div class="cutStats">
    <span><b>${plan.cuts.length}</b> through cut${plan.cuts.length === 1 ? '' : 's'}</span>
    <span><b>${plan.freed}</b> of ${total} parts come free with straight cuts</span>
    ${plan.locked.length ? `<span>${plan.locked.length} need a CNC or jigsaw: ${lockedNames.map(esc).join(', ')}</span>` : ''}
  </div>`;
}

/** One line of the through-cut list; the sheet's long side runs left to right. */
function cutText(c: ThroughCut): string {
  const { units } = state.settings;
  const kind = c.vertical ? 'Crosscut' : 'Rip';
  const from = c.vertical ? 'left' : 'bottom';
  return `${kind} ${fmtLen(c.offset, units)} in from the ${from} edge of ${c.piece} (${fmtLen(c.length, units)} long).`;
}

/** Metres or feet of cutting. */
const fmtRun = (mm: number) => (state.settings.units === 'in' ? `${(mm / 304.8).toFixed(1)} ft` : `${(mm / 1000).toFixed(1)} m`);

function cutStats(net?: CutNetwork): string {
  if (!net) return '';
  const saved = 1 - net.length / net.separate.length;
  return `<div class="cutStats">
    <span><b>${net.plunges}</b> plunge${net.plunges === 1 ? '' : 's'} (cuts that start mid-sheet)</span>
    <span><b>${net.strokes.length}</b> passes</span>
    <span><b>${fmtRun(net.length)}</b> of cutting${saved > 0.005 ? ` · ${(saved * 100).toFixed(0)}% less than cutting each part on its own` : ''}</span>
    ${net.sharedLength > 0 ? `<span class="key"><span class="swatch"></span><b>${fmtRun(net.sharedLength)}</b> shared</span>` : ''}
  </div>`;
}

function sheetSvg(shapes: PlacedShape[], cuts: ThroughCut[], net?: CutNetwork, gordix = false, off: PlacedShape[] = []): string {
  const s = view();
  const W = s.sheetW, H = s.sheetH;
  const y = (v: number) => (H - v).toFixed(1);
  const d = (p: Poly) => 'M' + p.map((q) => `${q.x.toFixed(1)},${y(q.y)}`).join('L') + 'Z';
  const pad = Math.max(24, W / 45);
  const out: string[] = [];
  out.push(`<svg viewBox="${-pad} ${-pad} ${W + 2 * pad} ${H + 2 * pad}" role="img" aria-label="Sheet layout"${net ? ' class="cutsOn"' : ''}>`);
  out.push(`<rect class="sheetRect" x="0" y="0" width="${W}" height="${H}"/>`);
  if (s.edgeMargin > 0) out.push(`<rect class="marginRect" x="${s.edgeMargin}" y="${s.edgeMargin}" width="${W - 2 * s.edgeMargin}" height="${H - 2 * s.edgeMargin}"/>`);
  for (const sh of shapes) {
    const path = sh.regions.map((r) => [r.outer, ...r.holes].map(d).join('')).join('');
    out.push(`<path class="piece" data-part="${sh.part.id}" data-key="${sh.key}" d="${path}"><title>${esc(sh.part.name)} — ${fmtLen(sh.part.w, s.units, false)} × ${fmtLen(sh.part.h, s.units)}</title></path>`);
    for (const pk of sh.pockets) {
      out.push(`<path class="pocket" data-key="${sh.key}" d="${pk.regions.map((r) => [r.outer, ...r.holes].map(d).join('')).join('')}"><title>Pocket ${fmtLen(pk.depth, s.units)} deep${pk.side === 'bottom' ? ' (back face)' : ''}</title></path>`);
    }
  }
  if (net) {
    // Plain cuts first, shared runs on top; a ring marks where each plunge starts.
    for (const shared of [false, true]) {
      const segs = net.segments.filter((g) => g.shared === shared);
      if (segs.length) out.push(`<path class="cutSeg${shared ? ' shared' : ''}" d="${segs.map((g) => `M${g.a.x.toFixed(1)},${y(g.a.y)}L${g.b.x.toFixed(1)},${y(g.b.y)}`).join('')}"/>`);
    }
    const leads = net.strokes.flatMap((k) => k.pts.slice(1).map((p, i) => [k.pts[i], p] as const))
      .filter(([a, b]) => !net.segments.some((g) => onSeg(g.a, g.b, a) && onSeg(g.a, g.b, b)));
    if (leads.length) out.push(`<path class="cutSeg" d="${leads.map(([a, b]) => `M${a.x.toFixed(1)},${y(a.y)}L${b.x.toFixed(1)},${y(b.y)}`).join('')}"/>`);
    for (const k of net.strokes) if (k.plunge) out.push(`<circle class="plunge" cx="${k.pts[0].x.toFixed(1)}" cy="${y(k.pts[0].y)}" r="${(W / 220).toFixed(1)}"><title>Plunge</title></circle>`);
  }
  for (const c of cuts) {
    out.push(`<line class="guide d${Math.min(c.depth, 2)}" x1="${c.x1.toFixed(1)}" y1="${y(c.y1)}" x2="${c.x2.toFixed(1)}" y2="${y(c.y2)}"/>`);
    // Numbered badge at the start of each cut: top end of a crosscut, left end of a rip.
    const r = Math.max(11, W / 85);
    const bx = c.vertical ? c.x1 : c.x1 + r * 1.4, by = c.vertical ? c.y2 - r * 1.4 : c.y1;
    out.push(`<circle class="badge" cx="${bx.toFixed(1)}" cy="${y(by)}" r="${r.toFixed(1)}"/><text class="badgeTxt" x="${bx.toFixed(1)}" y="${y(by)}" font-size="${(r * 1.1).toFixed(1)}" text-anchor="middle" dominant-baseline="central">${c.label}</text>`);
  }
  for (const sh of shapes) {
    const bb = bbox(sh.regions.flatMap((r) => r.outer));
    const bw = bb.maxX - bb.minX, bh = bb.maxY - bb.minY;
    const vertical = bh > bw * 1.25;
    const room = vertical ? bh : bw;
    const name = sh.part.name + (sh.copy ? ` #${sh.copy + 1}` : '');
    const size = Math.max(10, Math.min(sh.label.size, (room * 0.9) / Math.max(4, name.length * 0.6), (vertical ? bw : bh) * 0.3));
    const cx = sh.label.x.toFixed(1), cy = y(sh.label.y);
    const rot = vertical ? ` transform="rotate(-90 ${cx} ${cy})"` : '';
    out.push(`<text class="lbl" data-key="${sh.key}" x="${cx}" y="${cy}" font-size="${size.toFixed(1)}" text-anchor="middle"${rot}>${esc(name)}<tspan class="d" x="${cx}" dy="${(size * 1.15).toFixed(1)}" font-size="${(size * 0.8).toFixed(1)}">${fmtLen(sh.part.w, s.units, false)} × ${fmtLen(sh.part.h, s.units, s.units === 'in')}</tspan></text>`);
  }
  // The machine's X and Y from the sheet's lower-left corner: the sheet's X is the machine's X.
  out.push(axesSvg({ x: -pad * 0.5, y: H + pad * 0.5 }, [1, 0], [0, -1], pad));
  out.push('</svg>');
  if (!gordix && !off.length) return out.join('');
  return `<div class="sheetFig">${out.join('')}<div class="sheetSide">${gordix ? gordixBadge() : ''}${trayHtml(off)}</div></div>`;
}

function onSeg(a: Pt, b: Pt, p: Pt) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const L = Math.hypot(dx, dy) || 1;
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (L * L);
  return t > -0.01 && t < 1.01 && Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / L < 0.2;
}

function dxfSheet(gi: number, si: number): DxfSheet {
  const s = view();
  const g = shownGroups()[gi];
  const sh = g.result!.sheets[si];
  const shapes = placedShapes(state.parts, sh.placements, s.shape);
  return {
    w: s.sheetW,
    h: s.sheetH,
    shapes,
    cuts: throughPlan(shapes).cuts,
    strokes: sh.network?.strokes ?? [],
    title: `${g.thickness} mm - sheet ${si + 1}`,
  };
}


// ---------------------------------------------------------------------------
// G-code
// ---------------------------------------------------------------------------

/** Every sheet of the shown layout, with true part shapes whatever the display mode. */
function camSheets(): (CamSheetRef & { gi: number; si: number })[] {
  const s = view();
  return shownGroups().flatMap((g, gi) => (g.result?.sheets ?? []).flatMap((sh, si) => (!sh.placements.length ? [] : [{
    gi, si,
    label: `${g.thickness} mm stock · sheet ${si + 1} of ${g.result!.sheets.length}`,
    name: `Sheet ${si + 1}`,
    group: `${fmtLen(g.thickness, state.settings.units)} stock`,
    folder: `${baseName()}_${g.thickness}mm_sheet${si + 1}`,
    // With several stocks, which one matters more than the bit: a file for thicker stock cuts into the table.
    fileSheet: shownGroups().length > 1 ? `s${si + 1}_${g.thickness}mm` : `s${si + 1}`,
    fileTail: shownGroups().length > 1 ? baseName() : `${g.thickness}mm_${baseName()}`,
    sheet: {
      w: s.sheetW, h: s.sheetH, thickness: g.thickness, kerf: s.kerf, edgeMargin: s.edgeMargin,
      shapes: placedShapes(state.parts, sh.placements, 'true'), title: `${g.thickness} mm sheet ${si + 1}`,
    },
  }])));
}

const cam = new CamWorkspace({
  project: () => baseName(),
  sheets: camSheets,
  stale: isStale,
  settings: () => state.settings.cam,
  units: () => state.settings.units,
  // Only a change to the packing settings touches the layout; other edits just save, so typing in
  // the G-code settings never redraws the panel under the cursor.
  save: () => {
    saveSettings();
    syncControls();
    if (state.shown && packKey(nestSettings()) !== packKey(state.shown.settings)) settingsChanged();
    else updateRepack();
  },
  showLayout: () => showTab('sheets'),
  showExport: () => showTab('export'),
  download: (files) => saveFiles(files.map((f) => ({ type: 'text/plain', ...f }))),
});

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** One sheet's drawing as a file, DXF or SVG, named as the Layout step's buttons name it. */
function exportSheets(): ExportSheet[] {
  return camSheets().map((ref) => {
    const { gi, si } = ref;
    const stem = `${baseName()}_${ref.sheet.thickness}mm_sheet${si + 1}`;
    const drawings: LayoutFile[] = [
      { id: 'dxf', fileName: `${stem}.dxf`, about: `Layout drawing for CAD or CAM, in ${state.settings.dxfUnits === 'in' ? 'inches' : 'mm'}`, type: 'application/dxf',
        text: () => toDxf([dxfSheet(gi, si)], state.settings.dxfUnits) },
      { id: 'svg', fileName: `${stem}.svg`, about: 'Layout drawing as a picture', type: 'image/svg+xml', text: () => toSvg(dxfSheet(gi, si)) },
    ];
    return { ref, drawings };
  });
}

function allSheetsDxf(): LayoutFile {
  return {
    id: 'dxf', fileName: `${baseName()}_all-sheets.dxf`, type: 'application/dxf',
    about: `Every sheet's layout in one drawing, in ${state.settings.dxfUnits === 'in' ? 'inches' : 'mm'}`,
    text: () => toDxf(shownGroups().flatMap((g, gi) => (g.result?.sheets ?? []).flatMap((sh, si) => (sh.placements.length ? [dxfSheet(gi, si)] : []))), state.settings.dxfUnits),
  };
}

/** Object keys in a fixed order, so the same settings always read the same. */
const stable = (v: unknown) => JSON.stringify(v, (_k, o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).sort()) : o));

/** What decides what gets cut: the parts, where each one sits, and the G-code settings. */
function jobKey(): string {
  const s = view();
  // Switching a set-up file on or off doesn't change what is cut, so it isn't part of the job.
  const { library: _library, tablesFile: _tablesFile, dryAir: _air, dryBounds: _bounds, dryPen: _pen, airLift: _lift, penDepth: _depth, ...camJob } = state.settings.cam;
  return stable([
    state.fileName, isCnc() ? camJob : null, s.sheetW, s.sheetH, s.kerf, s.edgeMargin,
    state.parts.map((p) => [p.w, p.h, p.thickness]),
    shownGroups().map((g) => [g.thickness, g.result?.sheets.map((sh) => sh.placements.map((p) => [p.key, p.xform]))]),
  ]);
}

/** The job last seen on the Simulate step, so the Export step can say when it hasn't been looked at. */
let simulatedKey = '';
function markSimulated() {
  if (state.tab === 'simulate' && shownGroups().length && !isStale()) simulatedKey = jobKey();
}

/** Which files the Export step lists, beyond the cutting files. */
function exportOptions(): ExportOptions {
  const s = state.settings;
  const { dryAir, dryBounds, dryPen, airLift, penDepth } = s.cam;
  return { dryAir, dryBounds, dryPen, airLift, penDepth, dxf: s.exportDxf[isCnc() ? 'cnc' : 'saw'], svg: s.exportSvg };
}

const exportView = new ExportView($('exportPane'), $('exportSettings'), {
  options: exportOptions,
  setOption: (name, value) => {
    const s = state.settings;
    if (name === 'dxf') s.exportDxf = { ...s.exportDxf, [isCnc() ? 'cnc' : 'saw']: value as boolean };
    else if (name === 'svg') s.exportSvg = value as boolean;
    else (s.cam as Record<string, unknown>)[name] = value;
    saveSettings();
    exportView.render();
  },
  edgeWarning: () => (isCnc() ? cam.edgeReachWarning(state.settings.cam) : ''),
  status: () => (!state.parts.length ? 'noFile' : !state.packRequested ? 'notPacked' : state.busy ? 'packing' : isOutdated() ? 'stale' : manual.blocked() ? 'clash' : 'ready'),
  cnc: isCnc,
  sheets: exportSheets,
  allSheets: allSheetsDxf,
  key: () => stable([jobKey(), state.settings.units, state.settings.dxfUnits, exportOptions()]),
  simulated: () => simulatedKey === jobKey(),
  settings: () => state.settings.cam,
  project: () => baseName(),
  save: (picked, extra, done) => cam.save(picked, extra, done),
  showLayout: () => showTab('sheets'),
  showSimulate: () => showTab('simulate'),
});

// ---------------------------------------------------------------------------
// 3D
// ---------------------------------------------------------------------------

const view3d = new View3D($('view3d'));
view3d.onProgress = (t) => {
  $<HTMLInputElement>('scrub').value = String(Math.round(t * 1000));
  fillScrub(t);
  if (t >= 1) setPlayState($('play'), false);
};

view3d.onCaption = (text) => {
  $('simCaption').hidden = !text;
  if ($('simCaption').textContent !== text) $('simCaption').textContent = text;
};

view3d.onRiskPause = () => setPlayState($('play'), false);

/** Play the animation from a point on its timeline. */
function playFrom(at: number | null) {
  if (at === null) return;
  view3d.setProgress(at);
  view3d.onProgress(at);
  view3d.play();
  setPlayState($('play'), true);
}

/** The files being run, down the left of the Simulate step. */
const timeline = new SimTimeline($('simTimeline'), { file: (side, i) => playFrom(view3d.fileAt(side, i)), flip: () => playFrom(view3d.flipAt) });
view3d.onMachining = (state) => timeline.update(state);

/** Space between sheets laid side by side in the 3D view, mm. */
const SHEET_GAP = 200;
/** The sheet the two-sided machining is shown on, and what the scene was last built from. */
let simSheet = 0;
let simKey = '';

/** On the Simulate step with two-sided machining on, end the animation with the chosen sheet being cut. */
function updateMachining() {
  if (state.tab !== 'simulate') return;
  const c = state.settings.cam;
  const sheets = isCnc() && c.twoSided ? camSheets() : [];
  if (simSheet >= sheets.length) simSheet = 0;
  const pick = $<HTMLSelectElement>('simSheet');
  pick.hidden = sheets.length < 2;
  pick.innerHTML = sheets.map((r, i) => `<option value="${i}" ${i === simSheet ? 'selected' : ''}>${esc(`${r.name}, ${r.group}`)}</option>`).join('');
  const ref = sheets[simSheet];
  if (!ref) {
    timeline.setEmpty(!isCnc() ? '' : c.twoSided ? 'Pack the parts on the Layout step to see their G-code run here.'
      : 'To watch the G-code run here, tick Machine both sides on the G-code step.');
  }
  // Planning and carving take a moment on a big sheet, so only when something changed.
  const key = ref ? JSON.stringify([simSheet, c, ref.sheet.w, ref.sheet.h, ref.sheet.kerf, ref.sheet.shapes.map((s) => [s.key, s.xform])]) + state.fileName : '';
  if (key === simKey) return;
  simKey = key;
  if (!ref) { view3d.setMachining(null); markFlip(); markRisk(null); return; }
  const [a, b] = planSides(ref.sheet, c);
  const files = exportGroups(ref, [a, b], c).flatMap((g) => g.items).flatMap((item): TimelineFile[] =>
    (item.kind === 'table' ? [{ side: 2, index: 0, item }] : item.kind === 'cut' ? [{ side: item.side === 'b' ? 1 : 0, index: Number(item.id.split('-')[2]), item }] : []));
  timeline.setJob({ title: `${ref.name}, ${ref.group}`, flip: `Flip ${FLIP_NAME[c.flip]}`, files });
  const { w, h } = ref.sheet;
  const table = currentTable(c);
  const support = stockSupport(ref.sheet, c);
  view3d.setMachining({
    support,
    w, h, t: a.job.stock, flip: c.flip, datum: datumOf(c), centre: originPoint({ ...c, origin: 'center' }, w, h), sides: [a.job.files, b.job.files],
    pins: a.info?.pins && a.table && { at: a.info.pins, diameter: c.pinDiameter, depth: c.pinDepth, length: pinLength(a.job.stock, c).shop ?? pinLength(a.job.stock, c).max, table: a.table.file },
    // The belts run to the table's corners; another machine has none, so stand them clear of the sheet.
    anchors: c.machine === 'gordix'
      ? { x: Math.max(w / 2 + 60, (table.S + table.N) / 4), y: Math.max(h / 2 + 60, (table.E + table.W) / 4) }
      : { x: w / 2 + 120, y: h / 2 + 120 },
  }, ref.si * (w + SHEET_GAP), -ref.gi * (h + SHEET_GAP));
  markFlip();
  timeline.setRisks((side, i) => view3d.fileRisks(side, i));
  markRisk(support);
}

/** Paint the timeline red where the machine may tip, and say why in the preview settings. */
function markRisk(support: { edge: number } | null) {
  const zones = view3d.riskZones;
  $('scrubRisk').innerHTML = riskMarks(zones);
  $('previewBox').hidden = view3d.flipAt === null; // only the machining has anything to warn about
  $('riskHint').hidden = !zones.length || !support;
  if (support) $('riskHint').textContent = `Red: the GORDIX is past what this stock can carry and may tip. Put scrap around the stock, or keep parts ${fmtLen(support.edge, state.settings.units)} from its edges.`;
}

/** Show or hide the tipping warnings, as the preview settings say. */
function applyRisk() {
  const on = state.settings.showRisk;
  view3d.showRisk(on);
  // Stopping for a warning that isn't shown would look like a fault, so this needs the one above.
  view3d.pauseOnRisk(on && state.settings.pauseOnRisk);
  $<HTMLInputElement>('pauseOnRisk').disabled = !on;
  for (const id of ['viewPane', 'simTimeline']) $(id).classList.toggle('noRisk', !on);
}

/** The played part of the timeline. The bar is drawn behind the slider so it can carry the red zones. */
function fillScrub(at: number) { $('scrubBar').style.setProperty('--done', `${at * 100}%`); }

/** Put the flip icon over the point on the timeline where the stock turns over. */
function markFlip() {
  const at = view3d.flipAt, mark = $('flipMark');
  mark.hidden = at === null;
  if (at === null) return;
  const { flip } = state.settings.cam;
  mark.style.setProperty('--at', String(at));
  mark.classList.toggle('flipY', flip === 'y');
  mark.dataset.tip = `Stock turns over ${FLIP_NAME[flip]}`;
  mark.setAttribute('aria-label', `Play from the flip, ${FLIP_NAME[flip]}`);
}

function update3d() {
  const s = view();
  const sheets: Sheet3D[] = [];
  const placements: SheetPlacement[] = [];
  const gap = SHEET_GAP;
  shownGroups().forEach((g, gi) => {
    g.result?.sheets.forEach((sh, si) => {
      const idx = sheets.length;
      // Cut the parts out of the sheet, leaving the kerf gap as a groove around each one.
      const cut = offsetRegions(placedShapes(state.parts, sh.placements, 'true').flatMap((p) => p.regions), Math.max(0.3, gapOf(s) / 2 - 0.3));
      const rect = [{ x: 0, y: 0 }, { x: s.sheetW, y: 0 }, { x: s.sheetW, y: s.sheetH }, { x: 0, y: s.sheetH }];
      sheets.push({
        ox: si * (s.sheetW + gap), oy: -gi * (s.sheetH + gap), w: s.sheetW, h: s.sheetH, t: g.thickness,
        label: `${g.thickness} mm · ${si + 1}`, regions: subtract([rect], cut),
      });
      for (const pl of sh.placements) placements.push({ key: `${gi}:${pl.key}`, part: state.parts[pl.partId], xform: pl.xform, sheet: idx });
    });
  });
  view3d.setScene(state.parts, placements, sheets);
  updateMachining();
  markSimulated();
  has3dSheets = sheets.length > 0;
  if (state.tab === '3d') { view3d.pause(); view3d.setProgress(0); }
  autoplay3d();
}

/** Whether the 3D scene has sheets to fly the parts onto. */
let has3dSheets = false;

/** After a file opens, play the parts-onto-sheets animation the first time the 3D tab is in view. */
function autoplay3d() {
  if (!state.autoplayPending || !has3dSheets || state.tab !== 'simulate') return;
  state.autoplayPending = false;
  view3d.setProgress(0);
  setTimeout(() => { view3d.play(); setPlayState($('play'), true); }, 600);
}

// ---------------------------------------------------------------------------

/** Save one file: a "Save as" dialog where the browser has one, otherwise a download. */
function download(name: string, text: string, type: string) {
  void saveFiles([{ name, text, type }]);
}

const baseName = () => state.fileName.replace(/\.(step|stp|dxf)$/i, '') || 'layout';
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// Read before anything saves settings: whether this browser has used the app before.
const returning = (() => { try { return localStorage.getItem(STORE) !== null; } catch { return false; } })();
$('appVersion').textContent = versionLabel();
$('appVersion').addEventListener('click', showWhatsNew);
$('cncMachine').innerHTML = Object.entries(MACHINE_LABELS).map(([id, name]) => `<option value="${id}">${esc(name)}</option>`).join('');
initTips();
bindControls();
syncControls();
render();
if (isCnc()) cncDisclaimer();
restoreAutosave();
whatsNewOnUpdate(returning);
// Expose a loader for scripted testing (e.g. from the browser console).
(window as unknown as { plywooderOpen: typeof openFile }).plywooderOpen = openFile;
