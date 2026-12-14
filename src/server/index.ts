import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { RouteEtaResponse, SyncStatus } from '../shared/types.js';
import { createBusDatabase } from './db.js';
import { computeSubRouteEta } from './eta.js';
import { RateLimitError } from './rateLimiter.js';
import { SyncService } from './syncService.js';
import { TdxApiError, TdxClient, type TdxEtaRecord } from './tdxClient.js';

const PORT = Number(process.env.PORT || 3001);
const DB_PATH = process.env.DB_PATH || path.resolve(process.cwd(), 'data', 'kaohsiung_bus.db');
const ETA_CACHE_TTL_MS = 25_000;

const db = createBusDatabase(DB_PATH);
const tdxClient = new TdxClient(
  process.env.CLIENT_ID || '',
  process.env.CLIENT_SECRET || ''
);
const syncService = new SyncService(db, tdxClient);

// In-memory cache for route ETA responses (keyed by routeNameZh)
// Sharing cache across all sub-routes/directions of the same route saves TDX quota!
interface EtaCacheEntry {
  fetchedAtMs: number;
  fetchedAtIso: string;
  records: TdxEtaRecord[];
}
const etaCache = new Map<string, EtaCacheEntry>();

const app = express();
app.use(express.json());

// GET /api/status
app.get('/api/status', (_req, res) => {
  const stats = db.getStats();
  const syncState = syncService.getSyncState();
  const status: SyncStatus = {
    hasData: stats.routeCount > 0,
    routeCount: stats.routeCount,
    subRouteCount: stats.subRouteCount,
    stopCount: stats.stopCount,
    scheduleCount: stats.scheduleCount,
    lastSyncedAt: stats.lastSyncedAt,
    syncing: syncState.syncing,
    syncStage: syncState.syncStage,
    rateLimit: tdxClient.rateLimiter.getStatus(),
  };
  res.json(status);
});

// POST /api/sync
app.post('/api/sync', async (_req, res) => {
  try {
    const result = await syncService.syncKaohsiungData();
    etaCache.clear();
    res.json({
      ok: true,
      ...result,
      rateLimit: tdxClient.rateLimiter.getStatus(),
    });
  } catch (err) {
    if (err instanceof RateLimitError) {
      res.status(429).json({
        error: err.message,
        retryAfterSec: err.retryAfterSec,
        rateLimit: tdxClient.rateLimiter.getStatus(),
      });
      return;
    }
    if (err instanceof TdxApiError) {
      res.status(err.statusCode).json({
        error: err.message,
        detail: err.detail,
        rateLimit: tdxClient.rateLimiter.getStatus(),
      });
      return;
    }
    res.status(500).json({
      error: err instanceof Error ? err.message : '更新站台資料失敗',
      rateLimit: tdxClient.rateLimiter.getStatus(),
    });
  }
});

// GET /api/routes?q=...
app.get('/api/routes', (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q : '';
  const limit = req.query.limit ? Math.min(200, Math.max(1, Number(req.query.limit) || 80)) : 80;
  const routes = db.searchRoutes(q, limit);
  res.json({ routes });
});

// GET /api/routes/:routeUid
app.get('/api/routes/:routeUid', (req, res) => {
  const detail = db.getRouteDetail(req.params.routeUid);
  if (!detail) {
    res.status(404).json({ error: '找不到此公車路線，請先更新站台資料' });
    return;
  }
  res.json(detail);
});

// GET /api/routes/:routeUid/eta?subRouteKey=...&force=0|1
app.get('/api/routes/:routeUid/eta', async (req, res) => {
  const detail = db.getRouteDetail(req.params.routeUid);
  if (!detail) {
    res.status(404).json({ error: '找不到此公車路線' });
    return;
  }

  const subRouteKey =
    typeof req.query.subRouteKey === 'string' && req.query.subRouteKey
      ? req.query.subRouteKey
      : detail.subRoutes[0]?.subRouteKey;

  if (!subRouteKey) {
    res.status(404).json({ error: '此路線沒有站點資料' });
    return;
  }

  const subRoute = detail.subRoutes.find((s) => s.subRouteKey === subRouteKey) ?? null;
  const stops = detail.stopsBySubRoute[subRouteKey] ?? [];
  const force = req.query.force === '1' || req.query.force === 'true';

  const cacheKey = detail.route.routeNameZh;
  const now = Date.now();
  const cached = etaCache.get(cacheKey);
  const isCacheValid = cached && now - cached.fetchedAtMs < ETA_CACHE_TTL_MS;

  let records: TdxEtaRecord[] = [];
  let fetchedAtIso = new Date(now).toISOString();
  let fromCache = false;
  let cacheExpiresInSec = Math.ceil(ETA_CACHE_TTL_MS / 1000);

  if (isCacheValid && !force) {
    records = cached.records;
    fetchedAtIso = cached.fetchedAtIso;
    fromCache = true;
    cacheExpiresInSec = Math.max(
      0,
      Math.ceil((ETA_CACHE_TTL_MS - (now - cached.fetchedAtMs)) / 1000)
    );
  } else {
    try {
      records = await tdxClient.fetchRouteEta(detail.route.routeNameZh);
      fetchedAtIso = new Date().toISOString();
      etaCache.set(cacheKey, {
        fetchedAtMs: Date.now(),
        fetchedAtIso,
        records,
      });
      fromCache = false;
      cacheExpiresInSec = Math.ceil(ETA_CACHE_TTL_MS / 1000);
    } catch (err) {
      // If rate limited and we have stale cache, return stale cache with warning header?
      // Better: return clear error with rateLimit info so UI shows exact countdown!
      if (err instanceof RateLimitError) {
        res.status(429).json({
          error: err.message,
          retryAfterSec: err.retryAfterSec,
          rateLimit: tdxClient.rateLimiter.getStatus(),
        });
        return;
      }
      if (err instanceof TdxApiError) {
        res.status(err.statusCode).json({
          error: err.message,
          detail: err.detail,
          rateLimit: tdxClient.rateLimiter.getStatus(),
        });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : '取得即時到站資料失敗',
        rateLimit: tdxClient.rateLimiter.getStatus(),
      });
      return;
    }
  }

  const schedules = subRoute
    ? db.getSchedulesForSubRoute(subRoute.subRouteUid, subRoute.direction)
    : [];

  const stopEtas = computeSubRouteEta({
    stops,
    subRoute,
    tdxRecords: records,
    schedules,
  });

  const payload: RouteEtaResponse = {
    routeUid: detail.route.routeUid,
    routeNameZh: detail.route.routeNameZh,
    subRouteKey,
    fetchedAt: fetchedAtIso,
    fromCache,
    cacheExpiresInSec,
    rateLimit: tdxClient.rateLimiter.getStatus(),
    stops: stopEtas,
  };

  res.json(payload);
});

// GET /api/favorites
app.get('/api/favorites', (_req, res) => {
  res.json({ favorites: db.listFavorites() });
});

// POST /api/favorites
app.post('/api/favorites', (req, res) => {
  const {
    routeUid,
    routeNameZh,
    subRouteKey,
    subRouteUid,
    subRouteNameZh,
    direction,
    headsign,
    stopUid,
    stopSequence,
    stopNameZh,
  } = req.body ?? {};

  if (!routeUid || !subRouteKey || !stopUid || stopSequence === undefined || !stopNameZh) {
    res.status(400).json({ error: '收藏資料不完整' });
    return;
  }

  const created = db.addFavorite({
    routeUid: String(routeUid),
    routeNameZh: String(routeNameZh || routeUid),
    subRouteKey: String(subRouteKey),
    subRouteUid: String(subRouteUid || routeUid),
    subRouteNameZh: String(subRouteNameZh || routeNameZh || routeUid),
    direction: Number(direction ?? 0),
    headsign: String(headsign || ''),
    stopUid: String(stopUid),
    stopSequence: Number(stopSequence),
    stopNameZh: String(stopNameZh),
  });

  res.status(201).json({ favorite: created });
});

// DELETE /api/favorites/:id
app.delete('/api/favorites/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    res.status(400).json({ error: '無效的收藏編號' });
    return;
  }
  const removed = db.removeFavorite(id);
  res.json({ ok: removed });
});

// DELETE /api/favorites (by composite key)
app.delete('/api/favorites', (req, res) => {
  const { subRouteKey, stopUid, stopSequence } = req.body ?? {};
  if (!subRouteKey || !stopUid || stopSequence === undefined) {
    res.status(400).json({ error: '缺少必要參數' });
    return;
  }
  const removed = db.removeFavoriteByKey(
    String(subRouteKey),
    String(stopUid),
    Number(stopSequence)
  );
  res.json({ ok: removed });
});

// Serve built frontend in production
const clientDistDir = path.resolve(process.cwd(), 'dist', 'client');
if (fs.existsSync(clientDistDir)) {
  app.use(express.static(clientDistDir));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(clientDistDir, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`Kaohsiung Bus API listening on http://localhost:${PORT}`);
});
