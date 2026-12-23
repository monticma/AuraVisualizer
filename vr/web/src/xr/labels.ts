import * as THREE from 'three';
import { fitText, roundRect } from './canvas.ts';

/**
 * Billboards node names from a single canvas atlas: one InstancedMesh, one draw call,
 * whatever the label count. The DOM projection used on desktop does not exist in an
 * immersive session, hence the atlas.
 *
 * Legibility target: capital height >= 12 mm at the resting table scale. At 30 px, a 0.7
 * cap-height ratio and 0.8 mm per atlas pixel (times the 0.8 resting rig scale), one label
 * stands roughly 13 mm tall.
 */

const CELL_W = 512;
const CELL_H = 40;
const TEXT_PADDING = 12;
const PAD_X = TEXT_PADDING * 2;
const FONT = '600 30px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const BACKGROUND = 'rgba(6, 12, 20, 0.86)';
const BORDER = 'rgba(120, 170, 220, 0.5)';
const INK = '#eaf3ff';

/** World size of one atlas pixel, in metres, before the table scale is applied. */
const METRES_PER_PX = 0.0008;

/** Height of one label quad, in metres (rig-local). */
export const LABEL_HEIGHT = CELL_H * METRES_PER_PX;

/** Rough average glyph advance, for the width of a label that has not been drawn yet. */
const GLYPH_PX = 16;

/** Texture presets, smallest first. Each cell holds one name. */
const PRESETS: readonly (readonly [number, number])[] = [
  [1024, 512],
  [2048, 512],
  [2048, 1024],
  [4096, 2048],
];

/**
 * Width of a label in rig-local metres. Conservative on purpose: the layout uses it to decide
 * what fits, so over-estimating hides a label rather than letting it collide.
 */
export function labelWidth(text: string): number {
  const pixels = Math.min(CELL_W, text.length * GLYPH_PX + PAD_X + 8);
  return pixels * METRES_PER_PX;
}

const VERTEX_SHADER = /* glsl */ `
  attribute vec4 aUvRect;
  varying vec2 vUv;

  void main() {
    vec4 center = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    float sx = length(instanceMatrix[0].xyz);
    float sy = length(instanceMatrix[1].xyz);
    vec3 billboarded = center.xyz + vec3(position.x * sx, position.y * sy, 0.0);
    gl_Position = projectionMatrix * vec4(billboarded, 1.0);
    vUv = aUvRect.xy + uv * aUvRect.zw;
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D map;
  varying vec2 vUv;

  void main() {
    vec4 texel = texture2D(map, vUv);
    if (texel.a < 0.02) discard;
    gl_FragColor = texel;
  }
`;

export interface LabelEntry {
  /** Index in the scene's node array, used for change detection. */
  index: number;
  text: string;
  /** Rig-local centre of the label quad, in metres. */
  position: THREE.Vector3;
  /** Quad scale relative to a node label (district names 1.6, rank badges 1.25). */
  scale?: number;
  /** Ink colour; defaults to the layer's white. Rank badges are amber. */
  tint?: string;
}

export class WorldLabels {
  readonly mesh: THREE.InstancedMesh;
  /** Number of labels the atlas can hold; larger requests are clipped. */
  readonly capacity: number;

  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly texture: THREE.CanvasTexture;
  private readonly uvRect: THREE.InstancedBufferAttribute;
  private readonly columns: number;
  private entries: LabelEntry[] = [];
  private rendered = '';
  private visible = true;
  private readonly dummy = new THREE.Object3D();

  constructor(requested = 24) {
    let preset = PRESETS[PRESETS.length - 1];
    for (const candidate of PRESETS) {
      const cells = Math.floor(candidate[0] / CELL_W) * Math.floor(candidate[1] / CELL_H);
      if (cells >= requested) {
        preset = candidate;
        break;
      }
    }

    const [atlasW, atlasH] = preset;
    this.columns = atlasW / CELL_W;
    this.capacity = this.columns * Math.floor(atlasH / CELL_H);

    this.canvas = document.createElement('canvas');
    this.canvas.width = atlasW;
    this.canvas.height = atlasH;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('AuraVR: 2D canvas unavailable for the label atlas');
    this.ctx = ctx;

    this.texture = new THREE.CanvasTexture(this.canvas);
    // Raw ShaderMaterial: the canvas already holds display-space values and the shader does
    // not run three's output encode, so the texture must not be decoded either.
    this.texture.colorSpace = THREE.NoColorSpace;
    this.texture.minFilter = THREE.LinearMipmapLinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.anisotropy = 4;

    const geometry = new THREE.PlaneGeometry(1, 1);
    this.uvRect = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 4), 4);
    this.uvRect.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aUvRect', this.uvRect);

    const material = new THREE.ShaderMaterial({
      uniforms: { map: { value: this.texture } },
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      depthTest: true,
    });

    this.mesh = new THREE.InstancedMesh(geometry, material, this.capacity);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 20;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  get count(): number {
    return this.mesh.count;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    // Showing a layer that was emptied while hidden must repaint it: the signature cache
    // alone would leave it blank until the label set changed again.
    if (visible && this.mesh.count === 0 && this.entries.length > 0) {
      this.rendered = '';
      this.apply();
      return;
    }
    this.mesh.visible = visible && this.mesh.count > 0;
  }

  /**
   * Declarative update: the caller passes the wanted labels, the atlas is rebuilt only when
   * the list actually changes, so a static frame costs nothing.
   */
  update(entries: LabelEntry[]): void {
    const shown = entries.slice(0, this.capacity);
    const signature = shown
      .map((entry) => `${entry.index}:${entry.text}:${entry.scale ?? 1}:${entry.tint ?? ''}`)
      .join('|');
    this.entries = shown;
    if (signature === this.rendered) return;
    this.rendered = signature;
    this.apply();
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.texture.dispose();
  }

  /**
   * Paints the atlas. Visibility is deliberately not checked here: the atlas content and
   * whether it is shown are two different things, and conflating them left the layer empty
   * as soon as it had been hidden once.
   */
  private apply(): void {
    if (this.entries.length === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }

    const { ctx } = this;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.font = FONT;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    this.entries.forEach((entry, slot) => {
      const cellX = (slot % this.columns) * CELL_W;
      const cellY = Math.floor(slot / this.columns) * CELL_H;

      const text = fitText(ctx, entry.text, CELL_W - PAD_X);
      const width = Math.min(CELL_W - 4, Math.ceil(ctx.measureText(text).width) + PAD_X);
      const height = CELL_H - 2;

      ctx.fillStyle = BACKGROUND;
      roundRect(ctx, cellX + 1, cellY + 1, width, height, 8);
      ctx.fill();
      ctx.strokeStyle = BORDER;
      ctx.lineWidth = 1.5;
      ctx.stroke();

      ctx.fillStyle = entry.tint ?? INK;
      ctx.fillText(text, cellX + TEXT_PADDING, cellY + CELL_H / 2 + 1);

      const quadScale = entry.scale ?? 1;
      const quadWidth = width * METRES_PER_PX * quadScale;
      const quadHeight = CELL_H * METRES_PER_PX * quadScale;
      this.dummy.position.copy(entry.position);
      this.dummy.scale.set(quadWidth, quadHeight, 1);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(slot, this.dummy.matrix);

      this.uvRect.setXYZW(
        slot,
        cellX / this.canvas.width,
        1 - (cellY + CELL_H) / this.canvas.height,
        width / this.canvas.width,
        CELL_H / this.canvas.height,
      );
    });

    this.texture.needsUpdate = true;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.uvRect.needsUpdate = true;
    this.mesh.count = this.entries.length;
    this.mesh.visible = this.visible;
  }
}
