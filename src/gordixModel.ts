import * as THREE from 'three';

/*
 * Sizes in mm, in the body's own frame: the bit's axis is x = y = 0, z = 0 is the surface the
 * body stands on, and +Y is the machine's north.
 */
/** Half the outline of one leg, as [distance out, half width], from the hub to its blunt end. */
const LEG = [[62, 28], [150, 24], [172, 12]] as const;
/** Height of the body at the hub and at the ends of the legs, and of the router's top. */
const HUB_TOP = 70, LEG_TOP = 38, ROUTER_TOP = 140;
/** How far out along x and y each corner's cable leaves the body, and its height above the surface. */
const CORNER = 120, CABLE_Z = 28;
/** Corners anticlockwise from south-west: the order anchors take when sorted by angle. */
const CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const;

/** The body's see-through colours, [colour, opacity]: walls, top, router walls, router top. */
const CALM = [[0x23262b, 0.4], [0x4a5059, 0.28], [0x9aa2ac, 0.45], [0xf0f2f5, 0.55]] as const;
/** The same when the machine may tip. */
const RISK = [[0xb00d0d, 0.6], [0xe02020, 0.5], [0xc41414, 0.6], [0xff5a5a, 0.65]] as const;

/** A cylinder along z, from z0 up to z0 + h. */
function post(r: number, h: number, z0: number, segments = 24) {
  return new THREE.CylinderGeometry(r, r, h, segments).rotateX(Math.PI / 2).translate(0, 0, z0 + h / 2);
}

/** The body: an X with a flat base, its legs sloping down from the hub. Group 0 is walls, 1 the top. */
function xBody() {
  const walls: number[] = [], tops: number[] = [], base: number[] = [], hub: number[][] = [];
  const outline: number[][] = [];
  const fan = (out: number[], pts: number[][]) => {
    for (let i = 2; i < pts.length; i++) out.push(...pts[0], ...pts[i - 1], ...pts[i]);
  };
  const [near, far] = [LEG[0][0], LEG[LEG.length - 1][0]];
  for (const [sx, sy] of CORNERS) {
    const c = sx * Math.SQRT1_2, k = sy * Math.SQRT1_2;
    const at = (x: number, y: number) => [x * c - y * k, x * k + y * c, HUB_TOP + ((LEG_TOP - HUB_TOP) * (x - near)) / (far - near)];
    const leg = [...LEG.map(([x, y]) => at(x, -y)), ...[...LEG].reverse().map(([x, y]) => at(x, y))];
    fan(tops, leg);
    hub.push(leg[0], leg[leg.length - 1]);
    outline.push(...leg);
  }
  fan(tops, hub);
  const down = (p: number[]) => [p[0], p[1], 0];
  outline.forEach((p, i) => {
    const q = outline[(i + 1) % outline.length];
    fan(walls, [down(p), down(q), q, p]);
    base.push(0, 0, 0, ...down(q), ...down(p));
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([...walls, ...base, ...tops], 3));
  const side = (walls.length + base.length) / 3;
  geo.addGroup(0, side, 0);
  geo.addGroup(side, tops.length / 3, 1);
  return geo;
}

/** Unlit, so each shape is one flat colour however the view is turned. */
function flat(color: number) {
  return new THREE.MeshBasicMaterial({ color });
}

/** The same, see-through. */
function clear(color: number, opacity: number) {
  return new THREE.MeshBasicMaterial({ color, opacity, transparent: true, depthWrite: false });
}

function add(parent: THREE.Object3D, geo: THREE.BufferGeometry, m: THREE.Material | THREE.Material[], x = 0, y = 0, z = 0) {
  const mesh = new THREE.Mesh(geo, m);
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

/**
 * The GORDIX as a flat, see-through icon, not a dimensioned model: the X-shaped body flat on the
 * stock, the box to the north, the round screen to the south and the router in the middle, with a
 * faint cable to each corner. The cut shows through it, and the bit, ringed, has the only accent
 * colour.
 */
export class GordixModel {
  readonly object = new THREE.Group();
  private body = new THREE.Group();
  private bit: THREE.Mesh;
  private cables: THREE.Mesh[] = [];
  private posts: THREE.Mesh[] = [];
  /** Anchors in CORNERS order. */
  private anchors = CORNERS.map(() => new THREE.Vector3());
  private hasAnchors = false;
  private cablesOn = true;
  /** The body's materials, in CALM's order. */
  private tints = CALM.map(([color, opacity]) => clear(color, opacity));
  private risk = false;

  constructor() {
    const pale = flat(0xb4bac2), paleTop = flat(0xe4e7eb);
    const b = this.body;
    const shell = this.tints.slice(0, 2), router = this.tints.slice(2);
    const line = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, depthWrite: false });
    const solid = new THREE.MeshBasicMaterial({ colorWrite: false, transparent: true });

    /**
     * Only a shape's nearest surface shows, so overlaps and far sides don't pile up into murk: a
     * colourless copy, a hair smaller, sets the depth first, then the tint, then the outline.
     */
    const glass = (geo: THREE.BufferGeometry, m: THREE.Material[]) => {
      geo.computeBoundingBox();
      const mid = geo.boundingBox!.getCenter(new THREE.Vector3());
      const core = add(b, geo, solid);
      core.scale.setScalar(0.985);
      core.position.copy(mid).multiplyScalar(0.015);
      core.renderOrder = 1;
      add(b, geo, m).renderOrder = 2;
      const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 12), line);
      edges.renderOrder = 3;
      b.add(edges);
    };
    // Box faces run +x, -x, +y, -y, +z, -z; cylinder ones side, top, bottom.
    const [side, top] = shell;
    glass(xBody(), shell);
    glass(new THREE.BoxGeometry(60, 40, 95).translate(0, 62, 47.5), [side, side, side, side, top, side]);
    glass(post(20, 24, 0, 40).translate(0, -72, 0), [side, top, side]);
    glass(post(33, ROUTER_TOP - HUB_TOP, HUB_TOP, 40), [router[0], router[1], router[0]]);
    this.bit = add(b, post(0.5, 1, 0, 16), flat(0xff6a00));
    // A ring round the bit, drawn over everything, so its place always shows.
    const onTop = new THREE.MeshBasicMaterial({ color: 0xff6a00, side: THREE.DoubleSide, depthTest: false, transparent: true });
    const marker = add(b, new THREE.RingGeometry(15, 20, 40), onTop, 0, 0, 1);
    marker.renderOrder = 4;
    this.object.add(b);

    // Each cable is a unit cylinder along x, stretched into place.
    const cable = new THREE.CylinderGeometry(4, 4, 1, 8).rotateZ(Math.PI / 2);
    const faint = new THREE.MeshBasicMaterial({ color: 0x2b2e33, transparent: true, opacity: 0.25, depthWrite: false });
    const stake = post(8, 40, -14, 16);
    for (let i = 0; i < CORNERS.length; i++) {
      const m = add(this.object, cable, faint);
      m.rotation.order = 'ZYX';
      this.cables.push(m);
      this.posts.push(add(this.object, stake, [pale, paleTop, pale]));
    }

    this.setTool(6);
    this.setPose(0, 0, 0, 5);
    this.setAnchors(null);
  }

  /** Turn the body red, for where the machine may tip. */
  setRisk(on: boolean) {
    if (on === this.risk) return;
    this.risk = on;
    (on ? RISK : CALM).forEach(([color, opacity], i) => { this.tints[i].color.set(color); this.tints[i].opacity = opacity; });
  }

  /** Bit diameter, mm. */
  setTool(diameter: number) {
    this.bit.scale.x = this.bit.scale.y = diameter;
  }

  /** Bit axis at (x, y), standing on a surface at height surfaceZ, bit tip at bitZ (parent coordinates). */
  setPose(x: number, y: number, surfaceZ: number, bitZ: number) {
    this.body.position.set(x, y, surfaceZ);
    const depth = bitZ - surfaceZ;
    this.bit.position.z = depth;
    this.bit.scale.z = Math.max(0.001, HUB_TOP - depth); // from the tip up to the router
    this.stretchCables();
  }

  /** Four cable anchor points in parent coordinates, or null for no cables. */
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
    this.showCables(this.cablesOn);
  }

  /** Show or hide only the cables (they come off while the machine is lifted away). */
  showCables(on: boolean) {
    this.cablesOn = on;
    for (const m of this.cables) m.visible = on && this.hasAnchors;
    this.stretchCables();
  }

  private stretchCables() {
    if (!this.hasAnchors) return;
    const o = this.body.position;
    this.cables.forEach((m, i) => {
      const a = this.anchors[i];
      const x = o.x + CORNERS[i][0] * CORNER, y = o.y + CORNERS[i][1] * CORNER, z = o.z + CABLE_Z;
      const dx = a.x - x, dy = a.y - y, dz = a.z - z;
      const run = Math.hypot(dx, dy);
      m.position.set(x + dx / 2, y + dy / 2, z + dz / 2);
      m.rotation.set(0, -Math.atan2(dz, run), Math.atan2(dy, dx));
      m.scale.x = Math.hypot(run, dz);
    });
  }

  /** Geometries and materials. */
  dispose() {
    const owned = new Set<{ dispose(): void }>();
    this.object.traverse((o) => {
      if (!(o instanceof THREE.Mesh || o instanceof THREE.LineSegments)) return;
      owned.add(o.geometry);
      for (const m of [o.material].flat()) owned.add(m as THREE.Material);
    });
    for (const r of owned) r.dispose();
  }
}
