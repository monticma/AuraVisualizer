import type { ColorMode, FunctionSymbolDTO, ViewMode } from '../../shared/types.ts';
import type { CityColour, CityGranularity } from './city/city-model.ts';
import { buildCityModel } from './city/city-model.ts';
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
  cityColour: 'height' as CityColour,
  cityGranularity: 'files' as CityGranularity,
  cityNames: true,
  cityRanks: true,
  cityScope: '',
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
const CITY_COLOUR_KEY = 'auravr.cityColour';
const CITY_GRANULARITY_KEY = 'auravr.cityGranularity';
const CITY_NAMES_KEY = 'auravr.cityNames';
const CITY_RANKS_KEY = 'auravr.cityRanks';

const CITY_COLOURS: readonly CityColour[] = ['height', 'risk', 'language', 'layer', 'district'];
const CITY_GRANULARITIES: readonly CityGranularity[] = ['files', 'functions'];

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

function readChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const stored = window.localStorage.getItem(key);
    return allowed.includes(stored as T) ? (stored as T) : fallback;
  } catch {
    return fallback;
  }
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const stored = window.localStorage.getItem(key);
    if (stored === '0') return false;
    if (stored === '1') return true;
    return fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key: string, value: string | boolean): void {
  try {
    window.localStorage.setItem(key, typeof value === 'boolean' ? (value ? '1' : '0') : value);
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
  state.cityColour = readChoice(CITY_COLOUR_KEY, CITY_COLOURS, 'height');
  state.cityGranularity = readChoice(CITY_GRANULARITY_KEY, CITY_GRANULARITIES, 'files');
  state.cityNames = readFlag(CITY_NAMES_KEY, true);
  state.cityRanks = readFlag(CITY_RANKS_KEY, true);

  const xrState: XrState = {
    view: state.view,
    confidence: state.confidence,
    labels: true,
    nodeSize: state.nodeSize,
    repulsion: state.repulsion,
    colorMode: state.colorMode,
    cityColour: state.cityColour,
    cityGranularity: state.cityGranularity,
    cityNames: state.cityNames,
    cityRanks: state.cityRanks,
    cityScope: state.cityScope,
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
    onCityColour: (colour) => setCityColour(colour),
    onCityGranularity: (granularity) => setCityGranularity(granularity),
    onCityNames: (on) => setCityNames(on),
    onCityRanks: (on) => setCityRanks(on),
    onCityScope: (scope) => applyScope(scope),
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
    cityColour: state.cityColour,
    cityGranularity: state.cityGranularity,
    cityNames: state.cityNames,
    cityRanks: state.cityRanks,
    cityScope: state.cityScope,
    colorMode: state.colorMode,
    nodeSize: state.nodeSize,
    repulsion: state.repulsion,
  });

  scene = new GraphScene(canvas!, labelLayer!, {
    onHover: () => undefined,
    onStats: (stats) => renderDiag(stats),
    onCityDistrict: (key) => applyScope(key),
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

  // Functions/methods per file: 15 k symbols, fetched once and only when the function
  // granularity is first asked for.
  let functionsByFile: Record<string, FunctionSymbolDTO[]> | null = null;

  function applyView(view: ViewMode): void {
    state.view = view;
    xrState.view = view;
    writeView(view);
    hud.setView({ view });
    if (view === 'city') {
      void showCity();
    } else {
      scene.setCity(null);
    }
    xr?.updateState({ view });
    xr?.refresh();
  }

  async function showCity(): Promise<void> {
    if (state.cityGranularity === 'functions' && !functionsByFile) {
      hud.setBusy(true);
      try {
        const response = await api.fetchFunctions();
        functionsByFile = response.data.files;
        state.payloadKb += Math.round(response.bytes / 1024);
      } catch (error) {
        reportConnectionError(error);
        // No symbols: stay on files rather than show an empty city.
        state.cityGranularity = 'files';
        xrState.cityGranularity = 'files';
        hud.setView({ cityGranularity: 'files' });
      } finally {
        hud.setBusy(false);
      }
    }
    if (state.view !== 'city') return;
    scene.setCityColour(state.cityColour);
    scene.setCityAnnotations({ names: state.cityNames, ranks: state.cityRanks });
    const build = (scope: string) =>
      buildCityModel(graph.data.nodes, {
        granularity: state.cityGranularity,
        scope,
        functionsByFile,
      });
    let model = build(state.cityScope);
    if (model.buildings.length === 0 && state.cityScope) {
      // The scope was a district of the other granularity (a folder vs a file): come back
      // to the whole city instead of showing an empty table.
      state.cityScope = '';
      xrState.cityScope = '';
      hud.setView({ cityScope: '' });
      xr?.updateState({ cityScope: '' });
      model = build('');
    }
    scene.setCity(model);
    // Rebuilding the plan clears the scene's selection; keep the detail panel honest by
    // re-selecting the same file when the new plan still holds it.
    if (state.selected) {
      const index = scene.indexOf(state.selected);
      scene.selectNode(index);
    }
    xr?.refresh();
    console.info(
      `[auravr] city ${model.granularity} · ${model.buildings.length} immeubles · ${model.districts.length} quartiers · ${model.scope || 'tous'}`,
    );
  }

  function setCityColour(colour: CityColour): void {
    state.cityColour = colour;
    xrState.cityColour = colour;
    writeStored(CITY_COLOUR_KEY, colour);
    hud.setView({ cityColour: colour });
    scene.setCityColour(colour);
    xr?.updateState({ cityColour: colour });
  }

  function setCityGranularity(granularity: CityGranularity): void {
    state.cityGranularity = granularity;
    xrState.cityGranularity = granularity;
    writeStored(CITY_GRANULARITY_KEY, granularity);
    hud.setView({ cityGranularity: granularity });
    xr?.updateState({ cityGranularity: granularity });
    if (state.view === 'city') void showCity();
  }

  function setCityNames(on: boolean): void {
    state.cityNames = on;
    xrState.cityNames = on;
    writeStored(CITY_NAMES_KEY, on);
    hud.setView({ cityNames: on });
    scene.setCityAnnotations({ names: on });
    xr?.updateState({ cityNames: on });
  }

  function setCityRanks(on: boolean): void {
    state.cityRanks = on;
    xrState.cityRanks = on;
    writeStored(CITY_RANKS_KEY, on);
    hud.setView({ cityRanks: on });
    scene.setCityAnnotations({ ranks: on });
    xr?.updateState({ cityRanks: on });
  }

  function applyScope(scope: string): void {
    const next = scope || '';
    if (next === state.cityScope) return;
    state.cityScope = next;
    xrState.cityScope = next;
    hud.setView({ cityScope: next });
    xr?.updateState({ cityScope: next });
    if (state.view === 'city') void showCity();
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
      onCityColour: (colour) => setCityColour(colour),
      onCityGranularity: (granularity) => setCityGranularity(granularity),
      onCityNames: (on) => setCityNames(on),
      onCityRanks: (on) => setCityRanks(on),
      onCityScope: (scope) => applyScope(scope),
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
