import type { CamSettings } from './cam';
import { OP_NAME, exportGroups, fmtRun, type CamSheetRef, type ExportGroup, type ExportItem } from './gcodeExport';
import { icon } from './icons';
import { runSheetHtml } from './runSheet';
import { planSides, type SideJob } from './twoSided';

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** `folder` is set when several sheets are exported together, so each gets its own. */
export type PickedSheet = { ref: CamSheetRef; items: ExportItem[]; folder?: string };

export type ExportHost = {
  sheets: () => CamSheetRef[];
  settings: () => CamSettings;
  project: () => string;
  /** Save the files and `extra`, after any warning about them. Calls `done` once they are saved, not when it's cancelled. */
  save: (picked: PickedSheet[], extra: { name: string; text: string; type: string }[], done: () => void) => void;
};

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

type Row = { ref: CamSheetRef; sides: SideJob[]; groups: ExportGroup[] | null; warnings: string[] };

/**
 * The export dialog: sheet, then group (side A, side B, stock placement, air cut), then file, with a
 * checkbox at every level. It opens with the cutting files of the sheet on screen ticked. The
 * other sheets are planned one at a time once it is open.
 */
export class ExportModal {
  private root: HTMLElement | null = null;
  private rows: Row[] = [];
  /** Ticked files, as `sheet/item`. */
  private picked = new Set<string>();
  /** Whether the run sheet goes with the files. Kept while the app is open. */
  private runSheet = true;
  private opener: HTMLElement | null = null;

  constructor(private host: ExportHost) {}

  open(current: number) {
    if (this.root) return;
    this.opener = document.activeElement as HTMLElement | null;
    this.rows = this.host.sheets().map((ref) => ({ ref, sides: [], groups: null, warnings: [] }));
    if (!this.rows[current]) return;
    this.picked.clear();
    this.planRow(current);
    for (const g of this.rows[current].groups!) {
      if (g.id !== 'place' && g.id !== 'air') for (const it of g.items) this.picked.add(`${current}/${it.id}`);
    }

    const root = this.root = document.createElement('div');
    root.className = 'modal';
    root.innerHTML = `<div class="modalBox exportBox" role="dialog" aria-modal="true" aria-labelledby="exportTitle">
        <header class="modalHead">
          <h2 id="exportTitle">Export G-code</h2>
          <button type="button" class="ghost" data-act="close" aria-label="Close">${icon('close')}</button>
        </header>
        <div class="exportBulk" role="group" aria-label="Every sheet" hidden></div>
        <div class="exportBody">${this.rows.map((_, i) => `<details class="exportSheet" data-row="${i}" ${i === current ? 'open' : ''}></details>`).join('')}</div>
        <label class="exportRun"><input type="checkbox" data-run/>
          <span><b>Run sheet</b><small>A printable checklist: which file to run, which bit to load, when to zero and when to flip.</small></span></label>
        <footer class="modalFoot">
          <div class="exportNotes">
            <button type="button" class="linkBtn exportWarnings" data-act="warnings" hidden></button>
            <small class="hint" id="exportCount" aria-live="polite"></small>
          </div>
          <span>
            <button type="button" class="ghost" data-act="close">Cancel</button>
            <button type="button" class="primary" data-act="export"></button>
          </span>
        </footer>
      </div>`;
    document.body.appendChild(root);
    root.addEventListener('mousedown', (e) => { if (e.target === root) this.close(); });
    root.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'close') this.close();
      else if (act === 'export') this.export();
      else if (act === 'warnings') this.showWarnings();
    });
    root.addEventListener('change', (e) => this.toggle(e.target as HTMLInputElement));
    document.addEventListener('keydown', this.onKey);
    this.rows.forEach((_, i) => this.renderRow(i));
    this.renderBulk();
    this.sync();
    root.querySelector('.exportSheet[open]')?.scrollIntoView({ block: 'nearest' });
    root.querySelector<HTMLElement>('[data-act="export"]')!.focus();
    void this.planRest(root);
  }

  close() {
    if (!this.root) return;
    document.removeEventListener('keydown', this.onKey);
    this.root?.remove();
    this.root = null;
    this.rows = [];
    this.opener?.focus();
  }

  /** Escape closes the dialog on top, so leave it alone while a warning is open over this one. */
  private onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !this.root?.nextElementSibling?.classList.contains('modal')) this.close();
  };

  private planRow(i: number) {
    const row = this.rows[i];
    const cfg = this.host.settings();
    const sides = planSides(row.ref.sheet, cfg);
    row.sides = sides;
    row.groups = exportGroups(row.ref, sides, cfg);
    row.warnings = sides.flatMap((s) => s.job.warnings.map((w) => (s.info ? `Side ${s.info.side.toUpperCase()}: ${w}` : w)));
  }

  /** Plan the sheets that aren't on screen, letting the page breathe between them. */
  private async planRest(root: HTMLElement) {
    for (let i = 0; i < this.rows.length; i++) {
      if (this.rows[i].groups) continue;
      await new Promise((r) => setTimeout(r, 0));
      if (this.root !== root) return; // closed meanwhile
      this.planRow(i);
      this.renderRow(i);
      this.sync();
    }
    this.renderBulk();
    this.sync();
  }

  private renderRow(i: number) {
    const { ref, groups, warnings } = this.rows[i];
    const el = this.root!.querySelector<HTMLElement>(`[data-row="${i}"]`)!;
    const name = `${ref.group} · ${ref.name}`;
    const file = (it: ExportItem) => {
      const about = [it.ops.map((o) => OP_NAME[o]).join(', '), it.seconds === undefined ? '' : fmtRun(it.seconds), it.note].filter(Boolean).join(' · ');
      return `<label class="exportFile"><input type="checkbox" data-pick="${i}/${it.id}"/>
        <span><b>${esc(it.title)}</b><small>${esc(about)}</small><small class="exportName">${esc(it.fileName)}</small></span></label>`;
    };
    const body = !groups ? '' : groups.map((g) => `<div class="exportGroup">
        <label class="exportGroupHead"><input type="checkbox" data-group="${i}/${g.id}" ${g.items.length ? '' : 'disabled'}/>
          <span><b>${esc(g.title)}</b>${g.hint ? `<small>${esc(g.hint)}</small>` : ''}</span></label>
        ${g.items.map(file).join('')}
      </div>`).join('') || '<p class="hint">Nothing to cut on this sheet.</p>';
    el.innerHTML = `<summary><input type="checkbox" data-sheet-pick="${i}" aria-label="Every file of ${esc(name)}" ${groups?.length ? '' : 'disabled'}/>
        <b>${esc(name)}</b>${warnings.length ? `<span class="exportWarnCount">${plural(warnings.length, 'warning')}</span>` : ''}<small data-row-count="${i}">${groups ? '' : 'Planning…'}</small></summary>
      ${warnings.length ? `<div class="warn">${warnings.map(esc).join('<br>')}</div>` : ''}${body}`;
  }

  /** With several sheets, one checkbox per group ticks it on all of them. Shown once all are planned. */
  private renderBulk() {
    const bar = this.root!.querySelector<HTMLElement>('.exportBulk')!;
    if (this.rows.length < 2) return;
    bar.hidden = false;
    if (this.rows.some((r) => !r.groups)) { bar.innerHTML = '<small class="hint">Planning the other sheets…</small>'; return; }
    const titles = new Map(this.rows.flatMap((r) => r.groups!.filter((g) => g.items.length).map((g) => [g.id, g.title] as const)));
    bar.innerHTML = `<b>On all ${this.rows.length} sheets</b>${[...titles].map(([id, title]) =>
      `<label><input type="checkbox" data-bulk="${id}"/> ${esc(title)}</label>`).join('')}`;
  }

  /** The files a checkbox stands for. */
  private keys(el: HTMLInputElement): string[] {
    const { pick, group, sheetPick, bulk } = el.dataset;
    if (pick) return [pick];
    const of = (i: number, id?: string) => (this.rows[i].groups ?? []).filter((g) => !id || g.id === id).flatMap((g) => g.items.map((it) => `${i}/${it.id}`));
    if (group) { const [i, id] = group.split('/'); return of(Number(i), id); }
    if (sheetPick) return of(Number(sheetPick));
    if (bulk) return this.rows.flatMap((_, i) => of(i, bulk));
    return [];
  }

  private toggle(el: HTMLInputElement) {
    if (el.dataset.run !== undefined) this.runSheet = el.checked;
    for (const k of this.keys(el)) if (el.checked) this.picked.add(k); else this.picked.delete(k);
    this.sync();
  }

  /** Bring every checkbox, count and the export button in line with what is ticked. */
  private sync() {
    const root = this.root!;
    for (const el of root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not([data-run])')) {
      const keys = this.keys(el);
      const on = keys.filter((k) => this.picked.has(k)).length;
      el.checked = on > 0 && on === keys.length;
      el.indeterminate = on > 0 && on < keys.length;
    }
    this.rows.forEach((r, i) => {
      if (!r.groups) return;
      const all = r.groups.flatMap((g) => g.items);
      const on = all.filter((it) => this.picked.has(`${i}/${it.id}`)).length;
      root.querySelector(`[data-row-count="${i}"]`)!.textContent = `${on} of ${all.length} files`;
    });
    const sheets = this.rows.filter((_, i) => this.isPicked(i));
    const run = root.querySelector<HTMLInputElement>('[data-run]')!;
    run.checked = this.runSheet;
    run.disabled = !sheets.length;
    const warned = sheets.reduce((t, r) => t + r.warnings.length, 0);
    const warn = root.querySelector<HTMLElement>('.exportWarnings')!;
    warn.hidden = !warned;
    warn.textContent = `${plural(warned, 'warning')} on ${sheets.length === 1 ? 'this sheet' : 'these sheets'}`;
    const n = this.picked.size && this.picked.size + (this.runSheet ? 1 : 0);
    const btn = root.querySelector<HTMLButtonElement>('[data-act="export"]')!;
    btn.disabled = !n;
    btn.textContent = n ? `Export ${plural(n, 'file')}` : 'Export';
    root.querySelector('#exportCount')!.textContent = !n ? 'Tick the files you want.'
      : n > 1 && 'showDirectoryPicker' in window ? (sheets.length > 1 ? 'You pick one folder. Each sheet gets its own inside it.' : 'You pick one folder for all of them.') : '';
  }

  private isPicked(i: number) {
    return !!this.rows[i].groups?.some((g) => g.items.some((it) => this.picked.has(`${i}/${it.id}`)));
  }

  /** Open every ticked sheet that has warnings, and go to the first. */
  private showWarnings() {
    const els = this.rows.flatMap((r, i) => (r.warnings.length && this.isPicked(i) ? [this.root!.querySelector<HTMLDetailsElement>(`[data-row="${i}"]`)!] : []));
    for (const el of els) el.open = true;
    els[0]?.scrollIntoView({ block: 'start' });
    els[0]?.querySelector('summary')?.focus({ preventScroll: true });
  }

  private export() {
    const root = this.root;
    const several = this.rows.filter((_, i) => this.isPicked(i)).length > 1;
    const sheets = this.rows.flatMap((r, i) => {
      if (!this.isPicked(i)) return [];
      const all = r.groups!.flatMap((g) => g.items);
      return [{ ...r, all, picked: all.filter((it) => this.picked.has(`${i}/${it.id}`)), folder: several ? r.ref.fileBase : undefined }];
    });
    if (!sheets.length) return;
    const project = this.host.project();
    const extra = this.runSheet
      ? [{ name: `${project}_run-sheet.html`, text: runSheetHtml(project, sheets, this.host.settings()), type: 'text/html' }] : [];
    this.host.save(sheets.map((s) => ({ ref: s.ref, items: s.picked, folder: s.folder })), extra, () => { if (this.root === root) this.close(); });
  }
}
