import { Router } from 'express';
import type { LayoutMetric, LayoutMode } from '../shared/types.ts';
import type { SnapshotDb } from './db.ts';
import { getLayout } from './layout.ts';

const MODES: LayoutMode[] = ['relief', 'constellation'];
const METRICS: LayoutMetric[] = ['complexity', 'cognitive', 'lines'];

/**
 * The snapshot costs 2-3x the file size in RAM, so it is never reloaded while a headset is
 * reading it: a reload mid-session is a frame hitch plus a memory spike. The client pings
 * while immersive and the reservation expires on its own if the page goes away.
 */
const IMMERSIVE_TTL_MS = 45_000;

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

const asNumber = (value: unknown, fallback: number): number => {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
};

export function createApi(db: SnapshotDb): Router {
  const router = Router();
  let immersiveUntil = 0;

  router.use((_req, _res, next) => {
    if (Date.now() >= immersiveUntil) db.refresh();
    next();
  });

  router.get('/session', (req, res) => {
    immersiveUntil =
      asString(req.query.state) === 'immersive' ? Date.now() + IMMERSIVE_TTL_MS : 0;
    res.json({ ok: true, immersive: Date.now() < immersiveUntil });
  });

  /**
   * Client-side geometry report, so a session can be diagnosed without a console in the
   * headset: the client posts, `GET /api/diag` without parameters returns the last report.
   */
  let lastDiag: Record<string, string> | null = null;
  router.get('/diag', (req, res) => {
    const entries = Object.entries(req.query);
    if (entries.length > 0) {
      lastDiag = Object.fromEntries(entries.map(([key, value]) => [key, String(value)]));
      console.log(
        `[diag] ${Object.entries(lastDiag)
          .map(([key, value]) => `${key}=${value}`)
          .join(' ')}`,
      );
      res.json({ ok: true });
      return;
    }
    res.json(lastDiag ?? { ok: false, hint: 'aucun rapport reçu pour le moment' });
  });

  router.get('/revision', (_req, res) => {
    res.json({ revision: db.revision(), stale: db.isStale(), db: db.dbPath });
  });

  router.get('/health', (_req, res) => {
    res.json({ ok: true, db: db.dbPath, revision: db.revision() });
  });

  router.get('/meta', (_req, res) => {
    res.json(db.meta());
  });

  router.get('/graph', (req, res) => {
    const raw = asString(req.query.types);
    const types =
      raw === null
        ? null
        : raw === 'all'
          ? []
          : raw
              .split(',')
              .map((entry) => entry.trim())
              .filter(Boolean);
    const confidence = Math.max(0, Math.min(1, asNumber(req.query.confidence, 0)));
    res.json(db.graph(types, confidence));
  });

  router.get('/layout', async (req, res) => {
    const modeParam = asString(req.query.mode) ?? 'relief';
    const metricParam = asString(req.query.metric) ?? 'complexity';
    const mode = MODES.includes(modeParam as LayoutMode) ? (modeParam as LayoutMode) : 'relief';
    const metric = METRICS.includes(metricParam as LayoutMetric)
      ? (metricParam as LayoutMetric)
      : 'complexity';
    res.json(await getLayout(db, { revision: db.revision(), mode, metric }));
  });

  router.get('/file', (req, res) => {
    const id = asString(req.query.id);
    if (!id) {
      res.status(400).json({ error: 'missing id' });
      return;
    }
    const detail = db.fileDetail(id);
    if (!detail) {
      res.status(404).json({ error: 'unknown node', id });
      return;
    }
    res.json(detail);
  });

  router.get('/search', (req, res) => {
    const query = asString(req.query.q) ?? '';
    const limit = Math.max(1, Math.min(50, asNumber(req.query.limit, 20)));
    res.json(db.search(query, limit));
  });

  router.get('/hotspots', (req, res) => {
    const limit = Math.max(1, Math.min(100, asNumber(req.query.n, 20)));
    res.json(db.hotspots(limit));
  });

  return router;
}
