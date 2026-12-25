import type { CamSettings } from './cam';
import { OP_NAME, exportGroups, fmtRun, type CamSheetRef, type ExportItem } from './gcodeExport';
import { runSheetHtml, type RunSheetInput } from './runSheet';
import { tip } from './tip';
import { planSides, type SideJob } from './twoSided';

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** `folder` is set when several sheets are exported together, so each gets its own. */
export type PickedSheet = { ref: CamSheetRef; items: ExportItem[]; folder?: string };

/** A drawing of the layout. The text is only written when it is asked for. */
export type LayoutFile = { id: 'dxf' | 'svg'; fileName: string; about: string; type: string; text: () => string };
export type ExportSheet = { ref: CamSheetRef; drawings: LayoutFile[] };

/** The files that are only listed when switched on, and what goes into them. */
export type ExportOptions = { dryAir: boolean; dryBounds: boolean; dryPen: boolean; dxf: boolean; svg: boolean; airLift: number; penDepth: number };

export type ExportHost = {
  options: () => ExportOptions;
  setOption: (name: keyof ExportOptions, value: boolean | number) => void;
  /** A warning about set-up files that can't reach the stock's edge, or ''. */
  edgeWarning: () => string;
  /** Why there is nothing to export yet, or `ready`. */
  status: () => 'noFile' | 'notPacked' | 'packing' | 'stale' | 'ready';
  cnc: () => boolean;
  sheets: () => ExportSheet[];
  allSheets: () => LayoutFile;
  /** Changes whenever the layout or anything that goes into the files does. */
  key: () => string;
  /** Whether the Simulate step has shown the layout and settings as they are now. */
  simulated: () => boolean;
  settings: () => CamSettings;
  project: () => string;
  /** Save the files and `extra`, after any warning about them. Calls `done` once they are saved, not when it's cancelled. */
  save: (picked: PickedSheet[], extra: { name: string; text: string; type: string; folder?: string }[], done: () => void) => void;
  showLayout: () => void;
  showSimulate: () => void;
};

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** One row of the table: a G-code file or a layout drawing. */
type File = {
  /** Stays the same across replans, so a tick stays with its file. */
  key: string;
  fileName: string;
  what: string;
  bit: string;
  seconds?: number;
  item?: ExportItem;
  drawing?: LayoutFile;
};
type Group = { id: string; title: string; hint: string; files: File[] };
/** One sheet's rows, or (without `ref`) the files that cover every sheet. `groups` is null until planned. */
type Block = { ref?: CamSheetRef; name: string; drawings: LayoutFile[]; sides: SideJob[]; groups: Group[] | null; warnings: string[] };

/** The groups that make the parts, as against setting up, rehearsing and drawings. */
const isCutting = (group: string) => group === 'cut' || group === 'a' || group === 'b';

/** A sheet's rows come in three parts, so what makes the parts stands apart from getting ready for it. */
const SECTIONS = [
  { id: 'cut', title: 'Cutting', hint: 'These make the parts. Run them in the order of their numbers.' },
  { id: 'setup', title: 'Set up and rehearsal', hint: 'To run before cutting. Nothing is cut.' },
  { id: 'draw', title: 'Layout drawings', hint: 'For CAD, CAM or printing, not to run on the machine.' },
];
const sectionOf = (group: string) => (isCutting(group) || group === 'none' ? 'cut' : group === 'place' || group === 'air' ? 'setup' : 'draw');

/** A G-code file's place in the list, by what it is rather than by its number in the run. */
function itemKeys(items: ExportItem[]): string[] {
  const seen = new Map<string, number>();
  return items.map((it) => {
    if (it.kind !== 'cut' && it.kind !== 'air') return it.id;
    const base = `${it.kind}-${it.side}|${it.bit}|${it.ops.join()}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}|${n}`;
  });
}

/** What a file does, in words. The bit has its own column, so cutting files are named by their work. */
function describe(it: ExportItem): string {
  const ops = it.ops.map((o) => OP_NAME[o]).join(', ');
  if (it.kind === 'cut') return ops;
  if (it.kind === 'air') return `Rehearsal above the material: ${ops}`;
  return `${it.title}. ${it.note}`;
}

/**
 * The Export step: a table of every file the layout can be saved as, grouped by sheet, with a tick
 * on each file, group and sheet. The sidebar switches set-up files and drawings on and off. It opens with the G-code files of the sheet that was on screen
 * ticked, or for a saw the layout's DXF. The sheets are planned one at a time.
 */
export class ExportView {
  private blocks: Block[] = [];
  /** What the user ticked or unticked, by file. Everything else follows the defaults. */
  private choices = new Map<string, boolean>();
  /** Sheets the user wants cut, so a side or bit that appears after a change starts ticked too. */
  private cutting = new Map<string, boolean>();
  /** Whether each sheet's rows are showing, where the user has said. */
  private opened = new Map<string, boolean>();
  /** Whether the run sheet goes with the files. Kept while the app is open. */
  private runSheet = true;
  /** The sheet whose cutting files start ticked. */
  private primary = 0;
  private key = '';
  /** Counts replans, so an older one stops when a newer one starts. */
  private generation = 0;
  private saved = '';

  constructor(private root: HTMLElement, private side: HTMLElement, private host: ExportHost) {
    side.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement;
      const name = el.dataset.o as keyof ExportOptions | undefined;
      if (!name) return;
      if (el.type === 'checkbox') this.host.setOption(name, el.checked);
      else if (Number.isFinite(parseFloat(el.value))) this.host.setOption(name, Math.max(0, parseFloat(el.value)));
    });
    root.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act], [data-toggle]');
      if (!el) return;
      const { act, toggle } = el.dataset;
      if (toggle !== undefined) this.setOpen(Number(toggle), el.getAttribute('aria-expanded') !== 'true');
      else if (act === 'export') this.export();
      else if (act === 'warnings') this.showWarnings();
      else if (act === 'layout') this.host.showLayout();
      else if (act === 'simulate') this.host.showSimulate();
    });
    root.addEventListener('change', (e) => this.toggle(e.target as HTMLInputElement));
  }

  /** Forget what was ticked: it belonged to another file. */
  reset() {
    this.choices.clear();
    this.cutting.clear();
    this.opened.clear();
    this.blocks = [];
    this.key = '';
    this.saved = '';
    this.generation++;
  }

  /** Arrive on the step, with sheet `current` the one last looked at. */
  show(current: number) {
    if (!this.choices.size) this.primary = current;
    this.saved = '';
    this.render();
  }

  /** Redraw, planning again if the layout or settings have changed. */
  render() {
    this.drawSide();
    const status = this.host.status();
    // While packing, keep the last table: it is replaced when the new layout arrives.
    if (status === 'noFile' || status === 'notPacked') return this.empty(status);
    const key = this.host.key();
    const replan = key !== this.key;
    if (replan) {
      this.key = key;
      this.saved = '';
      this.plan();
    }
    if (!this.blocks.length) return this.empty(status === 'packing' ? 'packing' : 'noSheets');
    this.draw();
    if (replan) void this.planRest(this.generation);
  }

  /** The sidebar: switches for the files beyond the cutting files. */
  private drawSide() {
    const o = this.host.options();
    const cfg = this.host.settings();
    const focused = this.side.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.o : undefined;
    const check = (name: keyof ExportOptions, label: string, help: string, art?: string) =>
      `<label class="check"><input type="checkbox" data-o="${name}" ${o[name] ? 'checked' : ''}/> ${label} ${tip(help, art)}</label>`;
    const num = (name: keyof ExportOptions, label: string, min: number, help?: string) =>
      `<label><span>${label}${help ? ` ${tip(help)}` : ''}</span><input type="number" data-o="${name}" value="${o[name]}" min="${min}" step="any"/></label>`;
    const gordix = cfg.machine === 'gordix';
    const setUp = !this.host.cnc() ? '' : `<section>
        <h2>Set up and rehearsal</h2>
        ${this.host.edgeWarning()}
        ${check('dryAir', 'Air cut', `The cutting files ${gordix ? 'with the bit kept at the safe height' : 'raised'}, so the whole job runs in the air and nothing touches the material. Laser label files are left out.`, 'air')}
        ${o.dryAir && !gordix ? num('airLift', 'Air cut height (mm)', 1) : ''}
        ${check('dryBounds', 'Bounds', `A file that moves the bit to the ${cfg.twoSided ? "stock's datum corner, for each side," : "stock sheet's lower-left corner"} at safe height and stops there, with nothing switched on, so you can line the stock's corner up under it.`, 'bounds')}
        ${check('dryPen', 'Stock edge with pen', `A pen plotter file that draws ${cfg.twoSided ? "the stock sheet's whole outline. Draw it once under the stock before side A; the same lines check the stock after the flip." : "the stock sheet's left edge, with 10 cm of its top and bottom edges, so you can place the stock against it."} Edges past the GORDIX's reach are left out. Put a pen in the machine and zero Z with its tip touching the surface. Nothing is cut.`, 'penBounds')}
        ${o.dryPen ? num('penDepth', 'Pen depth below Z0 (mm)', 0, 'How far the pen file pushes the pen below Z0 so it presses on the material. Raise it if the line is faint or missing; a spring-loaded pen holder takes up the extra.') : ''}
      </section>`;
    this.side.innerHTML = `${setUp}<section>
        <h2>Layout drawings</h2>
        ${check('dxf', 'DXF', 'The layout for CAD or CAM, one file per sheet and one of every sheet together.')}
        ${check('svg', 'SVG', 'A picture of each sheet, for printing or viewing.')}
      </section>`;
    if (focused) this.side.querySelector<HTMLElement>(`[data-o="${focused}"]`)?.focus({ preventScroll: true });
  }

  private empty(why: 'noFile' | 'notPacked' | 'packing' | 'noSheets') {
    this.key = '';
    this.generation++;
    const [title, text] = {
      noFile: ['Open a STEP or DXF file to get started', 'Each solid or closed outline becomes a part. Start on step 1, Import.'],
      notPacked: ['Nothing to export yet', 'Pack the parts on the Layout step, then pick your files here.'],
      packing: ['Packing…', 'The files appear here when the parts are on their sheets.'],
      noSheets: ['No sheets to export', 'No parts are on a sheet. Check the Parts list and the sheet size.'],
    }[why];
    this.root.innerHTML = `<div class="exportScroll"><div class="empty"><h2>${title}</h2><p>${text}</p>${
      why === 'notPacked' || why === 'noSheets' ? '<button type="button" class="primary" data-act="layout">Go to Layout</button>' : ''}</div></div>`;
  }

  // ---------------------------------------------------------------------------
  // Planning
  // ---------------------------------------------------------------------------

  private plan() {
    this.generation++;
    const sheets = this.host.sheets();
    if (this.primary >= sheets.length) this.primary = 0;
    this.blocks = sheets.map(({ ref, drawings }) => ({ ref, name: `${ref.group} · ${ref.name}`, drawings, sides: [], groups: null, warnings: [] }));
    if (!this.blocks.length) return;
    if (this.host.cnc()) this.planBlock(this.primary);
    else this.blocks.forEach((_, i) => this.planBlock(i));
    if (this.blocks.length > 1 && this.host.options().dxf) {
      const all = this.host.allSheets();
      this.blocks.push({
        name: 'All sheets', drawings: [], sides: [], warnings: [],
        groups: [{ id: 'all', title: 'Combined drawing', hint: '', files: [this.drawing('all', all)] }],
      });
    }
  }

  private drawing(sheet: string, d: LayoutFile): File {
    return { key: `${sheet}/${d.id}`, fileName: d.fileName, what: d.about, bit: '', drawing: d };
  }

  private planBlock(i: number) {
    const block = this.blocks[i];
    const ref = block.ref!;
    const groups: Group[] = [];
    if (this.host.cnc()) {
      const cfg = this.host.settings();
      const sides = block.sides = planSides(ref.sheet, cfg);
      block.warnings = sides.flatMap((s) => s.job.warnings.map((w) => (s.info ? `Side ${s.info.side.toUpperCase()}: ${w}` : w)));
      // The set-up files are only offered when switched on in the sidebar.
      const wanted = { cut: true, table: true, air: cfg.dryAir, bounds: cfg.dryBounds, pen: cfg.dryPen };
      const planned = exportGroups(ref, sides, cfg)
        .map((g) => ({ ...g, items: g.items.filter((it) => wanted[it.kind]) }))
        .filter((g) => g.items.length || (g.id !== 'place' && g.id !== 'air'));
      const keys = itemKeys(planned.flatMap((g) => g.items));
      let n = 0;
      for (const g of planned) {
        groups.push({
          id: g.id, title: g.title, hint: g.hint,
          files: g.items.map((it) => ({
            key: `${ref.folder}/${keys[n++]}`, fileName: it.fileName, what: describe(it),
            bit: it.bit === 'laser' ? 'Laser module' : it.bit ?? (it.kind === 'pen' ? 'Pen' : ''), seconds: it.seconds, item: it,
          })),
        });
      }
      if (!planned.length) groups.push({ id: 'none', title: 'G-code', hint: 'Nothing to cut on this sheet.', files: [] });
    }
    const options = this.host.options();
    const drawings = block.drawings.filter((d) => options[d.id]);
    if (drawings.length) groups.push({ id: 'draw', title: 'Layout drawings', hint: '', files: drawings.map((d) => this.drawing(ref.folder, d)) });
    block.groups = groups;
  }

  /** Plan the other sheets, letting the page breathe between them. */
  private async planRest(generation: number) {
    for (let i = 0; i < this.blocks.length; i++) {
      if (this.blocks[i].groups) continue;
      await new Promise((r) => setTimeout(r, 0));
      if (this.generation !== generation) return; // replanned meanwhile
      this.planBlock(i);
      this.draw();
    }
  }

  // ---------------------------------------------------------------------------
  // Ticks
  // ---------------------------------------------------------------------------

  /** Whether a file is ticked: the user's choice, or else the default. */
  private isOn(block: number, group: string, file: File): boolean {
    const chosen = this.choices.get(file.key);
    if (chosen !== undefined) return chosen;
    // Set-up files are only listed when switched on, so they start ticked wherever the cutting files do.
    if (file.item) return (this.cutting.get(this.blocks[block].ref!.folder) ?? block === this.primary);
    // Switched-on drawings start ticked; for DXF, the one of everything rather than each sheet's.
    return file.drawing?.id === 'svg' || (file.drawing?.id === 'dxf' && (group === 'all' || this.blocks.length === 1));
  }

  /** Every file, with the block and group it is in. */
  private files() {
    return this.blocks.flatMap((b, block) => (b.groups ?? []).flatMap((g) => g.files.map((file) => ({ block, group: g.id, file, on: this.isOn(block, g.id, file) }))));
  }

  /** The files a checkbox stands for. */
  private under(el: HTMLInputElement) {
    const { pick, group, section, sheetPick, bulk } = el.dataset;
    return this.files().filter((f) => (pick !== undefined ? f.file.key === pick
      : group !== undefined ? `${f.block}/${f.group}` === group
        : section !== undefined ? `${f.block}/${sectionOf(f.group)}` === section
        : sheetPick !== undefined ? f.block === Number(sheetPick)
          : bulk !== undefined && f.group === bulk));
  }

  private toggle(el: HTMLInputElement) {
    if (el.dataset.run !== undefined) this.runSheet = el.checked;
    const under = this.under(el);
    for (const { file } of under) this.choices.set(file.key, el.checked);
    const touched = new Set(under.filter((f) => isCutting(f.group)).map((f) => f.block));
    for (const i of touched) this.cutting.set(this.blocks[i].ref!.folder, this.files().some((f) => f.block === i && isCutting(f.group) && f.on));
    this.saved = '';
    this.sync();
  }

  private isOpen(i: number) {
    const b = this.blocks[i];
    return !b.ref || (this.opened.get(b.ref.folder) ?? (!this.host.cnc() || i === this.primary));
  }

  private setOpen(i: number, open: boolean) {
    this.opened.set(this.blocks[i].ref!.folder, open);
    const body = this.root.querySelector<HTMLElement>(`[data-block="${i}"]`)!;
    body.querySelector('[data-toggle]')!.setAttribute('aria-expanded', String(open));
    for (const tr of body.querySelectorAll<HTMLElement>('.xSection, .xGroup, .xFile')) tr.hidden = !open;
  }

  // ---------------------------------------------------------------------------
  // Drawing
  // ---------------------------------------------------------------------------

  private draw() {
    const status = this.host.status();
    const cnc = this.host.cnc();
    const sheets = this.blocks.filter((b) => b.ref).length;
    const planned = this.blocks.every((b) => b.groups);
    const scroll = this.root.querySelector('.exportScroll')?.scrollTop ?? 0;
    const focused = this.root.contains(document.activeElement) ? this.focusSelector(document.activeElement as HTMLElement) : '';

    const notice = status !== 'ready'
      ? `<div class="notice warn exportNotice" role="status"><span><b>Nothing can be exported.</b> ${status === 'packing' ? 'The parts are being packed.' : 'The layout is out of date. Repack it first.'}</span></div>`
      : this.host.simulated() ? ''
        : `<div class="notice warn exportNotice" role="alert"><span><b>Not simulated yet.</b> You haven't opened Simulate for this layout${cnc ? ' and these G-code settings' : ''}. Look it over there before you export.</span>
          <button type="button" class="primary" data-act="simulate">Open Simulate</button></div>`;

    const titles = new Map(this.blocks.flatMap((b) => (b.ref ? b.groups ?? [] : []).filter((g) => g.files.length).map((g) => [g.id, g.title] as const)));
    const none = planned && !this.files().length;
    const bulk = sheets < 2 || none ? '' : `<div class="exportBulk" role="group" aria-label="Every sheet">${planned
      ? `<b>On all ${sheets} sheets</b>${[...titles].map(([id, title]) => `<label><input type="checkbox" data-bulk="${id}"/> ${esc(title)}</label>`).join('')}`
      : '<small class="hint">Planning the other sheets…</small>'}</div>`;

    this.root.innerHTML = `<div class="exportScroll">${notice}${bulk}
        ${none ? '<div class="empty"><h2>No files switched on</h2><p>Turn on DXF or SVG in the sidebar.</p></div>' : `<table class="exportTable ${status === 'ready' ? '' : 'stale'}">
          <thead><tr><th class="xTick" aria-label="Export"></th><th>File</th><th>What it does</th><th>Bit</th><th>Time</th></tr></thead>
          ${this.blocks.map((b, i) => this.blockHtml(b, i)).join('')}
        </table>`}
      </div>
      <footer class="exportFoot">
        ${cnc ? `<label class="exportRun"><input type="checkbox" data-run/>
          <span><b>Run sheet</b><small>A printable checklist: which file to run, which bit to load, when to zero and when to flip.</small></span></label>` : ''}
        <div class="exportGo">
          <div class="exportNotes">
            <button type="button" class="linkBtn exportWarnings" data-act="warnings" hidden></button>
            <small class="hint" id="exportCount" aria-live="polite"></small>
          </div>
          <button type="button" class="primary" data-act="export"></button>
        </div>
      </footer>`;
    this.root.querySelector('.exportScroll')!.scrollTop = scroll;
    this.sync();
    if (focused) this.root.querySelector<HTMLElement>(focused)?.focus({ preventScroll: true });
  }

  /** How to find the focused control again after a redraw. */
  private focusSelector(el: HTMLElement) {
    const attr = ['data-pick', 'data-group', 'data-section', 'data-sheet-pick', 'data-bulk', 'data-run', 'data-toggle', 'data-act'].find((a) => el.hasAttribute(a));
    return attr ? `[${attr}="${CSS.escape(el.getAttribute(attr)!)}"]` : '';
  }

  private blockHtml(b: Block, i: number) {
    const open = this.isOpen(i);
    const hide = open ? '' : 'hidden';
    const cell = (label: string, value: string, cls = '') => `<td ${cls} data-label="${label}" ${value ? '' : 'data-empty'}>${value ? esc(value) : '—'}</td>`;
    const file = (f: File, n: string, section: string) => `<tr class="xFile x-${section}" ${hide}>
        <td class="xTick"><input type="checkbox" id="x${n}" data-pick="${esc(f.key)}"/></td>
        <td class="xName"><label for="x${n}">${esc(f.fileName)}</label></td>
        <td>${esc(f.what)}</td>
        ${cell('Bit', f.bit)}
        ${cell('Time', f.seconds === undefined ? '' : fmtRun(f.seconds), 'class="xTime"')}
      </tr>`;
    const sections = SECTIONS.map((sec) => {
      const groups = (b.groups ?? []).filter((g) => sectionOf(g.id) === sec.id);
      if (!groups.length) return '';
      const rows = groups.map((g, gi) => {
        // A part with one plain group needs no second heading under its own.
        const head = groups.length === 1 && !g.hint ? '' : `<tr class="xGroup" ${hide}>
          <td class="xTick"><input type="checkbox" data-group="${i}/${g.id}" aria-label="${esc(`${g.title}, ${b.name}`)}" ${g.files.length ? '' : 'disabled'}/></td>
          <th colspan="4">${esc(g.title)}${g.hint ? `<small>${esc(g.hint)}</small>` : ''}</th>
        </tr>`;
        return head + g.files.map((f, fi) => file(f, `${i}-${sec.id}-${gi}-${fi}`, sec.id)).join('');
      }).join('');
      return `<tr class="xSection x-${sec.id}" ${hide}>
        <td class="xTick"><input type="checkbox" data-section="${i}/${sec.id}" aria-label="${esc(`${sec.title}, ${b.name}`)}" ${groups.some((g) => g.files.length) ? '' : 'disabled'}/></td>
        <th colspan="4"><span class="xSectionName">${sec.title}</span><small>${sec.hint}</small></th>
      </tr>${rows}`;
    }).join('');
    return `<tbody data-block="${i}">
      <tr class="xSheet">
        <td class="xTick"><input type="checkbox" data-sheet-pick="${i}" aria-label="Every file of ${esc(b.name)}" ${b.groups ? '' : 'disabled'}/></td>
        <th colspan="4"><span class="xSheetHead">${b.ref ? `<button type="button" data-toggle="${i}" aria-expanded="${open}">${esc(b.name)}</button>` : esc(b.name)}
          ${b.warnings.length ? `<span class="exportWarnCount">${plural(b.warnings.length, 'warning')}</span>` : ''}<small data-count="${i}">${b.groups ? '' : 'Planning…'}</small></span></th>
      </tr>
      ${b.warnings.length ? `<tr class="xWarn"><td class="xTick"></td><td colspan="4"><div class="warn">${b.warnings.map(esc).join('<br>')}</div></td></tr>` : ''}
      ${sections}
    </tbody>`;
  }

  /** Bring every checkbox, count and the export button in line with what is ticked. */
  private sync() {
    for (const el of this.root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not([data-run])')) {
      const under = this.under(el);
      const on = under.filter((f) => f.on).length;
      el.checked = on > 0 && on === under.length;
      el.indeterminate = on > 0 && on < under.length;
    }
    const files = this.files();
    this.blocks.forEach((b, i) => {
      if (!b.groups || !this.root.querySelector(`[data-count="${i}"]`)) return;
      const all = files.filter((f) => f.block === i);
      this.root.querySelector(`[data-count="${i}"]`)!.textContent = `${all.filter((f) => f.on).length} of ${plural(all.length, 'file')}`;
    });
    const picked = files.filter((f) => f.on);
    const gcode = new Set(picked.filter((f) => f.file.item).map((f) => f.block));
    const run = this.root.querySelector<HTMLInputElement>('[data-run]');
    if (run) {
      run.checked = this.runSheet;
      run.disabled = !gcode.size;
    }
    const warned = [...gcode].reduce((t, i) => t + this.blocks[i].warnings.length, 0);
    const warn = this.root.querySelector<HTMLElement>('.exportWarnings')!;
    warn.hidden = !warned;
    warn.textContent = `${plural(warned, 'warning')} on ${gcode.size === 1 ? 'this sheet' : 'these sheets'}`;
    const n = picked.length + (this.runSheet && gcode.size ? 1 : 0);
    const status = this.host.status();
    const planned = this.blocks.every((b) => b.groups);
    const btn = this.root.querySelector<HTMLButtonElement>('[data-act="export"]')!;
    btn.disabled = !n || !planned || status !== 'ready';
    btn.textContent = n ? `Export ${plural(n, 'file')}` : 'Export';
    this.root.querySelector('#exportCount')!.textContent = status !== 'ready' ? ''
      : !planned ? 'Planning the other sheets…'
        : this.saved ? this.saved
          : !n ? 'Tick the files you want.'
            : n > 1 && 'showDirectoryPicker' in window ? (gcode.size > 1 ? 'You pick one folder. Each sheet gets its own inside it.' : 'You pick one folder for all of them.') : '';
  }

  /** Open every ticked sheet that has warnings, and go to the first. */
  private showWarnings() {
    const at = [...new Set(this.files().filter((f) => f.on && f.file.item && this.blocks[f.block].warnings.length).map((f) => f.block))];
    for (const i of at) this.setOpen(i, true);
    const body = this.root.querySelector<HTMLElement>(`[data-block="${at[0]}"]`);
    body?.scrollIntoView({ block: 'start' });
    body?.querySelector<HTMLElement>('[data-toggle]')?.focus({ preventScroll: true });
  }

  private export() {
    // Checked again here: nothing may be saved from a layout that no longer matches the settings.
    if (this.host.status() !== 'ready' || this.blocks.some((b) => !b.groups) || this.host.key() !== this.key) return;
    const picked = this.files().filter((f) => f.on);
    if (!picked.length) return;
    const gcodeAt = [...new Set(picked.filter((f) => f.file.item).map((f) => f.block))];
    const folder = (i: number) => (gcodeAt.length > 1 ? this.blocks[i].ref?.folder : undefined);
    const sheets = gcodeAt.map((i): RunSheetInput => {
      const b = this.blocks[i];
      return {
        ref: b.ref!, sides: b.sides, warnings: b.warnings, folder: folder(i),
        all: b.groups!.flatMap((g) => g.files.flatMap((f) => f.item ?? [])),
        picked: picked.flatMap((f) => (f.block === i ? f.file.item ?? [] : [])),
      };
    });
    const project = this.host.project();
    const extra = [
      ...(this.runSheet && sheets.length
        ? [{ name: `${project}_run-sheet.html`, text: runSheetHtml(project, sheets, this.host.settings()), type: 'text/html' }] : []),
      ...picked.flatMap(({ block, file: { drawing: d } }) => (d ? [{ name: d.fileName, text: d.text(), type: d.type, folder: folder(block) }] : [])),
    ];
    const total = extra.length + sheets.reduce((t, s) => t + s.picked.length, 0);
    this.host.save(sheets.map((s) => ({ ref: s.ref, items: s.picked, folder: s.folder })), extra, () => {
      this.saved = `Exported ${plural(total, 'file')}.`;
      if (this.root.querySelector('#exportCount')) this.sync();
    });
  }
}
