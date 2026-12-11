import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { LayoutResponse, LinkDTO, NodeDTO } from '../../../shared/types.ts';
import { BACKGROUND, linkColor, languageColor } from '../palette.ts';

export interface SceneStats {
  fps: number;
  calls: number;
  triangles: number;
  nodes: number;
  edges: number;
}

export interface SceneHandlers {
  onHover: (node: NodeDTO | null) => void;
  onSelect: (node: NodeDTO | null) => void;
  onStats: (stats: SceneStats) => void;
  /** Called once per rendered frame, after the render, in both desktop and XR. */
  onFrame?: (dt: number, frame: XRFrame | null) => void;
}

/** Metres: the graph lives on a 1.8 m wide table. */
const TABLE_HALF = 0.9;
const HEIGHT_SCALE = 0.95;
const NODE_MIN = 0.012;
const NODE_MAX = 0.04;
/**
 * Node size multiplier — the webview's "Node size" slider. It changes how big a file is
 * drawn, nothing else: the spacing between files is a property of the layout (the repulsion
 * knob), and mixing the two is what makes a graph impossible to read.
 */
const SIZE_MIN = 0.6;
const SIZE_MAX = 2.2;
/**
 * Repulsion multiplier, applied to the distances themselves. It is **not** a layout
 * parameter: the layout is normalised onto the table, and scaling every force by the same
 * factor is cancelled by that normalisation (measured: spread ×1 → ×2.5 moved every node by
 * 0.23 on average yet changed the nearest-neighbour gap by 2 %). What genuinely separates
 * the files in metres is stretching their positions here, with the node radii untouched.
 */
const REPULSION_MIN = 0.6;
const REPULSION_MAX = 1.8;
const MAX_LABELS = 14;
// Levels are tuned for a black background: below ~0.4 the colours read as grey noise.
const EDGE_IDLE = 0.75;
const EDGE_FOCUS = 1;
const EDGE_DIMMED = 0.45;
const NODE_DIMMED = 0.4;
const RELIEF_ORPHAN_Y = 0.05;

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

/**
 * Soft radial halo under the graph. It is slightly lighter than the void, which is the only
 * way to read as "ground" on a black background, and it stops at the graph's real extent so
 * the eye gets a scale reference that is honest.
 */
function createContactShadow(radius: number): THREE.Mesh {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, 'rgba(30, 50, 72, 0.62)');
    gradient.addColorStop(0.55, 'rgba(16, 28, 40, 0.34)');
    gradient.addColorStop(1, 'rgba(8, 14, 20, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;

  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(radius * 2, radius * 2),
    new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = -0.02;
  mesh.renderOrder = -1;
  return mesh;
}
const EMPTY_SET: ReadonlySet<number> = new Set();

export class GraphScene {
  readonly renderer: THREE.WebGLRenderer;
  readonly camera: THREE.PerspectiveCamera;
  readonly scene = new THREE.Scene();
  /** Everything that represents the table. Navigation moves this group, never the camera. */
  readonly rig = new THREE.Group();
  private controls: OrbitControls;
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private pointerInside = false;

  private nodeMesh: THREE.InstancedMesh | null = null;
  private edgeMesh: THREE.LineSegments | null = null;
  private edgeMaterial = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
  });
  private ring: THREE.Mesh;

  private nodes: NodeDTO[] = [];
  private links: LinkDTO[] = [];
  private indexById = new Map<string, number>();
  private neighbours = new Map<number, Set<number>>();
  /** Positions as the layout gave them, in metres at repulsion 1. */
  private layoutWorld = new Float32Array(0);
  /** `layoutWorld` times `repulsion`: what the instances, the edges and the labels use. */
  private world = new Float32Array(0);
  /** Radii as computed from the file size: `radii` is these times `nodeScale`. */
  private baseRadii = new Float32Array(0);
  private radii = new Float32Array(0);
  private nodeScale = 1;
  private repulsion = 1;
  /** Ground halo: its radius is the graph's real footprint, so it stretches with it. */
  private contactShadow: THREE.Mesh | null = null;
  private baseColors = new Float32Array(0);

  private edgePositions = new Float32Array(0);
  private edgeColors = new Float32Array(0);

  /** Node under the ray. */
  private hoverIndex = -1;
  /** Pinned node, which keeps the focus layer alive when the ray moves away. */
  private selectedIndex = -1;
  private edgeBudget = 1;
  private layoutVersion = 0;

  private labelContainer: HTMLElement;
  private labels = new Map<number, HTMLDivElement>();

  private handlers: SceneHandlers;
  private frames = 0;
  private lastFrame = 0;
  private lastStats = 0;
  private fps = 0;
  private hoverDirty = false;
  private downAt = { x: 0, y: 0, time: 0 };
  private focusListener: ((index: number) => void) | null = null;
  private readonly frameListeners = new Set<(dt: number, frame: XRFrame | null) => void>();

  constructor(canvas: HTMLCanvasElement, labelContainer: HTMLElement, handlers: SceneHandlers) {
    this.labelContainer = labelContainer;
    this.handlers = handlers;

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.xr.enabled = true;
    this.renderer.xr.setReferenceSpaceType('local-floor');

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.05, 40);
    this.camera.position.set(1.35, 1.15, 1.35);

    this.scene.fog = new THREE.Fog(BACKGROUND, 2.6, 6.5);
    this.scene.add(this.rig);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 0.35;
    this.controls.maxDistance = 5;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.06;
    this.controls.target.set(0, 0.16, 0);

    this.scene.add(new THREE.HemisphereLight(0x9fc4ff, 0x0a1018, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(2.5, 4, 2);
    this.scene.add(key);

    // No grid, no plate: a grid of arbitrary size lies about the scale, and a dark plate is
    // invisible on black. What grounds the graph is a soft halo sized to its real footprint.
    this.contactShadow = createContactShadow(TABLE_HALF * 1.12);
    this.rig.add(this.contactShadow);

    this.ring = new THREE.Mesh(
      new THREE.RingGeometry(0.92, 1.14, 48),
      new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.9,
        side: THREE.DoubleSide,
        depthTest: false,
      }),
    );
    this.ring.renderOrder = 10;
    this.ring.visible = false;
    this.rig.add(this.ring);

    this.bindEvents(canvas);
    this.resize();
    this.renderer.setAnimationLoop(this.animate);
  }

  nodeOf(index: number): NodeDTO | null {
    return this.nodes[index] ?? null;
  }

  /** Hover only: the caller that drives the transient label layer wants this one. */
  get focusedIndex(): number {
    return this.hoverIndex;
  }

  /** What the focus layer uses: the ray if there is one, otherwise the pinned node. */
  private get focusIndex(): number {
    return this.hoverIndex >= 0 ? this.hoverIndex : this.selectedIndex;
  }

  get selected(): number {
    return this.selectedIndex;
  }

  /** XR (or any other consumer) subscribes here; the pointer hover path keeps using handlers. */
  setFocusListener(listener: ((index: number) => void) | null): void {
    this.focusListener = listener;
  }

  addFrameListener(listener: (dt: number, frame: XRFrame | null) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** Scales the idle edge brightness so the density budget has one control point. */
  setEdgeBudget(multiplier: number): void {
    this.edgeBudget = multiplier;
    this.refreshStyles();
  }

  indexOf(id: string): number {
    return this.indexById.get(id) ?? -1;
  }

  nodeList(): readonly NodeDTO[] {
    return this.nodes;
  }

  /** Node position in the rig's local space (metres). */
  localPosition(index: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.world[index * 3], this.world[index * 3 + 1], this.world[index * 3 + 2]);
  }

  /** Vertical extent of the nodes in rig-local space, for diagnostics. */
  localYRange(): [number, number] {
    let min = Infinity;
    let max = -Infinity;
    for (let index = 0; index < this.nodes.length; index += 1) {
      const y = this.world[index * 3 + 1];
      if (y < min) min = y;
      if (y > max) max = y;
    }
    return Number.isFinite(min) ? [min, max] : [0, 0];
  }

  /** Half-extent of the graph on the table, in rig-local metres. */
  get tableHalf(): number {
    return TABLE_HALF;
  }

  /** Bumped whenever coordinates or the link set change, so callers can invalidate caches. */
  layoutSignature(): number {
    return this.layoutVersion;
  }

  nodeRadius(index: number): number {
    return this.radii[index] ?? NODE_MIN;
  }

  get currentScale(): number {
    return this.nodeScale;
  }

  get currentRepulsion(): number {
    return this.repulsion;
  }

  /** Draws the files bigger or smaller. Instant: only the instance scale changes. */
  setNodeScale(value: number): void {
    const next = Math.min(SIZE_MAX, Math.max(SIZE_MIN, value));
    if (Math.abs(next - this.nodeScale) < 1e-3) return;
    this.nodeScale = next;
    this.applyNodeScale();
    this.updateNodeMatrices();
    this.refreshStyles();
  }

  private applyNodeScale(): void {
    for (let index = 0; index < this.baseRadii.length; index += 1) {
      this.radii[index] = this.baseRadii[index] * this.nodeScale;
    }
  }

  /**
   * Stretches or compresses the graph around its centre. The node radii do not follow: this
   * is the knob that puts more air between the files, the same way the webview's Spread does
   * once its camera has refitted. Instant, and the spatial memory survives.
   */
  setRepulsion(value: number): void {
    const next = Math.min(REPULSION_MAX, Math.max(REPULSION_MIN, value));
    if (Math.abs(next - this.repulsion) < 1e-3) return;
    this.repulsion = next;
    for (let index = 0; index < this.world.length; index += 1) {
      this.world[index] = this.layoutWorld[index] * this.repulsion;
    }
    this.updateNodeMatrices();
    this.buildEdges();
    this.refreshStyles();
    if (this.contactShadow) {
      this.contactShadow.scale.setScalar(this.repulsion);
      this.contactShadow.position.y = -0.02 * this.repulsion;
    }
  }

  neighboursOf(index: number): number[] {
    return [...(this.neighbours.get(index) ?? [])];
  }

  /**
   * Ray pick against the node instances. `origin`/`direction` are in world space, so XR
   * controllers can raycast without touching the mouse ray.
   */
  pickRay(origin: THREE.Vector3, direction: THREE.Vector3): number {
    if (!this.nodeMesh) return -1;
    this.raycaster.set(origin, direction.clone().normalize());
    this.raycaster.far = 14;
    const hits = this.raycaster.intersectObject(this.nodeMesh, false);
    return hits[0]?.instanceId ?? -1;
  }

  get presenting(): boolean {
    return this.renderer.xr.isPresenting;
  }

  /** The camera that actually renders: the XR array camera while presenting. */
  activeCamera(): THREE.Camera {
    return this.renderer.xr.isPresenting
      ? (this.renderer.xr.getCamera() as unknown as THREE.Camera)
      : this.camera;
  }

  setData(nodes: NodeDTO[], links: LinkDTO[], layout: LayoutResponse): void {
    this.layoutVersion += 1;
    this.nodes = nodes;
    this.links = links;
    this.indexById = new Map(nodes.map((node, index) => [node.id, index]));
    this.neighbours = new Map();

    const maxLines = Math.max(1, ...nodes.map((node) => node.lines));
    this.baseRadii = new Float32Array(nodes.length);
    this.radii = new Float32Array(nodes.length);
    this.baseColors = new Float32Array(nodes.length * 3);
    const color = new THREE.Color();
    nodes.forEach((node, index) => {
      this.baseRadii[index] =
        NODE_MIN + (NODE_MAX - NODE_MIN) * clamp01(Math.sqrt(node.lines / maxLines));
      color.set(languageColor(node.language));
      this.baseColors[index * 3] = color.r;
      this.baseColors[index * 3 + 1] = color.g;
      this.baseColors[index * 3 + 2] = color.b;
    });
    this.applyNodeScale();

    this.layoutWorld = new Float32Array(nodes.length * 3);
    this.world = new Float32Array(nodes.length * 3);
    this.applyPositions(layout);
    this.buildNodes();
    this.buildEdges();
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.refreshStyles();
  }

  setLinks(links: LinkDTO[]): void {
    this.links = links;
    this.buildEdges();
    this.refreshStyles();
  }

  setLayout(layout: LayoutResponse): void {
    this.layoutVersion += 1;
    this.applyPositions(layout);
    this.updateNodeMatrices();
    this.buildEdges();
    this.refreshStyles();
  }

  setModeCamera(mode: 'relief' | 'constellation'): void {
    // In XR the headset owns the camera: recentring the table is the rig's job.
    if (this.presenting) return;
    if (mode === 'relief') {
      this.controls.target.set(0, 0.16, 0);
      this.camera.position.set(1.35, 1.1, 1.35);
    } else {
      this.controls.target.set(0, 0, 0);
      this.camera.position.set(1.45, 1.2, 1.45);
    }
    this.controls.update();
  }

  focusNode(index: number): void {
    if (index === this.hoverIndex) return;
    this.hoverIndex = index;
    this.refreshStyles();
    this.focusListener?.(index);
  }

  selectNode(index: number): void {
    this.selectedIndex = index;
    this.refreshStyles();
    this.ring.visible = index >= 0;
    this.handlers.onSelect(index >= 0 ? this.nodes[index] : null);
    this.focusListener?.(this.hoverIndex);
  }

  /**
   * Desktop only: centres the orbit target on a node. In XR the camera never moves on its
   * own — callers light a beacon instead.
   */
  frameNode(index: number): void {
    if (index < 0 || this.presenting) return;
    const x = this.world[index * 3];
    const y = this.world[index * 3 + 1];
    const z = this.world[index * 3 + 2];
    this.controls.target.set(x, y, z);
    this.controls.update();
  }

  formatStats(): SceneStats {
    return {
      fps: Math.round(this.fps),
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      nodes: this.nodes.length,
      edges: this.links.length,
    };
  }

  private applyPositions(layout: LayoutResponse): void {
    // A node missing from the layout (graph and layout not from the same revision) must not
    // land at the rig origin: its edges would converge on an invisible point, which reads as
    // "lines pointing at nothing". Park it on a ring at the table's edge instead.
    let orphans = 0;
    this.nodes.forEach((node, index) => {
      const position = layout.positions[node.id];
      if (!position) {
        const angle = orphans * 2.399963;
        orphans += 1;
        this.layoutWorld[index * 3] = Math.cos(angle) * TABLE_HALF * 0.85;
        this.layoutWorld[index * 3 + 1] = RELIEF_ORPHAN_Y;
        this.layoutWorld[index * 3 + 2] = Math.sin(angle) * TABLE_HALF * 0.85;
        return;
      }
      this.layoutWorld[index * 3] = position[0] * TABLE_HALF;
      this.layoutWorld[index * 3 + 1] = Math.max(0, position[1]) * HEIGHT_SCALE;
      this.layoutWorld[index * 3 + 2] = position[2] * TABLE_HALF;
    });

    // The repulsion multiplies what the layout gave, so switching mode or metric never loses
    // the spacing the user chose.
    for (let index = 0; index < this.world.length; index += 1) {
      this.world[index] = this.layoutWorld[index] * this.repulsion;
    }
  }

  private buildNodes(): void {
    if (this.nodeMesh) {
      this.nodeMesh.removeFromParent();
      this.nodeMesh.geometry.dispose();
      (this.nodeMesh.material as THREE.Material).dispose();
    }
    // Detail 1 (80 triangles) and not 0 (20): at 2–4 cm from the eye a raw icosahedron
    // reads as a chipped pebble, which is most of what "the VR render looks messy" was
    // about. It is still one instanced draw call and 24 k triangles for 300 files.
    const geometry = new THREE.IcosahedronGeometry(1, 1);
    const material = new THREE.MeshLambertMaterial({});
    const mesh = new THREE.InstancedMesh(geometry, material, this.nodes.length);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    this.nodeMesh = mesh;
    // Nodes must live under the rig: the headset moves the rig, and anything left in scene
    // space stays at the origin — visible in VR only, where the rig is lifted and scaled.
    this.rig.add(mesh);
    this.updateNodeMatrices();
  }

  private updateNodeMatrices(): void {
    const mesh = this.nodeMesh;
    if (!mesh) return;
    const dummy = new THREE.Object3D();
    this.nodes.forEach((_node, index) => {
      dummy.position.set(
        this.world[index * 3],
        this.world[index * 3 + 1],
        this.world[index * 3 + 2],
      );
      const radius = this.radii[index];
      dummy.scale.setScalar(radius);
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }

  private buildEdges(): void {
    if (this.edgeMesh) {
      this.edgeMesh.removeFromParent();
      this.edgeMesh.geometry.dispose();
    }
    this.neighbours = new Map();
    const count = this.links.length;
    this.edgePositions = new Float32Array(count * 6);
    this.edgeColors = new Float32Array(count * 6);

    const color = new THREE.Color();
    this.links.forEach((link, edge) => {
      const from = this.indexById.get(link.source) ?? -1;
      const to = this.indexById.get(link.target) ?? -1;
      this.writeEdgePositions(edge, from, to);
      if (from >= 0 && to >= 0) {
        this.linkNeighbours(from, to);
        this.linkNeighbours(to, from);
      }
      color.set(linkColor(link.type));
      this.edgeColors[edge * 6] = color.r;
      this.edgeColors[edge * 6 + 1] = color.g;
      this.edgeColors[edge * 6 + 2] = color.b;
      this.edgeColors[edge * 6 + 3] = color.r;
      this.edgeColors[edge * 6 + 4] = color.g;
      this.edgeColors[edge * 6 + 5] = color.b;
    });

    // The live buffer must be a copy: `edgeColors` is the pristine palette that every
    // refresh multiplies. Aliasing the two makes each focus change darken the edges for good.
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.edgePositions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(this.edgeColors), 3));
    geometry.computeBoundingSphere();
    this.edgeMesh = new THREE.LineSegments(geometry, this.edgeMaterial);
    this.edgeMesh.frustumCulled = false;
    this.rig.add(this.edgeMesh);
  }

  private linkNeighbours(from: number, to: number): void {
    let set = this.neighbours.get(from);
    if (!set) {
      set = new Set();
      this.neighbours.set(from, set);
    }
    set.add(to);
  }

  private writeEdgePositions(edge: number, from: number, to: number): void {
    const positions = this.edgePositions;
    if (from < 0 || to < 0) {
      // A dangling endpoint used to be drawn at the rig origin, i.e. a line pointing at
      // nothing. Collapse the edge onto its known end instead: zero length, invisible.
      const known = from >= 0 ? from : to;
      const x = known >= 0 ? this.world[known * 3] : 0;
      const y = known >= 0 ? this.world[known * 3 + 1] : 0;
      const z = known >= 0 ? this.world[known * 3 + 2] : 0;
      positions[edge * 6] = x;
      positions[edge * 6 + 1] = y;
      positions[edge * 6 + 2] = z;
      positions[edge * 6 + 3] = x;
      positions[edge * 6 + 4] = y;
      positions[edge * 6 + 5] = z;
      return;
    }
    positions[edge * 6] = this.world[from * 3];
    positions[edge * 6 + 1] = this.world[from * 3 + 1];
    positions[edge * 6 + 2] = this.world[from * 3 + 2];
    positions[edge * 6 + 3] = this.world[to * 3];
    positions[edge * 6 + 4] = this.world[to * 3 + 1];
    positions[edge * 6 + 5] = this.world[to * 3 + 2];
  }

  /** Applies the focus layer: the focused node and its 1-hop stay lit, the rest dims. */
  private refreshStyles(): void {
    const mesh = this.nodeMesh;
    if (!mesh) return;
    const focus = this.focusIndex;
    const lit = focus >= 0 ? (this.neighbours.get(focus) ?? EMPTY_SET) : null;
    const color = new THREE.Color();

    this.nodes.forEach((_node, index) => {
      const full = focus < 0 || index === focus || lit?.has(index) === true;
      const boost = index === this.selectedIndex ? 1.45 : 1;
      const shade = (full ? 1 : NODE_DIMMED) * boost;
      color.setRGB(
        this.baseColors[index * 3] * shade,
        this.baseColors[index * 3 + 1] * shade,
        this.baseColors[index * 3 + 2] * shade,
      );
      mesh.setColorAt(index, color);
    });
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;

    const colorAttribute = this.edgeMesh?.geometry.getAttribute('color') as
      | THREE.BufferAttribute
      | undefined;
    if (!colorAttribute) return;
    const array = colorAttribute.array as Float32Array;

    this.links.forEach((link, edge) => {
      const from = this.indexById.get(link.source) ?? -1;
      const to = this.indexById.get(link.target) ?? -1;
      const incident = focus >= 0 && (from === focus || to === focus);
      const intensity =
        focus < 0 ? EDGE_IDLE * this.edgeBudget : incident ? EDGE_FOCUS : EDGE_DIMMED;
      array[edge * 6] = this.edgeColors[edge * 6] * intensity;
      array[edge * 6 + 1] = this.edgeColors[edge * 6 + 1] * intensity;
      array[edge * 6 + 2] = this.edgeColors[edge * 6 + 2] * intensity;
      array[edge * 6 + 3] = this.edgeColors[edge * 6 + 3] * intensity;
      array[edge * 6 + 4] = this.edgeColors[edge * 6 + 4] * intensity;
      array[edge * 6 + 5] = this.edgeColors[edge * 6 + 5] * intensity;
    });
    colorAttribute.needsUpdate = true;

    this.rebuildLabels();
  }

  private rebuildLabels(): void {
    // In XR the labels are the instanced atlas; keeping DOM nodes alive costs layout work.
    if (this.presenting) return;
    const wanted = new Set<number>();
    if (this.selectedIndex >= 0) wanted.add(this.selectedIndex);
    if (this.focusIndex >= 0) {
      wanted.add(this.focusIndex);
      const neighbours = [...(this.neighbours.get(this.focusIndex) ?? [])].sort(
        (a, b) => (this.nodes[b]?.fanIn ?? 0) - (this.nodes[a]?.fanIn ?? 0),
      );
      for (const neighbour of neighbours) {
        if (wanted.size >= MAX_LABELS) break;
        wanted.add(neighbour);
      }
    }
    for (const [index, element] of this.labels) {
      if (!wanted.has(index)) {
        element.remove();
        this.labels.delete(index);
      }
    }
    for (const index of wanted) {
      if (this.labels.has(index)) continue;
      const element = document.createElement('div');
      element.className = 'label';
      element.textContent = this.nodes[index]?.name ?? '';
      this.labelContainer.appendChild(element);
      this.labels.set(index, element);
    }
  }

  /** Projects labels and hides those that would overlap a more important one. */
  private updateLabels(): void {
    if (this.labels.size === 0) return;
    const width = this.renderer.domElement.clientWidth;
    const height = this.renderer.domElement.clientHeight;
    const vector = new THREE.Vector3();
    const occupied: { x: number; y: number; w: number; h: number }[] = [];

    const entries = [...this.labels.entries()].sort(
      ([a], [b]) => this.labelRank(a) - this.labelRank(b),
    );

    for (const [index, element] of entries) {
      vector.set(this.world[index * 3], this.world[index * 3 + 1], this.world[index * 3 + 2]);
      vector.project(this.camera);
      if (vector.z > 1) {
        element.style.display = 'none';
        continue;
      }
      const px = (vector.x * 0.5 + 0.5) * width;
      const py = (-vector.y * 0.5 + 0.5) * height;
      const labelWidth = (element.textContent?.length ?? 8) * 6.4 + 14;
      const rect = { x: px - labelWidth / 2, y: py - 9, w: labelWidth, h: 18 };
      const collides = occupied.some(
        (other) =>
          rect.x < other.x + other.w &&
          rect.x + rect.w > other.x &&
          rect.y < other.y + other.h &&
          rect.y + rect.h > other.y,
      );
      if (collides) {
        element.style.display = 'none';
        continue;
      }
      occupied.push(rect);
      element.style.display = '';
      element.style.transform = `translate(-50%, -50%) translate(${px}px, ${py}px)`;
    }
  }

  private labelRank(index: number): number {
    if (index === this.selectedIndex) return -1000;
    if (index === this.focusIndex) return -500;
    return -(this.nodes[index]?.fanIn ?? 0);
  }

  private pick(): number {
    if (!this.nodeMesh || !this.pointerInside) return -1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hits = this.raycaster.intersectObject(this.nodeMesh, false);
    return hits[0]?.instanceId ?? -1;
  }

  private bindEvents(canvas: HTMLCanvasElement): void {
    canvas.addEventListener('pointermove', (event) => {
      const rect = canvas.getBoundingClientRect();
      this.pointer.set(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -((event.clientY - rect.top) / rect.height) * 2 + 1,
      );
      this.pointerInside = true;
      this.hoverDirty = true;
    });
    canvas.addEventListener('pointerleave', () => {
      this.pointerInside = false;
      this.hoverDirty = true;
    });
    canvas.addEventListener('pointerdown', (event) => {
      if (this.presenting) return;
      this.downAt = { x: event.clientX, y: event.clientY, time: performance.now() };
    });
    canvas.addEventListener('pointerup', (event) => {
      if (this.presenting) return;
      const moved = Math.hypot(event.clientX - this.downAt.x, event.clientY - this.downAt.y);
      if (moved > 4 || performance.now() - this.downAt.time > 700) return;
      this.selectNode(this.pick());
    });
    window.addEventListener('resize', () => this.resize());
  }

  private resize(): void {
    if (this.presenting) return;
    const canvas = this.renderer.domElement;
    const width = canvas.clientWidth || window.innerWidth;
    const height = canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private animate = (time: number, frame: XRFrame | null): void => {
    const now = time > 0 ? time : performance.now();
    const dt = this.lastFrame > 0 ? Math.min(0.1, (now - this.lastFrame) / 1000) : 1 / 72;
    this.lastFrame = now;
    this.frames += 1;
    const presenting = this.presenting;

    if (this.hoverDirty && !presenting) {
      this.hoverDirty = false;
      const index = this.pick();
      this.focusNode(index);
      this.handlers.onHover(index >= 0 ? this.nodes[index] : null);
      this.renderer.domElement.style.cursor = index >= 0 ? 'pointer' : 'default';
    }

    if (this.selectedIndex >= 0) {
      const index = this.selectedIndex;
      this.ring.position.set(
        this.world[index * 3],
        this.world[index * 3 + 1],
        this.world[index * 3 + 2],
      );
      this.ring.quaternion.copy(this.activeCamera().quaternion);
      this.ring.scale.setScalar(this.radii[index] * 2.4);
    }

    if (!presenting) this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.handlers.onFrame?.(dt, frame);
    for (const listener of this.frameListeners) listener(dt, frame);
    if (!presenting) this.updateLabels();

    if (now - this.lastStats > 500) {
      this.fps = this.frames / ((now - this.lastStats) / 1000);
      this.frames = 0;
      this.lastStats = now;
      this.handlers.onStats(this.formatStats());
    }
  };
}
