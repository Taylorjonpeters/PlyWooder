/**
 * The disabled parts of a sheet, listed under the GORDIX compass beside it, and dragging one from
 * there onto any sheet of the same thickness. Works in Auto too: the drop then starts Manual.
 */
import { applyXform, bbox, type Poly, type Region, type Xform } from './geom';
import type { MaterialGroup, PlacedShape } from './layout';
import { type Room, findPlacement, itemsOf, placedBox, roomFor, settle } from './manualLayout';
import type { NestSettings } from './nest';

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** An outline as an SVG path, with Y turned to run down the screen. */
const pathOf = (rs: Region[]) => rs.flatMap((r) => [r.outer, ...r.holes])
  .map((p: Poly) => `M${p.map((q) => `${q.x.toFixed(1)},${(-q.y).toFixed(1)}`).join('L')}Z`).join('');

export function trayHtml(off: PlacedShape[]): string {
  if (!off.length) return '';
  // A square of pictures: two, three or four across as it fills, and past sixteen it scrolls.
  const across = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(off.length))));
  return `<div class="partTray"><b>Disabled · ${off.length}</b><div class="trayGrid" style="--across:${across}">${off.map((p) => {
    const b = bbox(p.regions.flatMap((r) => r.outer)), pad = Math.max(b.maxX - b.minX, b.maxY - b.minY) * 0.03;
    const name = esc(p.part.name + (p.copy ? ` #${p.copy + 1}` : ''));
    return `<button type="button" class="trayPart" data-off-key="${esc(p.key)}" title="${name}: drag onto a sheet, or click to put it back" aria-label="${name}, disabled">
      <svg viewBox="${b.minX - pad} ${-b.maxY - pad} ${b.maxX - b.minX + 2 * pad} ${b.maxY - b.minY + 2 * pad}" aria-hidden="true"><path d="${pathOf(p.regions)}"/></svg>
      <span>${name}</span></button>`;
  }).join('')}</div></div>`;
}

export type TrayHost = {
  /** The layout on screen, disabled parts included, or null while it can't be edited. */
  layout: () => { settings: NestSettings; groups: MaterialGroup[] } | null;
  off: () => ReadonlySet<string>;
  /** Put a disabled part here and enable it. */
  drop: (key: string, si: number, xform: Xform) => void;
};

type Drag = {
  key: string; pointer: number; chip: HTMLElement; section: HTMLElement; downX: number; downY: number;
  /** Follows the pointer while it isn't over a sheet with room. */
  float: HTMLElement | null; ghost: SVGPathElement | null; rooms: Map<number, Room>; to: { si: number; xform: Xform } | null;
};

export class PartTray {
  private drag: Drag | null = null;
  /** A drag that ends over its own list also makes a click, which isn't one. */
  private dragged = false;

  constructor(sheets: HTMLElement, private host: TrayHost) {
    sheets.addEventListener('pointerdown', (e) => this.down(e));
    sheets.addEventListener('click', (e) => { if (this.dragged) { this.dragged = false; e.stopImmediatePropagation(); } }, true);
    document.addEventListener('pointermove', (e) => this.move(e));
    document.addEventListener('pointerup', (e) => this.end(e, true));
    document.addEventListener('pointercancel', (e) => this.end(e, false));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && this.drag) { e.stopPropagation(); this.stop(); } }, true);
  }

  private down(e: PointerEvent) {
    this.dragged = false;
    const chip = (e.target as Element).closest<HTMLElement>('.trayPart');
    if (!chip || e.button !== 0 || this.drag || !this.host.layout()) return;
    this.drag = {
      key: chip.dataset.offKey!, pointer: e.pointerId, chip, section: chip.closest<HTMLElement>('.group')!, downX: e.clientX, downY: e.clientY,
      float: null, ghost: null, rooms: new Map(), to: null,
    };
  }

  private move(e: PointerEvent) {
    const d = this.drag, layout = d && this.host.layout();
    if (!d || e.pointerId !== d.pointer) return;
    // The sheets were redrawn, or the layout went out of date, under the drag.
    if (!layout || !d.chip.isConnected) { this.stop(); return; }
    if (!d.float) {
      if (Math.hypot(e.clientX - d.downX, e.clientY - d.downY) < 4) return;
      this.dragged = true;
      d.chip.setPointerCapture(e.pointerId);
      d.float = d.chip.cloneNode(true) as HTMLElement;
      d.float.classList.add('float');
      document.body.appendChild(d.float);
      d.chip.classList.add('taken');
    }
    e.preventDefault();
    d.float.style.left = `${e.clientX}px`;
    d.float.style.top = `${e.clientY}px`;
    d.to = null;
    const over = this.sheetAt(d.section, e.clientX, e.clientY);
    const at = findPlacement(layout.groups, d.key);
    if (over && at) {
      const s = layout.settings, g = layout.groups[at.gi], items = itemsOf(g), item = items.get(d.key)!, off = this.host.off();
      const others = g.result!.sheets[over.si].placements.filter((p) => !off.has(p.key));
      const rot = at.placement.xform.rot, m = over.svg.getScreenCTM()!;
      const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse()), b = placedBox(item, { rot, tx: 0, ty: 0 }, s);
      // Held by its middle.
      const want: Xform = { rot, tx: p.x - (b.minX + b.maxX) / 2, ty: s.sheetH - p.y - (b.minY + b.maxY) / 2 };
      let room = d.rooms.get(over.si);
      if (!room) d.rooms.set(over.si, (room = roomFor(item, rot, others, items, s)));
      const xform = settle(item, want, room, others, items, s, e.altKey ? 0 : Math.min(12, 6 / m.a));
      if (xform) {
        d.to = { si: over.si, xform };
        if (!d.ghost) {
          d.ghost = document.createElementNS('http://www.w3.org/2000/svg', 'path');
          d.ghost.setAttribute('class', 'trayGhost');
          d.ghost.setAttribute('d', pathOf(item.regions.map((r) => ({ outer: applyXform(r.outer, { rot, tx: 0, ty: 0 }), holes: r.holes.map((h) => applyXform(h, { rot, tx: 0, ty: 0 })) }))));
        }
        if (d.ghost.parentNode !== over.svg) over.svg.appendChild(d.ghost);
        d.ghost.setAttribute('transform', `translate(${xform.tx} ${s.sheetH - xform.ty})`);
      }
    }
    if (!d.to) d.ghost?.remove();
    d.float.hidden = !!d.to;
    d.float.querySelector('span')!.textContent = over && !d.to ? 'No room here' : d.chip.querySelector('span')!.textContent;
  }

  private sheetAt(section: HTMLElement, x: number, y: number) {
    for (const card of section.querySelectorAll<HTMLElement>('.sheetCard')) {
      const svg = card.querySelector<SVGSVGElement>(':scope > svg, :scope > .sheetFig > svg'), r = svg?.getBoundingClientRect();
      if (svg && r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return { svg, si: Number(card.dataset.si) };
    }
    return null;
  }

  private end(e: PointerEvent, drop: boolean) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointer) return;
    this.stop();
    if (drop && d.to && this.host.layout() && d.chip.isConnected) this.host.drop(d.key, d.to.si, d.to.xform);
  }

  private stop() {
    const d = this.drag;
    this.drag = null;
    d?.float?.remove();
    d?.ghost?.remove();
    d?.chip.classList.remove('taken');
    // The click, if there is one, comes straight after; a later one is meant.
    setTimeout(() => { this.dragged = false; });
  }
}
