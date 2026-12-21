import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { ColorMode, LayoutResponse, LinkDTO, NodeDTO, ViewMode } from '../../../shared/types.ts';
import { BACKGROUND, CITY_HOT, cityRampColor, communityColor, greyedColor, languageColor, linkColor } from '../palette.ts';
import type { CityModel } from '../city/city-model.ts';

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

/** Metres: the cloud lives in a ~2.2 m sphere in front of the user. */
const CLOUD_HALF = 0.9;
/** Where an orphan (no position in the layout) is parked, in metres from the centre. */
const ORPHAN_RADIUS = 0.6;
const NODE_MIN = 0.012;
const NODE_MAX = 0.04;
/**
 * Node size multiplier — the webview's "Node size" slider. It changes how big a file is
 * drawn, nothing else: the spacing between files is a property of the layout (the repulsion
 * knob), and mixing the two is what makes a graph impossible to read.
 */
const SIZE_MIN = 0.5;
// Above 1 the spheres read as balloons and hide their neighbours.
const SIZE_MAX = 1;
/**
 * Repulsion multiplier, applied to the distances themselves. It is **not** a layout
 * parameter: the layout is normalised onto the table, and scaling every force by the same
 * factor is cancelled by that normalisation (measured: spread ×1 → ×2.5 moved every node by
 * 0.23 on average yet changed the nearest-neighbour gap by 2 %). What genuinely separates
 * the files in metres is stretching their positions here, with the node radii untouched.
 */
const REPULSION_MIN = 0.6;
const REPULSION_MAX = 3;
const MAX_LABELS = 14;
/**
 * City scale, in metres. Ratios are the webview's (BASE_SCALE 520, HEIGHT 170,
 * PLATE_STEP 9, MIN_H 2.5, plinth 3): same proportions, 1.7 m across and the tallest
 * tower at ~0.55 m — readable on a table, not a model railway.
 */
const CITY_SIZE = 1.7;
const CITY_HEIGHT = (170 / 520) * CITY_SIZE;
const CITY_PLATE_STEP = (9 / 520) * CITY_SIZE;
const CITY_MIN_H = (2.5 / 520) * CITY_SIZE;
const CITY_PLINTH = (3 / 520) * CITY_SIZE;
const CITY_PLATE = (2.4 / 520) * CITY_SIZE;
// Levels are tuned for a black background: below ~0.4 the colours read as grey noise.
const EDGE_IDLE = 0.75;
const EDGE_FOCUS = 1;
const EDGE_DIMMED = 0.45;
const NODE_DIMMED = 0.4;

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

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
  private colorMode: ColorMode = 'community';
  private baseColors = new Float32Array(0);
  private view: ViewMode = 'cloud';
  /** The City plan the boxes are currently drawn from (null while in the cloud). */
  private city: CityModel | null = null;
  /** Per node w, h, d in metres — only in the city view. */
  private citySizes: Float32Array | null = null;
  private cityDecor: THREE.Group | null = null;
  /** The last layout received, kept so leaving the city restores the cloud without a fetch. */
  private lastLayout: LayoutResponse | null = null;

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

    // No grid, no plate, no halo: the cloud floats in the void, as it does in the webview.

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

  /** Half-extent of the cloud, in rig-local metres. */
  get cloudHalf(): number {
    return CLOUD_HALF;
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
    // The City has its own metrics: kept for the way back, not applied to the boxes.
    if (this.view === 'city') return;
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
    if (this.view === 'city') return;
    for (let index = 0; index < this.world.length; index += 1) {
      this.world[index] = this.layoutWorld[index] * this.repulsion;
    }
    this.updateNodeMatrices();
    this.buildEdges();
    this.refreshStyles();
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
    this.lastLayout = layout;
    this.indexById = new Map(nodes.map((node, index) => [node.id, index]));
    this.neighbours = new Map();

    const maxLines = Math.max(1, ...nodes.map((node) => node.lines));
    this.baseRadii = new Float32Array(nodes.length);
    this.radii = new Float32Array(nodes.length);
    nodes.forEach((node, index) => {
      this.baseRadii[index] =
        NODE_MIN + (NODE_MAX - NODE_MIN) * clamp01(Math.sqrt(node.lines / maxLines));
    });
    this.applyNodeScale();
    this.applyColors();

    this.layoutWorld = new Float32Array(nodes.length * 3);
    this.world = new Float32Array(nodes.length * 3);
    this.applyPositions(layout);
    this.buildNodes();
    this.buildEdges();
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.refreshStyles();
    // A graph refresh while the City is on screen rebuilds the boxes from the new nodes.
    if (this.view === 'city' && this.city) this.applyCityGeometry(this.city);
  }

  get currentView(): ViewMode {
    return this.view;
  }

  /**
   * Switches the scene to the City (one box per file, footprint/height from the plan, colour
   * from the webview's ramp) or back to the cloud. The same InstancedMesh stays the pick
   * target, so hover, selection, the ring, the beacon and the labels work in both views.
   */
  setCity(model: CityModel | null): void {
    this.layoutVersion += 1;
    if (!model) {
      if (this.view !== 'cloud') this.restoreCloud();
      return;
    }
    this.view = 'city';
    this.city = model;
    this.disposeCityDecor();
    this.applyCityGeometry(model);
  }

  private applyCityGeometry(model: CityModel): void {
    const count = this.nodes.length;
    this.world = new Float32Array(count * 3);
    this.radii = new Float32Array(count);
    this.citySizes = new Float32Array(count * 3);
    let orphans = 0;
    for (let index = 0; index < count; index += 1) {
      const rect = model.rectByIndex[index] ?? null;
      if (!rect) {
        const angle = orphans * 2.399963;
        orphans += 1;
        this.world[index * 3] = Math.cos(angle) * ORPHAN_RADIUS;
        this.world[index * 3 + 1] = 0;
        this.world[index * 3 + 2] = Math.sin(angle) * ORPHAN_RADIUS;
        this.citySizes[index * 3] = 0.02;
        this.citySizes[index * 3 + 1] = 0.02;
        this.citySizes[index * 3 + 2] = 0.02;
        this.radii[index] = 0.01;
        continue;
      }
      const w = Math.max(rect.w * CITY_SIZE, 0.012);
      const d = Math.max(rect.d * CITY_SIZE, 0.012);
      const h = Math.max(rect.h * CITY_HEIGHT, CITY_MIN_H);
      // Nested districts stack: a file's ground is its district's plate altitude.
      const base = rect.depth * CITY_PLATE_STEP;
      this.world[index * 3] = (rect.x + rect.w / 2 - 0.5) * CITY_SIZE;
      this.world[index * 3 + 1] = base + h / 2;
      this.world[index * 3 + 2] = (rect.z + rect.d / 2 - 0.5) * CITY_SIZE;
      this.citySizes[index * 3] = w;
      this.citySizes[index * 3 + 1] = h;
      this.citySizes[index * 3 + 2] = d;
      this.radii[index] = Math.max(w, d) * 0.5;
    }
    this.applyColors();
    this.buildNodes();
    this.buildCityDecor(model);
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.ring.visible = false;
    if (this.edgeMesh) this.edgeMesh.visible = false;
    this.refreshStyles();
    this.frameDefault();
  }

  private restoreCloud(): void {
    this.view = 'cloud';
    this.city = null;
    this.citySizes = null;
    this.disposeCityDecor();
    const count = this.nodes.length;
    this.layoutWorld = new Float32Array(count * 3);
    this.world = new Float32Array(count * 3);
    if (this.lastLayout) this.applyPositions(this.lastLayout);
    this.radii = new Float32Array(count);
    this.radii.set(this.baseRadii);
    this.applyNodeScale();
    this.applyColors();
    this.buildNodes();
    this.buildEdges();
    if (this.edgeMesh) this.edgeMesh.visible = true;
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.ring.visible = false;
    this.refreshStyles();
    this.frameDefault();
  }

  /** Plinth + district plates: the ground the buildings stand on, as in the webview. */
  private buildCityDecor(model: CityModel): void {
    this.disposeCityDecor();
    const group = new THREE.Group();
    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(CITY_SIZE * 1.04, CITY_PLINTH, CITY_SIZE * 1.04),
      new THREE.MeshLambertMaterial({ color: '#11161c' }),
    );
    plinth.position.y = -CITY_PLINTH / 2;
    group.add(plinth);

    const districts = model.plan.districts;
    if (districts.length > 0) {
      const plates = new THREE.InstancedMesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshLambertMaterial({ color: '#ffffff' }),
        districts.length,
      );
      plates.frustumCulled = false;
      const dummy = new THREE.Object3D();
      // Webview: district plate = layerColour × 0.34 — a dark slate, never a signal colour.
      const plateColor = new THREE.Color('#546e7a').multiplyScalar(0.34);
      districts.forEach((district, index) => {
        dummy.position.set(
          (district.x + district.w / 2 - 0.5) * CITY_SIZE,
          district.depth * CITY_PLATE_STEP - CITY_PLATE / 2,
          (district.z + district.d / 2 - 0.5) * CITY_SIZE,
        );
        dummy.scale.set(
          Math.max(district.w * CITY_SIZE, 0.02),
          CITY_PLATE,
          Math.max(district.d * CITY_SIZE, 0.02),
        );
        dummy.updateMatrix();
        plates.setMatrixAt(index, dummy.matrix);
        plates.setColorAt(index, plateColor);
      });
      plates.instanceMatrix.needsUpdate = true;
      if (plates.instanceColor) plates.instanceColor.needsUpdate = true;
      group.add(plates);
    }

    this.rig.add(group);
    this.cityDecor = group;
  }

  private disposeCityDecor(): void {
    if (!this.cityDecor) return;
    this.cityDecor.removeFromParent();
    this.cityDecor.traverse((object) => {
      const mesh = object as THREE.Mesh;
      mesh.geometry?.dispose();
      const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(material)) material.forEach((entry) => entry.dispose());
      else material?.dispose();
    });
    this.cityDecor = null;
  }

  get currentColorMode(): ColorMode {
    return this.colorMode;
  }

  /** Community (webview default) or language. Only the instance colours change. */
  setColorMode(mode: ColorMode): void {
    if (mode === this.colorMode) return;
    this.colorMode = mode;
    this.applyColors();
    this.refreshStyles();
  }

  private applyColors(): void {
    this.baseColors = new Float32Array(this.nodes.length * 3);
    const color = new THREE.Color();
    if (this.view === 'city' && this.city) {
      const model = this.city;
      this.nodes.forEach((_node, index) => {
        const rect = model.rectByIndex[index] ?? null;
        // Webview: t = ((h - 0.12) / 0.88) × 0.66 into the ramp; the top band is the only red.
        const ramp = cityRampColor(rect ? ((rect.h - 0.12) / 0.88) * 0.66 : 0);
        const hot = rect ? model.hot.has(rect.id) : false;
        const kind = model.kindByIndex[index] ?? 'code';
        color.set(kind === 'code' ? (hot ? CITY_HOT : ramp) : greyedColor(ramp));
        this.baseColors[index * 3] = color.r;
        this.baseColors[index * 3 + 1] = color.g;
        this.baseColors[index * 3 + 2] = color.b;
      });
    } else {
      this.nodes.forEach((node, index) => {
        color.set(
          this.colorMode === 'community'
            ? communityColor(node.community)
            : languageColor(node.language),
        );
        this.baseColors[index * 3] = color.r;
        this.baseColors[index * 3 + 1] = color.g;
        this.baseColors[index * 3 + 2] = color.b;
      });
    }
    // The live colour buffer is rebuilt from baseColors in refreshStyles; the mesh only
    // exists once setData has run.
    if (this.nodeMesh) this.refreshStyles();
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

  /** Desktop framing of the cloud. In XR the headset owns the camera; the rig recentres. */
  frameDefault(): void {
    if (this.presenting) return;
    if (this.view === 'city') {
      // Far enough that the whole plinth fits, high enough to read the relief.
      this.controls.target.set(0, 0.14, 0);
      this.camera.position.set(2.0, 1.75, 2.0);
    } else {
      this.controls.target.set(0, 0, 0);
      this.camera.position.set(1.9, 1.5, 1.9);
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
        // A node missing from the layout (graph and layout not from the same revision)
        // must not land at the rig origin: its edges would converge on an invisible point.
        const angle = orphans * 2.399963;
        orphans += 1;
        this.layoutWorld[index * 3] = Math.cos(angle) * ORPHAN_RADIUS;
        this.layoutWorld[index * 3 + 1] = 0;
        this.layoutWorld[index * 3 + 2] = Math.sin(angle) * ORPHAN_RADIUS;
        return;
      }
      // Isotropic: one scale for the three axes, and y is not clamped at 0 — the lower
      // half of the cloud is as real as the upper half.
      this.layoutWorld[index * 3] = position[0] * CLOUD_HALF;
      this.layoutWorld[index * 3 + 1] = position[1] * CLOUD_HALF;
      this.layoutWorld[index * 3 + 2] = position[2] * CLOUD_HALF;
    });

    // The repulsion multiplies what the layout gave, so a new layout never loses the
    // spacing the user chose.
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
    // In the City the instance is a unit box, scaled per building by updateNodeMatrices.
    const geometry =
      this.view === 'city' ? new THREE.BoxGeometry(1, 1, 1) : new THREE.IcosahedronGeometry(1, 1);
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
    const citySizes = this.view === 'city' ? this.citySizes : null;
    this.nodes.forEach((_node, index) => {
      dummy.position.set(
        this.world[index * 3],
        this.world[index * 3 + 1],
        this.world[index * 3 + 2],
      );
      if (citySizes) {
        dummy.scale.set(citySizes[index * 3], citySizes[index * 3 + 1], citySizes[index * 3 + 2]);
      } else {
        dummy.scale.setScalar(this.radii[index]);
      }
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
      if (this.view === 'city' && this.citySizes) {
        // City: a flat ring on the plate around the tower's base — billboarding a ring
        // around a 40 cm box buries it in the façade.
        this.ring.position.set(
          this.world[index * 3],
          this.world[index * 3 + 1] - this.citySizes[index * 3 + 1] / 2 + 0.003,
          this.world[index * 3 + 2],
        );
        this.ring.rotation.set(-Math.PI / 2, 0, 0);
        this.ring.scale.setScalar(this.radii[index] * 2.1);
      } else {
        this.ring.position.set(
          this.world[index * 3],
          this.world[index * 3 + 1],
          this.world[index * 3 + 2],
        );
        this.ring.quaternion.copy(this.activeCamera().quaternion);
        this.ring.scale.setScalar(this.radii[index] * 2.4);
      }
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
