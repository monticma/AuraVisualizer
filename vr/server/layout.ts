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
import type { LayoutResponse } from '../shared/types.ts';
import type { SnapshotDb } from './db.ts';

const ITERATIONS = 300;
/**
 * Bumped whenever the simulation or the normalisation changes: it is part of the
 * cache file name, so a stale layout computed with the old parameters is never
 * served after an update.
 */
const LAYOUT_VERSION = 3;

// Same order of magnitude as the 3D graph of the extension (`charge -30 × spread`,
// links at `30 × spread`): the point is that the VR cloud looks like the webview —
// airy, with room between the clusters — instead of a dense ball.
const CHARGE = -30;
const CHARGE_MAX_DISTANCE = 200;
const LINK_DISTANCE = 30;
const LINK_STRENGTH = 0.55;
const COLLIDE_RADIUS = 1.15;
const ALPHA_DECAY = 0.03;

/**
 * The bulk of the graph fills the volume and the last 2 % hug the rim. Normalising
 * by the **maximum** extent is what used to squash everything into the middle: one
 * far-flung file decided the scale for every other file.
 */
const EXTENT_PERCENTILE = 0.98;

interface LayoutNode extends SimNode {
  id: string;
  x: number;
  y: number;
  z: number;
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

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

const clamp = (value: number): number => Math.max(-1.2, Math.min(1.2, value));

function extent(values: number[]): { center: number; half: number } {
  if (values.length === 0) return { center: 0, half: 1 };
  const sorted = [...values].sort((a, b) => a - b);
  // Median rather than the mean: one outlier far from the pack must not drag the
  // centre of the cloud with it.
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

export interface LayoutRequest {
  revision: string;
  cacheDir?: string;
}

/**
 * Computes the deterministic 3D cloud: the same revision always produces the same
 * coordinates — spatial memory is the point. There is one shape only (no relief, no
 * metric-driven height): all three axes come from the force simulation, so the result
 * is the free 3D layout the webview shows.
 */
export async function getLayout(
  db: SnapshotDb,
  request: LayoutRequest,
): Promise<LayoutResponse> {
  const { revision } = request;
  const cacheDir = request.cacheDir ?? path.resolve(process.cwd(), '.auravr', 'layout');
  const cacheFile = path.join(
    cacheDir,
    `v${LAYOUT_VERSION}-cloud-${createHash('sha1').update(revision).digest('hex').slice(0, 12)}.json`,
  );

  try {
    const cached = JSON.parse(await readFile(cacheFile, 'utf8')) as LayoutResponse;
    if (cached.revision === revision && cached.positions) {
      return { ...cached, cached: true, ms: 0 };
    }
  } catch {
    // no cache yet
  }

  const input = db.layoutInput();
  const started = performance.now();
  const seed = seedOf(revision, 'cloud');

  const nodes: LayoutNode[] = input.nodes.map((node) => ({
    id: node.id,
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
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

  // The dimensions must be passed to the constructor, not set afterwards: d3-force-3d
  // only initialises the velocities of the axes it knows about at construction, so
  // `forceSimulation(nodes).numDimensions(3)` leaves `vz` undefined and the very first
  // tick turns every `z` into NaN.
  const simulation = forceSimulation(nodes, 3);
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

  // Isotropic normalisation: one scale for the three axes (the largest extent), so the
  // cloud keeps the proportions the simulation gave it. y is NOT clamped to 0 here —
  // the lower half of the cloud is as real as the upper half.
  const extentX = extent(nodes.map((entry) => entry.x));
  const extentY = extent(nodes.map((entry) => entry.y));
  const extentZ = extent(nodes.map((entry) => entry.z));
  const half = Math.max(extentX.half, extentY.half, extentZ.half);

  const positions: Record<string, [number, number, number]> = {};
  nodes.forEach((entry) => {
    positions[entry.id] = [
      round4(clamp((entry.x - extentX.center) / half)),
      round4(clamp((entry.y - extentY.center) / half)),
      round4(clamp((entry.z - extentZ.center) / half)),
    ];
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
    mode: 'cloud',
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
