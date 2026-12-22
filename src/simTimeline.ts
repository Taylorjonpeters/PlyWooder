import { joinNear, type Range, type SimSide, type SimState } from './cutSim';
import { OP_NAME, fmtRun, type ExportItem } from './gcodeExport';

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Lines of G-code shown at once, with the running one in the middle. */
const WINDOW = 7;

/** A file in the run. `side` and `index` say which one it is in the animation. */
export type TimelineFile = { side: SimSide; index: number; item: ExportItem };
export type TimelineJob = { title: string; flip: string; files: TimelineFile[] };

/** A file's lines, and the line each of its moves was written on. */
export type Listing = { lines: string[]; at: number[] };
export function listing(item: ExportItem): Listing {
  const at: number[] = [];
  return { lines: item.text(at).split('\n'), at };
}

/** The first line of the window that keeps `line` in the middle, held inside the file at both ends. */
export const windowStart = (line: number, count: number) => Math.max(0, Math.min(line - (WINDOW >> 1), count - WINDOW));

/**
 * Red marks over a bar for stretches of it, 0..1. Ones closer together than the eye can part are
 * drawn as one, and each is wide enough to see.
 */
export function riskMarks(zones: Range[]): string {
  return joinNear(zones).map((z) => `<i class="riskZone" style="left:${(z.from * 100).toFixed(2)}%;width:${((z.to - z.from) * 100).toFixed(2)}%"></i>`).join('');
}

type Row = { file: TimelineFile; el: HTMLElement; bar: HTMLElement; ops: Map<string, HTMLElement>; code: HTMLElement; status: string; width: string };

/**
 * The Visualize step's sidebar: every G-code file of the sheet in the order it runs. It follows the
 * animation, showing how far each file has got and the lines being run, and a click plays from
 * there. `update` runs on every frame, so it only touches what changed.
 */
export class SimTimeline {
  private rows: Row[] = [];
  private flipEl: HTMLElement | null = null;
  private listings = new Map<ExportItem, Listing>();
  private active: Row | null = null;
  private line = -1;

  constructor(private host: HTMLElement, seek: { file: (side: SimSide, index: number) => void; flip: () => void }) {
    host.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-seek]');
      if (!b) return;
      if (b.dataset.seek === 'flip') seek.flip();
      else { const { file } = this.rows[Number(b.dataset.seek)]; seek.file(file.side, file.index); }
    });
  }

  /** Say why there is nothing to follow, or show nothing at all. */
  setEmpty(hint: string) {
    this.reset();
    this.host.innerHTML = hint ? `<section><h2>G-code run</h2><p class="hint">${esc(hint)}</p></section>` : '';
  }

  setJob(job: TimelineJob) {
    this.reset();
    const group = (side: SimSide, title: string) => {
      const files = job.files.map((f, i) => ({ f, i })).filter(({ f }) => f.side === side);
      if (!files.length) return side === 2 ? '' : `<h3>${title}</h3><p class="hint">Nothing to cut on this side.</p>`;
      return `<h3>${title}</h3><ol>${files.map(({ f: { item }, i }) => {
        const laser = item.bit === 'laser';
        return `<li class="runFile" data-row="${i}">
          <button type="button" data-seek="${i}" ${laser ? 'disabled' : ''}>
            <span class="runDot" aria-hidden="true"></span>
            <span class="runInfo"><b>${esc(item.title)}</b>
              <small class="runOps">${item.ops.map((o) => `<span data-op="${o}"><i class="op ${o}"></i>${OP_NAME[o]}</span>`).join('')}</small>
              <small>${laser ? 'Marks only, so it isn\'t animated' : item.seconds === undefined ? esc(item.note) : `About ${fmtRun(item.seconds)} on the machine`}</small>
              <small class="runName">${esc(item.fileName)}</small>
              <span class="runBar" aria-hidden="true"><i></i></span></span>
          </button>
          <div class="runCode" aria-hidden="true" hidden></div>
        </li>`;
      }).join('')}</ol>`;
    };
    this.host.innerHTML = `<section class="run"><h2>G-code run</h2><p class="hint">${esc(job.title)}. Click a file to play from there.</p>
      ${group(2, 'Table')}${group(0, 'Side A')}
      <button type="button" class="runFlip" data-seek="flip"><span class="runDot" aria-hidden="true"></span>${esc(job.flip)}</button>
      ${group(1, 'Side B')}</section>`;
    this.flipEl = this.host.querySelector('.runFlip');
    this.rows = job.files.map((file, i) => {
      const el = this.host.querySelector<HTMLElement>(`[data-row="${i}"]`)!;
      return {
        file, el, bar: el.querySelector<HTMLElement>('.runBar i')!, code: el.querySelector<HTMLElement>('.runCode')!, status: '', width: '',
        ops: new Map([...el.querySelectorAll<HTMLElement>('[data-op]')].map((o) => [o.dataset.op!, o])),
      };
    });
  }

  /** Mark where in each file the machine may tip. */
  setRisks(of: (side: SimSide, index: number) => Range[]) {
    for (const { file, bar } of this.rows) {
      const wrap = bar.parentElement!;
      for (const old of wrap.querySelectorAll('.riskZone')) old.remove();
      wrap.insertAdjacentHTML('beforeend', riskMarks(of(file.side, file.index)));
    }
  }

  /** Follow the animation; null before the machining starts. */
  update(s: SimState | null) {
    if (!this.rows.length) return;
    let active: Row | null = null;
    for (const r of this.rows) {
      const { side, index } = r.file;
      const done = s?.done[side][index] ?? 0;
      const on = s?.kind === 'cut' && s.side === side && s.file === index;
      if (on) active = r;
      const status = on ? 'on' : done >= 1 ? 'done' : '';
      if (status !== r.status) {
        r.el.classList.toggle('on', on);
        r.el.classList.toggle('done', status === 'done');
        r.status = status;
      }
      const width = `${(done * 100).toFixed(1)}%`;
      if (r.width !== width) r.bar.parentElement!.style.setProperty('--done', r.width = width);
    }
    this.flipEl?.classList.toggle('on', s?.kind === 'flip');
    this.flipEl?.classList.toggle('done', !!s?.flipped);
    if (active !== this.active) this.activate(active);
    if (!active || !s) return;
    for (const [op, el] of active.ops) el.classList.toggle('on', op === s.op);
    this.showLine(active, s.move);
  }

  private activate(row: Row | null) {
    const old = this.active;
    if (old) {
      old.code.hidden = true;
      old.el.querySelector('button')!.removeAttribute('aria-current');
      for (const el of old.ops.values()) el.classList.remove('on');
    }
    this.active = row;
    this.line = -1;
    if (!row) return;
    row.el.querySelector('button')!.setAttribute('aria-current', 'step');
    row.code.hidden = false;
    if (!row.code.childElementCount) row.code.innerHTML = '<div><span></span><code></code></div>'.repeat(WINDOW);
    // On a phone the sidebar is part of the page, and scrolling to it would take the view away.
    if (this.host.closest('.side')!.scrollHeight > this.host.closest('.side')!.clientHeight) row.el.scrollIntoView({ block: 'nearest' });
  }

  private showLine(row: Row, move: number) {
    let list = this.listings.get(row.file.item);
    if (!list) this.listings.set(row.file.item, list = listing(row.file.item));
    const { lines, at } = list, line = at[move] ?? 0;
    if (line === this.line) return;
    this.line = line;
    const from = windowStart(line, lines.length);
    [...row.code.children].forEach((el, i) => {
      const n = from + i;
      el.classList.toggle('on', n === line);
      el.children[0].textContent = n < lines.length ? String(n + 1) : '';
      el.children[1].textContent = lines[n] ?? '';
    });
  }

  private reset() {
    this.rows = [];
    this.flipEl = null;
    this.active = null;
    this.line = -1;
    this.listings.clear();
  }
}
