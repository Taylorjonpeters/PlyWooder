import { activePoint, type CamSettings } from './cam';
import { fmtRun, sideKey, supportShortfall, type CamSheetRef, type ExportItem } from './gcodeExport';
import { CORNER_NAME, FLIP_NAME, pinLength, zeroCorner, type SideJob } from './twoSided';

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const num = (v: number) => String(Math.round(v * 100) / 100);

/** One thing to do at the machine: a setup action, a file to run, or something to be careful of. */
export type RunStep = { text: string; file?: string; seconds?: number; care?: boolean };
export type RunSection = { title: string; steps: RunStep[] };

export type RunSheetInput = { ref: CamSheetRef; sides: SideJob[]; all: ExportItem[]; picked: ExportItem[]; warnings: string[]; folder?: string };

/** Speeds at dial settings 1 to 6 of the Makita RT0701C, a common router for these machines, rpm. */
const MAKITA_DIAL = [10000, 12000, 17000, 22000, 27000, 30000];
/** GORDIX Studio's feed guide says not to go below dial 3 in wood. */
const GORDIX_MIN_RPM = MAKITA_DIAL[2];
/** The nearest dial setting to a speed, 1 to 6. */
export const makitaDial = (rpm: number) => MAKITA_DIAL.reduce((best, v, i) => (Math.abs(v - rpm) < Math.abs(MAKITA_DIAL[best] - rpm) ? i : best), 0) + 1;

/**
 * What to do at the machine for one sheet, in order, for the files being exported. It says the same
 * as the headers of the files themselves (src/gcode.ts), so the two must be kept in step.
 */
export function runSections({ ref, sides, picked, all }: RunSheetInput, cfg: CamSettings): RunSection[] {
  const has = (kind: ExportItem['kind'], side: string) => picked.filter((it) => it.kind === kind && it.side === side);
  const pins = !!sides[0]?.info?.pins;
  const zero = (s: SideJob) => CORNER_NAME[zeroCorner(s.info) ?? 'll'];
  const out: RunSection[] = [];
  const run = (it: ExportItem): RunStep => ({ text: 'Run', file: it.fileName, seconds: it.seconds });
  let zeroed = false;
  const point = activePoint(cfg);
  const machineZero = "X0 Y0 is the centre of the table. Leave it there: don't zero X or Y on the stock.";
  let last: string | undefined;
  // The GORDIX can't set its router's speed. The dial rides on the machine, so any change has to come before it moves.
  let speed: number | undefined;
  const setSpeed = (bit: string | undefined): RunStep[] => {
    const wanted = all.find((x) => x.bit === bit && x.rpm)?.rpm;
    if (cfg.machine !== 'gordix' || !wanted) return [];
    const rpm = Math.max(GORDIX_MIN_RPM, wanted);
    if (rpm === speed) return [];
    speed = rpm;
    return [{ text: `If this bit burns the wood, turn the router down towards ${rpm.toLocaleString('en-US')} rpm (dial ${makitaDial(rpm)} on a Makita RT0701C). Do it with the router off and the GORDIX standing still.` }];
  };

  const [table] = has('table', 'a');
  if (table) {
    out.push({ title: 'Table', steps: [
      ...setSpeed(table.bit),
      { text: `Clear the table, with no stock ${point ? 'or corner square ' : ''}on it. Load the ${table.bit}.` },
      { text: point ? `${machineZero} Zero Z on the bare table.` : `Zero X and Y at the ${cfg.origin === 'center' ? 'centre' : `${zero(sides[0])} corner`} of where the stock will lie. Zero Z on the bare table.` },
      run(table),
      { text: `Don't zero X or Y again until side B is done.${cfg.machine === 'gordix' ? ' Leave the GORDIX switched on too: it loses its position when the power goes off.' : ''}`, care: true },
    ] });
    zeroed = true;
    last = table.bit;
  }

  for (const s of sides) {
    const k = sideKey(s), b = k === 'b';
    const pen = has('pen', k), bounds = has('bounds', k), air = has('air', k), cut = has('cut', k);
    if (![pen, bounds, air, cut].some((x) => x.length)) continue;
    const steps: RunStep[] = [];
    const datum = s.info && CORNER_NAME[s.info.datum];

    if (!b && pins && !table) {
      steps.push({ text: 'The table file is not in this export. Its pin holes must already be in the table, and X0 Y0 must still be where it was when they were drilled.', care: true });
      zeroed = true;
    }
    if (b) {
      // Stock bigger than the sheet hangs over the other way once it is turned, onto the square.
      if (point) steps.push({ text: 'Lift the corner square and its dowels off the table.', care: true });
      steps.push({ text: `Turn the stock over ${FLIP_NAME[s.info!.flip]}.` });
      if (pins) {
        const { max, shop } = pinLength(s.job.stock, cfg);
        steps.push({ text: `Push the two ${num(cfg.pinDiameter)} mm pins through the stock into the table, then fix the stock down. Pins ${shop ? `${shop} mm long` : `cut to ${max} mm`} (${max} mm at most) stay below its top.` });
        steps.push({ text: "Don't zero X or Y. Only Z is zeroed again.", care: true });
      } else {
        steps.push({ text: `Line up the datum corner you marked. It is now the ${datum} corner.${picked.some((it) => it.kind === 'pen') ? ' Set it back on the pen lines: a gap anywhere else shows stock that is out of square.' : ''}` });
        steps.push(cfg.origin === 'center'
          ? { text: 'Keep X0 Y0 where it was for side A. Only Z is zeroed again.', care: true }
          : { text: `Zero X and Y again, at the datum corner (${datum}).`, care: true });
      }
    } else if (!zeroed) {
      steps.push(point ? { text: machineZero, care: true } : { text: `Zero X and Y at the ${cfg.origin === 'center' ? 'centre' : `${zero(s)} corner`} of where the stock will lie.` });
    }
    zeroed = true;

    for (const it of pen) {
      steps.push({ text: 'Fit a pen instead of the bit. Zero Z with its tip just touching the surface the stock will lie on.' }, run(it), { text: 'Take the pen out.' });
      last = undefined;
    }
    if (!b && point) {
      steps.push({ text: `If the GORDIX has been switched off since zero point ${point.id} was drilled, run its check file first: the bit must stop over the middle of the peg hole.`, care: true });
      steps.push({ text: `Stand the corner square on its two dowels at zero point ${point.id}.` });
      steps.push({ text: `Push the stock's square corner into it and fix the stock down.${s.info ? ' Mark that corner: it is the datum corner.' : ''}${pins ? ' Leave the alignment pins out.' : ''}` });
    } else if (!b) {
      steps.push({ text: pins ? 'Lay the stock over the pin holes and fix it down. Leave the pins out.'
        : `Lay the stock down${pen.length ? ' on the pen lines' : ''}${bounds.length ? '.' : ' and fix it down.'}${s.info ? ` Mark its ${datum} corner: that is the datum corner.` : ''}` });
    } else if (!pins && !bounds.length) steps.push({ text: 'Fix the stock down.' });
    if (supportShortfall(ref.sheet, [...bounds, ...air, ...cut], cfg) !== null) {
      steps.push({ text: 'Put scrap as thick as the stock around it. The machine drives past the stock\'s edge.', care: true });
    }

    /** Whatever the next file needs in the machine. Z is zeroed for every bit, and again after the flip. */
    let ready: string | undefined;
    const load = (bit: string | undefined) => {
      if (bit === undefined || bit === ready) return;
      steps.push(...setSpeed(bit));
      steps.push({ text: bit === 'laser' ? 'Switch to the laser module.' : `${bit === last ? 'Keep' : 'Load'} the ${bit}${bit === last ? ' in' : ''}. Zero Z on the top of the material.` });
      ready = last = bit;
    };
    for (const it of bounds) {
      load(all.find((x) => x.kind === 'cut' && x.side === k && x.bit !== 'laser')?.bit);
      steps.push(run(it), { text: pins || (point && !b) ? `Check that the bit stopped over the stock's ${datum ?? 'lower-left'} corner.` : `Line the stock's ${datum ?? 'lower-left'} corner up under the bit, then fix the stock down.` });
    }
    for (const it of air) { load(it.bit); steps.push({ ...run(it), text: 'Rehearse in the air: run' }); }
    for (const it of cut) { load(it.bit); steps.push(run(it)); }
    out.push({ title: s.info ? `Side ${k.toUpperCase()}` : 'Cut', steps });
  }
  return out;
}

/** A printable checklist for everything in the export, one page per sheet. Also works on a tablet by the machine. */
export function runSheetHtml(project: string, sheets: RunSheetInput[], cfg: CamSettings): string {
  const machine = cfg.machine === 'gordix' ? 'GORDIX' : 'GRBL';
  const page = (input: RunSheetInput) => {
    const { ref, sides, all, picked, warnings, folder } = input;
    const total = picked.reduce((t, it) => t + (it.seconds ?? 0), 0);
    const missing = all.filter((it) => (it.kind === 'cut' || it.kind === 'table') && !picked.includes(it));
    const step = (s: RunStep) => `<li${s.care ? ' class="care"' : ''}><label><input type="checkbox"><span>${esc(s.text)}${
      s.file ? ` <code>${esc(s.file)}</code>` : ''}${s.seconds === undefined ? '' : ` <small>${fmtRun(s.seconds)}</small>`}</span></label></li>`;
    return `<section>
<h1>${esc(ref.label)}</h1>
<p>${esc(project)} · Stock <b>${num(ref.sheet.w)} × ${num(ref.sheet.h)} × ${num(sides[0].job.stock)} mm</b> · ${machine}${total ? ` · about ${fmtRun(total)} of running` : ''}${folder ? ` · Folder <code>${esc(folder)}</code>` : ''}</p>
${warnings.length ? `<div class="warn"><b>Check first</b><ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}
${runSections(input, cfg).map((s) => `<h2>${esc(s.title)}</h2>\n<ol>${s.steps.map(step).join('\n')}</ol>`).join('\n')}
${missing.length ? `<p class="missing"><b>Not in this export:</b> ${missing.map((it) => `<code>${esc(it.fileName)}</code>`).join(', ')}</p>` : ''}
</section>`;
  };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(project)} run sheet</title>
<style>
body { max-width: 760px; margin: 0 auto; padding: 24px; font: 15px/1.45 system-ui, sans-serif; color: #111; background: #fff; }
section + section { margin-top: 48px; padding-top: 24px; border-top: 1px solid #999; break-before: page; }
h1 { margin: 0; font-size: 22px; } h2 { margin: 20px 0 6px; font-size: 17px; break-after: avoid; } p { margin: 4px 0; }
ol { list-style: none; margin: 0; padding: 0; } ol li { padding: 5px 0; border-bottom: 1px solid #ddd; break-inside: avoid; }
label { display: flex; gap: 10px; align-items: flex-start; } input { flex: none; width: 17px; height: 17px; margin: 2px 0 0; }
.care { font-weight: 700; } code { font: 13px ui-monospace, Consolas, monospace; overflow-wrap: anywhere; } small { color: #555; }
.warn { margin: 12px 0; padding: 8px 12px; border: 2px solid #111; } .warn ul { margin: 4px 0 0; padding-left: 20px; } .missing { margin-top: 14px; }
@media print { body { max-width: none; padding: 0; } section + section { margin: 0; padding: 0; border: 0; } }
</style></head><body>
${sheets.map(page).join('\n')}
</body></html>
`;
}
