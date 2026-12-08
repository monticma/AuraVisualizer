import * as THREE from 'three';
import type { FileDetailResponse } from '../../../shared/types.ts';
import { languageColor } from '../palette.ts';
import { fitText, roundRect } from './canvas.ts';

/**
 * Minimal P1 card: identity plus the five metrics you actually use to decide where to look.
 * Symbols, inbound/outbound calls and co-change arrive with P2's full card.
 */

const CANVAS_W = 768;
const CANVAS_H = 512;
const CARD_WIDTH = 0.46;
const CARD_HEIGHT = (CARD_WIDTH * CANVAS_H) / CANVAS_W;

const INK = '#e6f1fb';
const MUTED = '#8ea3b8';

const metricsOf = (detail: FileDetailResponse): [string, string][] => {
  const { node } = detail;
  return [
    ['lignes', String(node.lines)],
    ['complexité', String(node.complexity)],
    ['cognitive', node.cognitive === null ? '—' : String(node.cognitive)],
    ['fan-in', String(node.fanIn)],
    ['fan-out', String(node.fanOut)],
    ['pagerank', node.pagerank === null ? '—' : node.pagerank.toFixed(3)],
  ];
};

export class DetailCard {
  readonly mesh: THREE.Mesh;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = CANVAS_W;
    this.canvas.height = CANVAS_H;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('AuraVR: 2D canvas unavailable for the detail card');
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;

    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(CARD_WIDTH, CARD_HEIGHT),
      new THREE.MeshBasicMaterial({
        map: this.texture,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    this.mesh.renderOrder = 18;
    this.mesh.visible = false;
  }

  get visible(): boolean {
    return this.mesh.visible;
  }

  /**
   * Attached to the right wrist. Placement is re-applied every frame by the caller (the wrist
   * moves, and so does the fallback anchor when the table is rotated), so this only paints
   * the content and reveals the panel.
   */
  show(detail: FileDetailResponse, head: THREE.Vector3): void {
    this.mesh.lookAt(head);
    this.paint(detail);
    this.mesh.visible = true;
  }

  /** Keeps the card facing the user; the position stays put. */
  face(head: THREE.Vector3): void {
    if (!this.mesh.visible) return;
    this.mesh.lookAt(head);
  }

  hide(): void {
    this.mesh.visible = false;
  }

  private paint(detail: FileDetailResponse): void {
    const { ctx } = this;
    const { node } = detail;
    ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);

    ctx.fillStyle = 'rgba(6, 12, 20, 0.94)';
    roundRect(ctx, 4, 4, CANVAS_W - 8, CANVAS_H - 8, 26);
    ctx.fill();
    ctx.strokeStyle = 'rgba(120, 170, 220, 0.45)';
    ctx.lineWidth = 3;
    ctx.stroke();

    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillStyle = INK;
    ctx.font = '600 40px ui-sans-serif, system-ui, sans-serif';
    ctx.fillText(fitText(ctx, node.name, CANVAS_W - 80), 40, 64);

    ctx.fillStyle = MUTED;
    ctx.font = '400 22px ui-monospace, Menlo, monospace';
    ctx.fillText(fitText(ctx, node.id, CANVAS_W - 80), 40, 104);

    let cursor = 40;
    const chip = (text: string, color?: string): void => {
      ctx.font = '500 22px ui-sans-serif, system-ui, sans-serif';
      const width = ctx.measureText(text).width + (color ? 46 : 28);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.07)';
      roundRect(ctx, cursor, 132, width, 38, 19);
      ctx.fill();
      if (color) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(cursor + 20, 151, 7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = INK;
      ctx.fillText(text, cursor + (color ? 34 : 14), 152);
      cursor += width + 12;
    };

    chip(node.language, languageColor(node.language));
    chip(node.group || 'racine');
    if (detail.cycles.length > 0) chip(`${detail.cycles.length} cycle(s)`);
    if (detail.deadSymbols > 0) chip(`${detail.deadSymbols} mort(s)`);

    const metrics = metricsOf(detail);
    const boxWidth = (CANVAS_W - 80 - 24) / 3;
    metrics.forEach(([label, value], index) => {
      const column = index % 3;
      const row = Math.floor(index / 3);
      const x = 40 + column * (boxWidth + 12);
      const y = 206 + row * 118;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
      roundRect(ctx, x, y, boxWidth, 104, 14);
      ctx.fill();
      ctx.fillStyle = MUTED;
      ctx.font = '600 20px ui-sans-serif, system-ui, sans-serif';
      ctx.fillText(label.toUpperCase(), x + 18, y + 32);
      ctx.fillStyle = INK;
      ctx.font = '600 44px ui-monospace, Menlo, monospace';
      ctx.fillText(value, x + 18, y + 74);
    });

    ctx.fillStyle = MUTED;
    ctx.font = '400 20px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('gâchette sur un autre nœud pour remplacer · B pour fermer', CANVAS_W / 2, CANVAS_H - 36);

    this.texture.needsUpdate = true;
  }

}
