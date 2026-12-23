import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import type { ColorMode, FileDetailResponse, HotspotDTO, ViewMode } from '../../../shared/types.ts';
import {
  fitLabelsDetailed,
  type LabelCandidate,
  type Rect,
} from '../scene/label-fit.ts';
import type { GraphScene } from '../scene/graph-scene.ts';
import type { CityColour, CityGranularity } from '../city/city-model.ts';
import { Beacon } from './beacon.ts';
import { DetailCard } from './detail-card.ts';
import { EDGE_BUDGET, FrameGovernor, LABEL_BUDGET, type QualityLevel } from './frame-governor.ts';
import { XrInput } from './input.ts';
import { LABEL_HEIGHT, labelWidth, WorldLabels, type LabelEntry } from './labels.ts';
import { TableRig } from './rig.ts';
import { WristMenu, type MenuItem } from './wrist-menu.ts';

/**
 * Immersive session wiring. Everything here is dormant until `sessionstart`: the desktop
 * scene, HUD and DOM labels keep working untouched, which is what makes the P0 checks
 * reproducible after every change.
 */

/** The card rides the right wrist at 55 % size: readable at ~35 cm, out of the graph's way. */
const CARD_WRIST_SCALE = 0.55;
const CARD_WRIST_LIFT = 0.085;

const CONFIDENCES = [0, 0.5, 0.8];
/** Node radius multipliers: what the webview calls "Node size". */
const SIZES = [0.5, 0.6, 0.7, 0.8, 0.9, 1];
/** Layout repulsion multipliers: what the webview calls "Spread". */
const SPREADS = [0.6, 0.8, 1, 1.3, 1.6, 2, 2.5, 3];
const COLOR_MODES: ColorMode[] = ['community', 'language'];
const VIEW_MODES: ViewMode[] = ['cloud', 'city'];
const VIEW_LABELS: Record<ViewMode, string> = { cloud: 'Nuage', city: 'City' };
const CITY_COLOURS: CityColour[] = ['height', 'risk', 'language', 'layer', 'district'];
const CITY_COLOUR_LABELS: Record<CityColour, string> = {
  height: 'Hauteur',
  risk: 'Risque',
  language: 'Langage',
  layer: 'Couche',
  district: 'Quartier',
};
const CITY_GRANULARITIES: CityGranularity[] = ['files', 'functions'];
const CITY_GRANULARITY_LABELS: Record<CityGranularity, string> = {
  files: 'Fichiers',
  functions: 'Fonctions',
};
const COLOR_LABELS: Record<ColorMode, string> = {
  community: 'Communautés',
  language: 'Langage',
};

export interface XrState {
  /** Cloud (spheres) or City (one building per file). */
  view: ViewMode;
  confidence: number;
  labels: boolean;
  /** Node radius multiplier. */
  nodeSize: number;
  /** Layout repulsion multiplier (a real recompute, not a scale). */
  repulsion: number;
  /** Community (webview default) or language. */
  colorMode: ColorMode;
  /** City-only state, mirrored from the left panel. */
  cityColour: CityColour;
  cityGranularity: CityGranularity;
  cityNames: boolean;
  cityRanks: boolean;
  cityScope: string;
}

export interface XrHandlers {
  onView: (view: ViewMode) => void;
  onColorMode: (mode: ColorMode) => void;
  onNodeSize: (value: number) => void;
  onRepulsion: (value: number) => void;
  onConfidence: (value: number) => void;
  onCityColour: (colour: CityColour) => void;
  onCityGranularity: (granularity: CityGranularity) => void;
  onCityNames: (on: boolean) => void;
  onCityRanks: (on: boolean) => void;
  onCityScope: (scope: string) => void;
}

export interface XrExperience {
  readonly active: boolean;
  updateState: (patch: Partial<XrState>) => void;
  /** Same action as the wrist-menu item and the A button. */
  toggleLabels: () => void;
  showDetail: (detail: FileDetailResponse | null) => void;
  /** Call after a layout or link change: coordinates moved, so labels must be refitted. */
  refresh: () => void;
  dispose: () => void;
}

interface XrOptions {
  scene: GraphScene;
  hotspots: HotspotDTO[];
  projectName: string;
  state: XrState;
  handlers: XrHandlers;
  onQuality?: (level: QualityLevel) => void;
}

export function createXr(options: XrOptions): XrExperience {
  const { scene, handlers } = options;
  const renderer = scene.renderer;
  const state: XrState = { ...options.state };
  const governor = new FrameGovernor();
  const rig = new TableRig(scene.rig);
  const beacon = new Beacon();
  const card = new DetailCard();
  const menu = new WristMenu();
  const head = new THREE.Vector3();
  const forward = new THREE.Vector3(0, 0, -1);
  const scratch = new THREE.Vector3();
  const cameraWorld = new THREE.Vector3();
  const cameraLocal = new THREE.Vector3();

  // Two atlases: the fitted names change only with the layout, the hover/1-hop names change
  // with the ray. Keeping them apart means a hover never re-uploads the big texture.
  let baseLabels: WorldLabels | null = null;
  const pulseLabels = new WorldLabels(48);
  pulseLabels.mesh.renderOrder = 21;

  scene.rig.add(pulseLabels.mesh, beacon.group);
  scene.scene.add(card.mesh, menu.mesh);

  let active = false;
  let page: 'main' | 'hotspots' = 'main';
  let needsRecenter = true;
  let fitIndices: number[] = [];
  let baseRects: Rect[] = [];
  let fitKey = '';
  let displayNames: string[] = [];
  let namesKey = '';
  let pingTimer: number | null = null;
  let quality: QualityLevel = governor.current;
  let sinceMenuStats = 0;

  const input = new XrInput(renderer, scene.scene, scene, menu, {
    onHoverNode: (index) => scene.focusNode(index),
    onSelectNode: (index) => {
      scene.selectNode(index);
      showBeacon(index);
      if (index < 0) card.hide();
    },
    onSelectDistrict: (key) => handlers.onCityScope(key),
    onMenuActivate: (id) => activate(id),
    onGrabStart: (position) => rig.beginGrab(position),
    onGrabMove: (position) => rig.updateGrab(position),
    onGrabEnd: () => rig.endGrab(),
    onDolly: (axis, dt) => rig.dolly(axis, dt),
    onScale: (axis, dt) => rig.scaleBy(axis, dt),
    onRaise: (axis, dt) => rig.raise(axis, dt),
    onTurn: (delta) => rig.rotate(delta),
    onButtonA: () => toggleLabels(),
    onButtonB: () => {
      if (card.visible) card.hide();
      else scene.selectNode(-1);
    },
  });

  governor.onChange((level) => {
    quality = level;
    scene.setEdgeBudget(EDGE_BUDGET[level]);
    refreshFit();
    options.onQuality?.(level);
    if (governor.average > 0) {
      console.info(
        `[auravr] quality ${level} · ${governor.average.toFixed(1)} ms avg · ${governor.p95.toFixed(1)} ms p95`,
      );
    }
  });

  const button = VRButton.createButton(renderer, {
    optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'],
  });
  button.style.bottom = 'auto';
  button.style.top = '14px';
  button.style.left = 'auto';
  button.style.right = '14px';
  button.style.zIndex = '30';
  document.body.appendChild(button);

  function onSessionStart(): void {
    active = true;
    needsRecenter = true;
    page = 'main';
    document.body.classList.add('xr');
    input.setVisible(true);
    governor.reset();
    card.hide();
    beacon.hide();
    // Hidden until the left controller is tracked: an anchor of (0,0,0) would park it on the
    // floor at the rig origin.
    menu.setVisible(false);
    ensureBaseAtlas().setVisible(true);
    pulseLabels.setVisible(true);
    fitKey = '';
    refreshFit();
    refreshPulse();
    renderMenu();
    pingImmersive();
    pingTimer = window.setInterval(pingImmersive, 10_000);
  }

  function onSessionEnd(): void {
    if (pingTimer !== null) {
      window.clearInterval(pingTimer);
      pingTimer = null;
    }
    void fetch('/api/session?state=desktop', { cache: 'no-store' }).catch(() => undefined);
    void checkRevision();

    active = false;
    document.body.classList.remove('xr');
    input.setVisible(false);
    menu.setVisible(false);
    baseLabels?.setVisible(false);
    pulseLabels.setVisible(false);
    card.hide();
    beacon.hide();
    scene.setEdgeBudget(EDGE_BUDGET.full);
    rig.resetTransform();
    scene.setEdgeBudget(EDGE_BUDGET.full);
    scene.focusNode(-1);
    renderer.domElement.style.cursor = 'default';
  }

  /** Tells the server to hold the snapshot still for the whole session. */
  function pingImmersive(): void {
    void fetch('/api/session?state=immersive', { cache: 'no-store' }).catch(() => undefined);
  }

  /** After the session, a new Aura analysis may be waiting: reloading is a desktop decision. */
  async function checkRevision(): Promise<void> {
    try {
      const response = await fetch('/api/revision', { cache: 'no-store' });
      const data = (await response.json()) as { stale?: boolean };
      if (!data.stale || document.querySelector('.notice')) return;
      const notice = document.createElement('div');
      notice.className = 'notice';
      notice.textContent = 'Nouvelle analyse Aura disponible — rechargez la page.';
      document.body.appendChild(notice);
    } catch {
      // Server unreachable: nothing to report from here.
    }
  }

  renderer.xr.addEventListener('sessionstart', onSessionStart);
  renderer.xr.addEventListener('sessionend', onSessionEnd);

  // ---------------------------------------------------------------- menu

  function menuItems(): MenuItem[] {
    if (page === 'hotspots') {
      const rows = options.hotspots.slice(0, 7).map((hotspot) => ({
        id: `hotspot:${hotspot.id}`,
        label: hotspot.name,
        value: String(hotspot.complexity),
      }));
      return [...rows, { id: 'page:main', label: '◂ Retour', value: '' }];
    }
    const confidenceLabel =
      state.confidence === 0 ? 'toutes' : `≥ ${state.confidence.toFixed(1)}`;
    const shared = [
      { id: 'labels', label: 'Labels', value: state.labels ? 'actifs' : 'masqués' },
      { id: 'page:hotspots', label: 'Points chauds', value: '▸' },
      { id: 'recenter', label: 'Recentrer', value: '⟲' },
    ];
    // Size, repulsion and link confidence act on the cloud only; the City has its own
    // controls instead (colour channel, granularity, district names, rank badges).
    if (state.view === 'city') {
      const rows: MenuItem[] = [
        { id: 'view', label: 'Vue', value: VIEW_LABELS[state.view] },
        { id: 'city-colour', label: 'Couleur', value: CITY_COLOUR_LABELS[state.cityColour] },
        {
          id: 'city-granularity',
          label: 'Granularité',
          value: CITY_GRANULARITY_LABELS[state.cityGranularity],
        },
        { id: 'city-names', label: 'Quartiers', value: state.cityNames ? 'affichés' : 'masqués' },
        { id: 'city-ranks', label: 'Rangs', value: state.cityRanks ? 'affichés' : 'masqués' },
      ];
      if (state.cityScope) {
        rows.push({ id: 'city-up', label: '◂ Quitter', value: state.cityScope });
      }
      rows.push({ id: 'page:hotspots', label: 'Points chauds', value: '▸' });
      rows.push({ id: 'recenter', label: 'Recentrer', value: '⟲' });
      return rows;
    }
    return [
      { id: 'view', label: 'Vue', value: VIEW_LABELS[state.view] },
      { id: 'color', label: 'Couleur', value: COLOR_LABELS[state.colorMode] },
      { id: 'size', label: 'Taille', value: `×${state.nodeSize}` },
      { id: 'spread', label: 'Répulsion', value: `×${state.repulsion}` },
      { id: 'confidence', label: 'Confiance', value: confidenceLabel },
      ...shared,
    ];
  }

  function renderMenu(): void {
    const title = page === 'hotspots' ? 'Points chauds' : options.projectName;
    const fps = governor.average > 0 ? Math.round(1000 / governor.average) : 0;
    const stats = fps > 0 ? `${fps} fps ${quality} · ` : '';
    const geometry = `H ${head.y.toFixed(2)} R ${rig.currentHeight.toFixed(2)} S ${scene.rig.scale.x.toFixed(2)}`;
    menu.setContent(title, `${stats}${geometry}`, menuItems());
  }

  function activate(id: string): void {
    if (id.startsWith('hotspot:')) {
      const index = scene.indexOf(id.slice('hotspot:'.length));
      page = 'main';
      renderMenu();
      if (index >= 0) {
        scene.selectNode(index);
        showBeacon(index);
      }
      return;
    }
    switch (id) {
      case 'view': {
        const index = VIEW_MODES.indexOf(state.view);
        state.view = VIEW_MODES[(index + 1) % VIEW_MODES.length] ?? 'cloud';
        handlers.onView(state.view);
        // The two views are different worlds: the table is re-framed in front of the user.
        needsRecenter = true;
        refreshFit();
        refreshPulse();
        break;
      }
      case 'city-colour': {
        const index = CITY_COLOURS.indexOf(state.cityColour);
        state.cityColour = CITY_COLOURS[(index + 1) % CITY_COLOURS.length] ?? 'height';
        handlers.onCityColour(state.cityColour);
        break;
      }
      case 'city-granularity': {
        const index = CITY_GRANULARITIES.indexOf(state.cityGranularity);
        state.cityGranularity =
          CITY_GRANULARITIES[(index + 1) % CITY_GRANULARITIES.length] ?? 'files';
        handlers.onCityGranularity(state.cityGranularity);
        break;
      }
      case 'city-names': {
        state.cityNames = !state.cityNames;
        handlers.onCityNames(state.cityNames);
        break;
      }
      case 'city-ranks': {
        state.cityRanks = !state.cityRanks;
        handlers.onCityRanks(state.cityRanks);
        break;
      }
      case 'city-up': {
        const scope = state.cityScope;
        const cut = scope.lastIndexOf('/');
        state.cityScope = cut > 0 ? scope.slice(0, cut) : '';
        handlers.onCityScope(state.cityScope);
        break;
      }
      case 'color': {
        const index = COLOR_MODES.indexOf(state.colorMode);
        state.colorMode = COLOR_MODES[(index + 1) % COLOR_MODES.length] ?? 'community';
        handlers.onColorMode(state.colorMode);
        break;
      }
      case 'size': {
        const index = SIZES.indexOf(state.nodeSize);
        state.nodeSize = SIZES[(index + 1) % SIZES.length] ?? 1;
        handlers.onNodeSize(state.nodeSize);
        break;
      }
      case 'spread': {
        const index = SPREADS.indexOf(state.repulsion);
        state.repulsion = SPREADS[(index + 1) % SPREADS.length] ?? 1;
        handlers.onRepulsion(state.repulsion);
        break;
      }
      case 'confidence': {
        const index = CONFIDENCES.indexOf(state.confidence);
        state.confidence = CONFIDENCES[(index + 1) % CONFIDENCES.length] ?? 0;
        handlers.onConfidence(state.confidence);
        break;
      }
      case 'labels': {
        state.labels = !state.labels;
        refreshFit();
        refreshPulse();
        break;
      }
      case 'page:hotspots':
      case 'page:main': {
        page = id === 'page:hotspots' ? 'hotspots' : 'main';
        break;
      }
      case 'recenter': {
        needsRecenter = true;
        break;
      }
      default:
        return;
    }
    renderMenu();
  }

  // ---------------------------------------------------------------- labels

  /** Budget per quality level: the governor may only ever lower the count. */
  const labelBudget = (): number => (state.labels ? LABEL_BUDGET[quality] : 0);

  function ensureBaseAtlas(): WorldLabels {
    const wanted = Math.min(scene.nodeList().length, 408);
    if (baseLabels && baseLabels.capacity >= Math.max(1, wanted)) return baseLabels;
    baseLabels?.dispose();
    baseLabels = new WorldLabels(Math.max(24, wanted));
    baseLabels.mesh.renderOrder = 19;
    scene.rig.add(baseLabels.mesh);
    baseLabels.setVisible(active);
    fitKey = '';
    return baseLabels;
  }

  /**
   * `nodes.name` is a basename, so a repository with two `index.ts` shows two identical
   * labels. Duplicates get their shortest unique path suffix instead.
   */
  function ensureDisplayNames(): void {
    const nodes = scene.nodeList();
    const key = `${nodes.length}|${scene.layoutSignature()}`;
    if (key === namesKey) return;
    namesKey = key;

    const counts = new Map<string, number>();
    for (const node of nodes) counts.set(node.name, (counts.get(node.name) ?? 0) + 1);

    displayNames = nodes.map((node) => {
      if ((counts.get(node.name) ?? 0) <= 1) return node.name;
      const segments = node.id.split('/');
      for (let depth = 2; depth <= segments.length; depth += 1) {
        const suffix = segments.slice(-depth).join('/');
        const clash = nodes.some(
          (other) => other !== node && other.id.endsWith(suffix) && other.name === node.name,
        );
        if (!clash) return suffix;
      }
      return node.id;
    });
  }

  function labelText(index: number): string {
    if (scene.currentView === 'city') return scene.nodeLabelOf(index);
    return displayNames[index] ?? scene.nodeOf(index)?.name ?? '';
  }

  /** Single path for the menu item and the A button. */
  function toggleLabels(): void {
    state.labels = !state.labels;
    refreshFit();
    refreshPulse();
    renderMenu();
  }

  /** Hovered node first, then its neighbours, then the pinned selection. */
  function pinnedIndices(): number[] {
    const focus = scene.focusedIndex;
    const order: number[] = [];
    if (focus >= 0) {
      order.push(focus, ...scene.neighboursOf(focus));
    }
    if (scene.selected >= 0) order.push(scene.selected);
    return order;
  }

  /** Centre of a node's label: above its sphere, or above the roof in the City. */
  function labelAnchor(index: number, out: THREE.Vector3): THREE.Vector3 {
    scene.labelAnchor(index, out);
    out.y += LABEL_HEIGHT / 2 + 0.004;
    return out;
  }

  function labelEntry(index: number): LabelEntry | null {
    if (!scene.nodeOf(index)) return null;
    return {
      index,
      text: labelText(index),
      position: labelAnchor(index, new THREE.Vector3()),
    };
  }

  /**
   * As many names as fit on the table, all of them on a small repository. Recomputing is
   * linear in the node count, so it only happens when the layout, the budget or the node set
   * changes — never per frame.
   */
  function refreshFit(): void {
    if (!active) return;
    const atlas = ensureBaseAtlas();
    if (scene.currentView === 'city') {
      // The City carries its own district names and rank badges (scene atlas); file names
      // over every tower would be noise. Hover and selection still name a building.
      fitIndices = [];
      fitKey = '';
      baseRects = [];
      atlas.update([]);
      atlas.setVisible(false);
      return;
    }
    ensureDisplayNames();
    const budget = Math.min(labelBudget(), atlas.capacity);
    const nodes = scene.nodeList();
    const key = `${budget}|${nodes.length}|${scene.layoutSignature()}`;
    if (key !== fitKey) {
      fitKey = key;
      if (budget === 0) {
        fitIndices = [];
      } else {
        const candidates: LabelCandidate[] = nodes.map((node, index) => {
          const anchor = labelAnchor(index, scratch);
          const text = labelText(index);
          return {
            index,
            text,
            x: anchor.x,
            y: anchor.y,
            z: anchor.z,
            width: labelWidth(text),
            score: node.fanIn * 4 + node.fanOut + Math.log1p(Math.max(0, node.complexity)),
          };
        });
        // Stable by design: the base layer ignores the ray, so hovering never reshuffles it.
        const fit = fitLabelsDetailed(candidates, {
          max: budget,
          height: LABEL_HEIGHT,
        });
        fitIndices = fit.accepted;
        baseRects = fit.rects;
      }
    }

    const entries: LabelEntry[] = [];
    for (const index of fitIndices) {
      const entry = labelEntry(index);
      if (entry) entries.push(entry);
    }
    atlas.update(entries);
    atlas.setVisible(state.labels && scene.focusedIndex < 0);
  }

  /**
   * Hover/selection layer. While the ray is on a node the permanent layer steps aside: the
   * neighbourhood owns the screen, exactly like the dimmed edges say "this is the focus".
   * Only the pointed node is forced — that is the one name the user is asking for.
   */
  function refreshPulse(): void {
    if (!active) return;

    // "Labels: masqués" means no name at all, the pointed node included.
    if (!state.labels) {
      baseLabels?.setVisible(false);
      pulseLabels.update([]);
      return;
    }

    const focus = scene.focusedIndex;
    const selected = scene.selected;
    const base = baseLabels;

    if (focus < 0 && selected < 0) {
      base?.setVisible(state.labels);
      pulseLabels.update([]);
      return;
    }

    // A pinned selection alone does not hide the rest; a hover does.
    const hideBase = focus >= 0;
    base?.setVisible(state.labels && !hideBase);

    ensureDisplayNames();
    const candidates: LabelCandidate[] = (hideBase ? pinnedIndices() : [selected]).map(
      (index) => {
        const anchor = labelAnchor(index, scratch);
        const text = labelText(index);
        return {
          index,
          text,
          x: anchor.x,
          y: anchor.y,
          z: anchor.z,
          width: labelWidth(text),
          score: scene.nodeOf(index)?.fanIn ?? 0,
        };
      },
    );

    const fit = fitLabelsDetailed(candidates, {
      force: [focus, selected].filter((index) => index >= 0),
      reserved: hideBase ? [] : baseRects,
      max: pulseLabels.capacity,
      height: LABEL_HEIGHT,
    });

    const entries: LabelEntry[] = [];
    for (const index of fit.accepted) {
      const entry = labelEntry(index);
      if (entry) entries.push(entry);
    }
    pulseLabels.update(entries);
  }

  /**
   * Fallback anchor, to the left of the table: used only when the right controller is not
   * tracked, so the card still exists even with a hand asleep.
   */
  function dockedCardAnchor(out: THREE.Vector3): THREE.Vector3 {
    out.set(-scene.cloudHalf * 1.2, 0.26, 0);
    return scene.rig.localToWorld(out);
  }

  /**
   * The card follows the right wrist, mirroring the wrist menu on the left. Wrist-relative
   * placement is set once here; `card.face(head)` keeps it readable every frame.
   */
  function placeCard(): void {
    if (!card.visible) return;
    const grip = input.rightGrip;
    let placed = false;
    if (grip) {
      grip.getWorldPosition(scratch);
      if (scratch.lengthSq() > 0.0025) {
        // Above and slightly in front of the wrist, so the hand does not cover the text.
        card.mesh.position.copy(scratch);
        card.mesh.position.y += CARD_WRIST_LIFT;
        card.mesh.scale.setScalar(CARD_WRIST_SCALE);
        placed = true;
      }
    }
    if (!placed) {
      card.mesh.position.copy(dockedCardAnchor(scratch));
      card.mesh.scale.setScalar(1);
    }
  }

  function showBeacon(index: number): void {
    // In the City the selected building is white and its relations take the other colours:
    // the pulsing ring on the plate would just sit under a facade that already answers.
    if (index < 0 || scene.currentView === 'city') {
      beacon.hide();
      return;
    }
    const anchor = new THREE.Vector3();
    const radius = scene.beaconAnchor(index, anchor);
    beacon.show(anchor, radius);
  }

  // ---------------------------------------------------------------- frame

  scene.setFocusListener(() => {
    if (!active) return;
    refreshPulse();
    refreshFit();
  });

  function updateMenuAnchor(): void {
    const grip = input.leftGrip;
    if (!grip) {
      menu.setVisible(false);
      return;
    }
    grip.getWorldPosition(scratch);
    // An asleep controller reports (0,0,0): the menu would sit on the floor at the origin.
    const tracked = scratch.lengthSq() > 0.0025;
    menu.setVisible(active && tracked);
    if (!tracked) return;
    menu.mesh.position.copy(scratch);
    menu.mesh.position.y += 0.055;
    scratch.subVectors(head, menu.mesh.position).normalize();
    menu.mesh.position.addScaledVector(scratch, 0.035);
    menu.mesh.lookAt(head);
  }

  const onFrame = (dt: number, _frame: XRFrame | null): void => {
    if (!renderer.xr.isPresenting) return;
    governor.sample(dt * 1000);

    // The XR camera is refreshed by the renderer on every frame; unlike a viewer pose read
    // from the reference space, it is never null and it is exactly what is on screen.
    const camera = scene.activeCamera();
    camera.getWorldPosition(cameraWorld);
    camera.getWorldDirection(forward);
    const tracked = cameraWorld.lengthSq() > 0.01;
    if (tracked) {
      head.copy(cameraWorld);
      rig.setHead(cameraWorld);
      if (needsRecenter) {
        needsRecenter = false;
        rig.recenter(
          { position: cameraWorld, yaw: Math.atan2(forward.x, forward.z) },
          cameraWorld.y,
        );
      }
    }

    input.update(dt);

    beacon.update(dt);
    placeCard();
    card.face(head);
    updateMenuAnchor();

    // No 2D overlay in an immersive session: the wrist menu carries the live frame budget,
    // and the geometry report lands in the server log for offline diagnosis.
    sinceMenuStats += dt;
    if (sinceMenuStats > 3) {
      sinceMenuStats = 0;
      renderMenu();
      const [minY, maxY] = scene.localYRange();
      const params = new URLSearchParams({
        tracked: tracked ? '1' : '0',
        h: head.y.toFixed(2),
        ry: scene.rig.position.y.toFixed(2),
        r: rig.currentHeight.toFixed(2),
        s: scene.rig.scale.x.toFixed(2),
        nmin: (scene.rig.position.y + minY * scene.rig.scale.y).toFixed(2),
        nmax: (scene.rig.position.y + maxY * scene.rig.scale.y).toFixed(2),
        nodes: String(scene.nodeList().length),
      });
      void fetch(`/api/diag?${params}`, { cache: 'no-store' }).catch(() => undefined);
    }
  };

  scene.addFrameListener(onFrame);

  // ---------------------------------------------------------------- public

  return {
    get active() {
      return active;
    },
    updateState(patch) {
      Object.assign(state, patch);
      if (active) renderMenu();
    },
    toggleLabels,
    refresh() {
      fitKey = '';
      refreshFit();
      refreshPulse();
    },
    showDetail(detail) {
      if (!detail || !active) {
        card.hide();
        return;
      }
      card.show(detail, head);
      placeCard();
    },
    dispose() {
      if (pingTimer !== null) window.clearInterval(pingTimer);
      renderer.xr.removeEventListener('sessionstart', onSessionStart);
      renderer.xr.removeEventListener('sessionend', onSessionEnd);
      button.remove();
      baseLabels?.dispose();
      pulseLabels.dispose();
      beacon.group.removeFromParent();
      card.mesh.removeFromParent();
      menu.mesh.removeFromParent();
    },
  };
}
