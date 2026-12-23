/**
 * city-model.ts — turns the VR graph nodes into the webview's City.
 *
 * The layout itself is `src/graph/city-core.ts`, the same pure module the VS Code
 * panel bundles as `window.AuraCity` (squarified treemap applied twice: districts on
 * the ground, buildings inside their district). Importing it here keeps the headset
 * drawing the same city, building for building, as the panel — including function
 * granularity (files become the districts) and the district drill-down.
 *
 * Everything the scene needs is precomputed in metres (rig-local): the City keeps a
 * fixed 1.7 m table and the webview's proportions at its reference scale (520).
 */
import {
  districtKeyOf,
  fileKind,
  functionNodes,
  layoutCity,
  topBandSize,
  type CityDistrict,
  type CityFileNodeLike,
  type CityNodeLike,
  type CityPlan,
  type CityRect,
  type FileKind,
} from '../../../../src/graph/city-core.ts';
import type { FunctionSymbolDTO, NodeDTO } from '../../../shared/types.ts';

export type CityGranularity = 'files' | 'functions';
/** Colour channels, as in the webview: height is the default, the others answer one question. */
export type CityColour = 'height' | 'risk' | 'language' | 'layer' | 'district';

/**
 * World width of the plan, in metres. Ratios are the webview's (BASE_SCALE 520,
 * HEIGHT 170, PLATE_STEP 9, MIN_H 2.5, plinth 3, plate 2.4): same proportions, 1.7 m
 * across and the tallest tower at ~0.55 m.
 */
export const CITY_SIZE = 1.7;
export const CITY_HEIGHT = (170 / 520) * CITY_SIZE;
export const CITY_PLATE_STEP = (9 / 520) * CITY_SIZE;
export const CITY_MIN_H = (2.5 / 520) * CITY_SIZE;
export const CITY_PLINTH = (3 / 520) * CITY_SIZE;
export const CITY_PLATE = (2.4 / 520) * CITY_SIZE;
/**
 * Altitude of a depth-0 plate's top. The plinth top sits at y = 0 and the plates rest
 * ON it: before, the top-level plates (depth 0) had their top face exactly on the
 * plinth's, and the two coplanar surfaces z-fought across the whole ground — the
 * "shimmering floor" even with the headset still.
 */
export const CITY_GROUND = CITY_PLATE;
/** Webview `scaled(v)` at its reference scale, expressed in metres. */
export const cityUnits = (value: number): number => (value / 520) * CITY_SIZE;
/** Smallest building footprint, as in the webview (`scaled(1.2)`). */
const MIN_EDGE = cityUnits(1.2);

/** Plate top of a district at `depth` nesting levels. */
export function cityBase(depth: number): number {
  return CITY_GROUND + Math.max(0, depth) * CITY_PLATE_STEP;
}

export interface CityBuilding {
  /** Building id: file id, or `file#function` at function granularity. */
  id: string;
  /** File node index in the graph node list — used for relations, detail and selection. */
  nodeIndex: number;
  /** Label: file name, or function name at function granularity. */
  name: string;
  rect: CityRect;
  /** Rig-local centre, in metres. */
  x: number;
  y: number;
  z: number;
  /** Size, in metres. */
  w: number;
  h: number;
  d: number;
  /** Altitude of the building's base (its plate top), in metres. */
  base: number;
  kind: FileKind;
}

export interface CityDistrictView extends CityDistrict {
  /** Altitude of the plate's top, in metres. */
  altitude: number;
}

/** One world label of the City: a district name or a rank badge. */
export interface CityLabel {
  text: string;
  x: number;
  y: number;
  z: number;
  /** Quad scale relative to a node label (webview: 1.6 for districts, 1.25 for ranks). */
  scale: number;
}

export interface CityModel {
  plan: CityPlan;
  buildings: CityBuilding[];
  /** Building index by building id. */
  indexById: Map<string, number>;
  /** First building index of each file node (or -1) — hotspots and search land on it. */
  buildingOfNode: Map<number, number>;
  districts: CityDistrictView[];
  /** Leader lines for the districts touching the plan edge, flat xyz pairs in metres. */
  leaders: number[];
  hot: Set<string>;
  /** 1-based rank of each building in the bounded top band. */
  rankById: Map<string, number>;
  districtLabels: CityLabel[];
  rankLabels: CityLabel[];
  scope: string;
  granularity: CityGranularity;
  /** File node indexes represented in the plan. */
  fileCount: number;
}

export interface CityBuildOptions {
  granularity: CityGranularity;
  /** Drill-down scope: '' for the whole city, otherwise a district key (prefix match). */
  scope: string;
  /** Functions/methods per file — required for `functions` granularity. */
  functionsByFile?: Record<string, FunctionSymbolDTO[]> | null;
}

function toCityNode(node: NodeDTO): CityNodeLike {
  return {
    id: node.id,
    name: node.name,
    path: node.id,
    linesOfCode: node.lines,
    complexity: node.complexity,
    cognitive: node.cognitive ?? undefined,
    fanIn: node.fanIn,
    fanOut: node.fanOut,
    pagerank: node.pagerank ?? undefined,
    size: node.size,
    risk: node.risk,
    riskBucket: node.riskBucket,
    group: node.group,
    layer: node.layer,
    community: node.community === undefined ? undefined : String(node.community),
    language: node.language,
    extension: node.extension,
  };
}

/** District key of a raw file node at the chosen granularity (mirrors `keyOfNode`). */
function keyOfNode(node: NodeDTO, granularity: CityGranularity): string {
  if (granularity === 'functions') return node.id;
  return districtKeyOf(toCityNode(node), 'group');
}

function inScope(key: string, scope: string): boolean {
  if (!scope) return true;
  return key === scope || key.startsWith(`${scope}/`);
}

/** Attach the fetched symbol lists to the file nodes `functionNodes` reads. */
function withSymbols(node: NodeDTO, symbols: FunctionSymbolDTO[]): CityFileNodeLike {
  const base = toCityNode(node);
  const toSymbol = (symbol: FunctionSymbolDTO) => ({
    name: symbol.name,
    line: symbol.line,
    cognitive: symbol.cognitive ?? undefined,
    cyclomatic: symbol.cyclomatic ?? undefined,
    functionLines: symbol.functionLines ?? undefined,
  });
  const functions = symbols.filter((symbol) => symbol.group === 'functions').map(toSymbol);
  const methods = symbols.filter((symbol) => symbol.group === 'methods').map(toSymbol);
  return { ...base, symbols: { functions, methods } };
}

/**
 * Builds the City for the given scope and granularity. Deterministic: same nodes,
 * same options → same plan.
 */
export function buildCityModel(
  nodes: readonly NodeDTO[],
  options: CityBuildOptions,
): CityModel {
  const { granularity, scope } = options;

  // ── Nodes in scope, at the chosen granularity ─────────────────────────────
  const scopedFiles: { index: number; node: NodeDTO }[] = [];
  nodes.forEach((node, index) => {
    if (inScope(keyOfNode(node, granularity), scope)) {
      scopedFiles.push({ index, node });
    }
  });

  interface InputBuilding {
    id: string;
    nodeIndex: number;
    name: string;
    kind: FileKind;
  }
  let cityNodes: CityNodeLike[];
  const inputById = new Map<string, InputBuilding>();

  if (granularity === 'functions') {
    const symbolsByFile = options.functionsByFile ?? {};
    const withSymbolLists: CityFileNodeLike[] = [];
    const ownerByPath = new Map<string, { index: number; kind: FileKind }>();
    for (const { index, node } of scopedFiles) {
      const symbols = symbolsByFile[node.id];
      if (!symbols || symbols.length === 0) continue;
      ownerByPath.set(node.id, { index, kind: fileKind({ language: node.language, id: node.id }) });
      withSymbolLists.push(withSymbols(node, symbols));
    }
    cityNodes = functionNodes(withSymbolLists);
    for (const entry of cityNodes) {
      const filePath = entry.path ?? entry.id.split('#')[0] ?? entry.id;
      const owner = ownerByPath.get(filePath);
      if (!owner) continue;
      inputById.set(entry.id, {
        id: entry.id,
        nodeIndex: owner.index,
        name: entry.name ?? entry.id,
        kind: owner.kind,
      });
    }
  } else {
    cityNodes = scopedFiles.map(({ node }) => toCityNode(node));
    for (const { index, node } of scopedFiles) {
      inputById.set(node.id, {
        id: node.id,
        nodeIndex: index,
        name: node.name,
        kind: fileKind({ language: node.language, id: node.id }),
      });
    }
  }

  const plan = layoutCity(cityNodes, {
    height: 'cognitive',
    footprint: 'linesOfCode',
    mapping: 'quantiles',
    districtBy: 'group',
  });

  // Inside a drill-down the plates start at the scope's own level, otherwise every
  // building would float on a stack of invisible parent platforms (webview).
  const scopeDepth = scope ? scope.split('/').length : 0;
  if (scopeDepth > 0) {
    for (const rect of plan.rects) rect.depth = Math.max(0, rect.depth - scopeDepth);
    for (const district of plan.districts) district.depth = Math.max(0, district.depth - scopeDepth);
  }

  // ── Buildings, in metres ──────────────────────────────────────────────────
  const buildings: CityBuilding[] = [];
  const indexById = new Map<string, number>();
  const buildingOfNode = new Map<number, number>();
  for (const rect of plan.rects) {
    const input = inputById.get(rect.id);
    if (!input) continue;
    const w = Math.max(rect.w * CITY_SIZE, MIN_EDGE);
    const d = Math.max(rect.d * CITY_SIZE, MIN_EDGE);
    const h = Math.max(rect.h * CITY_HEIGHT, CITY_MIN_H);
    const base = cityBase(rect.depth);
    const index = buildings.length;
    buildings.push({
      id: rect.id,
      nodeIndex: input.nodeIndex,
      name: input.name,
      rect,
      x: (rect.x + rect.w / 2 - 0.5) * CITY_SIZE,
      y: base + h / 2,
      z: (rect.z + rect.d / 2 - 0.5) * CITY_SIZE,
      w,
      h,
      d,
      base,
      kind: input.kind,
    });
    indexById.set(rect.id, index);
    if (!buildingOfNode.has(input.nodeIndex)) buildingOfNode.set(input.nodeIndex, index);
  }

  // ── Hot band and ranks (the bounded top band, 5 % / 3..20) ────────────────
  const hot = new Set<string>();
  const rankById = new Map<string, number>();
  const bandSize = topBandSize(plan.rects.length);
  if (bandSize > 0) {
    const ranked = [...plan.rects].sort(
      (a, b) => b.heightValue - a.heightValue || (a.id < b.id ? 1 : -1),
    );
    for (let index = 0; index < ranked.length && index < bandSize; index += 1) {
      hot.add(ranked[index].id);
      rankById.set(ranked[index].id, index + 1);
    }
  }

  // ── Districts: plates, labels and edge callouts ───────────────────────────
  const districts: CityDistrictView[] = plan.districts.map((district) => ({
    ...district,
    altitude: cityBase(district.depth),
  }));

  const districtLabels: CityLabel[] = [];
  const leaders: number[] = [];
  const rankedDistricts = [...districts].sort((a, b) => b.w * b.d - a.w * a.d);
  const EDGE = 0.002;
  const reach = cityUnits(12);
  for (const district of rankedDistricts.slice(0, 40)) {
    // Same silent thresholds as the webview: a plate too small for a word gets none.
    if (district.w < 30 / 520 || district.d < 16 / 520) continue;
    const name = String(district.key).split('/').pop();
    if (!name) continue;
    const text = `${name.toUpperCase()}/`;
    const x0 = (district.x - 0.5) * CITY_SIZE;
    const x1 = (district.x + district.w - 0.5) * CITY_SIZE;
    const z0 = (district.z - 0.5) * CITY_SIZE;
    const z1 = (district.z + district.d - 0.5) * CITY_SIZE;
    const y = district.altitude + cityUnits(1.4);
    let out: { x: number; z: number; mx: number; mz: number } | null = null;
    if (district.x <= EDGE) out = { x: -1, z: 0, mx: x0, mz: (z0 + z1) / 2 };
    else if (district.x + district.w >= 1 - EDGE) out = { x: 1, z: 0, mx: x1, mz: (z0 + z1) / 2 };
    else if (district.z <= EDGE) out = { x: 0, z: -1, mx: (x0 + x1) / 2, mz: z0 };
    else if (district.z + district.d >= 1 - EDGE) out = { x: 0, z: 1, mx: (x0 + x1) / 2, mz: z1 };
    if (out) {
      const tipX = out.mx + out.x * reach;
      const tipZ = out.mz + out.z * reach;
      leaders.push(out.mx, y, out.mz, tipX, y, tipZ);
      districtLabels.push({
        text,
        x: tipX + out.x * cityUnits(6),
        y: y + cityUnits(1.2),
        z: tipZ + out.z * cityUnits(6),
        scale: 1.6,
      });
    } else {
      districtLabels.push({
        text,
        x: (district.x + district.w * 0.14 - 0.5) * CITY_SIZE,
        y: district.altitude + cityUnits(2.5),
        z: (district.z + district.d * 0.14 - 0.5) * CITY_SIZE,
        scale: 1.6,
      });
    }
  }

  const rankLabels: CityLabel[] = [];
  for (const building of buildings) {
    const rank = rankById.get(building.id);
    if (!rank) continue;
    rankLabels.push({
      text: `#${rank}`,
      x: building.x,
      y: building.base + building.h + cityUnits(3),
      z: building.z,
      scale: 1.25,
    });
  }

  return {
    plan,
    buildings,
    indexById,
    buildingOfNode,
    districts,
    leaders,
    hot,
    rankById,
    districtLabels,
    rankLabels,
    scope,
    granularity,
    fileCount: scopedFiles.length,
  };
}
