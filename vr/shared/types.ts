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
  /** Louvain community, code files only; absent for documentation and singletons. */
  community?: number;
  /** File extension with the dot, e.g. `.ts`. */
  extension?: string;
  /** Architecture layer from `.aura/arch-rules.json`; absent for unlayered files. */
  layer?: string;
  /** 0-100 risk score, the same the webview's Risk tab and City use. */
  risk?: number;
  /** `low` | `medium` | `high`, the bucket the score falls in. */
  riskBucket?: string;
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

/** The two renderings of the same graph. */
export type ViewMode = 'cloud' | 'city';

/** How the files are coloured: Louvain communities (webview default) or language. */
export type ColorMode = 'community' | 'language';

/** One shape only: the free 3D cloud, all three axes from the force simulation. */
export type LayoutMode = 'cloud';

export interface LayoutResponse {
  revision: string;
  mode: LayoutMode;
  seed: number;
  iterations: number;
  ms: number;
  hash: string;
  cached: boolean;
  /** Normalized coordinates: x, y and z in [-1.2, 1.2], one scale for the three axes. */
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

/** One function or method, as the function-granularity City sees it. */
export interface FunctionSymbolDTO {
  name: string;
  /** `functions` or `methods` — mirrors `node.symbols` in the webview graph. */
  group: 'functions' | 'methods';
  line: number;
  cognitive: number | null;
  cyclomatic: number | null;
  functionLines: number | null;
}

/** Per-file symbol lists, fetched lazily only when the City switches to functions. */
export interface FunctionsResponse {
  revision: string;
  files: Record<string, FunctionSymbolDTO[]>;
}
