/**
 * Decides which node names can be shown without overlapping.
 *
 * The rule is "as many as fit", never a fixed count: on a small repository every node gets a
 * name, on a dense one the budget saturates and the rest appear on hover. Placement is
 * deterministic, so the same revision always shows the same names in the same order —
 * spatial memory survives a reload.
 *
 * A label is a billboard: its footprint is a wide, short rectangle that always faces the
 * viewer. Testing it in world space (XZ, or even a 3D box) both over- and under-estimates,
 * because the width of the quad spans a screen direction, not a world axis. So the test is
 * done in a screen-aligned plane, from the resting viewpoint.
 *
 * The elevation is the seated one, around 12°: the shallower the gaze, the less depth (Z)
 * separates two labels vertically, so this is the conservative case. A standing user looking
 * down separates labels more, never less.
 */

export interface LabelCandidate {
  index: number;
  text: string;
  /** Rig-local label anchor, in metres. */
  x: number;
  y: number;
  z: number;
  /** Estimated label width, in metres. */
  width: number;
  /** Higher is more important. */
  score: number;
}

export interface FitOptions {
  /** Placed first, in this exact order. Still subject to the collision test. */
  pinned?: number[];
  /** Placed first and accepted unconditionally: the node the ray is on must always be named. */
  force?: number[];
  /** Rects already occupied by another layer, which this one must avoid. */
  reserved?: Rect[];
  /** Hard cap: the frame governor and the atlas capacity. */
  max: number;
  /** Label height, in metres. */
  height: number;
  /** Free space kept between two labels, in metres. */
  gap?: number;
  /** Resting viewpoint, in radians. */
  elevation?: number;
  yaw?: number;
}

export interface Rect {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

export interface FitResult {
  accepted: number[];
  rects: Rect[];
}

const intersects = (a: Rect, b: Rect, gap: number): boolean =>
  a.u0 < b.u1 + gap && a.u1 > b.u0 - gap && a.v0 < b.v1 + gap && a.v1 > b.v0 - gap;

export function fitLabels(candidates: readonly LabelCandidate[], options: FitOptions): number[] {
  return fitLabelsDetailed(candidates, options).accepted;
}

export function fitLabelsDetailed(
  candidates: readonly LabelCandidate[],
  options: FitOptions,
): FitResult {
  const { max, height, pinned = [], force = [] } = options;
  const gap = options.gap ?? 0.006;
  const elevation = options.elevation ?? (12 * Math.PI) / 180;
  const yaw = options.yaw ?? 0;
  if (max <= 0) return { accepted: [], rects: [] };

  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const sinE = Math.sin(elevation);
  const cosE = Math.cos(elevation);

  const project = (candidate: LabelCandidate): Rect => {
    // Screen-aligned axes: u is horizontal on the table, v mixes depth and height.
    const u = candidate.x * cos - candidate.z * sin;
    const v = (candidate.x * sin + candidate.z * cos) * sinE - candidate.y * cosE;
    return {
      u0: u - candidate.width / 2,
      u1: u + candidate.width / 2,
      v0: v - height / 2,
      v1: v + height / 2,
    };
  };

  const byIndex = new Map(candidates.map((candidate) => [candidate.index, candidate]));
  const order: LabelCandidate[] = [];
  const seen = new Set<number>();

  const placed: Rect[] = [...(options.reserved ?? [])];
  const accepted: number[] = [];

  for (const index of force) {
    const candidate = byIndex.get(index);
    if (!candidate || seen.has(index)) continue;
    seen.add(index);
    const rect = project(candidate);
    placed.push(rect);
    accepted.push(index);
  }

  for (const index of pinned) {
    const candidate = byIndex.get(index);
    if (candidate && !seen.has(index)) {
      seen.add(index);
      order.push(candidate);
    }
  }

  const rest = candidates
    .filter((candidate) => !seen.has(candidate.index))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  order.push(...rest);

  const own: Rect[] = [];

  for (const candidate of order) {
    if (accepted.length >= max) break;
    const rect = project(candidate);
    if (placed.some((other) => intersects(rect, other, gap))) continue;
    placed.push(rect);
    own.push(rect);
    accepted.push(candidate.index);
  }

  return { accepted, rects: own };
}
