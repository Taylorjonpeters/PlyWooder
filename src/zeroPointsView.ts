import { currentTable, largestSheet, pinTool, tablePoints, type CamSettings, type ZeroPoint } from './cam';
import { checkFile, drillFile, pegProblem, pointProblem, pointSquare, pointsToDrill } from './zeroPoints';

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

/** The dialog that places a table's zero points and makes their files. */
export function openZeroPoints(host: ZeroPointsHost) {
  if (document.getElementById('zeroPoints')) return;
  const cfg = host.settings();
  const back = document.activeElement as HTMLElement | null;
  const root = document.createElement('div');
  root.className = 'modal';
  root.id = 'zeroPoints';
  document.body.appendChild(root);

  /** The table's own list, so the positions stop following the suggestions once they matter. */
  const own = (): ZeroPoint[] => (cfg.zeroPoints[currentTable(cfg).id] ??= tablePoints(cfg));

  const draw = () => {
    const focused = (document.activeElement as HTMLElement | null)?.dataset.z;
    const points = tablePoints(cfg), table = currentTable(cfg);
    const todo = pointsToDrill(points), blocked = pegProblem(cfg);
    const bad = todo.some((p) => pointProblem(cfg, p, points));
    const square = pointSquare(cfg, host.stock());
    const picked = points.find((p) => p.id === cfg.zeroPoint);
    const row = (p: ZeroPoint) => {
      const most = largestSheet(cfg, p), problem = pointProblem(cfg, p, points);
      const pos = (k: 'x' | 'y') => `<td><input type="number" data-z="${k}-${p.id}" value="${num(p[k])}" step="any" aria-label="Point ${p.id}, ${k.toUpperCase()}" ${p.drilled ? 'disabled' : ''}/></td>`;
      return `<tr><th scope="row">${p.id}</th>${pos('x')}${pos('y')}
        <td class="most">${problem ? `<b class="warnText">${esc(problem)}</b>` : `${num(most.w)} × ${num(most.h)} mm`}</td>
        <td><input type="checkbox" data-z="drill-${p.id}" aria-label="Drill point ${p.id}" ${p.drill && !p.drilled ? 'checked' : ''} ${p.drilled ? 'disabled' : ''}/></td>
        <td><input type="checkbox" data-z="drilled-${p.id}" aria-label="Point ${p.id} is drilled" ${p.drilled ? 'checked' : ''}/></td></tr>`;
    };
    root.innerHTML = `<div class="modalBox zeroBox" role="dialog" aria-modal="true" aria-labelledby="zeroTitle">
      <header class="modalHead"><h2 id="zeroTitle">Zero points on table ${table.id}</h2><button class="ghost" type="button" data-z="close">Done</button></header>
      <div class="supportBody">
        <p>Drill holes for a corner square in up to five places. For each job, stand the square at one of them and push the stock's square corner into it.</p>
        <div class="zeroScroll"><table class="zeroTable">
          <thead><tr><th scope="col">Point</th><th scope="col">X (mm)</th><th scope="col">Y (mm)</th><th scope="col">Biggest sheet</th><th scope="col">Drill</th><th scope="col">Drilled</th></tr></thead>
          <tbody>${points.map(row).join('')}</tbody>
        </table></div>
        <p class="hint">X and Y are the square's inside corner, measured from the centre of the table.</p>
        ${blocked ? `<p class="warnText">${esc(blocked)}</p>` : ''}
        <ol class="zeroSteps">
          <li><div><b>Print the corner square.</b> It is ${num(square.height)} mm high, for stock ${num(host.stock())} mm or thicker. It stands on two ${num(cfg.pinDiameter)} mm dowels, ${square.dowel} mm long at most.</div>
            <button class="ghost" type="button" data-z="square" ${blocked ? 'disabled' : ''}>Download square (.stl)</button></li>
          <li><div><b>Drill the table.</b> Clear it, load the ${esc(pinTool(cfg).tool.name)}, leave X0 Y0 at the centre and zero Z on the bare table. The holes are ${num(cfg.pinDepth)} mm deep. Tick Drilled once it has run.</div>
            <button class="ghost" type="button" data-z="file" ${blocked || bad || !todo.length ? 'disabled' : ''}>Download drilling file</button></li>
          <li><div><b>Check after switching on.</b> ${picked ? `This file stops the bit over a peg hole of point ${picked.id}. If it isn't over the middle, don't cut from there.` : 'Pick a zero point on the Layout step to get a file that stops the bit over one of its peg holes.'}</div>
            <button class="ghost" type="button" data-z="check" ${picked && !pointProblem(cfg, picked, points) ? '' : 'disabled'}>Download check file</button></li>
        </ol>
        <p class="hint">Dowel size, hole width and depth are the ones for Alignment pins, under Two-sided on the G-code step.</p>
      </div></div>`;
    root.querySelector<HTMLElement>(`[data-z="${focused ?? 'close'}"]`)?.focus();
  };

  const close = () => { document.removeEventListener('keydown', onKey); root.remove(); back?.focus(); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  root.addEventListener('mousedown', (e) => { if (e.target === root) close(); });
  root.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement;
    const [what, id] = (el.dataset.z ?? '').split('-');
    const p = own().find((q) => q.id === Number(id));
    if (!p) return;
    if (what === 'drill' || what === 'drilled') p[what] = el.checked;
    else if ((what === 'x' || what === 'y') && Number.isFinite(parseFloat(el.value))) p[what] = parseFloat(el.value);
    host.changed();
    draw();
  });
  root.addEventListener('click', (e) => {
    const what = (e.target as HTMLElement).closest<HTMLElement>('button[data-z]')?.dataset.z;
    if (what === 'close') close();
    else if (what === 'square') { const s = pointSquare(cfg, host.stock()); void host.download({ name: s.name, text: s.text() }); }
    else if (what === 'file') { const points = own(); host.changed(); void host.download(drillFile(cfg, pointsToDrill(points))); }
    else if (what === 'check') { const p = tablePoints(cfg).find((q) => q.id === cfg.zeroPoint); if (p) void host.download(checkFile(cfg, p)); }
  });
  draw();
}
