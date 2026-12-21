/**
 * city-model.ts — turns the VR graph nodes into the webview's City plan.
 *
 * The layout itself is `src/graph/city-core.ts`, the same pure module the VS Code
 * panel bundles as `window.AuraCity` (squarified treemap applied twice: districts on
 * the ground, files inside their district). Importing it here guarantees the headset
 * draws the same city, building for building, as the panel.
 */
import {
  fileKind,
  layoutCity,
  topBandSize,
  type CityNodeLike,
  type CityPlan,
  type CityRect,
  type FileKind,
} from '../../../../src/graph/city-core.ts';
import type { NodeDTO } from '../../../shared/types.ts';

export interface CityModel {
  plan: CityPlan;
  /** One entry per node index in the scene's node list. */
  rectByIndex: Array<CityRect | null>;
  /** Files in the bounded "hot" band — the reds of the webview. */
  hot: Set<string>;
  kindByIndex: FileKind[];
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
    group: node.group,
    community: node.community === undefined ? undefined : String(node.community),
    language: node.language,
  };
}

/**
 * Webview defaults, reproduced: height = cognitive complexity, footprint = lines,
 * quantile mapping (five tiers), districts = folders. Colour is handled by the scene
 * (the `height` channel: the ramp mirrors the tier, the bounded top band goes red).
 */
export function buildCityModel(nodes: readonly NodeDTO[]): CityModel {
  const plan = layoutCity(nodes.map(toCityNode), {
    height: 'cognitive',
    footprint: 'linesOfCode',
    mapping: 'quantiles',
    districtBy: 'group',
  });

  const rectById = new Map(plan.rects.map((rect) => [rect.id, rect]));

  // The webview's hot band: a bounded number of tallest buildings (5 %, 3..20).
  const hot = new Set<string>();
  const bandSize = topBandSize(plan.rects.length);
  if (bandSize > 0) {
    const ranked = [...plan.rects].sort(
      (a, b) => b.heightValue - a.heightValue || (a.id < b.id ? 1 : -1),
    );
    for (let index = 0; index < ranked.length && index < bandSize; index += 1) {
      hot.add(ranked[index].id);
    }
  }

  return {
    plan,
    rectByIndex: nodes.map((node) => rectById.get(node.id) ?? null),
    hot,
    kindByIndex: nodes.map((node) => fileKind({ language: node.language, id: node.id })),
  };
}
