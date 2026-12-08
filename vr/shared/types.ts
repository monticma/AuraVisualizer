export interface NodeDTO {
  id: string;
  name: string;
  language: string;
  group: string;
  size: number;
  lines: number;
  complexity: number;
  cognitive: number | null;
  pagerank: number | null;
  fanIn: number;
  fanOut: number;
}

export interface LinkDTO {
  source: string;
  target: string;
  type: string;
  confidence: number;
}

export interface EdgeTypeCount {
  type: string;
  count: number;
}

export interface LanguageCount {
  language: string;
  count: number;
}

export interface MetaResponse {
  projectName: string;
  analyzedAt: string | null;
  revision: string;
  counts: {
    files: number;
    edges: number;
    symbols: number;
    calls: number;
    cycles: number;
    cochange: number;
  };
  languages: LanguageCount[];
  groups: string[];
  edgeTypes: EdgeTypeCount[];
  capabilities: {
    tables: string[];
    nodeColumns: string[];
  };
}

export interface GraphResponse {
  revision: string;
  nodes: NodeDTO[];
  links: LinkDTO[];
  types: string[];
  confidence: number;
}

export type LayoutMode = 'relief' | 'constellation';

export type LayoutMetric = 'complexity' | 'cognitive' | 'lines';

export interface LayoutResponse {
  revision: string;
  mode: LayoutMode;
  metric: LayoutMetric;
  seed: number;
  iterations: number;
  ms: number;
  hash: string;
  cached: boolean;
  /** Normalized coordinates: x/z in [-1, 1], y in [0, 1] for relief, [-1, 1] for constellation. */
  positions: Record<string, [number, number, number]>;
}

export interface SymbolDTO {
  name: string;
  kind: string;
  line: number;
  isDead: boolean;
  visibility: string;
  returnType: string;
  params: string;
  cognitive: number | null;
  cyclomatic: number | null;
}

export interface ConnectionDTO {
  id: string;
  name: string;
  type: string;
  confidence: number;
}

export interface CochangeDTO {
  id: string;
  cochanges: number;
  jaccard: number;
}

export interface CycleDTO {
  id: number;
  nodes: { id: string; name: string }[];
}

export interface FileDetailResponse {
  node: NodeDTO;
  symbols: SymbolDTO[];
  inbound: ConnectionDTO[];
  outbound: ConnectionDTO[];
  cycles: CycleDTO[];
  cochange: CochangeDTO[];
  deadSymbols: number;
}

export interface HotspotDTO {
  id: string;
  name: string;
  language: string;
  score: number;
  complexity: number;
  cognitive: number | null;
  fanIn: number;
  lines: number;
}

export interface SearchHit {
  id: string;
  name: string;
  language: string;
}
