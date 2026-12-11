/**
 * Minimal ambient types for d3-force-3d (ships no .d.ts).
 * Only the surface AuraVR uses is declared.
 */
declare module 'd3-force-3d' {
  export interface SimNode {
    id: string;
    x?: number;
    y?: number;
    z?: number;
    vx?: number;
    vy?: number;
    vz?: number;
    index?: number;
    [extra: string]: unknown;
  }

  export interface Simulation<N extends SimNode> {
    numDimensions(dimensions: 1 | 2 | 3): this;
    randomSource(random: () => number): this;
    force(name: string, force: unknown): this;
    alpha(value: number): this;
    alphaDecay(value: number): this;
    stop(): this;
    tick(iterations?: number): this;
    nodes(): N[];
  }

  export function forceSimulation<N extends SimNode>(
    nodes?: N[],
    numDimensions?: 1 | 2 | 3,
  ): Simulation<N>;

  export interface LinkForce<L> {
    id(accessor: (node: SimNode) => string): LinkForce<L>;
    distance(value: number | ((link: L) => number)): LinkForce<L>;
    strength(value: number | ((link: L) => number)): LinkForce<L>;
  }

  export interface ManyBodyForce {
    strength(value: number | ((node: SimNode) => number)): ManyBodyForce;
    distanceMax(value: number): ManyBodyForce;
    theta(value: number): ManyBodyForce;
  }

  export interface CollideForce {
    iterations(value: number): CollideForce;
    radius(value: number | ((node: SimNode) => number)): CollideForce;
  }

  export function forceLink<L extends { source: string | SimNode; target: string | SimNode }>(
    links?: L[],
  ): LinkForce<L>;

  export function forceManyBody(): ManyBodyForce;

  export function forceCenter(x?: number, y?: number, z?: number): unknown;

  export function forceCollide(
    radius?: number | ((node: SimNode) => number),
  ): CollideForce;
}
