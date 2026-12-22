import * as THREE from 'three';

/*
 * Sizes in mm, in the body's own frame: the bit's axis is x = y = 0, z = 0 is the surface the
 * wheels stand on, and +Y is the machine's north.
 */
const LEG_IN = 52, LEG_OUT = 172, LEG_HALF = 22;
/** How far out along x and y each corner's belts leave the body. */
const CORNER = 124;
/** Heights of the lower and upper belt above the surface, and how far apart they sit on a post. */
const BELT_Z = 27, BELT_GAP = 18;
/** Bit tip to collet, and the height of the router's nose, where the spindle shaft comes out. */
const STICKOUT = 30, COLLET = 18, NOSE = 82;
/** Corners anticlockwise from south-west: the order anchors take when sorted by angle. */
const CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const;

/** A box standing on z = z0, optionally sloping down to height `h1` at its +x end. */
function block(lx: number, ly: number, h: number, z0: number, h1 = h) {
  const geo = new THREE.BoxGeometry(lx, ly, 1);
  const p = geo.getAttribute('position');
  for (let i = 0; i < p.count; i++) p.setZ(i, p.getZ(i) < 0 ? z0 : z0 + (p.getX(i) < 0 ? h : h1));
  geo.computeVertexNormals();
  return geo;
}

/** A cylinder along z, from z0 up to z0 + h. */
function post(r: number, h: number, z0: number, segments = 24) {
  return new THREE.CylinderGeometry(r, r, h, segments).rotateX(Math.PI / 2).translate(0, 0, z0 + h / 2);
}

function mat(color: number, roughness = 0.6, metalness = 0.1) {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

function add(parent: THREE.Object3D, geo: THREE.BufferGeometry, m: THREE.Material, x = 0, y = 0, z = 0) {
  const mesh = new THREE.Mesh(geo, m);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

/**
 * A stylised stand-in for the GORDIX, not a dimensioned model: recognisable from a couple of
 * metres (X-shaped black body with a pale base plate, router in the middle, orange dust hood,
 * box to the north and round screen to the south, belts to the corners) and built to be posed
 * every frame. The front is left open so the bit can be seen cutting.
 */
export class GordixModel {
  readonly object = new THREE.Group();
  private body = new THREE.Group();
  private tool = new THREE.Group();
  private bit = new THREE.Group();
  private shaft: THREE.Mesh;
  private belts: THREE.Mesh[] = [];
  private posts: THREE.Group[] = [];
  /** Anchors in CORNERS order. */
  private anchors = CORNERS.map(() => new THREE.Vector3());
  private hasAnchors = false;
  private beltsOn = true;

  constructor() {
    const shell = mat(0x3b3e44), trim = mat(0x25272b, 0.75), plate = mat(0xc4c8ce, 0.45, 0.25);
    const alloy = mat(0xaeb3ba, 0.4, 0.3), motor = mat(0x23808c, 0.5), steel = mat(0x8d9299, 0.35, 0.35);
    const orange = mat(0xf07818, 0.45, 0);
    const hood = new THREE.MeshStandardMaterial({
      color: 0xff8a1f, roughness: 0.3, transparent: true, opacity: 0.45, depthWrite: false, side: THREE.DoubleSide,
    });
    const glass = new THREE.MeshStandardMaterial({ color: 0x14202c, roughness: 0.25, emissive: 0x1d5a86, emissiveIntensity: 0.6 });
    const b = this.body;

    // Four legs in an X, each on a pale plate and a wheel.
    const len = LEG_OUT - LEG_IN, mid = (LEG_IN + LEG_OUT) / 2;
    const leg = block(len, LEG_HALF * 2, 58, 17, 36);
    const base = block(len + 4, LEG_HALF * 2 + 4, 5, 13);
    const wheel = new THREE.CylinderGeometry(9, 9, 16, 16); // axle along y, across the leg
    const pulley = post(11, 34, 18, 16);
    for (const [sx, sy] of CORNERS) {
      const arm = new THREE.Group();
      arm.rotation.z = Math.atan2(sy, sx);
      add(arm, leg, shell, mid);
      add(arm, base, plate, mid);
      add(arm, wheel, trim, LEG_OUT - 22, 0, 9);
      b.add(arm);
      add(b, pulley, trim, sx * CORNER, sy * CORNER);
    }

    // Side towers tie the legs together; nothing tall crosses the front.
    const side = block(24, 66, 58, 17), cap = block(18, 52, 5, 75);
    for (const s of [-1, 1]) {
      add(b, side, shell, s * 62, 6);
      add(b, cap, trim, s * 62, 6);
    }

    // North: the electronics box, which also carries the router clamp.
    add(b, block(64, 50, 100, 17), shell, 0, 72);
    add(b, block(68, 54, 5, 13), plate, 0, 72);
    add(b, block(52, 38, 6, 117), trim, 0, 74);
    add(b, block(34, 20, 20, 96), trim, 0, 40);
    add(b, new THREE.TorusGeometry(34, 6, 8, 32), trim, 0, 0, 106);
    add(b, block(100, 20, 34, 17), shell, 0, 56);

    // South: the round screen, kept low so the bit shows over it.
    add(b, block(92, 10, 7, 14), plate, 0, -72);
    add(b, post(20, 13, 14, 32), trim, 0, -66);
    add(b, post(15, 1, 27, 32), glass, 0, -66);

    // The router: 65 mm barrel, motor cap and power switch.
    add(b, post(29, 6, NOSE), steel);
    add(b, post(32.5, 58, NOSE + 6, 32), alloy);
    add(b, post(34, 40, NOSE + 64, 32), motor);
    add(b, post(24, 12, NOSE + 104, 24), trim);
    add(b, block(16, 8, 18, NOSE + 74), trim, 0, -34);

    // Dust hood round the back half of the bit, with its spout to the west.
    const skirt = new THREE.CylinderGeometry(42, 42, 58, 20, 1, true, Math.PI / 2, Math.PI);
    add(b, skirt.rotateX(Math.PI / 2), hood, 0, 0, 43);
    const spout = add(b, new THREE.CylinderGeometry(15, 15, 76, 16), orange, -72, 18, 66);
    spout.rotation.z = Math.PI / 2 - 0.25;
    spout.rotateX(-0.3);

    // Collet and bit, which ride up and down and turn; the shaft stretches back to the router.
    add(this.tool, post(12, COLLET, STICKOUT, 6), steel);
    add(this.bit, post(0.5, STICKOUT, 0, 12), mat(0xd9b44a, 0.35, 0.3));
    add(this.bit, block(0.2, 1.04, STICKOUT * 0.7, 0), trim, 0.42); // a flute, so the spin shows
    this.tool.add(this.bit);
    b.add(this.tool);
    this.shaft = add(b, post(5, 1, -1, 12), steel, 0, 0, NOSE);

    this.object.add(b);

    // Belts are one unit box each, stretched into place; two per corner.
    const belt = new THREE.BoxGeometry(1, 3, 10), webbing = mat(0x55585e, 0.85, 0);
    for (let i = 0; i < CORNERS.length * 2; i++) {
      const m = add(this.object, belt, webbing);
      m.rotation.order = 'ZYX';
      this.belts.push(m);
    }
    const stake = post(8, 48, -14, 16), foot = post(17, 4, -14, 24), head = post(10, 4, 34, 16);
    for (let i = 0; i < CORNERS.length; i++) {
      const g = new THREE.Group();
      add(g, stake, alloy);
      add(g, foot, trim);
      add(g, head, orange);
      this.object.add(g);
      this.posts.push(g);
    }

    this.setTool(6);
    this.setPose(0, 0, 0, 5, 0);
    this.setAnchors(null);
  }

  /** Bit diameter, mm. */
  setTool(diameter: number) {
    this.bit.scale.set(diameter, diameter, 1);
  }

  /** Bit axis at (x, y), standing on a surface at height surfaceZ, bit tip at bitZ (parent coordinates), spindle turned to spin radians. */
  setPose(x: number, y: number, surfaceZ: number, bitZ: number, spin: number) {
    this.body.position.set(x, y, surfaceZ);
    const depth = bitZ - surfaceZ;
    this.tool.position.z = depth;
    this.tool.rotation.z = spin;
    this.shaft.rotation.z = spin;
    this.shaft.scale.z = Math.max(0.001, NOSE - depth - STICKOUT - COLLET);
    this.stretchBelts();
  }

  /** Four belt anchor points in parent coordinates, or null for no belts. */
  setAnchors(anchors: THREE.Vector3[] | null) {
    this.hasAnchors = !!anchors;
    if (anchors) {
      // Whatever order they arrive in, going round their middle pairs them with corners uncrossed.
      const cx = anchors.reduce((s, a) => s + a.x, 0) / anchors.length;
      const cy = anchors.reduce((s, a) => s + a.y, 0) / anchors.length;
      const round = [...anchors].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
      this.anchors.forEach((v, i) => {
        v.copy(round[i]);
        this.posts[i].position.copy(v);
      });
    }
    for (const p of this.posts) p.visible = this.hasAnchors;
    this.showBelts(this.beltsOn);
  }

  /** Show or hide only the belts (they come off while the machine is lifted away). */
  showBelts(on: boolean) {
    this.beltsOn = on;
    for (const m of this.belts) m.visible = on && this.hasAnchors;
    this.stretchBelts();
  }

  /** Lower belts end on the anchor itself, upper ones just above it on the same post. */
  private stretchBelts() {
    if (!this.hasAnchors) return;
    const o = this.body.position;
    for (let i = 0; i < this.belts.length; i++) {
      const c = i >> 1, level = (i & 1) * BELT_GAP;
      const a = this.anchors[c], m = this.belts[i];
      const x = o.x + CORNERS[c][0] * CORNER, y = o.y + CORNERS[c][1] * CORNER, z = o.z + BELT_Z + level;
      const dx = a.x - x, dy = a.y - y, dz = a.z + level - z;
      const flat = Math.hypot(dx, dy);
      m.position.set(x + dx / 2, y + dy / 2, z + dz / 2);
      m.rotation.set(0, -Math.atan2(dz, flat), Math.atan2(dy, dx));
      m.scale.x = Math.hypot(flat, dz);
    }
  }

  /** Geometries and materials. */
  dispose() {
    const owned = new Set<{ dispose(): void }>();
    this.object.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      owned.add(o.geometry);
      for (const m of [o.material].flat()) owned.add(m as THREE.Material);
    });
    for (const r of owned) r.dispose();
  }
}
