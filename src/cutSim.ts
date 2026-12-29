import * as THREE from 'three';
import { leavesSupport } from './cam';
import type { CamFile, Corner, Flip, Move, OpKind } from './cam';
import { MACHINES } from './gcode';
import { cornerPoint, flipCorner, flipPoint } from './twoSided';
import { alignSquareHeight, alignSquareTriangles } from './alignSquare';
import { GordixModel } from './gordixModel';
import { plywoodMaterials, FACE_MM } from './plywood';

/**
 * The end of the Simulate animation for a two-sided sheet: the machine cuts side A, the stock
 * turns over, and the machine cuts side B. It plays the same moves the G-code files are written
 * from, each side in its own machine coordinates, and only the stock turns: if the mirroring were
 * wrong, side B's cuts would land in the wrong place here too.
 *
 * The stock is a grid that remembers how deep each point has been cut from either face. Where the
 * two depths meet, the wood is gone.
 */
export type SimJob = {
  w: number; h: number;
  /** Stock thickness the cuts were planned for, mm. */
  t: number;
  flip: Flip;
  /** The datum corner as the stock lies for side A. */
  datum: Corner;
  /** Registration pins, in side A's coordinates, and the file that drills the table for them. */
  pins?: { at: { x: number; y: number }[]; diameter: number; length: number; depth: number; table: CamFile };
  /** Side A's files, then side B's. */
  sides: [CamFile[], CamFile[]];
  /** Cable anchors, half the distance apart along X and Y, about `centre`. */
  anchors: { x: number; y: number };
  /** The table's centre, in sheet coordinates. */
  centre: { x: number; y: number };
  /** How far from the sheet's centre the stock can carry the machine (stockSupport), or null when that doesn't limit it. */
  support?: { x: number; y: number } | null;
};

/** Grid points for the whole stock: enough to show a 6 mm cut on a full sheet, and still quick to redraw. */
const MAX_POINTS = 300_000;
const BOARD = 200;
const OP_NAME = { label: 'labels', pin: 'pin holes', pocket: 'pockets', hole: 'holes', outline: 'outlines' } as const;
const smooth = (x: number) => { const k = Math.min(1, Math.max(0, x)); return k * k * (3 - 2 * k); };

/** One side's router moves with the run time each ends at, seconds, and the file and move each one is. */
type Track = { m: Move; r: number; t: number; file: number; move: number }[];

/** Side A, side B, and 2 for the bare table, drilled for pins before the stock goes on. */
export type SimSide = 0 | 1 | 2;
type Phase = { kind: 'in' | 'cut' | 'out' | 'lay' | 'flip' | 'done'; side: SimSide; dur: number };

/** Where the machining has got to. */
export type SimState = {
  kind: Phase['kind']; side: SimSide;
  /** The file being run, as its place in that side's files, and the move of it; meaningful while `kind` is `cut`. */
  file: number; move: number; op: OpKind | null;
  /** How much of each file has run, 0..1, by side then file. */
  done: [number[], number[], number[]];
  /** The stock has been turned over. */
  flipped: boolean;
  /** The machine is past what the stock can carry, so it may tip. */
  risk: boolean;
};

export class CutSim {
  readonly group = new THREE.Group();
  /** What the camera should fit. */
  readonly box: THREE.Box3;
  /** Playing time, ms. */
  readonly duration: number;
  private phases: Phase[];
  private tracks: [Track, Track, Track];
  /** The run time each file starts and ends at, by side then file. */
  private spans: [Span[], Span[], Span[]];
  state: SimState | null = null;
  /** When the machine is past what the stock can carry, in run time, by side. The table always carries it. */
  private risks: [Range[], Range[], Range[]];
  /** Whether the machine turns red there. */
  showRisk = true;
  private pins: THREE.Mesh[] = [];
  private holes: THREE.Mesh[] = [];
  private machine = new GordixModel();
  private stock = new THREE.Group();
  private owned: { dispose(): void }[] = [];
  private nx: number;
  private ny: number;
  /** Cut depth from side A (even entries) and side B (odd), mm, in side A's coordinates. */
  private depth: Float32Array;
  private tex: THREE.DataTexture;
  /** How far each side has been cut into `depth`: whole moves done, and the fraction of the next. */
  private done: [{ i: number; f: number }, { i: number; f: number }] = [{ i: 0, f: 0 }, { i: 0, f: 0 }];

  constructor(private job: SimJob) {
    const { w, h, t } = job;
    const cell = Math.max(1, Math.sqrt((w * h) / MAX_POINTS));
    this.nx = Math.max(2, Math.ceil(w / cell));
    this.ny = Math.max(2, Math.ceil(h / cell));
    this.depth = new Float32Array((this.nx + 1) * (this.ny + 1) * 2);
    this.tex = new THREE.DataTexture(this.depth, this.nx + 1, this.ny + 1, THREE.RGFormat, THREE.FloatType);
    this.tex.needsUpdate = true;
    this.owned.push(this.tex);

    this.tracks = [track(job.sides[0]), track(job.sides[1]), track(job.pins ? [job.pins.table] : [])];
    this.spans = [spans(job.sides[0], this.tracks[0]), spans(job.sides[1], this.tracks[1]), spans(job.pins ? [job.pins.table] : [], this.tracks[2])];
    const { support } = job;
    this.risks = [0, 1, 2].map((s) => (support && s !== 2 ? riskRanges(this.tracks[s], job, support) : [])) as [Range[], Range[], Range[]];
    const cutTime = (k: Track) => {
      let mm = 0;
      for (let i = 1; i < k.length; i++) mm += Math.hypot(k[i].m.x - k[i - 1].m.x, k[i].m.y - k[i - 1].m.y);
      // Long jobs play faster, so a full sheet doesn't take minutes to watch.
      return k.length ? Math.min(24000, Math.max(6000, mm / 5)) : 0;
    };
    const side = (s: 0 | 1 | 2): Phase[] => (this.tracks[s].length
      ? [{ kind: 'in', side: s, dur: 900 }, { kind: 'cut', side: s, dur: cutTime(this.tracks[s]) }, { kind: 'out', side: s, dur: 900 }] : []);
    this.phases = [...side(2), ...(job.pins ? [{ kind: 'lay', side: 0, dur: 1100 } as Phase] : []), ...side(0), { kind: 'flip', side: 0, dur: job.pins ? 4200 : 3200 }, ...side(1), { kind: 'done', side: 1, dur: 900 }];
    this.duration = this.phases.reduce((a, p) => a + p.dur, 0);

    this.buildStock();
    this.buildBench();
    this.machine.setAnchors([[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) =>
      new THREE.Vector3(job.centre.x + x * job.anchors.x, job.centre.y + y * job.anchors.y, t + 22)));
    this.group.add(this.machine.object);
    this.box = new THREE.Box3(new THREE.Vector3(-BOARD, -BOARD, 0), new THREE.Vector3(w + BOARD, h + BOARD, t));
  }

  /** The stock, centred on its own middle so it can turn about it. */
  private buildStock() {
    const { w, h, t, datum } = this.job;
    const { nx, ny } = this;
    const faces = (top: boolean) => {
      const n = (nx + 1) * (ny + 1);
      const pos = new Float32Array(n * 3), uv = new Float32Array(n * 2), cell = new Float32Array(n * 3);
      for (let j = 0, i = 0; j <= ny; j++) for (let k = 0; k <= nx; k++, i++) {
        const x = (k / nx) * w, y = (j / ny) * h;
        pos.set([x - w / 2, y - h / 2, top ? t / 2 : -t / 2], i * 3);
        uv.set([x / FACE_MM, y / FACE_MM], i * 2);
        cell.set([k, j, top ? 1 : 0], i * 3);
      }
      const index = new Uint32Array(nx * ny * 6);
      for (let j = 0, i = 0; j < ny; j++) for (let k = 0; k < nx; k++, i += 6) {
        const a = j * (nx + 1) + k, b = a + 1, c = a + nx + 1, d = c + 1;
        index.set([a, b, d, a, d, c], i);
      }
      return geometry(pos, uv, cell, index);
    };
    // The four edges, as strips from the top face to the bottom one, so a cut that runs off the
    // sheet notches its edge too.
    const edges = () => {
      const run = [
        ...Array.from({ length: nx + 1 }, (_, k) => [k, 0]), ...Array.from({ length: ny + 1 }, (_, j) => [nx, j]),
        ...Array.from({ length: nx + 1 }, (_, k) => [nx - k, ny]), ...Array.from({ length: ny + 1 }, (_, j) => [0, ny - j]),
      ];
      const pos: number[] = [], uv: number[] = [], cell: number[] = [], index: number[] = [];
      run.forEach(([k, j], i) => {
        const x = (k / nx) * w, y = (j / ny) * h;
        for (const top of [1, 0]) {
          pos.push(x - w / 2, y - h / 2, top ? t / 2 : -t / 2);
          uv.push((x + y) / 400, top);
          cell.push(k, j, top);
        }
        if (i + 1 < run.length) index.push(i * 2, i * 2 + 1, i * 2 + 3, i * 2, i * 2 + 3, i * 2 + 2);
      });
      return geometry(new Float32Array(pos), new Float32Array(uv), new Float32Array(cell), new Uint32Array(index));
    };
    const geometry = (pos: Float32Array, uv: Float32Array, cell: Float32Array, index: Uint32Array) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      g.setAttribute('cell', new THREE.BufferAttribute(cell, 3));
      g.setIndex(new THREE.BufferAttribute(index, 1));
      this.owned.push(g);
      return g;
    };
    const [face, edge] = plywoodMaterials();
    for (const m of [face, edge]) { this.carve(m); this.owned.push(m); }
    this.stock.add(new THREE.Mesh(faces(true), face), new THREE.Mesh(faces(false), face), new THREE.Mesh(edges(), edge));

    // The pencil mark on the datum corner. It goes right through, so it shows on both faces.
    const c = cornerPoint(datum, w, h), inset = Math.min(26, w / 8, h / 8);
    const mark = this.mesh(new THREE.CylinderGeometry(inset * 0.45, inset * 0.45, t + 1.2, 24).rotateX(Math.PI / 2), 0xd3452f);
    mark.position.set(c.x - w / 2 + (c.x ? -inset : inset), c.y - h / 2 + (c.y ? -inset : inset), 0);
    this.stock.add(mark);
    this.group.add(this.stock);
  }

  /** Make a plywood material sink by the cut depth at each grid point, and vanish where the wood is gone. */
  private carve(m: THREE.MeshStandardMaterial) {
    m.side = THREE.DoubleSide;
    m.flatShading = true; // normals from the carved shape itself
    m.onBeforeCompile = (s) => {
      s.uniforms.uDepth = { value: this.tex };
      s.uniforms.uT = { value: this.job.t };
      s.vertexShader = `attribute vec3 cell;\nuniform highp sampler2D uDepth;\nuniform float uT;\nvarying float vCut;\nvarying float vGone;\n${s.vertexShader}`
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vec2 cutAB = min(texelFetch(uDepth, ivec2(cell.xy), 0).rg, vec2(uT));
          vCut = cell.z > 0.5 ? cutAB.r : cutAB.g;
          vGone = cutAB.r + cutAB.g > uT - 0.05 ? 1.0 : 0.0;
          transformed.z += cell.z > 0.5 ? -vCut : vCut;`);
      s.fragmentShader = `varying float vCut;\nvarying float vGone;\n${s.fragmentShader}`
        .replace('#include <map_fragment>', `if (vGone > 0.999) discard;
          #include <map_fragment>
          diffuseColor.rgb *= mix(vec3(1.0), vec3(0.74, 0.55, 0.38), smoothstep(0.0, 0.6, vCut));`);
    };
  }

  private mesh(geo: THREE.BufferGeometry, color: number) {
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.85 });
    this.owned.push(geo, mat);
    return new THREE.Mesh(geo, mat);
  }

  /** What stays put: the board underneath, the pen-drawn outline, and the two corner squares. */
  private buildBench() {
    const { w, h, t, datum, flip } = this.job;
    const board = this.mesh(new THREE.BoxGeometry(w + BOARD * 2, h + BOARD * 2, 18), 0x9a8a74);
    board.position.set(w / 2, h / 2, -10);
    this.group.add(board);

    const line = new THREE.BufferGeometry().setFromPoints([[0, 0], [w, 0], [w, h], [0, h]].map(([x, y]) => new THREE.Vector3(x, y, 0)));
    const ink = new THREE.LineBasicMaterial({ color: 0x1f3a6e });
    this.owned.push(line, ink);
    this.group.add(new THREE.LineLoop(line, ink));

    const { pins } = this.job;
    if (pins) {
      const hole = new THREE.CircleGeometry(pins.diameter / 2 + 1, 24), rod = new THREE.CylinderGeometry(pins.diameter / 2, pins.diameter / 2, pins.length, 24).rotateX(Math.PI / 2);
      for (const p of pins.at) {
        const dark = this.mesh(hole, 0x2b2118), pin = this.mesh(rod, 0xb9c2c9);
        dark.position.set(p.x, p.y, -0.6);
        pin.position.set(p.x, p.y, 0);
        this.holes.push(dark);
        this.pins.push(pin);
        this.group.add(dark, pin);
      }
      return; // pins do the corner squares' job
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(alignSquareTriangles(alignSquareHeight(t)), 3));
    geo.computeVertexNormals();
    // The square is modelled for a lower-left corner; a quarter turn takes it to each next one round.
    const turn: Record<Corner, number> = { ll: 0, lr: 1, ur: 2, ul: 3 };
    for (const c of [datum, flipCorner(datum, flip)]) {
      const sq = this.mesh(geo, 0xe0752d);
      const p = cornerPoint(c, w, h);
      sq.position.set(p.x, p.y, -0.8);
      sq.rotation.z = (turn[c] * Math.PI) / 2;
      this.group.add(sq);
    }
  }

  /** Where in the playing time the stock starts to turn over, 0..1. */
  get flipAt() {
    const i = this.phases.findIndex((p) => p.kind === 'flip');
    return this.phases.slice(0, i).reduce((a, p) => a + p.dur, 0) / this.duration;
  }

  /** Where in the playing time a file starts to run, 0..1, or null when it isn't played (laser marks). */
  fileAt(side: SimSide, file: number) {
    const i = this.phases.findIndex((p) => p.kind === 'cut' && p.side === side), span = this.spans[side][file];
    if (i < 0 || !span || span.to <= span.from) return null;
    const before = this.phases.slice(0, i).reduce((a, p) => a + p.dur, 0);
    // A hair in, so rounding can't leave it on the last move of the file before.
    const f = span.from / this.tracks[side].at(-1)!.t + 1e-6;
    return (before + f * this.phases[i].dur) / this.duration;
  }

  /** The stretches of the playing time, 0..1, where the machine may tip. */
  get riskZones(): Range[] {
    let at = 0;
    return this.phases.flatMap((p) => {
      const from = at, total = this.tracks[p.side].at(-1)?.t ?? 0;
      at += p.dur;
      return p.kind === 'cut' && total ? this.risks[p.side].map((r) => ({ from: (from + (r.from / total) * p.dur) / this.duration, to: (from + (r.to / total) * p.dur) / this.duration })) : [];
    });
  }

  /** The same within one file's own run, 0..1. */
  fileRisks(side: SimSide, file: number): Range[] {
    const span = this.spans[side][file];
    if (!span || span.to <= span.from) return [];
    const at = (t: number) => (Math.min(span.to, Math.max(span.from, t)) - span.from) / (span.to - span.from);
    return this.risks[side].map((r) => ({ from: at(r.from), to: at(r.to) })).filter((r) => r.to > r.from);
  }

  private stateAt(p: Phase, flipped: boolean, cutFrac: (s: SimSide) => number): SimState {
    const done = ([0, 1, 2] as const).map((s) => {
      const at = cutFrac(s) * (this.tracks[s].at(-1)?.t ?? 0);
      return this.spans[s].map(({ from, to }) => (to > from ? Math.min(1, Math.max(0, (at - from) / (to - from))) : cutFrac(s) > 0 && at >= from ? 1 : 0));
    }) as SimState['done'];
    const track = this.tracks[p.side], now = track[Math.min(this.find(p.side, cutFrac(p.side)).i, track.length - 1)];
    return { kind: p.kind, side: p.side, file: now?.file ?? -1, move: now?.move ?? 0, op: now?.m.op ?? null, done, flipped, risk: false };
  }

  /** Show the job at `k` (0..1) of its playing time. Returns what is happening, in words. */
  set(k: number): string {
    let at = Math.min(1, Math.max(0, k)) * this.duration, i = 0;
    while (i < this.phases.length - 1 && at > this.phases[i].dur) at -= this.phases[i++].dur;
    const p = this.phases[i], f = Math.min(1, at / p.dur);
    const flipAt = this.phases.findIndex((q) => q.kind === 'flip');
    const cutFrac = (s: 0 | 1 | 2) => {
      const c = this.phases.findIndex((q) => q.kind === 'cut' && q.side === s);
      return c < 0 || i < c ? 0 : i > c ? 1 : f;
    };
    const { w, h, t, flip } = this.job;
    this.state = this.stateAt(p, i > flipAt, cutFrac);

    this.cutTo(0, cutFrac(0));
    const poseB = this.cutTo(1, cutFrac(1));
    const pose = p.side === 1 ? poseB : this.poseAt(p.side, cutFrac(p.side));

    // Turn about the middle, lifted enough that the low edge never goes through the board.
    // With pins, they go in while the stock is up, and it comes down on them.
    const turn = i < flipAt ? 0 : i > flipAt ? 1 : smooth(f);
    this.stock.rotation.set(flip === 'y' ? Math.PI * turn : 0, flip === 'x' ? Math.PI * turn : 0, 0);
    this.stock.position.set(w / 2, h / 2, t / 2 + Math.sin(Math.PI * turn) * ((flip === 'x' ? w : h) / 2));
    this.setPins(cutFrac(2), i < flipAt ? 0 : i > flipAt ? 1 : f);
    if (p.kind === 'lay') this.stock.position.z += (1 - smooth(f)) * 500;
    this.stock.visible = p.side !== 2;

    const away = p.kind === 'in' ? 1 - smooth(f) : p.kind === 'out' ? smooth(f) : p.kind === 'cut' ? 0 : 1;
    this.machine.object.visible = p.kind === 'in' || p.kind === 'cut' || p.kind === 'out';
    this.machine.showCables(away < 0.02);
    const { support } = this.job;
    this.state.risk = !!support && !!pose && p.kind === 'cut' && p.side !== 2 && leavesSupport([pose], this.job, support);
    this.machine.setRisk(this.showRisk && this.state.risk);
    if (pose) {
      this.machine.setTool(pose.d);
      // Lifted off and set down from the front, the way it is carried on.
      const top = p.side === 2 ? 0 : t;
      this.machine.setPose(pose.x, pose.y - away * 500, top + away * 420, top + pose.z + away * 420);
    }
    if (p.side === 2) return p.kind === 'cut' ? 'Table: pin holes' : 'Table';
    if (p.kind === 'lay') return 'Lay the stock on';
    const S = p.side ? 'B' : 'A';
    if (p.kind === 'flip') return flip === 'x' ? 'Flip left to right' : 'Flip bottom to top';
    if (p.kind === 'done') return 'Both sides cut';
    return p.kind === 'cut' && pose ? `Side ${S}: ${OP_NAME[pose.op]}` : `Side ${S}`;
  }

  /** Holes appear as the table is drilled; the pins drop in during the first half of the flip. */
  private setPins(drilled: number, flipped: number) {
    const { pins } = this.job;
    if (!pins) return;
    this.holes.forEach((m, i) => { m.visible = drilled > (i + 0.2) / this.holes.length; });
    const drop = smooth((flipped - 0.15) / 0.3);
    for (const m of this.pins) {
      m.visible = flipped > 0.15;
      m.position.z = pins.length / 2 - pins.depth + (1 - drop) * 250;
    }
  }

  /** The move a side is in after fraction `k` of its run time, and how far through it. */
  private find(s: 0 | 1 | 2, k: number) {
    const track = this.tracks[s];
    const at = k * (track.at(-1)?.t ?? 0);
    let lo = 0, hi = track.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (track[mid].t <= at) lo = mid + 1; else hi = mid; }
    if (lo >= track.length) return { i: track.length, f: 0 };
    const from = lo ? track[lo - 1].t : 0;
    return { i: lo, f: (at - from) / Math.max(1e-9, track[lo].t - from) };
  }

  private poseAt(s: 0 | 1 | 2, k: number) {
    const track = this.tracks[s];
    if (!track.length) return null;
    const { i, f } = this.find(s, k);
    const b = track[Math.min(i, track.length - 1)], a = i > 0 ? track[Math.min(i, track.length) - 1] : b;
    const g = i >= track.length ? 1 : f;
    const mix = (p: number, q: number) => p + (q - p) * g;
    return { x: mix(a.m.x, b.m.x), y: mix(a.m.y, b.m.y), z: mix(a.m.z, b.m.z), d: b.r * 2, op: b.m.op };
  }

  /** Bring one side's cuts to fraction `k` of its run. Going back starts that side over. */
  private cutTo(s: 0 | 1, k: number) {
    const track = this.tracks[s], to = this.find(s, k), was = this.done[s];
    if (to.i < was.i || (to.i === was.i && to.f < was.f)) {
      for (let i = s; i < this.depth.length; i += 2) this.depth[i] = 0;
      this.done[s] = { i: 0, f: 0 };
      this.tex.needsUpdate = true;
    }
    const from = this.done[s];
    if (to.i === from.i && to.f === from.f) return this.poseAt(s, k);
    for (let i = Math.max(1, from.i); i <= Math.min(to.i, track.length - 1); i++) {
      this.stamp(s, track[i - 1], track[i], i === from.i ? from.f : 0, i === to.i ? to.f : 1);
    }
    this.done[s] = to;
    this.tex.needsUpdate = true;
    return this.poseAt(s, k);
  }

  /** Sink the grid under the bit along one move, from fraction `f0` to `f1` of it. */
  private stamp(s: 0 | 1, a: Track[number], b: Track[number], f0: number, f1: number) {
    if (b.m.rapid || (a.m.z >= 0 && b.m.z >= 0)) return;
    const { w, h, t, flip } = this.job;
    const { nx, ny, depth } = this;
    const sx = w / nx, sy = h / ny;
    // A bit thinner than the grid still has to leave a line.
    const r = Math.max(b.r, Math.max(sx, sy) * 0.75), r2 = r * r;
    const p = s ? flipPoint(a.m, flip, w, h) : a.m, q = s ? flipPoint(b.m, flip, w, h) : b.m;
    const n = Math.max(1, Math.ceil((Math.hypot(q.x - p.x, q.y - p.y) * (f1 - f0)) / (Math.min(sx, sy) * 0.6)));
    for (let k = 0; k <= n; k++) {
      const f = f0 + ((f1 - f0) * k) / n;
      const x = p.x + (q.x - p.x) * f, y = p.y + (q.y - p.y) * f;
      const d = Math.min(t, -(a.m.z + (b.m.z - a.m.z) * f));
      if (d <= 0) continue;
      const i0 = Math.max(0, Math.ceil((x - r) / sx)), i1 = Math.min(nx, Math.floor((x + r) / sx));
      const j0 = Math.max(0, Math.ceil((y - r) / sy)), j1 = Math.min(ny, Math.floor((y + r) / sy));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        if ((i * sx - x) ** 2 + (j * sy - y) ** 2 > r2) continue;
        const c = (j * (nx + 1) + i) * 2 + s;
        if (d > depth[c]) depth[c] = d;
      }
    }
  }

  dispose() {
    for (const o of this.owned) o.dispose();
    this.machine.dispose();
  }
}

/** Router moves in run order; laser marks don't cut, so they are left out. */
function track(files: CamFile[]): Track {
  const out: Track = [];
  let t = 0;
  for (const [file, f] of files.entries()) {
    if (f.kind !== 'router') continue;
    for (const [move, m] of f.moves.entries()) {
      const p = out.at(-1)?.m ?? m;
      t += Math.hypot(m.x - p.x, m.y - p.y, m.z - p.z) / (m.rapid ? MACHINES.gordix.rapidSpeed : Math.max(1, m.f));
      out.push({ m, r: f.tool!.diameter / 2, t, file, move });
    }
  }
  return out;
}

export type Range = { from: number; to: number };

/** Stretches of a timeline, 0..1, with those too close together to tell apart joined into one. */
export function joinNear(zones: Range[]): Range[] {
  const out: Range[] = [];
  for (const z of zones) {
    const last = out.at(-1);
    if (last && z.from - last.to < 0.003) last.to = z.to; else out.push({ ...z });
  }
  return out;
}

/**
 * Where playing from `from` to `to` should stop: just inside the first stretch it comes into, or null.
 * A stretch it is already in doesn't count, so playing on from a stop goes through to the next one.
 */
export function stopIn(zones: Range[], from: number, to: number): number | null {
  const z = zones.find((r) => r.from > from && r.from <= to);
  return z ? Math.min(z.to, z.from + 1e-6) : null;
}

/** The parts of a track, in run time, where the bit is more than `s` from the sheet's centre along X or Y. */
function riskRanges(track: Track, sheet: { w: number; h: number }, s: { x: number; y: number }): Range[] {
  const out: Range[] = [];
  const push = (from: number, to: number) => {
    if (to <= from) return;
    const last = out.at(-1);
    if (last && from - last.to < 1e-6) last.to = to; else out.push({ from, to });
  };
  track.forEach((b, i) => {
    const a = track[i - 1] ?? b, t0 = track[i - 1]?.t ?? 0, at = (f: number) => t0 + f * (b.t - t0);
    // The stretch of the move that is inside the carried rectangle; the rest is at risk.
    let lo = 0, hi = 1;
    for (const [p, q, half, r] of [[a.m.x, b.m.x, sheet.w / 2, s.x], [a.m.y, b.m.y, sheet.h / 2, s.y]]) {
      const from = p - half, d = q - p, edge = r + 0.01; // leavesSupport's own tolerance
      if (Math.abs(d) < 1e-9) { if (Math.abs(from) > edge) hi = -1; continue; }
      const [f, g] = [(-edge - from) / d, (edge - from) / d];
      lo = Math.max(lo, Math.min(f, g));
      hi = Math.min(hi, Math.max(f, g));
    }
    if (lo >= hi) push(at(0), at(1));
    else { push(at(0), at(lo)); push(at(hi), at(1)); }
  });
  return out;
}

type Span = Range;
/** When each file runs. One that isn't in the track (laser marks) takes no time, where it would come. */
function spans(files: CamFile[], track: Track): Span[] {
  const end = new Map(track.map((k) => [k.file, k.t]));
  let from = 0;
  return files.map((_, i) => { const span = { from, to: end.get(i) ?? from }; from = span.to; return span; });
}
