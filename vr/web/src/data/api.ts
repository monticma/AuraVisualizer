import type {
  FileDetailResponse,
  FunctionsResponse,
  GraphResponse,
  HotspotDTO,
  LayoutResponse,
  MetaResponse,
  SearchHit,
} from '../../../shared/types.ts';

export interface Timed<T> {
  data: T;
  ms: number;
  bytes: number;
}

async function getJson<T>(url: string): Promise<Timed<T>> {
  const started = performance.now();
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${response.status} ${response.statusText} — ${url}`);
  }
  const data = (await response.json()) as T;
  // Bytes actually transferred: Content-Length when present, otherwise resource timing
  // (which reflects the gzip size once the compression middleware is active).
  const absolute = new URL(url, window.location.href).href;
  const entry = performance.getEntriesByName(absolute).at(-1) as PerformanceResourceTiming | undefined;
  return {
    data,
    ms: Math.round(performance.now() - started),
    bytes: Number(response.headers.get('content-length') ?? 0) || entry?.transferSize || 0,
  };
}

export function fetchMeta(): Promise<Timed<MetaResponse>> {
  return getJson<MetaResponse>('/api/meta');
}

export function fetchGraph(types: Set<string>, confidence: number): Promise<Timed<GraphResponse>> {
  const params = new URLSearchParams();
  params.set('types', types.size === 0 ? 'all' : [...types].sort().join(','));
  if (confidence > 0) params.set('confidence', String(confidence));
  return getJson<GraphResponse>(`/api/graph?${params}`);
}

export function fetchLayout(): Promise<Timed<LayoutResponse>> {
  return getJson<LayoutResponse>('/api/layout');
}

export function fetchFunctions(): Promise<Timed<FunctionsResponse>> {
  return getJson<FunctionsResponse>('/api/functions');
}

export function fetchFile(id: string): Promise<Timed<FileDetailResponse>> {
  return getJson<FileDetailResponse>(`/api/file?id=${encodeURIComponent(id)}`);
}

export function fetchSearch(query: string): Promise<Timed<SearchHit[]>> {
  return getJson<SearchHit[]>(`/api/search?q=${encodeURIComponent(query)}&limit=8`);
}

export function fetchHotspots(limit = 8): Promise<Timed<HotspotDTO[]>> {
  return getJson<HotspotDTO[]>(`/api/hotspots?n=${limit}`);
}
