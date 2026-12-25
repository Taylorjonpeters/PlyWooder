/**
 * Manual layout on the Layout step: the Auto / Manual switch, dragging and keys on the sheet
 * drawings, and the warnings. The geometry is in manualLayout.ts.
 *
 * Hand-placed layouts are kept per workflow and per choice of parts, next to the packed ones, so
 * going to Auto, changing a setting or changing the parts never throws one away.
 */
import type { Xform } from './geom';
import type { MaterialGroup } from './layout';
import {
  type Problem, type SheetProblem, blocks, checkGroups, checkPart, clearSpot, deriveGroups, findPlacement, itemsOf, placePart, placedBox,
  type Room, restoreGroups, roomFor, saveGroups, settle, slide, turned,
} from './manualLayout';
import type { NestMode, NestSettings, Placement } from './nest';
import type { Part } from './parts';
import { fmtLen, toUnits, type Units } from './units';

type Packed = { settings: NestSettings; groups: MaterialGroup[] };

export type ManualHost = {
  parts: () => Part[];
  units: () => Units;
  /** The packing settings in the sidebar now, and a key that changes when they do. */
  settings: () => NestSettings;
  settingsKey: () => string;
  /** Disabled parts, which other parts needn't keep clear of, and a way to disable one. */
  off: () => ReadonlySet<string>;
  disable: (key: string) => void;
  /** Only note parts as disabled or not; the caller then shows the change. */
  markOff: (keys: string[], off: boolean) => void;
  choicesKey: () => string;
  /** The chosen parts by thickness, not laid out. */
  freshGroups: () => MaterialGroup[];
  /** The layout on screen, or null while it is out of date or being packed. */
  shown: () => Packed | null;
  /** Hand over the automatic layout for the current settings, packing it first if need be. */
  withPacked: (then: (groups: MaterialGroup[]) => void) => void;
  /** The layout or the mode changed: show it. */
  changed: () => void;
  onLayoutStep: () => boolean;
  openLayoutStep: () => void;
  busy: () => boolean;
  /** The user went back to Auto. */
  leftManual: () => void;
};

/** `settingsKey` is what `packed` was last worked out for; '' means it needs doing. */
type Entry = { packed: Packed; settingsKey: string; problems: Problem[]; undo: Step[]; lastEdit: string };
/** What Undo goes back to: the layout, and whether parts were disabled if that changed too. */
type Step = { groups: MaterialGroup[]; off?: { keys: string[]; was: boolean } };
type Drag = {
  key: string; pointer: number; svg: SVGSVGElement; card: HTMLElement; from: { gi: number; si: number }; start: Xform;
  /** Where on the part it was picked up, from the part's own origin, mm. */
  grabX: number; grabY: number; downX: number; downY: number;
  moving: boolean; to: { si: number; xform: Xform }; els: { el: SVGElement; base: string }[];
  /** Where the part may go on each sheet it has been over, worked out on arrival. */
  rooms: Map<number, Room>;
};

const MODES: NestMode[] = ['easy', 'optimal'];
const UNDO_LIMIT = 100;
/** Arrow key steps, mm: plain, with Shift, with Ctrl. */
const NUDGE = { mm: [1, 10, 0.1], in: [25.4 / 16, 12.7, 25.4 / 64] };
const NUDGE_TEXT = { mm: ['1 mm', '10 mm', '0.1 mm'], in: ['1/16"', '1/2"', '1/64"'] };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export class ManualView {
  private on: Record<NestMode, boolean> = { easy: false, optimal: false };
  private store = new Map<string, Entry>();
  private selected: string | null = null;
  private drag: Drag | null = null;

  constructor(private host: ManualHost) {
    $('layoutMode').addEventListener('click', (e) => {
      const v = (e.target as HTMLElement).closest('button')?.dataset.v;
      if (v) this.setManual(v === 'manual');
    });
    const sheets = $('sheets');
    sheets.addEventListener('pointerdown', (e) => this.pointerDown(e));
    sheets.addEventListener('pointermove', (e) => this.pointerMove(e));
    sheets.addEventListener('pointerup', (e) => this.pointerUp(e));
    sheets.addEventListener('pointercancel', () => this.cancelDrag());
    sheets.addEventListener('focusin', (e) => {
      const key = (e.target as Element).closest<SVGElement>('.piece')?.dataset.key;
      if (key && this.editable()) this.select(key);
    });
    document.addEventListener('keydown', (e) => this.keyDown(e));
    const bar = $('manualBar');
    bar.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'turn') this.turn(1);
      else if (act === 'off' && this.selected) this.host.disable(this.selected);
      else if (act === 'undo') this.undo();
      else if (act === 'reset') this.reset();
    });
    bar.addEventListener('change', (e) => {
      const pick = e.target as HTMLSelectElement;
      if (pick.id === 'manualSheet') this.moveToSheet(Number(pick.value));
    });
    $('manualProblems').addEventListener('click', (e) => {
      if (!(e.target as HTMLElement).closest('button')) return;
      const first = this.entry()?.problems.find(blocks);
      this.host.openLayoutStep();
      if (!first) return;
      this.select(first.keys[0]);
      this.piece(first.keys[0])?.scrollIntoView({ block: 'center' });
      this.piece(first.keys[0])?.focus({ preventScroll: true });
    });
  }

  // --- the layouts -----------------------------------------------------------

  private keyFor(mode: NestMode) { return `${mode}|${this.host.choicesKey()}`; }

  /** The hand-placed layout in use, worked out for the current settings. Null in Auto. */
  private entry(): Entry | null {
    const s = this.host.settings();
    const entry = this.on[s.mode] ? this.store.get(this.keyFor(s.mode)) : undefined;
    if (!entry) return null;
    if (entry.settingsKey !== this.host.settingsKey()) this.put(entry, deriveGroups(entry.packed.groups, s));
    return entry;
  }

  private put(entry: Entry, groups: MaterialGroup[]) {
    const settings = this.host.settings();
    entry.packed = { settings, groups };
    entry.settingsKey = this.host.settingsKey();
    entry.problems = checkGroups(groups, settings, this.host.off());
  }

  /** The layout to show instead of the packed one, or null in Auto. */
  current(): Packed | null { return this.entry()?.packed ?? null; }

  /** True when the layout in use has a clash, so nothing should be cut from it. */
  blocked(): boolean { return !!this.entry()?.problems.some(blocks); }

  /** Whether a layout is one placed by hand, in use or not. */
  owns(p: Packed | null): boolean { return !!p && [...this.store.values()].some((e) => e.packed === p); }

  /** Forget everything, for a newly opened file. */
  clear() {
    this.store.clear();
    this.on = { easy: false, optimal: false };
    this.selected = null;
    this.drag = null;
  }

  /** The hand-placed layouts for the chosen parts, for autosave and project files. */
  save(): unknown {
    const out: Partial<Record<NestMode, unknown>> = {};
    for (const mode of MODES) {
      const entry = this.store.get(this.keyFor(mode));
      if (entry) out[mode] = { on: this.on[mode], groups: saveGroups(entry.packed.groups) };
    }
    return Object.keys(out).length ? out : undefined;
  }

  /** Put saved layouts back. False when one didn't match the parts and was left out. */
  restore(saved: unknown): boolean {
    let ok = true;
    for (const mode of MODES) {
      const raw = (saved as Partial<Record<NestMode, { on?: unknown; groups?: unknown }>>)[mode];
      if (!raw) continue;
      const settings = this.host.settings();
      const groups = restoreGroups(raw.groups, this.host.freshGroups(), settings);
      if (!groups) { ok = false; continue; }
      this.store.set(this.keyFor(mode), { packed: { settings, groups }, settingsKey: '', problems: [], undo: [], lastEdit: '' });
      this.on[mode] = !!raw.on;
    }
    return ok;
  }

  private setManual(on: boolean) {
    const s = this.host.settings();
    if (on === !!this.entry()) return;
    if (on) {
      const shown = this.host.shown();
      if (this.host.busy() || (!shown && !this.store.has(this.keyFor(s.mode)))) return;
      this.on[s.mode] = true;
      // Back to an earlier arrangement of these parts, or a start from the packed layout on screen.
      if (shown && !this.store.has(this.keyFor(s.mode))) {
        const entry: Entry = { packed: shown, settingsKey: '', problems: [], undo: [], lastEdit: '' };
        this.store.set(this.keyFor(s.mode), entry);
      }
    } else {
      this.on[s.mode] = false;
      this.selected = null;
      this.host.leftManual();
    }
    this.host.changed();
  }

  // --- edits -----------------------------------------------------------------

  /** The layout to edit; null unless it is the one on screen. */
  private editable(): Entry | null {
    const entry = this.entry();
    return entry && this.host.shown() === entry.packed ? entry : null;
  }

  /** `tag` joins a run of the same small edit, such as nudges, into one undo step. */
  private commit(entry: Entry, groups: MaterialGroup[], tag = '') {
    if (groups === entry.packed.groups) return;
    if (!tag || tag !== entry.lastEdit) entry.undo = [...entry.undo, { groups: entry.packed.groups }].slice(-UNDO_LIMIT);
    entry.lastEdit = tag;
    this.put(entry, groups);
    this.host.changed();
  }

  /** Parts are about to be disabled or enabled: keep what Undo needs. */
  remember(keys: string[], wasOff: boolean, entry = this.editable()) {
    if (!entry) return;
    entry.undo = [...entry.undo, { groups: entry.packed.groups, off: { keys, was: wasOff } }].slice(-UNDO_LIMIT);
    entry.lastEdit = '';
  }

  /**
   * A disabled part dropped on a sheet. From Auto this starts Manual with the layout on screen; an
   * earlier hand-placed layout of these parts is then one Undo away.
   */
  drop(key: string, si: number, xform: Xform) {
    const shown = this.host.shown();
    if (!shown) return;
    const s = this.host.settings(), id = this.keyFor(s.mode);
    const entry = this.store.get(id) ?? { packed: shown, settingsKey: '', problems: [], undo: [], lastEdit: '' };
    this.store.set(id, entry);
    this.on[s.mode] = true;
    this.remember([key], true, entry);
    this.host.markOff([key], false);
    this.put(entry, placePart(shown.groups, key, si, xform, s));
    this.selected = key;
    this.host.changed();
  }

  private place(si: number, xform: Xform, tag = '') {
    const entry = this.editable();
    if (entry && this.selected) this.commit(entry, placePart(entry.packed.groups, this.selected, si, xform, this.host.settings()), tag);
  }

  /** The selected part with its sheet and neighbours. */
  private pick(entry: Entry, key = this.selected) {
    const at = key ? findPlacement(entry.packed.groups, key) : null;
    if (!at) return null;
    const g = entry.packed.groups[at.gi], items = itemsOf(g);
    return { ...at, g, items, item: items.get(at.placement.key)!, sheets: g.result!.sheets };
  }

  private othersOn(at: { sheets: { placements: Placement[] }[]; placement: Placement }, si: number) {
    return (at.sheets[si]?.placements ?? []).filter((p) => p.key !== at.placement.key && !this.host.off().has(p.key));
  }

  /** Say why nothing happened, in place of the hint, until the next change. */
  private say(text: string) {
    const line = $('manualBar').querySelector<HTMLElement>('.hint');
    if (line) line.innerHTML = `<b>${esc(text)}</b>`;
  }

  private turn(dir: 1 | -1) {
    const entry = this.editable(), at = entry && this.pick(entry);
    if (!at) return;
    const s = this.host.settings(), want = turned(at.item, at.placement.xform, s, dir), others = this.othersOn(at, at.si);
    const to = settle(at.item, want, roomFor(at.item, want.rot, others, at.items, s), others, at.items, s);
    if (to) this.place(at.si, to); else this.say(`No room to rotate ${this.name(at.placement.key)} on this sheet.`);
  }

  private moveToSheet(si: number) {
    const entry = this.editable(), at = entry && this.pick(entry);
    if (!at || si === at.si) return;
    const s = this.host.settings(), others = this.othersOn(at, si), x = at.placement.xform;
    // With the full gap around it if there's room for that, else as close as the bit allows.
    const to = clearSpot(at.item, x, others, at.items, s) ?? settle(at.item, x, roomFor(at.item, x.rot, others, at.items, s), others, at.items, s);
    if (!to) { this.syncBar(); this.say(`No room for ${this.name(at.placement.key)} on ${si < at.sheets.length ? `sheet ${si + 1}` : 'a new sheet'} at this turn.`); return; }
    this.place(si, to);
    if (this.selected) this.piece(this.selected)?.scrollIntoView({ block: 'nearest' });
  }

  /**
   * Disabled parts are back: other parts may have moved onto their spots, so each goes to the
   * nearest clear place on its sheet, or on a new one.
   */
  enabled(keys: string[]) {
    const entry = this.editable();
    if (!entry) return;
    const s = this.host.settings(), left = new Set(keys);
    let groups = entry.packed.groups, firstNew = -1;
    for (const key of keys) {
      left.delete(key);
      const found = findPlacement(groups, key);
      if (!found) continue;
      const g = groups[found.gi], items = itemsOf(g), item = items.get(key)!, sheets = g.result!.sheets, x = found.placement.xform;
      // Those still to come aren't in the way: their spots may be taken too.
      const on = (si: number) => (sheets[si]?.placements ?? []).filter((p) => p.key !== key && !left.has(p.key) && !this.host.off().has(p.key));
      let si = found.si, to = settle(item, x, roomFor(item, x.rot, on(si), items, s), on(si), items, s);
      if (!to) {
        // Parts put back together share the sheets added for them.
        if (firstNew < 0) firstNew = sheets.length;
        for (si = firstNew; si < sheets.length && !to; si++) to = clearSpot(item, x, on(si), items, s);
        if (to) si--; else to = clearSpot(item, x, [], items, s) ?? x;
      }
      groups = placePart(groups, key, si, to, s);
    }
    this.selected = keys.length === 1 ? keys[0] : null;
    // Part of the same step as enabling them, so not a commit of its own.
    this.put(entry, groups);
    this.host.changed();
  }

  private undo() {
    const entry = this.editable();
    const last = entry?.undo.at(-1);
    if (!entry || !last) return;
    entry.undo = entry.undo.slice(0, -1);
    entry.lastEdit = '';
    // The settings may have changed since, so work it out again.
    if (last.off) this.host.markOff(last.off.keys, last.off.was);
    this.put(entry, deriveGroups(last.groups, this.host.settings()));
    this.host.changed();
  }

  /** Start again from the automatic layout. Undo brings the hand-placed one back. */
  private reset() {
    const entry = this.editable();
    if (!entry) return;
    const key = this.keyFor(this.host.settings().mode);
    this.host.withPacked((groups) => {
      if (this.entry() === entry && this.keyFor(this.host.settings().mode) === key) this.commit(entry, deriveGroups(groups, this.host.settings()));
    });
  }

  // --- drawing ---------------------------------------------------------------

  private piece(key: string) { return $('sheets').querySelector<SVGElement>(`.piece[data-key="${CSS.escape(key)}"]`); }

  private name(key: string) {
    const [id, copy] = key.split('#').map(Number);
    return (this.host.parts()[id]?.name ?? key) + (copy ? ` #${copy + 1}` : '');
  }

  private hint() {
    const [step, big, small] = this.host.units() === 'in' ? NUDGE_TEXT.in : NUDGE_TEXT.mm;
    return `Arrow keys move the selected part ${step} (Shift ${big}, Ctrl ${small}), R rotates it, Delete or a right-click disables it. Parts stop one ${this.host.settings().mode === 'easy' ? 'blade' : 'bit'} width apart and at the edge margin, and snap to lines nearby; hold Alt to stop the snapping.`;
  }

  /** The worst problems first, in at most two lines, so the sheets don't jump about. */
  private problemText(problems: SheetProblem[]): string {
    if (!problems.length) return '';
    const stop = problems.filter(blocks), all = [...stop, ...problems.filter((p) => !blocks(p))];
    const said = all.slice(0, 2).map((p) => this.describe(p)).join(' ') + (all.length > 2 ? ` And ${all.length - 2} more.` : '');
    return stop.length ? `<span class="warnText">${said}</span> Exports and G-code are off until this is fixed.` : said;
  }

  private describe(p: SheetProblem): string {
    const [a, b] = p.keys.map((k) => `<b>${esc(this.name(k))}</b>`);
    const s = this.host.settings(), cutter = `${s.mode === 'easy' ? 'blade' : 'bit'}`;
    return {
      overlap: `${a} overlaps ${b}.`,
      gap: `${a} and ${b} are closer than the ${cutter} is wide (${fmtLen(s.kerf, this.host.units())}), so cutting one cuts into the other.`,
      edge: `${a} is inside the edge margin (${fmtLen(s.edgeMargin, this.host.units())}).`,
      off: `${a} runs off the sheet.`,
      grain: `${a} is turned across the grain.`,
    }[p.kind];
  }

  /** After the sheets are drawn: make the parts selectable, and mark and list what is wrong. */
  decorate() {
    this.drag = null;
    const host = $('sheets'), entry = this.editable();
    if (this.selected && (this.host.off().has(this.selected) || (entry && !this.pick(entry)))) this.selected = null;
    host.classList.toggle('manual', !!entry);
    this.sync();
    if (!entry) return;
    for (const el of host.querySelectorAll<SVGElement>('.piece')) {
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', 'button');
      el.setAttribute('aria-label', this.name(el.dataset.key!));
    }
    this.mark(entry.problems);
    // The redraw replaced the part the keyboard was on. Leave focus alone if it is in use elsewhere.
    if (this.selected && this.host.onLayoutStep() && (!document.activeElement || document.activeElement === document.body)) {
      this.piece(this.selected)?.focus({ preventScroll: true });
    }
  }

  /** Colour the parts with something wrong, and say what in the bar, in place of the hint. */
  private mark(problems: SheetProblem[]) {
    const line = $('manualBar').querySelector<HTMLElement>('.hint');
    if (line) line.innerHTML = this.problemText(problems) || this.hint();
    const bad = new Set(problems.filter(blocks).flatMap((p) => p.keys)), soft = new Set(problems.filter((p) => !blocks(p)).flatMap((p) => p.keys));
    for (const el of $('sheets').querySelectorAll<SVGElement>('.piece')) {
      const key = el.dataset.key!;
      el.classList.toggle('bad', bad.has(key));
      el.classList.toggle('soft', soft.has(key));
      el.classList.toggle('sel', key === this.selected);
    }
  }

  private select(key: string | null) {
    if (key === this.selected) return;
    this.selected = key;
    for (const el of $('sheets').querySelectorAll<SVGElement>('.piece')) el.classList.toggle('sel', el.dataset.key === key);
    this.syncBar();
  }

  /** Bring the switch, the selected part's bar and the problem notice up to date. */
  sync() {
    const entry = this.entry(), shown = this.host.shown();
    for (const b of $('layoutMode').querySelectorAll('button')) {
      const on = (b.dataset.v === 'manual') === !!entry;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      // Back to a layout placed by hand is always open, even before Auto has been packed.
      b.disabled = !shown && !(b.dataset.v === 'manual' && !this.host.busy() && this.store.has(this.keyFor(this.host.settings().mode)));
    }
    const n = entry?.problems.filter(blocks).length ?? 0;
    const note = $('manualProblems');
    note.hidden = !n;
    if (n) {
      note.innerHTML = `<span><b>${n} problem${n === 1 ? '' : 's'} in the manual layout.</b> Exports and G-code are off until every part is clear of the others and of the sheet's edges.</span>
        <button class="ghost" type="button">Show</button>`;
    }
    this.syncBar();
  }

  private syncBar() {
    const entry = this.editable(), bar = $('manualBar');
    bar.hidden = !entry;
    if (!entry) return;
    const s = this.host.settings(), units = this.host.units();
    const at = this.pick(entry);
    let part = '<span>Drag a part, or click one to select it.</span>';
    if (at) {
      const b = placedBox(at.item, at.placement.xform, s);
      part = `<b>${esc(this.name(at.placement.key))}</b>
        <span class="meta" role="status">X ${toUnits(b.minX, units)}, Y ${toUnits(b.minY, units)} ${units}</span>
        <button class="ghost" data-act="turn" type="button">Rotate</button>
        <button class="ghost" data-act="off" type="button">Disable</button>
        <select id="manualSheet" aria-label="Sheet for ${esc(this.name(at.placement.key))}">
          ${at.sheets.map((_, i) => `<option value="${i}" ${i === at.si ? 'selected' : ''}>Sheet ${i + 1}</option>`).join('')}
          ${at.sheets[at.si].placements.length > 1 ? `<option value="${at.sheets.length}">New sheet</option>` : ''}
        </select>`;
    }
    // Rebuilding the bar drops focus from its own buttons, so put it back.
    const held = bar.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const again = held && (held.id ? `#${held.id}` : `[data-act="${held.dataset.act}"]`);
    bar.innerHTML = `${part}<span class="end">
        <button class="ghost" data-act="undo" type="button" ${entry.undo.length ? '' : 'disabled'}>Undo</button>
        <button class="ghost" data-act="reset" type="button">Reset to auto</button>
      </span>
      <p class="hint" role="status">${this.problemText(entry.problems) || this.hint()}</p>`;
    if (again) bar.querySelector<HTMLElement>(again)?.focus();
  }

  // --- pointer and keys ------------------------------------------------------

  /** A screen point on a sheet drawing, in sheet mm: Y runs up from the lower edge. */
  private toSheet(svg: SVGSVGElement, x: number, y: number) {
    const p = new DOMPoint(x, y).matrixTransform(svg.getScreenCTM()!.inverse());
    return { x: p.x, y: this.host.settings().sheetH - p.y };
  }

  private pointerDown(e: PointerEvent) {
    if (e.button !== 0 || this.drag) return;
    const entry = this.editable();
    if (!entry) return;
    const hit = (e.target as Element).closest<SVGElement>('[data-key]');
    const at = hit && this.pick(entry, hit.dataset.key!);
    if (!hit || !at) { if ((e.target as Element).closest('.sheetCard svg')) this.select(null); return; }
    const svg = hit.closest('svg')!, key = hit.dataset.key!, { xform } = at.placement;
    this.select(key);
    const p = this.toSheet(svg, e.clientX, e.clientY);
    this.drag = {
      key, pointer: e.pointerId, svg, card: svg.closest<HTMLElement>('.sheetCard')!, from: { gi: at.gi, si: at.si }, start: xform,
      grabX: p.x - xform.tx, grabY: p.y - xform.ty, downX: e.clientX, downY: e.clientY,
      moving: false, to: { si: at.si, xform }, els: [], rooms: new Map(),
    };
  }

  private pointerMove(e: PointerEvent) {
    const d = this.drag, entry = d && this.editable();
    if (!d || !entry || e.pointerId !== d.pointer) return;
    if (!d.moving) {
      if (Math.hypot(e.clientX - d.downX, e.clientY - d.downY) < 4) return;
      d.moving = true;
      // Captured by the drawing, not the part: the part is about to move to the top of it.
      d.svg.setPointerCapture(e.pointerId);
      d.card.classList.add('dragging');
      d.els = [...d.svg.querySelectorAll<SVGElement>(`[data-key="${CSS.escape(d.key)}"]`)].map((el) => ({ el, base: el.getAttribute('transform') ?? '' }));
      for (const { el } of d.els) d.svg.appendChild(el);
    }
    e.preventDefault();
    // Over another sheet of the same thickness, the part goes on that one.
    let svg = d.svg, si = d.from.si;
    for (const card of d.card.parentElement!.querySelectorAll<HTMLElement>('.sheetCard')) {
      const other = card.querySelector<SVGSVGElement>(':scope > svg, :scope > .sheetFig > svg');
      const r = other?.getBoundingClientRect();
      if (other && r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) { svg = other; si = Number(card.dataset.si); }
    }
    const s = this.host.settings(), at = this.pick(entry, d.key)!;
    const others = this.othersOn(at, si);
    const p = this.toSheet(svg, e.clientX, e.clientY);
    const want: Xform = { rot: d.start.rot, tx: p.x - d.grabX, ty: p.y - d.grabY };
    let room = d.rooms.get(si);
    if (!room) d.rooms.set(si, (room = roomFor(at.item, want.rot, others, at.items, s)));
    // Six pixels' pull, but never far enough to be a surprise on a sheet drawn small.
    const xform = settle(at.item, want, room, others, at.items, s, e.altKey ? 0 : Math.min(12, 6 / svg.getScreenCTM()!.a));
    if (!xform) return; // no room on this sheet: stay where it last fitted
    d.to = { si, xform };
    // Draw it from the sheet it came from: where its origin will be, seen from there.
    const seen = new DOMPoint(xform.tx, s.sheetH - xform.ty).matrixTransform(svg.getScreenCTM()!).matrixTransform(d.svg.getScreenCTM()!.inverse());
    const move = `translate(${seen.x - d.start.tx} ${seen.y - (s.sheetH - d.start.ty)}) `;
    for (const { el, base } of d.els) el.setAttribute('transform', move + base);
    // Everything else keeps its marks, apart from clashes with the part being moved.
    this.mark([
      ...entry.problems.filter((q) => !q.keys.includes(d.key)),
      ...checkPart({ ...at.placement, xform }, others, at.items, s),
    ]);
  }

  private pointerUp(e: PointerEvent) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointer) return;
    this.drag = null;
    if (!d.moving) { this.piece(d.key)?.focus({ preventScroll: true }); return; }
    d.card.classList.remove('dragging');
    this.selected = d.key;
    this.place(d.to.si, d.to.xform);
  }

  /** Put a part being dragged back where it was. */
  private cancelDrag() {
    const d = this.drag;
    this.drag = null;
    if (!d?.moving) return;
    d.card.classList.remove('dragging');
    this.host.changed();
  }

  private keyDown(e: KeyboardEvent) {
    if (!this.host.onLayoutStep() || document.querySelector('.modal, .chooser:not([hidden])')) return;
    const entry = this.editable();
    const el = e.target as HTMLElement;
    if (!entry || el.closest?.('input, select, textarea, [contenteditable]')) return;
    const mod = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
    if (e.key === 'Escape') { if (this.drag) this.cancelDrag(); else this.select(null); return; }
    if (this.drag) return;
    if (mod && !e.shiftKey && key === 'z') { e.preventDefault(); this.undo(); return; }
    // The rest act on the selected part, and only from the sheets, so the page's own keys still work.
    const at = this.pick(entry);
    if (!at || !(el === document.body || $('sheets').contains(el))) return;
    if ((key === 'delete' || key === 'backspace') && !mod) { e.preventDefault(); this.host.disable(at.placement.key); return; }
    if (key === 'r' && !mod && !e.altKey) { e.preventDefault(); this.turn(e.shiftKey ? -1 : 1); return; }
    const dir = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] } as Record<string, number[]>)[e.key];
    if (!dir || e.altKey) return;
    e.preventDefault();
    const steps = this.host.units() === 'in' ? NUDGE.in : NUDGE.mm;
    const by = steps[mod ? 2 : e.shiftKey ? 1 : 0], x = at.placement.xform;
    const to = slide(at.item, x, dir[0] * by, dir[1] * by, this.othersOn(at, at.si), at.items, this.host.settings());
    if (Math.hypot(to.tx - x.tx, to.ty - x.ty) > 1e-6) this.place(at.si, to, `nudge ${this.selected}`);
  }
}
