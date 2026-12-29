/**
 * The version shown in the header, and the What's new modal. The modal opens once after an
 * update, and any time from the version link. A first visit doesn't open it: there is nothing
 * new to someone who hasn't used the app before.
 */
declare const __APP_VERSION__: string;
declare const __APP_BUILD__: string;

export const APP_VERSION = __APP_VERSION__;
const BUILD = __APP_BUILD__;

/** Newest first. Keep each line short: what changed, in the words the app uses. */
const CHANGELOG: { version: string; items: [string, string][] }[] = [
  {
    version: '0.5.0',
    items: [
      ['Zero points.', 'Drill peg holes for a printed corner square in up to five places on each GORDIX table, then pick one and push the stock into the square. Set up zero points on the Layout step shows every table and its points on a drawing. No more centring scrap by eye.'],
      ['Manual layout.', 'Switch Layout to Manual to drag, rotate and nudge parts, or move them to another sheet. Right-click a part to leave it off.'],
      ['Export step.', 'One table lists every file for each sheet: cutting, set-up and rehearsal, DXF and SVG. Tick what you want and save it all at once. The sidebar switches the optional files on. It says so if you skipped Simulate.'],
      ['Simulate.', 'The new name for Visualize.'],
      ['File numbers.', 'Names now count in tens, like 020_sideA_s1_6mm, so the GORDIX lists them in run order.'],
      ['Less chatter.', 'Pockets, holes and outlines are cut with the bit pushing against the wood (conventional milling) instead of climbing.'],
      ['Room at the edge.', 'CNC parts stay at least one bit width in from the stock\'s edge, so every side gets cut.'],
    ],
  },
  {
    version: '0.4.0',
    items: [
      ['Two-sided machining.', 'Tick Machine both sides on the G-code step: pick a datum corner and a flip, and get side A and side B files.'],
      ['Squareness.', 'Without pins, side B is only as accurate as the stock\'s corners. Draw stock edge with pen draws the whole outline, so you can check the stock after the flip.'],
      ['Alignment square.', 'A printable .stl to screw down at the datum corner, before and after the flip.'],
      ['Alignment pins.', 'Tick it to line the stock up on two pins in your table, so it need not be square. Run the table file first, and don\'t zero X or Y again. The pin holes are cut in one smooth spiral, so the bit doesn\'t sit and burn the wood.'],
      ['Smoother curves.', 'Arcs follow the true shape to 0.01 mm instead of running as long straight cuts, which could leave burn marks at each corner. Import STEP and DXF files again, then export, to get this.'],
      ['Export G-code.', 'One dialog lists every file: side A, side B, stock placement and air cuts, for each sheet. Tick what you want and save it all at once. Each sheet gets its own folder.'],
      ['Shorter file names.', 'Names start with the run number and the side, like 02_sideA_s1_6mm, so you can tell files apart in the 15 characters the GORDIX menu shows.'],
      ['Run sheet.', 'A printable checklist goes with the export: which file to run, which bit to load, when to zero and when to flip. It also says how far to turn the router down if a bit burns the wood.'],
      ['G-code run in Visualize.', 'The sidebar lists the files in run order and follows the cut, down to the line being run. Click a file to play from there.'],
      ['Tipping warnings.', 'In Visualize the GORDIX and the timeline turn red where it drives past what the stock can carry. Preview settings can turn this off, or pause the animation there.'],
      ['Flip in Visualize.', 'A GORDIX cuts side A, the sheet turns over, and it cuts side B. Click the flip icon on the timeline to play from the flip.'],
      ['Fix.', 'Arcs in inch DXF drawings could be up to 1.3 mm off. They are now as accurate as in mm drawings.'],
    ],
  },
  {
    version: '0.3.1',
    items: [
      ['Fit to view.', 'Layout sheets size to the window, so a whole sheet shows without scrolling. Full width fills the pane instead.'],
    ],
  },
  {
    version: '0.3.0',
    items: [
      ['Clear small offcuts.', 'Small holes and scrap trapped between parts are milled away instead of flying loose. On by default, up to 100 mm.'],
    ],
  },
  {
    version: '0.2.0',
    items: [
      ['GORDIX faces north.', 'Every sheet is drawn as it sits on the machine, with the GORDIX pointing up.'],
      ['Swap X and Y.', 'A button by the sheet size turns the sheet on the machine.'],
      ['True GORDIX range.', "Reach uses the machine's own limit rule, so files that fit here load on the machine."],
      ['Reach warnings.', 'A warning shows when the stock edge is out of reach, or Z leaves −30 to +3 mm.'],
      ['Pen bounds.', 'The pen draws only the edges it can reach.'],
      ['Air cut on GORDIX.', 'It runs at the safe height.'],
      ['Autosave.', 'Your work saves as you go. You can also save a project to a file.'],
      ['Save dialogs.', 'Downloads open a Save dialog. Several files go into one folder you pick.'],
      ['File names.', 'Bounds files start with bounds_ so they sort together.'],
      ['Fix.', 'The sheet size no longer resets when the page loads.'],
    ],
  },
  {
    version: '0.1',
    items: [['First release.', 'Nesting for saw and CNC, a GORDIX G-code workspace, the bit library, DXF import and Suggest size.']],
  },
];

const SEEN = 'plywooder.seenVersion';

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const versionLabel = () => `v${APP_VERSION}${BUILD ? ` · ${BUILD}` : ''}`;

export const showWhatsNew = () => {
  if (document.getElementById('whatsNew')) return;
  try { localStorage.setItem(SEEN, APP_VERSION); } catch { /* storage unavailable */ }
  const root = document.createElement('div');
  root.className = 'modal';
  root.id = 'whatsNew';
  root.innerHTML = `<div class="modalBox supportBox whatsNewBox" role="dialog" aria-modal="true" aria-labelledby="whatsNewTitle">
      <header class="modalHead"><h2 id="whatsNewTitle">What's new</h2><span class="hint">${esc(versionLabel())}</span></header>
      <div class="supportBody">
        ${CHANGELOG.map((r) => `<section><h3>v${esc(r.version)}</h3><ul>${r.items.map(([b, t]) => `<li><b>${esc(b)}</b> ${esc(t)}</li>`).join('')}</ul></section>`).join('')}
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
};

/**
 * Open What's new once for a returning visitor on a new version. `returning` says whether this
 * browser has used the app before (saved settings exist).
 */
export const whatsNewOnUpdate = (returning: boolean) => {
  let seen: string | null = null;
  try { seen = localStorage.getItem(SEEN); } catch { return; }
  if (seen === APP_VERSION) return;
  if (!returning) { try { localStorage.setItem(SEEN, APP_VERSION); } catch { /* storage unavailable */ } return; }
  showWhatsNew();
};
