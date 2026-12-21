/**
 * communities.ts — deterministic community detection for the VR server.
 *
 * Port of `src/analysis/communities.ts` (the extension's Louvain local-moving
 * phase): documentation nodes and `doc-reference` edges are excluded, the remaining
 * graph is undirected and weighted by the number of structural links between two
 * files, and nodes and links are sorted before the greedy passes so the partition
 * cannot depend on the order SQLite returned rows in. Same input, same communities —
 * the VS Code panel and the headset colour the same clusters.
 */

const DOCUMENTATION_LANGUAGE = 'documentation';
const DOC_REFERENCE_EDGE = 'doc-reference';
const LOUVAIN_MAX_PASSES = 20;

export interface CommunityNode {
  id: string;
  language: string;
}

export interface CommunityLink {
  source: string;
  target: string;
  type: string;
}

/**
 * Returns the community id of every **code** node. Files that end up alone in their
 * community are all put in one final bucket, like the webview's "Others" — a
 * singleton colour would be a colour with one dot.
 */
export function detectCommunities(
  nodes: readonly CommunityNode[],
  links: readonly CommunityLink[],
): Map<string, number> {
  const docIds = new Set(nodes.filter((node) => node.language === DOCUMENTATION_LANGUAGE).map((node) => node.id));
  const codeNodes = nodes
    .filter((node) => node.language !== DOCUMENTATION_LANGUAGE && node.id)
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const result = new Map<string, number>();
  if (codeNodes.length === 0) return result;

  const index = new Map<string, number>();
  codeNodes.forEach((node, i) => index.set(node.id, i));
  const n = codeNodes.length;
  const adjacency: Record<number, Record<number, number>> = {};
  for (let i = 0; i < n; i += 1) adjacency[i] = {};

  let totalWeight = 0;
  const sortedLinks = links
    .filter((link) => link.type !== DOC_REFERENCE_EDGE)
    .slice()
    .sort((a, b) => (a.source + a.target < b.source + b.target ? -1 : 1));
  for (const link of sortedLinks) {
    if (docIds.has(link.source) || docIds.has(link.target)) continue;
    const s = index.get(link.source);
    const t = index.get(link.target);
    if (s === undefined || t === undefined || s === t) continue;
    adjacency[s][t] = (adjacency[s][t] || 0) + 1;
    adjacency[t][s] = (adjacency[t][s] || 0) + 1;
    totalWeight += 1;
  }

  const groups = new Map<number, number[]>();
  if (totalWeight === 0) {
    for (let i = 0; i < n; i += 1) groups.set(i, [i]);
  } else {
    const m2 = totalWeight * 2;
    const degree = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i += 1) {
      let d = 0;
      for (const weight of Object.values(adjacency[i])) d += weight;
      degree[i] = d;
    }

    const community = new Array<number>(n);
    for (let i = 0; i < n; i += 1) community[i] = i;

    let improved = true;
    let passes = 0;
    while (improved && passes < LOUVAIN_MAX_PASSES) {
      improved = false;
      passes += 1;
      for (let i = 0; i < n; i += 1) {
        const current = community[i];
        const neighbourWeights = new Map<number, number>();
        for (const [neighbour, weight] of Object.entries(adjacency[i])) {
          const label = community[Number(neighbour)];
          neighbourWeights.set(label, (neighbourWeights.get(label) || 0) + weight);
        }

        const communityDegrees = new Map<number, number>();
        for (let j = 0; j < n; j += 1) {
          if (j === i) continue;
          const label = community[j];
          if (neighbourWeights.has(label) || label === current) {
            communityDegrees.set(label, (communityDegrees.get(label) || 0) + degree[j]);
          }
        }

        const ki = degree[i];
        const wIn = neighbourWeights.get(current) || 0;
        const sumCi = communityDegrees.get(current) || 0;
        const removeCost = wIn / totalWeight - ((ki * sumCi) / (m2 * m2)) * 2;

        let bestGain = 0;
        let bestCommunity = current;
        for (const [label, weight] of neighbourWeights) {
          if (label === current) continue;
          const sumCj = communityDegrees.get(label) || 0;
          const gain = weight / totalWeight - ((ki * sumCj) / (m2 * m2)) * 2 - removeCost;
          if (gain > bestGain) {
            bestGain = gain;
            bestCommunity = label;
          }
        }
        if (bestCommunity !== current) {
          community[i] = bestCommunity;
          improved = true;
        }
      }
    }

    for (let i = 0; i < n; i += 1) {
      const label = community[i];
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label)!.push(i);
    }
  }

  // Stable ids: big communities first (by smallest member index), singletons last in a
  // single "Others" bucket.
  const members: Array<{ first: number; indices: number[] }> = [];
  const singletons: number[] = [];
  for (const indices of groups.values()) {
    if (indices.length < 2) {
      for (const i of indices) singletons.push(i);
      continue;
    }
    members.push({ first: Math.min(...indices), indices });
  }
  members.sort((a, b) => a.first - b.first);
  members.forEach(({ indices }, id) => {
    for (const i of indices) result.set(codeNodes[i].id, id);
  });
  if (singletons.length > 0) {
    for (const i of singletons) result.set(codeNodes[i].id, members.length);
  }
  return result;
}
