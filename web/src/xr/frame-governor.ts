/**
 * Frame-time governor, ported from the AuraVisualizer / CodeXR idea: one measured place
 * decides how much decoration is affordable, instead of a threshold written in each module.
 *
 * Window of 180 frames, 90 frames of warm-up, average and p95. Two bad windows in a row
 * step down, five good windows step up. `prefers-reduced-motion` pins it to `static`.
 */
export type QualityLevel = 'static' | 'interactive' | 'full';

const WINDOW = 180;
const BAD_AVG_MS = 15.5; // 72 Hz budget is 13.9 ms; allow a little slack before reacting.
const BAD_P95_MS = 22;
const GOOD_AVG_MS = 13.2;
const GOOD_P95_MS = 17;

const ORDER: QualityLevel[] = ['static', 'interactive', 'full'];

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

export class FrameGovernor {
  private samples: number[] = [];
  private level: QualityLevel = 'full';
  private badWindows = 0;
  private goodWindows = 0;
  private warm = true;
  private readonly reducedMotion = prefersReducedMotion();
  private listeners = new Set<(level: QualityLevel) => void>();

  /** Latest measured average and p95 frame time, in milliseconds. */
  average = 0;
  p95 = 0;

  get current(): QualityLevel {
    return this.reducedMotion ? 'static' : this.level;
  }

  onChange(listener: (level: QualityLevel) => void): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => this.listeners.delete(listener);
  }

  reset(): void {
    this.samples.length = 0;
    this.badWindows = 0;
    this.goodWindows = 0;
    this.warm = true;
    this.average = 0;
    this.p95 = 0;
    this.setLevel('full');
  }

  /** Feed one frame duration in milliseconds. */
  sample(dtMs: number): void {
    if (!(dtMs > 0) || dtMs > 500) return;
    this.samples.push(dtMs);
    if (this.samples.length < WINDOW) return;

    const sorted = [...this.samples].sort((a, b) => a - b);
    this.average = this.samples.reduce((sum, value) => sum + value, 0) / this.samples.length;
    this.p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? this.average;
    this.samples.length = 0;

    if (this.reducedMotion) return;

    // The first full window includes shader compilation and reference-space setup: it can
    // only count as a bad window, never as a good one.
    if (this.warm) {
      this.warm = false;
      if (this.average > BAD_AVG_MS || this.p95 > BAD_P95_MS) this.badWindows = 1;
      return;
    }

    const bad = this.average > BAD_AVG_MS || this.p95 > BAD_P95_MS;
    if (bad) {
      this.badWindows += 1;
      this.goodWindows = 0;
      if (this.badWindows >= 2) {
        this.badWindows = 0;
        this.step(-1);
      }
      return;
    }

    if (this.average < GOOD_AVG_MS && this.p95 < GOOD_P95_MS) {
      this.goodWindows += 1;
      this.badWindows = 0;
      if (this.goodWindows >= 5) {
        this.goodWindows = 0;
        this.step(1);
      }
    }
  }

  private step(direction: number): void {
    const index = ORDER.indexOf(this.level);
    const next = ORDER[Math.max(0, Math.min(ORDER.length - 1, index + direction))];
    this.setLevel(next);
  }

  private setLevel(level: QualityLevel): void {
    if (level === this.level) return;
    this.level = level;
    for (const listener of this.listeners) listener(this.current);
  }
}

/**
 * Upper bound on labels per quality level. It is a cap, not a target: the layout fits as many
 * names as the table can hold without overlap (all of them on a small repository) and the
 * governor can only lower that number.
 */
export const LABEL_BUDGET: Record<QualityLevel, number> = {
  static: 0,
  interactive: 48,
  full: 408,
};

/** Multiplier applied to the idle edge brightness. */
export const EDGE_BUDGET: Record<QualityLevel, number> = {
  static: 0.55,
  interactive: 0.8,
  full: 1,
};
