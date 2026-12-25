import { STUDIO_TABLES, activePoint, currentTable, largestSheet, pinTool, tablePoints, tableReach, type CamSettings, type GordixTable, type ZeroPoint } from './cam';
import { checkFile, drillFile, editPoint, onTable, ownPoints, pegProblem, pointProblem, pointSquare, pointsToDrill } from './zeroPoints';
import { tip } from './tip';

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const num = (v: number) => String(Math.round(v * 100) / 100);

export type ZeroPointsHost = {
  settings: () => CamSettings;
  /** The thinnest stock in the layout, mm. */
  stock: () => number;
  /** Save the settings and redraw whatever shows them. */
  changed: () => void;
  download: (file: { name: string; text: string }) => Promise<boolean>;
};

const tableSize = (t: GordixTable) => ({ w: (t.S + t.N) / 2, h: (t.E + t.W) / 2 });

/** The table from above, to scale and with north up: its reach, its points, and the biggest sheet from the picked one. */
function drawing(cfg: CamSettings, points: ZeroPoint[], picked: ZeroPoint) {
  const table = currentTable(cfg), { w, h } = tableSize(table), r = tableReach(table), most = largestSheet(cfg, picked);
  const u = Math.max(w / 340, h / 230); // about one screen pixel, in mm
  const mark = (p: ZeroPoint) => {
    const state = pointProblem(cfg, p, points) ? 'bad' : p.drilled ? 'drilled' : '';
    // The square's two arms, 75 mm long, with its inside corner at the point.
    return `<g class="zeroMark ${state} ${p.id === picked.id ? 'on' : ''}">
      <path d="M${p.x} ${-p.y - 75}V${-p.y}H${p.x + 75}"/><circle cx="${p.x - 9 * u}" cy="${-p.y + 9 * u}" r="${9 * u}"/>
      <text x="${p.x - 9 * u}" y="${-p.y + 13 * u}" font-size="${12 * u}">${p.id}</text></g>`;
  };
  return `<svg viewBox="${-w / 2 - 2 * u} ${-h / 2 - 2 * u} ${w + 4 * u} ${h + 4 * u}">
    <rect class="zeroTop" x="${-w / 2}" y="${-h / 2}" width="${w}" height="${h}"/>
    <rect class="zeroMost" x="${picked.x}" y="${-picked.y - most.h}" width="${most.w}" height="${most.h}"/>
    <rect class="zeroReach" x="${-r.x}" y="${-r.y}" width="${2 * r.x}" height="${2 * r.y}"/>
    <path class="zeroMid" d="M${-7 * u} 0H${7 * u}M0 ${-7 * u}V${7 * u}"/>
    ${[...points.filter((p) => p.id !== picked.id), picked].map(mark).join('')}</svg>`;
}

/**
 * The window that sets up every table's zero points and makes their files. Picking a table or a point
 * here only shows it: the job keeps its own until "Use for this job" is pressed.
 */
export function openZeroPoints(host: ZeroPointsHost) {
  if (document.getElementById('zeroPoints')) return;
  const back = document.activeElement as HTMLElement | null;
  let tableId = currentTable(host.settings()).id;
  let pointId = activePoint(host.settings())?.id ?? 1;
  /** The settings with the table on screen picked. Only for reading: edits go to host.settings(). */
  const view = () => onTable(host.settings(), tableId);

  const root = document.createElement('div');
  root.className = 'modal';
  root.id = 'zeroPoints';
  // The controls stay in place and only their contents change, so an edit that is saved by clicking
  // or tabbing to another control doesn't take that control away mid-click.
  root.innerHTML = `<div class="modalBox zeroBox" role="dialog" aria-modal="true" aria-labelledby="zeroTitle">
    <header class="modalHead"><h2 id="zeroTitle">Zero points</h2><select data-z="table" aria-label="GORDIX table"></select><button class="ghost" type="button" data-z="close">Done</button></header>
    <div class="supportBody zeroPanes">
      <div class="zeroMap" data-z="map" aria-hidden="true"></div>
      <div class="zeroDetail">
        <div class="zeroChips" data-z="points" role="radiogroup" aria-label="Zero point"></div>
        <div class="row2"><label>X (mm)<input type="number" step="any" data-z="x"/></label><label>Y (mm)<input type="number" step="any" data-z="y"/></label></div>
        <div class="seg" data-z="state" role="group" aria-label="Holes">
          <button type="button" data-z="skip">Skip</button><button type="button" data-z="todo">To drill</button><button type="button" data-z="drilled">Drilled</button></div>
        <p data-z="most" role="status"></p>
        <button class="primary" type="button" data-z="use"></button>
        <p class="hint" data-z="job" role="status"></p>
      </div>
    </div>
    <p class="warnText zeroBlocked" data-z="blocked"></p>
    <footer class="modalFoot zeroFiles">
      <div><button class="ghost" type="button" data-z="square">Corner square</button><span data-z="squareTip"></span></div>
      <div><button class="ghost" type="button" data-z="file">Drilling file</button><span data-z="fileTip"></span></div>
      <div><button class="ghost" type="button" data-z="check">Check file</button><span data-z="checkTip"></span></div>
    </footer></div>`;
  const el = <T extends HTMLElement = HTMLElement>(z: string) => root.querySelector<T>(`[data-z="${z}"]`)!;
  const input = (z: string) => el<HTMLInputElement>(z);
  const button = (z: string) => el<HTMLButtonElement>(z);

  let shownOptions = '';
  const draw = () => {
    const job = host.settings(), cfg = view();
    const points = tablePoints(cfg), p = points.find((q) => q.id === pointId) ?? points[0];
    pointId = p.id;
    const jobTable = currentTable(job).id, jobPoint = activePoint(job);
    const todo = pointsToDrill(points), blocked = pegProblem(cfg), square = pointSquare(cfg, host.stock());
    const problem = pointProblem(cfg, p, points), bad = todo.filter((q) => pointProblem(cfg, q, points));
    const used = tableId === jobTable && jobPoint?.id === p.id;

    const options = (job.tables.length ? job.tables : STUDIO_TABLES).map((t) => {
      const drilled = (job.zeroPoints[t.id] ?? []).filter((q) => q.drilled).length;
      return `<option value="${t.id}">Table ${t.id}: ${Math.round(t.S)} × ${Math.round(t.W)} mm${drilled ? ` · ${drilled} drilled` : ''}</option>`;
    }).join('');
    if (options !== shownOptions) el('table').innerHTML = shownOptions = options;
    el<HTMLSelectElement>('table').value = String(tableId);
    el('job').textContent = used ? '' : `Job now: table ${jobTable}, ${jobPoint ? `point ${jobPoint.id}` : 'centre'}`;

    const list = el('points'), ids = points.map((q) => q.id).join();
    if (list.dataset.ids !== ids) {
      list.dataset.ids = ids;
      list.innerHTML = points.map((q) => `<label class="zeroChip"><input type="radio" name="zeroPick" value="${q.id}"/><b>${q.id}</b><i aria-hidden="true"></i></label>`).join('');
    }
    points.forEach((q, i) => {
      const chip = list.children[i], radio = chip.querySelector('input')!, mark = chip.querySelector('i')!;
      const wrong = pointProblem(cfg, q, points);
      radio.checked = q.id === p.id;
      const inUse = tableId === jobTable && jobPoint?.id === q.id;
      mark.textContent = wrong ? '!' : q.drilled ? '✓' : '';
      mark.classList.toggle('warnText', !!wrong);
      radio.setAttribute('aria-label', `Point ${q.id}, ${wrong || (q.drilled ? 'drilled' : 'not drilled')}${inUse ? ', used for this job' : ''}`);
    });
    el('map').innerHTML = drawing(cfg, points, p);

    for (const k of ['x', 'y'] as const) { input(k).value = num(p[k]); input(k).disabled = p.drilled; }
    for (const [k, on] of [['skip', !p.drill && !p.drilled], ['todo', p.drill && !p.drilled], ['drilled', p.drilled]] as const) {
      button(k).classList.toggle('on', on);
      button(k).setAttribute('aria-pressed', String(on));
    }
    const most = largestSheet(cfg, p);
    el('most').innerHTML = problem ? `<b class="warnText">${esc(problem)}</b>` : `Max sheet <b>${num(most.w)} × ${num(most.h)} mm</b>`;
    // Not `disabled`: that would drop the keyboard focus from the button that was just pressed.
    button('use').setAttribute('aria-disabled', String(used || !!problem));
    button('use').textContent = used ? 'Used for this job' : 'Use for this job';

    const names = (q: ZeroPoint[]) => `${q.length > 1 ? 'points' : 'point'} ${q.map((v) => v.id).join(', ')}`;
    el('blocked').textContent = blocked || (bad.length ? `Fix ${names(bad)} to get the drilling file.` : '');
    el('blocked').hidden = !blocked && !bad.length;
    const help = (z: string, text: string) => { if (el(z).dataset.text !== text) { el(z).dataset.text = text; el(z).innerHTML = tip(text); } };
    help('squareTip', `The .stl to print, for every table. It is ${num(square.height)} mm high, for stock ${num(host.stock())} mm or thicker, and stands on two ${num(cfg.pinDiameter)} mm dowels up to ${square.dowel} mm long. Change the dowels under Alignment pins on the G-code step.`);
    help('fileTip', !todo.length ? 'No points on this table are set to To drill.'
      : `Drills ${names(todo)} on table ${tableId}, ${num(cfg.pinDepth)} mm deep. Clear the table, load the ${pinTool(cfg).tool.name}, leave X0 Y0 at the centre and zero Z on the bare table. Then set the points to Drilled, which locks them.`);
    help('checkTip', `Run it after switching the machine on. It stops the bit over a peg hole of point ${p.id}. If it isn't over the middle, don't cut from there.`);
    button('square').disabled = !!blocked;
    button('file').disabled = !!blocked || !!bad.length || !todo.length;
    button('check').disabled = !!problem;
  };

  // Keep the keyboard inside the window while it is open.
  const behind = [...document.body.children].filter((e): e is HTMLElement => e instanceof HTMLElement && !e.inert);
  const close = () => {
    (document.activeElement as HTMLElement | null)?.blur(); // saves a number that is still being typed
    document.removeEventListener('keydown', onKey);
    for (const e of behind) e.inert = false;
    root.remove();
    back?.focus();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  root.addEventListener('mousedown', (e) => { if (e.target === root) close(); });
  root.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement, what = t.dataset.z;
    if (what === 'table') tableId = Number(t.value);
    else if (t.name === 'zeroPick') pointId = Number(t.value);
    else {
      if ((what === 'x' || what === 'y') && t.value !== '') editPoint(host.settings(), tableId, pointId, { [what]: t.valueAsNumber });
      host.changed();
    }
    draw();
  });
  el('map').addEventListener('mouseup', (e) => {
    // Not 'click': pressing the button saves a number being typed, which redraws the marks and loses the
    // click. By distance rather than by element, because the marks are small.
    if (e.button !== 0) return;
    const svg = el('map').querySelector('svg')!, m = svg.getScreenCTM();
    if (!m) return;
    const near = tablePoints(view()).map((p) => {
      const s = new DOMPoint(p.x, -p.y).matrixTransform(m);
      return { id: p.id, d: Math.hypot(s.x - 5 - e.clientX, s.y + 5 - e.clientY) };
    }).sort((a, b) => a.d - b.d)[0];
    if (near && near.d < 30) { pointId = near.id; draw(); }
  });
  root.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('button[data-z]'), what = b?.dataset.z;
    if (!b || b.getAttribute('aria-disabled') === 'true') return;
    if (what === 'close') close();
    else if (what === 'skip' || what === 'todo' || what === 'drilled') {
      editPoint(host.settings(), tableId, pointId, what === 'drilled' ? { drilled: true } : { drilled: false, drill: what === 'todo' });
      host.changed();
      draw();
    } else if (what === 'use') { Object.assign(host.settings(), { tableId, zeroPoint: pointId }); host.changed(); draw(); }
    else if (what === 'square') { const s = pointSquare(view(), host.stock()); void host.download({ name: s.name, text: s.text() }); }
    else if (what === 'file') { const points = ownPoints(host.settings(), tableId); host.changed(); void host.download(drillFile(view(), pointsToDrill(points))); }
    else if (what === 'check') { const p = tablePoints(view()).find((q) => q.id === pointId); if (p) void host.download(checkFile(view(), p)); }
  });
  draw();
  document.body.appendChild(root);
  for (const e of behind) e.inert = true;
  el('table').focus();
}
