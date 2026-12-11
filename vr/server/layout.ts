import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  type SimNode,
} from 'd3-force-3d';
import type { LayoutMetric, LayoutMode, LayoutResponse, NodeDTO } from '../shared/types.ts';
import type { SnapshotDb } from './db.ts';

const ITERATIONS = 300;
/**
 * Bumped whenever the simulation or the normalisation changes: it is part of the
 * cache file name, so a stale layout computed with the old parameters is never
 * served after an update.
 */
const LAYOUT_VERSION = 2;

// Same order of magnitude as the 3D graph of the extension (`charge -30 × spread`,
// links at `30 × spread`): the point is that the VR table looks like the webview —
// airy, with room between the clusters — instead of a dense ball.
const CHARGE = -30;
const CHARGE_MAX_DISTANCE = 200;
const LINK_DISTANCE = 30;
const LINK_STRENGTH = 0.55;
const COLLIDE_RADIUS = 1.15;
const ALPHA_DECAY = 0.03;

/**
 * The bulk of the graph fills the table and the last 2 % hug the rim. Normalising
 * by the **maximum** extent is what used to squash everything into the middle: one
 * far-flung file decided the scale for every other file.
 */
const EXTENT_PERCENTILE = 0.98;

const RELIEF_BASE_Y = 0.04;
const RELIEF_HEIGHT = 0.55;

interface LayoutNode extends SimNode {
  id: string;
  x: number;
  y: number;
  z: number;
  value: number;
}

interface LayoutLink {
  source: string | LayoutNode;
  target: string | LayoutNode;
  confidence: number;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedOf(...parts: string[]): number {
  const digest = createHash('sha1').update(parts.join('|')).digest();
  return digest.readUInt32BE(0);
}

function metricValue(node: NodeDTO, metric: LayoutMetric): number {
  if (metric === 'cognitive') return Math.max(0, node.cognitive ?? node.complexity);
  if (metric === 'lines') return Math.max(0, node.lines);
  return Math.max(0, node.complexity);
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

const clamp = (value: number): number => Math.max(-1.2, Math.min(1.2, value));

function extent(values: number[]): { center: number; half: number } {
  if (values.length === 0) return { center: 0, half: 1 };
  const sorted = [...values].sort((a, b) => a - b);
  // Median rather than the mean: one outlier far from the pack must not drag the
  // centre of the table with it.
  const center = sorted[Math.floor((sorted.length - 1) / 2)];
  const deviations = values.map((value) => Math.abs(value - center)).sort((a, b) => a - b);
  const index = Math.min(
    deviations.length - 1,
    Math.floor(EXTENT_PERCENTILE * (deviations.length - 1)),
  );
  const half = deviations[index];
  if (!Number.isFinite(center) || !Number.isFinite(half)) return { center: 0, half: 1 };
  return { center, half: Math.max(half, 1e-6) };
}

function percentile(values: number[], ratio: number): number {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor(ratio * (sorted.length - 1)));
  return Math.max(1, sorted[index] ?? 1);
}

/** Deduplicates concurrent requests for the same cache file. */
const inFlight = new Map<string, Promise<LayoutResponse>>();

export interface LayoutRequest {
  revision: string;
  mode: LayoutMode;
  metric: LayoutMetric;
  cacheDir?: string;
}

/**
 * Computes a deterministic layout for the whole node set. The same revision, mode and
 * metric always produce the same coordinates — spatial memory is the point.
 */
export async function getLayout(
  db: SnapshotDb,
  request: LayoutRequest,
): Promise<LayoutResponse> {
  const { revision, mode, metric } = request;
  const cacheDir = request.cacheDir ?? path.resolve(process.cwd(), '.auravr', 'layout');
  const cacheFile = path.join(
    cacheDir,
    `v${LAYOUT_VERSION}-${mode}-${metric}-${createHash('sha1').update(revision).digest('hex').slice(0, 12)}.json`,
  );

  try {
    const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as LayoutResponse;
    if (
      cached.revision === revision &&
      cached.mode === mode &&
      cached.metric === metric &&
      cached.positions
    ) {
      return { ...cached, cached: true, ms: 0 };
    }
  } catch {
    // no cache yet
  }

  const input = db.layoutInput();
  const started = performance.now();
  const seed = seedOf(revision, mode, metric);

  const nodes: LayoutNode[] = input.nodes.map((node) => ({
    id: node.id,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    value: metricValue(node, metric),
  }));

  // Deterministic spiral seeding: no reliance on the simulation's own randomness.
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const radius = Math.sqrt(index + 1) * 2.2;
    const angle = index * 2.399963;
    node.x = radius * Math.cos(angle);
    node.y = radius * Math.sin(angle);
    node.z = (index % 2 === 0 ? 1 : -1) * radius * 0.18;
  }

  const links: LayoutLink[] = input.links.map((link) => ({
    source: link.source,
    target: link.target,
    confidence: link.confidence,
  }));

  const dimensions: 2 | 3 = mode === 'relief' ? 2 : 3;
  // The dimensions must be passed to the constructor, not set afterwards: d3-force-3d
  // only initialises the velocities of the axes it knows about at construction, so
  // `forceSimulation(nodes).numDimensions(3)` leaves `vz` undefined and the very first
  // tick turns every `z` into NaN — which is exactly what "the nodes are packed in the
  // middle" looked like from the headset (degenerate instance matrices).
  const simulation = forceSimulation(nodes, dimensions);
  simulation.randomSource(mulberry32(seed));
  simulation.force(
    'link',
    forceLink<LayoutLink>(links)
      .id((node) => node.id)
      .distance(LINK_DISTANCE)
      .strength(LINK_STRENGTH),
  );
  simulation.force(
    'charge',
    forceManyBody().strength(CHARGE).distanceMax(CHARGE_MAX_DISTANCE).theta(1.1),
  );
  simulation.force('center', forceCenter(0, 0, 0));
  simulation.force('collide', forceCollide(COLLIDE_RADIUS).iterations(1));
  simulation.alphaDecay(ALPHA_DECAY);
  simulation.stop();
  // Yield every 10 ticks: the simulation is CPU-bound and must not stall the API.
  const batch = 10;
  for (let done = 0; done < ITERATIONS; done += batch) {
    simulation.tick(Math.min(batch, ITERATIONS - done));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  // Never hand the headset a NaN: a single one turns an instance matrix degenerate and
  // the file disappears without a word. A node the simulation could not place goes back
  // to its deterministic spiral slot instead.
  nodes.forEach((entry, index) => {
    if (Number.isFinite(entry.x) && Number.isFinite(entry.y) && Number.isFinite(entry.z)) return;
    const radius = Math.sqrt(index + 1) * 2.2;
    const angle = index * 2.399963;
    entry.x = radius * Math.cos(angle);
    entry.y = radius * Math.sin(angle);
    entry.z = 0;
  });

  // Relief: the force plane lands on X/Z, the metric becomes height.
  const planeValues = nodes.map((entry) => (mode === 'relief' ? entry.y : entry.z));
  const planeX = extent(nodes.map((entry) => entry.x));
  const planeZ = extent(planeValues);
  const vertical = extent(nodes.map((entry) => entry.y));
  const halfPlane = Math.max(planeX.half, planeZ.half);
  const halfVertical = Math.max(halfPlane, vertical.half);
  const heightMax = Math.log1p(percentile(nodes.map((entry) => entry.value), 0.95));

  const positions: Record<string, [number, number, number]> = {};
  nodes.forEach((entry, index) => {
    const x = (entry.x - planeX.center) / halfPlane;
    const z = (planeValues[index] - planeZ.center) / halfPlane;
    const y =
      mode === 'relief'
        ? RELIEF_BASE_Y + RELIEF_HEIGHT * Math.min(1, Math.log1p(entry.value) / heightMax)
        : (entry.y - vertical.center) / halfVertical;
    positions[entry.id] = [round4(clamp(x)), round4(y), round4(clamp(z))];
  });

  const hash = createHash('sha1')
    .update(
      Object.keys(positions)
        .sort()
        .map((id) => `${id}:${positions[id].join(',')}`)
        .join('\n'),
    )
    .digest('hex')
    .slice(0, 16);

  const response: LayoutResponse = {
    revision,
    mode,
    metric,
    seed,
    iterations: ITERATIONS,
    ms: Math.round(performance.now() - started),
    hash,
    cached: false,
    positions,
  };

  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(cacheFile, JSON.stringify(response), 'utf8');
  } catch (error) {
    console.warn(`[layout] cache write failed: ${(error as Error).message}`);
  }

  return response;
}
