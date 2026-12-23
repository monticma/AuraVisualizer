import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { ColorMode, LayoutResponse, LinkDTO, NodeDTO, ViewMode } from '../../../shared/types.ts';
import {
  BACKGROUND,
  CITY_HOT,
  CITY_REL_BETWEEN,
  CITY_REL_IN,
  CITY_REL_NONE,
  CITY_REL_OUT,
  CITY_SELECTED,
  cityRampColor,
  communityColor,
  knownLanguageColor,
  languageColor,
  layerColor,
  linkColor,
  riskColor,
} from '../palette.ts';
import {
  CITY_PLATE,
  CITY_PLINTH,
  CITY_SIZE,
  type CityBuilding,
  type CityColour,
  type CityModel,
} from '../city/city-model.ts';
import { WorldLabels, type LabelEntry } from '../xr/labels.ts';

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
  /** City only: a district plate was clicked — drill into it or come back up. */
  onCityDistrict?: (key: string) => void;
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
/** Webview EDGE_DARKEN: a block's outline is its facade colour × 0.36. */
const CITY_EDGE_DARKEN = 0.36;
/**
 * Outlines are one line segment per box edge. Past this count the city is a texture and
 * the wireframe costs more than it tells.
 */
const CITY_OUTLINE_LIMIT = 4000;
/** Ink of the rank badges, webview `rgba(255, 209, 102, 0.95)`. */
const CITY_RANK_TINT = '#ffd166';
/** Ink of the district names, webview `rgba(255, 255, 255, 0.6)`. */
const CITY_NAME_TINT = '#f2f6fa';
// Levels are tuned for a black background: below ~0.4 the colours read as grey noise.
const EDGE_IDLE = 0.75;
const EDGE_FOCUS = 1;
const EDGE_DIMMED = 0.45;
const NODE_DIMMED = 0.4;

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

const EMPTY_SET: ReadonlySet<number> = new Set();

export interface ScenePick {
  /** Building / node index, or -1. */
  index: number;
  /** City only: district key of the plate under the ray, or null. */
  district: string | null;
}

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
  /** Directed adjacency, node-indexed: what City selection recolours (out ⋯> in). */
  private outNeighbours = new Map<number, Set<number>>();
  private inNeighbours = new Map<number, Set<number>>();
  /** Positions as the layout gave them, in metres at repulsion 1. */
  private layoutWorld = new Float32Array(0);
  /** Active-view positions: `layoutWorld` × `repulsion` (cloud) or building centres (city). */
  private world = new Float32Array(0);
  /** Radii as computed from the file size: `radii` is these times `nodeScale`. */
  private baseRadii = new Float32Array(0);
  /** Active-view radii: spheres (cloud) or half the footprint (city). */
  private radii = new Float32Array(0);
  private nodeScale = 1;
  private repulsion = 1;
  private colorMode: ColorMode = 'community';
  private baseColors = new Float32Array(0);
  private view: ViewMode = 'cloud';
  /** The City plan the boxes are currently drawn from (null while in the cloud). */
  private city: CityModel | null = null;
  /** Per active building w, h, d in metres — only in the city view. */
  private citySizes: Float32Array | null = null;
  private cityColour: CityColour = 'height';
  private cityNames = true;
  private cityRanks = true;
  /** Plinth, plates, leader lines. */
  private cityDecor: THREE.Group | null = null;
  /** District plates, kept for plate picking. */
  private cityPlates: THREE.InstancedMesh | null = null;
  private cityPlateKeys: string[] = [];
  /** Dark outlines around every block (one line segment per box edge). */
  private cityOutlines: THREE.LineSegments | null = null;
  /** District names and rank badges, billboards from one atlas (desktop and headset). */
  private cityLabelLayer: WorldLabels | null = null;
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
    // The City brings its own plinth, built and disposed with the plan.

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

  // ---------------------------------------------------------------- active list

  /** Number of instances in the active view: nodes in the cloud, buildings in the City. */
  private activeCount(): number {
    return this.view === 'city' ? (this.city?.buildings.length ?? 0) : this.nodes.length;
  }

  private nodeIndexOf(index: number): number {
    if (this.view === 'city') return this.city?.buildings[index]?.nodeIndex ?? -1;
    return index;
  }

  nodeOf(index: number): NodeDTO | null {
    const nodeIndex = this.nodeIndexOf(index);
    return nodeIndex >= 0 ? (this.nodes[nodeIndex] ?? null) : null;
  }

  /** Label of an active instance: the file name, or the function name in the City. */
  nodeLabelOf(index: number): string {
    if (this.view === 'city') return this.city?.buildings[index]?.name ?? '';
    return this.nodes[index]?.name ?? '';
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
    if (this.view === 'city' && this.city) {
      const direct = this.city.indexById.get(id);
      if (direct !== undefined) return direct;
      // A hotspot or a search hit names a *file*: land on its first building.
      const nodeIndex = this.indexById.get(id);
      if (nodeIndex !== undefined) return this.city.buildingOfNode.get(nodeIndex) ?? -1;
      return -1;
    }
    return this.indexById.get(id) ?? -1;
  }

  nodeList(): readonly NodeDTO[] {
    return this.nodes;
  }

  /** Active instance position in the rig's local space (metres). */
  localPosition(index: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.world[index * 3], this.world[index * 3 + 1], this.world[index * 3 + 2]);
  }

  /**
   * Where a node's name should float: above the sphere in the cloud, above the roof in the
   * City (the caller adds the half label height).
   */
  labelAnchor(index: number, out: THREE.Vector3): THREE.Vector3 {
    out.set(this.world[index * 3], this.world[index * 3 + 1], this.world[index * 3 + 2]);
    const building = this.view === 'city' ? this.city?.buildings[index] : undefined;
    if (building) {
      out.y = building.base + building.h;
    } else {
      out.y += this.nodeRadius(index);
    }
    return out;
  }

  /** Where the XR beacon should sit, and its nominal radius. */
  beaconAnchor(index: number, out: THREE.Vector3): number {
    out.set(this.world[index * 3], this.world[index * 3 + 1], this.world[index * 3 + 2]);
    const building = this.view === 'city' ? this.city?.buildings[index] : undefined;
    if (building) {
      // Flat on the plate around the tower, not floating at mid-height.
      out.y = building.base + 0.004;
      return Math.max(building.w, building.d) * 0.5;
    }
    return this.nodeRadius(index);
  }

  /** Vertical extent of the nodes in rig-local space, for diagnostics. */
  localYRange(): [number, number] {
    let min = Infinity;
    let max = -Infinity;
    const count = this.activeCount();
    for (let index = 0; index < count; index += 1) {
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
    this.syncCloudWorld();
    this.updateNodeMatrices();
    this.buildEdges();
    this.refreshStyles();
  }

  neighboursOf(index: number): number[] {
    if (this.view === 'city' && this.city) {
      const nodeIndex = this.nodeIndexOf(index);
      if (nodeIndex < 0) return [];
      const result: number[] = [];
      for (const neighbour of this.neighbours.get(nodeIndex) ?? []) {
        const building = this.city.buildingOfNode.get(neighbour);
        if (building !== undefined) result.push(building);
      }
      return result;
    }
    return [...(this.neighbours.get(index) ?? [])];
  }

  /**
   * Ray pick against the active mesh, plus the district plates in the City. `origin` and
   * `direction` are in world space, so XR controllers can raycast without the mouse ray.
   */
  pickTarget(origin: THREE.Vector3, direction: THREE.Vector3, far = 14): ScenePick {
    if (!this.nodeMesh) return { index: -1, district: null };
    this.raycaster.set(origin, direction.clone().normalize());
    this.raycaster.far = far;
    let best: { distance: number; index: number; district: string | null } | null = null;
    const nodeHit = this.raycaster.intersectObject(this.nodeMesh, false)[0];
    if (nodeHit) {
      best = { distance: nodeHit.distance, index: nodeHit.instanceId ?? -1, district: null };
    }
    if (this.view === 'city' && this.cityPlates) {
      const plateHit = this.raycaster.intersectObject(this.cityPlates, false)[0];
      if (plateHit && (!best || plateHit.distance < best.distance)) {
        best = {
          distance: plateHit.distance,
          index: -1,
          district: this.cityPlateKeys[plateHit.instanceId ?? -1] ?? null,
        };
      }
    }
    return best ? { index: best.index, district: best.district } : { index: -1, district: null };
  }

  /** Building / node index under a world-space ray, or -1. */
  pickRay(origin: THREE.Vector3, direction: THREE.Vector3): number {
    return this.pickTarget(origin, direction).index;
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

  // ---------------------------------------------------------------- data

  setData(nodes: NodeDTO[], links: LinkDTO[], layout: LayoutResponse): void {
    this.layoutVersion += 1;
    this.nodes = nodes;
    this.links = links;
    this.lastLayout = layout;
    this.indexById = new Map(nodes.map((node, index) => [node.id, index]));
    this.buildAdjacency();

    const maxLines = Math.max(1, ...nodes.map((node) => node.lines));
    this.baseRadii = new Float32Array(nodes.length);
    nodes.forEach((node, index) => {
      this.baseRadii[index] =
        NODE_MIN + (NODE_MAX - NODE_MIN) * clamp01(Math.sqrt(node.lines / maxLines));
    });
    this.layoutWorld = new Float32Array(nodes.length * 3);
    this.applyPositions(layout);

    // In the City the plan owns the active arrays: the caller rebuilds it right after
    // (the Cloud-only fields are ready for the way back).
    if (this.view === 'city') return;

    this.syncCloudWorld();
    this.radii = new Float32Array(nodes.length);
    this.applyNodeScale();
    this.applyColors();
    this.buildNodes();
    this.buildEdges();
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.refreshStyles();
  }

  get currentView(): ViewMode {
    return this.view;
  }

  get currentCityColour(): CityColour {
    return this.cityColour;
  }

  /**
   * Switches the scene to the City (one box per building, footprint/height from the plan,
   * colour from the active channel) or back to the cloud. The same InstancedMesh stays the
   * pick target, so hover, selection, the ring, the beacon and the labels work in both views.
   */
  setCity(model: CityModel | null): void {
    this.layoutVersion += 1;
    if (!model) {
      if (this.view !== 'cloud') this.restoreCloud();
      return;
    }
    this.view = 'city';
    this.city = model;
    this.applyCityGeometry(model);
    this.frameDefault();
  }

  /** City colour channel: `height` (default), `risk`, `language`, `layer` or `district`. */
  setCityColour(colour: CityColour): void {
    if (colour === this.cityColour) return;
    this.cityColour = colour;
    if (this.view === 'city') this.applyColors();
  }

  /** District names and rank badges, the webview's two City label toggles. */
  setCityAnnotations(options: { names?: boolean; ranks?: boolean }): void {
    if (options.names !== undefined) this.cityNames = options.names;
    if (options.ranks !== undefined) this.cityRanks = options.ranks;
    this.refreshCityLabels();
  }

  private applyCityGeometry(model: CityModel): void {
    const count = model.buildings.length;
    this.world = new Float32Array(count * 3);
    this.radii = new Float32Array(count);
    this.citySizes = new Float32Array(count * 3);
    for (let index = 0; index < count; index += 1) {
      const building = model.buildings[index];
      this.world[index * 3] = building.x;
      this.world[index * 3 + 1] = building.y;
      this.world[index * 3 + 2] = building.z;
      this.citySizes[index * 3] = building.w;
      this.citySizes[index * 3 + 1] = building.h;
      this.citySizes[index * 3 + 2] = building.d;
      this.radii[index] = Math.max(building.w, building.d) * 0.5;
    }
    this.applyColors();
    this.buildNodes();
    this.buildCityDecor(model);
    this.buildCityOutlines(model);
    this.buildCityLabels(model);
    this.hoverIndex = -1;
    this.selectedIndex = -1;
    this.ring.visible = false;
    if (this.edgeMesh) this.edgeMesh.visible = false;
    this.refreshStyles();
  }

  private restoreCloud(): void {
    this.view = 'cloud';
    this.city = null;
    this.citySizes = null;
    this.disposeCityLabels();
    this.disposeCityDecor();
    this.disposeCityOutlines();
    this.cityPlates = null;
    this.cityPlateKeys = [];

    const count = this.nodes.length;
    this.radii = new Float32Array(count);
    this.syncCloudWorld();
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

  // ---------------------------------------------------------------- city decor

  /** Plinth, district plates and their edge callouts: the ground the buildings stand on. */
  private buildCityDecor(model: CityModel): void {
    this.disposeCityDecor();
    const group = new THREE.Group();
    const plinth = new THREE.Mesh(
      new THREE.BoxGeometry(CITY_SIZE * 1.04, CITY_PLINTH, CITY_SIZE * 1.04),
      new THREE.MeshLambertMaterial({ color: '#11161c' }),
    );
    // Top of the plinth at y = 0; plates rest on it at CITY_GROUND (never coplanar: the
    // shared plane was what made the floor shimmer).
    plinth.position.y = -CITY_PLINTH / 2;
    group.add(plinth);

    this.cityPlateKeys = [];
    if (model.districts.length > 0) {
      const plates = new THREE.InstancedMesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshLambertMaterial({ color: '#ffffff' }),
        model.districts.length,
      );
      plates.frustumCulled = false;
      const dummy = new THREE.Object3D();
      model.districts.forEach((district, index) => {
        this.cityPlateKeys.push(district.key);
        dummy.position.set(
          (district.x + district.w / 2 - 0.5) * CITY_SIZE,
          district.altitude - CITY_PLATE / 2,
          (district.z + district.d / 2 - 0.5) * CITY_SIZE,
        );
        dummy.scale.set(
          Math.max(district.w * CITY_SIZE, 0.02),
          CITY_PLATE,
          Math.max(district.d * CITY_SIZE, 0.02),
        );
        dummy.updateMatrix();
        plates.setMatrixAt(index, dummy.matrix);
        // Webview: district plate = layerColour(key) × 0.34 — a dark slate, never a signal colour.
        plates.setColorAt(index, new THREE.Color(layerColor(district.key)).multiplyScalar(0.34));
      });
      plates.instanceMatrix.needsUpdate = true;
      if (plates.instanceColor) plates.instanceColor.needsUpdate = true;
      group.add(plates);
      this.cityPlates = plates;
    }

    if (model.leaders.length > 0) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(model.leaders), 3));
      const lines = new THREE.LineSegments(
        geometry,
        new THREE.LineBasicMaterial({
          color: '#7d8b99',
          transparent: true,
          opacity: 0.55,
          depthWrite: false,
        }),
      );
      lines.renderOrder = 1;
      group.add(lines);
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

  /**
   * Dark outlines around every block. Uniform facades in the same perspective merge into
   * one mass; one geometry keeps it to a single draw call, exactly like the webview's
   * `aura-city-edges`.
   */
  private buildCityOutlines(model: CityModel): void {
    this.disposeCityOutlines();
    const count = model.buildings.length;
    if (count === 0 || count > CITY_OUTLINE_LIMIT) return;
    // 12 edges × 2 vertices × 3 floats per building.
    const positions = new Float32Array(count * 12 * 2 * 3);
    let cursor = 0;
    const push = (x: number, y: number, z: number): void => {
      positions[cursor] = x;
      positions[cursor + 1] = y;
      positions[cursor + 2] = z;
      cursor += 3;
    };
    for (const building of model.buildings) {
      // 1.004 inflation keeps the lines off the surface (webview: no z-fighting).
      const hw = (building.w * 1.004) / 2;
      const hd = (building.d * 1.004) / 2;
      const x = building.x;
      const z = building.z;
      const base = building.base;
      const top = building.base + building.h;
      const x0 = x - hw;
      const x1 = x + hw;
      const z0 = z - hd;
      const z1 = z + hd;
      // Bottom loop.
      push(x0, base, z0); push(x1, base, z0);
      push(x1, base, z0); push(x1, base, z1);
      push(x1, base, z1); push(x0, base, z1);
      push(x0, base, z1); push(x0, base, z0);
      // Top loop.
      push(x0, top, z0); push(x1, top, z0);
      push(x1, top, z0); push(x1, top, z1);
      push(x1, top, z1); push(x0, top, z1);
      push(x0, top, z1); push(x0, top, z0);
      // Verticals.
      push(x0, base, z0); push(x0, top, z0);
      push(x1, base, z0); push(x1, top, z0);
      push(x1, base, z1); push(x1, top, z1);
      push(x0, base, z1); push(x0, top, z1);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(positions.length), 3));
    const lines = new THREE.LineSegments(
      geometry,
      new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
      }),
    );
    lines.frustumCulled = false;
    lines.renderOrder = 2;
    this.rig.add(lines);
    this.cityOutlines = lines;
  }

  /** District names + rank badges, in one atlas: desktop and headset see the same labels. */
  private buildCityLabels(model: CityModel): void {
    this.disposeCityLabels();
    const wanted = model.districtLabels.length + model.rankLabels.length;
    if (wanted === 0) return;
    const layer = new WorldLabels(Math.max(16, wanted + 4));
    layer.mesh.renderOrder = 18;
    this.rig.add(layer.mesh);
    this.cityLabelLayer = layer;
    this.refreshCityLabels(model);
  }

  private refreshCityLabels(model: CityModel | null = this.city): void {
    const layer = this.cityLabelLayer;
    if (!layer || !model) return;
    const entries: LabelEntry[] = [];
    let slot = 0;
    if (this.cityNames) {
      for (const label of model.districtLabels) {
        entries.push({
          index: slot++,
          text: label.text,
          position: new THREE.Vector3(label.x, label.y, label.z),
          scale: label.scale,
          tint: CITY_NAME_TINT,
        });
      }
    }
    if (this.cityRanks) {
      for (const label of model.rankLabels) {
        entries.push({
          index: slot++,
          text: label.text,
          position: new THREE.Vector3(label.x, label.y, label.z),
          scale: label.scale,
          tint: CITY_RANK_TINT,
        });
      }
    }
    layer.update(entries);
    layer.setVisible(entries.length > 0);
  }

  private disposeCityLabels(): void {
    this.cityLabelLayer?.dispose();
    this.cityLabelLayer = null;
  }

  private disposeCityOutlines(): void {
    if (!this.cityOutlines) return;
    this.cityOutlines.removeFromParent();
    this.cityOutlines.geometry.dispose();
    (this.cityOutlines.material as THREE.Material).dispose();
    this.cityOutlines = null;
  }

  // ---------------------------------------------------------------- colours

  get currentColorMode(): ColorMode {
    return this.colorMode;
  }

  /** Community (webview default) or language. Only the instance colours change. */
  setColorMode(mode: ColorMode): void {
    if (mode === this.colorMode) return;
    this.colorMode = mode;
    if (this.view === 'cloud') this.applyColors();
  }

  /** Channel colour of one building, before the selection layer (webview `baseColour`). */
  private cityBaseColor(building: CityBuilding, node: NodeDTO | undefined, out: THREE.Color): void {
    const model = this.city;
    let colour: string;
    switch (this.cityColour) {
      case 'risk':
        colour = riskColor(node?.riskBucket, node?.risk);
        break;
      case 'language': {
        const known = knownLanguageColor(node?.language ?? '');
        colour = known ?? this.cityHeightColour(building, model);
        break;
      }
      case 'layer':
        colour = layerColor(node?.layer || '(unlayered)');
        break;
      case 'district':
        colour = layerColor(building.rect.district);
        break;
      default:
        colour = this.cityHeightColour(building, model);
    }
    out.set(colour);
    if (building.kind !== 'code') this.greyGlass(out);
  }

  private cityHeightColour(building: CityBuilding, model: CityModel | null): string {
    if (model?.hot.has(building.id) && this.cityColour === 'height') return CITY_HOT;
    return cityRampColor(((building.rect.h - 0.12) / 0.88) * 0.66);
  }

  /** Webview `greyedColour`: drain to a flat grey while keeping a hint of the hue. */
  private greyGlass(color: THREE.Color): void {
    const luma = 0.3 * color.r + 0.59 * color.g + 0.11 * color.b;
    const grey = luma * 0.55 + 0.12;
    color.setRGB(grey, grey, grey);
  }

  private applyColors(): void {
    const count = this.activeCount();
    this.baseColors = new Float32Array(count * 3);
    const color = new THREE.Color();
    if (this.view === 'city' && this.city) {
      const model = this.city;
      for (let index = 0; index < count; index += 1) {
        const building = model.buildings[index];
        if (!building) continue;
        this.cityBaseColor(building, this.nodes[building.nodeIndex], color);
        this.baseColors[index * 3] = color.r;
        this.baseColors[index * 3 + 1] = color.g;
        this.baseColors[index * 3 + 2] = color.b;
      }
    } else {
      this.nodes.forEach((node, index) => {
        color.set(
          this.colorMode === 'community' ? communityColor(node.community) : languageColor(node.language),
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

  /** The colour a City building actually shows, selection layer included (webview `colourFor`). */
  private cityDisplayColor(index: number, out: THREE.Color): void {
    const model = this.city;
    const building = model?.buildings[index];
    if (!model || !building) {
      out.setRGB(0, 0, 0);
      return;
    }
    const selectedBuilding = this.selectedIndex >= 0 ? model.buildings[this.selectedIndex] : null;
    if (selectedBuilding && index === this.selectedIndex) {
      out.set(CITY_SELECTED);
      return;
    }
    if (selectedBuilding) {
      const nodeIndex = building.nodeIndex;
      const selectedNode = selectedBuilding.nodeIndex;
      const outbound = this.outNeighbours.get(selectedNode)?.has(nodeIndex) ?? false;
      const inbound = this.inNeighbours.get(selectedNode)?.has(nodeIndex) ?? false;
      if (outbound && inbound) out.set(CITY_REL_BETWEEN);
      else if (outbound) out.set(CITY_REL_OUT);
      else if (inbound) out.set(CITY_REL_IN);
      else out.set(CITY_REL_NONE);
      // Glass buildings are drawn greyed out, the relation colour included.
      if (building.kind !== 'code') this.greyGlass(out);
      return;
    }
    out.setRGB(
      this.baseColors[index * 3],
      this.baseColors[index * 3 + 1],
      this.baseColors[index * 3 + 2],
    );
  }

  // ---------------------------------------------------------------- links & layout

  setLinks(links: LinkDTO[]): void {
    this.links = links;
    this.buildAdjacency();
    if (this.view === 'cloud') this.buildEdges();
    this.refreshStyles();
  }

  setLayout(layout: LayoutResponse): void {
    this.lastLayout = layout;
    if (this.view === 'city') return;
    this.layoutVersion += 1;
    this.applyPositions(layout);
    this.syncCloudWorld();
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
    this.handlers.onSelect(index >= 0 ? this.nodeOf(index) : null);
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
  }

  /** Cloud positions = layout × repulsion. Never touches the City's building centres. */
  private syncCloudWorld(): void {
    const count = this.nodes.length;
    if (this.world.length !== count * 3) this.world = new Float32Array(count * 3);
    for (let index = 0; index < count * 3; index += 1) {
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
    const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, this.activeCount()));
    mesh.count = this.activeCount();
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
    const count = this.activeCount();
    for (let index = 0; index < count; index += 1) {
      dummy.position.set(
        this.world[index * 3],
        this.world[index * 3 + 1],
        this.world[index * 3 + 2],
      );
      if (citySizes) {
        dummy.scale.set(citySizes[index * 3], citySizes[index * 3 + 1], citySizes[index * 3 + 2]);
      } else {
        dummy.scale.setScalar(this.radii[index] ?? NODE_MIN);
      }
      dummy.updateMatrix();
      mesh.setMatrixAt(index, dummy.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
  }

  /** Undirected + directed adjacency from the current links (node-indexed). */
  private buildAdjacency(): void {
    this.neighbours = new Map();
    this.outNeighbours = new Map();
    this.inNeighbours = new Map();
    const link = (map: Map<number, Set<number>>, from: number, to: number): void => {
      let set = map.get(from);
      if (!set) {
        set = new Set();
        map.set(from, set);
      }
      set.add(to);
    };
    for (const entry of this.links) {
      const from = this.indexById.get(entry.source) ?? -1;
      const to = this.indexById.get(entry.target) ?? -1;
      if (from < 0 || to < 0) continue;
      link(this.neighbours, from, to);
      link(this.neighbours, to, from);
      // Webview relations: an undirected link lights both directions of the pair.
      link(this.outNeighbours, from, to);
      link(this.inNeighbours, to, from);
    }
  }

  private buildEdges(): void {
    if (this.edgeMesh) {
      this.edgeMesh.removeFromParent();
      this.edgeMesh.geometry.dispose();
    }
    const count = this.links.length;
    this.edgePositions = new Float32Array(count * 6);
    this.edgeColors = new Float32Array(count * 6);

    const color = new THREE.Color();
    this.links.forEach((link, edge) => {
      const from = this.indexById.get(link.source) ?? -1;
      const to = this.indexById.get(link.target) ?? -1;
      this.writeEdgePositions(edge, from, to);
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

  // ---------------------------------------------------------------- styles & labels

  /** Applies the focus layer (cloud) or the selection layer (city), then the outlines. */
  private refreshStyles(): void {
    const mesh = this.nodeMesh;
    if (!mesh) return;
    if (this.view === 'city' && this.city) {
      this.refreshCityStyles(mesh);
      this.refreshCityOutlines();
      this.rebuildLabels();
      return;
    }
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

  private refreshCityStyles(mesh: THREE.InstancedMesh): void {
    const color = new THREE.Color();
    const count = this.activeCount();
    for (let index = 0; index < count; index += 1) {
      this.cityDisplayColor(index, color);
      mesh.setColorAt(index, color);
    }
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  /** Outlines follow the facades: same colour, darkened — selection recolours them too. */
  private refreshCityOutlines(): void {
    const outlines = this.cityOutlines;
    if (!outlines) return;
    const attribute = outlines.geometry.getAttribute('color') as THREE.BufferAttribute | undefined;
    if (!attribute) return;
    const array = attribute.array as Float32Array;
    const color = new THREE.Color();
    const count = this.activeCount();
    const per = 24 * 3;
    for (let index = 0; index < count; index += 1) {
      this.cityDisplayColor(index, color);
      color.multiplyScalar(CITY_EDGE_DARKEN);
      const start = index * per;
      for (let offset = 0; offset < per; offset += 3) {
        array[start + offset] = color.r;
        array[start + offset + 1] = color.g;
        array[start + offset + 2] = color.b;
      }
    }
    attribute.needsUpdate = true;
  }

  private rebuildLabels(): void {
    // In XR the labels are the instanced atlas; keeping DOM nodes alive costs layout work.
    if (this.presenting) return;
    const wanted = new Set<number>();
    const city = this.view === 'city';
    if (this.selectedIndex >= 0) wanted.add(this.selectedIndex);
    if (this.focusIndex >= 0) {
      wanted.add(this.focusIndex);
      if (!city) {
        const neighbours = [...(this.neighbours.get(this.focusIndex) ?? [])].sort(
          (a, b) => (this.nodes[b]?.fanIn ?? 0) - (this.nodes[a]?.fanIn ?? 0),
        );
        for (const neighbour of neighbours) {
          if (wanted.size >= MAX_LABELS) break;
          wanted.add(neighbour);
        }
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
      element.textContent = this.nodeLabelOf(index);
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
      this.labelAnchor(index, vector);
      vector.y += 0.01;
      // In the City the anchor has to be a point, not the building centre: labelAnchor
      // already returns the roof; add a small gap.
      if (this.view === 'city') {
        const building = this.city?.buildings[index];
        if (building) vector.y = building.base + building.h + 0.012;
      }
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
    return -(this.nodeOf(index)?.fanIn ?? 0);
  }

  private pick(): ScenePick {
    if (!this.nodeMesh || !this.pointerInside) return { index: -1, district: null };
    this.raycaster.setFromCamera(this.pointer, this.camera);
    this.raycaster.far = Infinity;
    let best: { distance: number; index: number; district: string | null } | null = null;
    const nodeHit = this.raycaster.intersectObject(this.nodeMesh, false)[0];
    if (nodeHit) {
      best = { distance: nodeHit.distance, index: nodeHit.instanceId ?? -1, district: null };
    }
    if (this.view === 'city' && this.cityPlates) {
      const plateHit = this.raycaster.intersectObject(this.cityPlates, false)[0];
      if (plateHit && (!best || plateHit.distance < best.distance)) {
        best = {
          distance: plateHit.distance,
          index: -1,
          district: this.cityPlateKeys[plateHit.instanceId ?? -1] ?? null,
        };
      }
    }
    return best ?? { index: -1, district: null };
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
      const target = this.pick();
      if (target.index >= 0) {
        this.selectNode(target.index);
        return;
      }
      if (target.district && this.city && target.district !== this.city.scope) {
        // A plate is a door: clicking it enters that district (webview).
        this.handlers.onCityDistrict?.(target.district);
        return;
      }
      this.selectNode(-1);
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
      const target = this.pick();
      this.focusNode(target.index);
      const node = target.index >= 0 ? this.nodeOf(target.index) : null;
      this.handlers.onHover(node);
      const overDistrict =
        target.district !== null && target.district !== (this.city?.scope ?? '');
      this.renderer.domElement.style.cursor =
        target.index >= 0 || overDistrict ? 'pointer' : 'default';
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
