import type { ColorMode, ViewMode } from '../../shared/types.ts';
import { buildCityModel, type CityModel } from './city/city-model.ts';
import * as api from './data/api.ts';
import { GraphScene, type SceneStats } from './scene/graph-scene.ts';
import { showDetail } from './ui/detail.ts';
import { createHud } from './ui/hud.ts';
import { createXr, type XrExperience, type XrState } from './xr/index.ts';

const canvas = document.querySelector<HTMLCanvasElement>('#scene');
const labelLayer = document.querySelector<HTMLElement>('#labels');
const hudRoot = document.querySelector<HTMLElement>('#hud');
const detailRoot = document.querySelector<HTMLElement>('#detail');
const diagRoot = document.querySelector<HTMLElement>('#diag');
const overlay = document.querySelector<HTMLElement>('#overlay');
const overlayText = document.querySelector<HTMLElement>('#overlay-text');

if (!canvas || !labelLayer || !hudRoot || !detailRoot || !diagRoot || !overlay || !overlayText) {
  throw new Error('AuraVR: missing DOM scaffolding');
}

const state = {
  view: 'cloud' as ViewMode,
  colorMode: 'community' as ColorMode,
  nodeSize: 1,
  repulsion: 1,
  types: new Set<string>(),
  confidence: 0,
  selected: null as string | null,
  payloadKb: 0,
  layoutHash: '',
  layoutCached: false,
  layoutMs: 0,
  quality: 'full' as string,
};

const isNetworkError = (error: unknown): boolean =>
  /fetch|network|load failed/i.test((error as Error)?.message ?? '');

/** Two tastes, not properties of the repository: they stay on this machine. */
const SIZE_KEY = 'auravr.nodeSize';
const REPULSION_KEY = 'auravr.repulsion';
const COLOR_KEY = 'auravr.colorMode';
/** The view is a taste too: reopening the headset on the City you left it on is expected. */
const VIEW_KEY = 'auravr.view';

function readSetting(key: string, min: number, max: number): number {
  try {
    const stored = Number.parseFloat(window.localStorage.getItem(key) ?? '');
    return Number.isFinite(stored) && stored >= min && stored <= max ? stored : 1;
  } catch {
    return 1;
  }
}

function writeSetting(key: string, value: number): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // Private mode: the control still works for this session.
  }
}

function readColorMode(): ColorMode {
  try {
    return window.localStorage.getItem(COLOR_KEY) === 'language' ? 'language' : 'community';
  } catch {
    return 'community';
  }
}

function writeColorMode(mode: ColorMode): void {
  try {
    window.localStorage.setItem(COLOR_KEY, mode);
  } catch {
    // Private mode.
  }
}

function readView(): ViewMode {
  try {
    return window.localStorage.getItem(VIEW_KEY) === 'city' ? 'city' : 'cloud';
  } catch {
    return 'cloud';
  }
}

function writeView(view: ViewMode): void {
  try {
    window.localStorage.setItem(VIEW_KEY, view);
  } catch {
    // Private mode.
  }
}

const CONNECTION_HELP =
  'Serveur AuraVR injoignable. Vérifie que « npm run dev » tourne, puis relance le tunnel : npm run tunnel';

function reportConnectionError(error: unknown): void {
  if (isNetworkError(error)) setOverlay(CONNECTION_HELP);
}

function setOverlay(text: string | null): void {
  if (text === null) {
    overlay!.hidden = true;
    return;
  }
  overlayText!.textContent = text;
  overlay!.hidden = false;
}

function renderDiag(stats: SceneStats): void {
  diagRoot!.innerHTML = [
    `<span><b>${stats.fps}</b> fps</span>`,
    `<span><b>${stats.calls}</b> draw calls</span>`,
    `<span><b>${(stats.triangles / 1000).toFixed(1)}k</b> tris</span>`,
    `<span>${stats.nodes} nœuds · ${stats.edges} arêtes</span>`,
    `<span>api <b>${state.payloadKb}</b> Ko</span>`,
    `<span>layout <b>${state.layoutHash}</b>${state.layoutCached ? ' (cache)' : ''} · ${state.layoutMs} ms</span>`,
    `<span>qualité <b>${state.quality}</b></span>`,
  ].join('');
}

async function boot(): Promise<void> {
  setOverlay('Lecture de la base Aura…');
  const started = performance.now();
  const meta = await api.fetchMeta();

  if (meta.data.counts.files === 0) {
    setOverlay(
      `Aucune analyse dans ${meta.data.projectName}. Lancez Aura sur ce dépôt, ou démarrez avec AURAVR_DB=/chemin/.aura/graph.db`,
    );
    return;
  }

  state.types = new Set(
    meta.data.edgeTypes.filter((entry) => entry.type !== 'doc-reference').map((entry) => entry.type),
  );

  const hotspots = await api.fetchHotspots(8);
  state.nodeSize = readSetting(SIZE_KEY, 0.5, 1);
  state.repulsion = readSetting(REPULSION_KEY, 0.6, 3);
  state.colorMode = readColorMode();
  state.view = readView();

  const xrState: XrState = {
    view: state.view,
    confidence: state.confidence,
    labels: true,
    nodeSize: state.nodeSize,
    repulsion: state.repulsion,
    colorMode: state.colorMode,
  };
  let xr: XrExperience | null = null;

  let scene: GraphScene;
  const select = (id: string): void => {
    const index = scene.indexOf(id);
    if (index < 0) return;
    scene.selectNode(index);
    scene.frameNode(index);
  };

  const hud = createHud(hudRoot!, meta.data, hotspots.data, {
    onView: (view) => applyView(view),
    onColorMode: (mode) => {
      state.colorMode = mode;
      xrState.colorMode = mode;
      writeColorMode(mode);
      scene.setColorMode(mode);
      xr?.updateState({ colorMode: mode });
    },
    onNodeSize: (value) => {
      state.nodeSize = value;
      xrState.nodeSize = value;
      writeSetting(SIZE_KEY, value);
      scene.setNodeScale(value);
      xr?.updateState({ nodeSize: value });
    },
    onRepulsion: (value) => {
      state.repulsion = value;
      xrState.repulsion = value;
      writeSetting(REPULSION_KEY, value);
      scene.setRepulsion(value);
      xr?.updateState({ repulsion: value });
      xr?.refresh();
    },
    onTypes: (types) => {
      state.types = types;
      void refreshGraph().catch(() => undefined);
    },
    onConfidence: (value) => {
      state.confidence = value;
      xrState.confidence = value;
      xr?.updateState({ confidence: value });
      void refreshGraph().catch(() => undefined);
    },
    onSearch: (query) => {
      void (async () => {
        const hits = await api.fetchSearch(query);
        const hit = hits.data[0];
        if (hit) select(hit.id);
      })();
    },
    onHotspot: (id) => select(id),
  });
  // The stored settings are read before the panel exists, so mirror them once here.
  hud.setView({
    view: state.view,
    colorMode: state.colorMode,
    nodeSize: state.nodeSize,
    repulsion: state.repulsion,
  });

  scene = new GraphScene(canvas!, labelLayer!, {
    onHover: () => undefined,
    onStats: (stats) => renderDiag(stats),
    onSelect: (node) => {
      state.selected = node?.id ?? null;
      hud.setSelection(state.selected);
      if (!node) {
        showDetail(detailRoot!, null);
        xr?.showDetail(null);
        return;
      }
      void (async () => {
        try {
          const detail = await api.fetchFile(node.id);
          // Keep the 2D panel in sync even in VR: it is what you find when you take the headset off.
          showDetail(detailRoot!, detail.data);
          if (xr?.active) xr.showDetail(detail.data);
        } catch (error) {
          reportConnectionError(error);
        }
      })();
    },
  });

  detailRoot!.addEventListener('detail-close', () => scene.selectNode(-1));

  // Built once, on the first switch to the City: the plan costs a treemap over every node
  // and the node list never changes after boot (filters act on the links).
  let cityModel: CityModel | null = null;

  function applyView(view: ViewMode): void {
    state.view = view;
    xrState.view = view;
    writeView(view);
    hud.setView({ view });
    scene.setCity(view === 'city' ? (cityModel ??= buildCityModel(graph.data.nodes)) : null);
    xr?.updateState({ view });
    xr?.refresh();
  }

  async function refreshGraph(): Promise<void> {
    hud.setBusy(true);
    try {
      const graph = await api.fetchGraph(state.types, state.confidence);
      state.payloadKb = Math.round(graph.bytes / 1024);
      scene.setLinks(graph.data.links);
      xr?.refresh();
    } catch (error) {
      reportConnectionError(error);
      throw error;
    } finally {
      hud.setBusy(false);
    }
  }

  let [graph, layout] = await Promise.all([
    api.fetchGraph(state.types, state.confidence),
    api.fetchLayout(),
  ]);

  // Aura can finish an analysis between the two requests. Mixing revisions leaves nodes with
  // no position, and their edges converge on an invisible point.
  if (graph.data.revision !== layout.data.revision) {
    console.info('[auravr] graph/layout revision mismatch — refetching');
    [graph, layout] = await Promise.all([
      api.fetchGraph(state.types, state.confidence),
      api.fetchLayout(),
    ]);
  }

  state.payloadKb = Math.round((graph.bytes + layout.bytes) / 1024);
  state.layoutHash = layout.data.hash;
  state.layoutCached = layout.data.cached;
  state.layoutMs = layout.data.ms;

  scene.setData(graph.data.nodes, graph.data.links, layout.data);
  scene.setColorMode(state.colorMode);
  scene.setNodeScale(state.nodeSize);
  scene.setRepulsion(state.repulsion);
  scene.frameDefault();
  if (state.view === 'city') applyView('city');
  renderDiag(scene.formatStats());

  xr = createXr({
    scene,
    hotspots: hotspots.data,
    projectName: meta.data.projectName,
    state: xrState,
    handlers: {
      onView: (view) => applyView(view),
      onColorMode: (mode) => {
        state.colorMode = mode;
        xrState.colorMode = mode;
        hud.setView({ colorMode: mode });
        writeColorMode(mode);
        scene.setColorMode(mode);
      },
      onNodeSize: (value) => {
        state.nodeSize = value;
        xrState.nodeSize = value;
        hud.setView({ nodeSize: value });
        writeSetting(SIZE_KEY, value);
        scene.setNodeScale(value);
      },
      onRepulsion: (value) => {
        state.repulsion = value;
        xrState.repulsion = value;
        hud.setView({ repulsion: value });
        writeSetting(REPULSION_KEY, value);
        scene.setRepulsion(value);
        xr?.refresh();
      },
      onConfidence: (value) => {
        state.confidence = value;
        xrState.confidence = value;
        hud.setView({ confidence: value });
        void refreshGraph().catch(() => undefined);
      },
    },
    onQuality: (level) => {
      state.quality = level;
      renderDiag(scene.formatStats());
    },
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') scene.selectNode(-1);
  });

  // Debug hook: lets the P0 acceptance checks drive selection from the console.
  (window as unknown as { __nova: unknown }).__nova = {
    scene,
    state,
    xr,
    select: (id: string) => select(id),
  };

  const total = Math.round(performance.now() - started);
  console.info(
    `AuraVR ready in ${total} ms — ${graph.data.nodes.length} nodes, ${graph.data.links.length} links, layout ${layout.data.hash}${layout.data.cached ? ' (cache)' : ''}`,
  );
  setOverlay(null);
}

boot().catch((error: unknown) => {
  console.error(error);
  setOverlay(isNetworkError(error) ? CONNECTION_HELP : `Erreur : ${(error as Error).message}`);
});
