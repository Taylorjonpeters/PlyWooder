// The printable corner alignment square: npx tsx scripts/align-square-test.ts
import { ALIGN_SQUARE, alignSquareHeight, alignSquareTriangles, alignSquareStl } from '../src/alignSquare';

let failures = 0;
function test(name: string, fn: () => void) {
  try { fn(); console.log(`  ok    ${name}`); } catch (e) { failures++; console.log(`  FAIL  ${name}\n        ${(e as Error).message}`); }
}
function expect(cond: boolean, msg: string) { if (!cond) throw new Error(msg); }

type V = [number, number, number];
const trisOf = (t: Float32Array): [V, V, V][] =>
  Array.from({ length: t.length / 9 }, (_, i) => [0, 3, 6].map((k) => [t[i * 9 + k], t[i * 9 + k + 1], t[i * 9 + k + 2]] as V) as [V, V, V]);
const area2 = ([a, b, c]: [V, V, V]) => {
  const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]);
};
const volume = (tris: [V, V, V][]) =>
  tris.reduce((s, [a, b, c]) => s + a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0]), 0) / 6;
/** Every directed edge appears once, and so does its reverse. */
const checkClosed = (tris: [V, V, V][]) => {
  const edges = new Map<string, number>();
  for (const t of tris) for (let i = 0; i < 3; i++) {
    const k = `${t[i].join(',')}>${t[(i + 1) % 3].join(',')}`;
    edges.set(k, (edges.get(k) ?? 0) + 1);
  }
  for (const [k, n] of edges) {
    const back = k.split('>').reverse().join('>');
    expect(n === 1 && edges.get(back) === 1, `edge ${k} used ${n} times, reversed ${edges.get(back) ?? 0}`);
  }
};
/** How many triangles a vertical line through (x, y) passes through. */
const hits = (tris: [V, V, V][], x: number, y: number) =>
  tris.filter((t) => {
    const s = t.map((a, i) => { const b = t[(i + 1) % 3]; return (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]); });
    return s.every((v) => v > 1e-9) || s.every((v) => v < -1e-9);
  }).length;

const exactVolume = (h: number) => {
  const { arm, width: w, relief, hole, countersink } = ALIGN_SQUARE;
  const r = hole / 2;
  const sink = Math.min(countersink / 2 - r, h - 1);
  const R = r + sink;
  const plate = (2 * arm * w - w * w - 0.75 * Math.PI * relief ** 2) * h;
  const screw = Math.PI * r * r * (h - sink) + (Math.PI * sink * (R * R + R * r + r * r)) / 3;
  return plate - ALIGN_SQUARE.holes.length * screw;
};

for (const h of [2, 4, 12]) {
  console.log(`height ${h}`);
  const tris = trisOf(alignSquareTriangles(h));

  test('closed manifold with consistent winding', () => checkClosed(tris));
  test('no degenerate triangles', () => expect(tris.every((t) => area2(t) > 1e-6), 'a triangle has no area'));
  test('bounding box is 100 x 100 x height', () => {
    const span = [0, 1, 2].map((k) => { const v = tris.flat().map((p) => p[k]); return [Math.min(...v), Math.max(...v)]; });
    expect(JSON.stringify(span) === JSON.stringify([[-25, 75], [-25, 75], [0, h]]), JSON.stringify(span));
  });
  test('volume is positive and matches the analytic one within 1%', () => {
    const got = volume(tris), want = exactVolume(h);
    expect(got > 0 && Math.abs(got - want) / want < 0.01, `${got} vs ${want}`);
  });
  test('reference faces lie exactly on x = 0 and y = 0 and reach the relief', () => {
    for (const [axis, other] of [[0, 1], [1, 0]]) {
      const face = tris.filter((t) => t.every((p) => p[axis] === 0) && t.every((p) => p[other] > 0));
      const along = face.flat().map((p) => p[other]);
      expect(Math.min(...along) === ALIGN_SQUARE.relief && Math.max(...along) === 75, `face ${axis} spans ${Math.min(...along)}..${Math.max(...along)}`);
      expect(Math.abs(face.reduce((s, t) => s + area2(t) / 2, 0) - 72 * h) < 1e-3, `face ${axis} area`);
    }
    expect(!tris.flat().some((p) => p[0] > 1e-9 && p[1] > 1e-9), 'the square reaches into the stock quadrant');
  });
  test('screw holes go right through', () => {
    for (const c of ALIGN_SQUARE.holes) expect(hits(tris, c.x + 0.013, c.y + 0.021) === 0, `hole at ${c.x}, ${c.y} is blocked`);
    expect(hits(tris, 40.013, -12.479) === 2, 'solid arm should have a top and a bottom');
  });
  test('at least 1 mm of straight hole under the countersink', () => {
    const { x, y } = ALIGN_SQUARE.holes[0];
    const bore = tris.flat().filter((p) => Math.abs(Math.hypot(p[0] - x, p[1] - y) - ALIGN_SQUARE.hole / 2) < 1e-4).map((p) => p[2]);
    const straight = Math.max(...bore);
    expect(straight >= 1 && straight === h - Math.min(2.25, h - 1), `straight part is ${straight}`);
  });
}

console.log('stl and heights');
test('STL text has one facet per triangle', () => {
  const stl = alignSquareStl(12);
  expect(stl.startsWith('solid ') && stl.trimEnd().endsWith('endsolid align_square'), 'bad header or footer');
  expect((stl.match(/^facet normal /gm) ?? []).length === alignSquareTriangles(12).length / 9, 'facet count');
  expect(!/NaN|Infinity/.test(stl), 'bad number');
});
test('height follows the stock', () => {
  for (const [stock, want] of [[3, 2.5], [6, 4], [12, 10], [18, 12], [2, 2], [4, 3.5], [9.8, 7.5]]) {
    expect(alignSquareHeight(stock) === want, `stock ${stock}: ${alignSquareHeight(stock)}, wanted ${want}`);
  }
});

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
