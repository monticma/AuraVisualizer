import * as THREE from 'three';
import { roundRect } from './canvas.ts';

/**
 * Wrist panel drawn on a canvas texture: one draw call, no DOM (there is none in an immersive
 * session). Pointed at with the right controller and activated with the trigger.
 */

const CANVAS_W = 512;
const CANVAS_H = 704;
const HEADER_H = 92;
const ROW_H = 72;
const MAX_ROWS = 8;
const PANEL_WIDTH = 0.17;
const PANEL_HEIGHT = (PANEL_WIDTH * CANVAS_H) / CANVAS_W;

const INK = '#e6f1fb';
const MUTED = '#8ea3b8';
const ACCENT = '#58a6ff';

export interface MenuItem {
  id: string;
  label: string;
  value: string;
}

export class WristMenu {
  readonly mesh: THREE.Mesh;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private items: MenuItem[] = [];
  private title = 'AuraVR';
  private hint = '';
  private hovered = -1;
  private painted = '';

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('AuraVR: 2D canvas unavailable for the wrist menu');
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;

    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(PANEL_WIDTH, PANEL_HEIGHT),
      new THREE.MeshBasicMaterial({
        map: this.texture,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    this.mesh.renderOrder = 15;
    this.mesh.visible = false;
  }

  setContent(title: string, hint: string, items: MenuItem[]): void {
    const next = items.slice(0, MAX_ROWS);
    const sameItems =
      next.length === this.items.length &&
      next.every(
        (item, index) =>
          item.id === this.items[index]?.id &&
          item.label === this.items[index]?.label &&
          item.value === this.items[index]?.value,
      );
    this.title = title;
    this.hint = hint;
    this.items = next;
    if (!sameItems) this.hovered = -1;
    this.paint();
  }

  setVisible(visible: boolean): void {
    this.mesh.visible = visible;
  }

  get visible(): boolean {
    return this.mesh.visible;
  }

  setHovered(index: number): void {
    if (index === this.hovered) return;
    this.hovered = index;
    this.paint();
  }

  get hoveredIndex(): number {
    return this.hovered;
  }

  /** Maps a texture UV to a row index, or -1. */
  hitTest(uv: THREE.Vector2 | null): number {
    if (!uv) return -1;
    const y = (1 - uv.y) * CANVAS_H;
    const index = Math.floor((y - HEADER_H) / ROW_H);
    if (y < HEADER_H || index < 0 || index >= this.items.length) return -1;
    return index;
  }

  activate(): string | null {
    const item = this.items[this.hovered];
    return item ? item.id : null;
  }

  private paint(): void {
    const signature = `${this.title}|${this.hint}|${this.hovered}|${this.items
      .map((item) => `${item.label}=${item.value}`)
      .join(';')}`;
    if (signature === this.painted) return;
    this.painted = signature;

    const { ctx } = this;
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    ctx.fillStyle = 'rgba(6, 12, 20, 0.92)';
    roundRect(ctx, 4, 4, CANVAS_W - 8, CANVAS_H - 8, 22);
    ctx.fill();
    ctx.strokeStyle = 'rgba(120, 170, 220, 0.45)';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = ACCENT;
    ctx.font = '600 22px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText('A U R A V R', 28, 40);
    ctx.fillStyle = INK;
    ctx.font = '600 30px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(this.title, 28, 74);

    this.items.forEach((item, index) => {
      const y = HEADER_H + index * ROW_H;
      const active = index === this.hovered;
      ctx.fillStyle = active ? 'rgba(88, 166, 255, 0.28)' : 'rgba(255, 255, 255, 0.05)';
      roundRect(ctx, 20, y + 4, CANVAS_W - 40, ROW_H - 10, 12);
      ctx.fill();
      if (active) {
        ctx.strokeStyle = 'rgba(88, 166, 255, 0.85)';
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      ctx.fillStyle = active ? '#ffffff' : INK;
      ctx.font = '500 26px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(item.label, 40, y + ROW_H / 2);

      ctx.fillStyle = active ? '#cfe6ff' : MUTED;
      ctx.font = '500 22px ui-monospace, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(item.value, CANVAS_W - 40, y + ROW_H / 2 + 1);
    });

    if (this.hint) {
      ctx.fillStyle = MUTED;
      ctx.font = '400 19px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(this.hint, CANVAS_W / 2, CANVAS_H - 32);
    }

    this.texture.needsUpdate = true;
  }
}
