import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  FavoriteItem,
  RouteDetail,
  RouteStop,
  RouteSummary,
  SubRouteInfo,
} from '../shared/types.js';

export interface ScheduleRecord {
  routeUid: string;
  subRouteUid: string;
  direction: number;
  serviceDays: number;
  kind: 'timetable' | 'frequency';
  stopUid: string | null;
  stopSequence: number | null;
  timeHhmm: string | null;
  startTime: string | null;
  endTime: string | null;
  minHeadway: number | null;
  maxHeadway: number | null;
}

export interface BusDatabase {
  db: DatabaseSync;
  close(): void;
  getStats(): {
    routeCount: number;
    subRouteCount: number;
    stopCount: number;
    scheduleCount: number;
    lastSyncedAt: string | null;
  };
  searchRoutes(query: string, limit?: number): RouteSummary[];
  getRouteDetail(routeUid: string): RouteDetail | null;
  getSubRouteStops(subRouteKey: string): RouteStop[];
  getSubRouteInfo(subRouteKey: string): SubRouteInfo | null;
  getSchedulesForSubRoute(subRouteUid: string, direction: number): ScheduleRecord[];
  replaceStaticData(data: {
    routes: Array<{
      routeUid: string;
      routeId: string;
      routeNameZh: string;
      routeNameEn: string;
      departureStopZh: string;
      destinationStopZh: string;
    }>;
    subRoutes: SubRouteInfo[];
    stops: RouteStop[];
    schedules: ScheduleRecord[];
    syncedAt: string;
  }): void;
  listFavorites(): FavoriteItem[];
  addFavorite(fav: Omit<FavoriteItem, 'id' | 'createdAt'>): FavoriteItem;
  removeFavorite(id: number): boolean;
  removeFavoriteByKey(subRouteKey: string, stopUid: string, stopSequence: number): boolean;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
}

export function createBusDatabase(dbPath: string): BusDatabase {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS routes (
      route_uid TEXT PRIMARY KEY,
      route_id TEXT NOT NULL,
      route_name_zh TEXT NOT NULL,
      route_name_en TEXT NOT NULL DEFAULT '',
      departure_stop_zh TEXT NOT NULL DEFAULT '',
      destination_stop_zh TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_routes_name ON routes(route_name_zh);

    CREATE TABLE IF NOT EXISTS sub_routes (
      sub_route_key TEXT PRIMARY KEY,
      route_uid TEXT NOT NULL,
      sub_route_uid TEXT NOT NULL,
      sub_route_id TEXT NOT NULL DEFAULT '',
      sub_route_name_zh TEXT NOT NULL,
      direction INTEGER NOT NULL,
      headsign TEXT NOT NULL DEFAULT '',
      departure_stop_zh TEXT NOT NULL DEFAULT '',
      destination_stop_zh TEXT NOT NULL DEFAULT '',
      first_bus_time TEXT,
      last_bus_time TEXT,
      holiday_first_bus_time TEXT,
      holiday_last_bus_time TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_sub_routes_route ON sub_routes(route_uid);

    CREATE TABLE IF NOT EXISTS route_stops (
      sub_route_key TEXT NOT NULL,
      route_uid TEXT NOT NULL,
      sub_route_uid TEXT NOT NULL,
      direction INTEGER NOT NULL,
      stop_sequence INTEGER NOT NULL,
      stop_uid TEXT NOT NULL,
      stop_id TEXT NOT NULL DEFAULT '',
      stop_name_zh TEXT NOT NULL,
      stop_name_en TEXT NOT NULL DEFAULT '',
      lat REAL,
      lon REAL,
      PRIMARY KEY (sub_route_key, stop_sequence)
    );

    CREATE INDEX IF NOT EXISTS idx_route_stops_route ON route_stops(route_uid);

    CREATE TABLE IF NOT EXISTS schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      route_uid TEXT NOT NULL,
      sub_route_uid TEXT NOT NULL,
      direction INTEGER NOT NULL,
      service_days INTEGER NOT NULL,
      kind TEXT NOT NULL,
      stop_uid TEXT,
      stop_sequence INTEGER,
      time_hhmm TEXT,
      start_time TEXT,
      end_time TEXT,
      min_headway INTEGER,
      max_headway INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_schedules_lookup
      ON schedules(sub_route_uid, direction, kind);

    CREATE TABLE IF NOT EXISTS favorites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      route_uid TEXT NOT NULL,
      route_name_zh TEXT NOT NULL,
      sub_route_key TEXT NOT NULL,
      sub_route_uid TEXT NOT NULL,
      sub_route_name_zh TEXT NOT NULL,
      direction INTEGER NOT NULL,
      headsign TEXT NOT NULL,
      stop_uid TEXT NOT NULL,
      stop_sequence INTEGER NOT NULL,
      stop_name_zh TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(sub_route_key, stop_uid, stop_sequence)
    );

    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  function getMeta(key: string): string | null {
    const row = db
      .prepare('SELECT value FROM sync_meta WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  function setMeta(key: string, value: string): void {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO sync_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(key, value, now);
  }

  function getStats() {
    const routeCount = (db.prepare('SELECT COUNT(*) AS c FROM routes').get() as { c: number }).c;
    const subRouteCount = (db.prepare('SELECT COUNT(*) AS c FROM sub_routes').get() as { c: number }).c;
    const stopCount = (db.prepare('SELECT COUNT(*) AS c FROM route_stops').get() as { c: number }).c;
    const scheduleCount = (db.prepare('SELECT COUNT(*) AS c FROM schedules').get() as { c: number }).c;
    const lastSyncedAt = getMeta('last_synced_at');
    return { routeCount, subRouteCount, stopCount, scheduleCount, lastSyncedAt };
  }

  function searchRoutes(query: string, limit = 80): RouteSummary[] {
    const q = query.trim();
    const sql = q
      ? `SELECT r.route_uid, r.route_id, r.route_name_zh, r.route_name_en,
                r.departure_stop_zh, r.destination_stop_zh,
                (SELECT COUNT(*) FROM sub_routes s WHERE s.route_uid = r.route_uid) AS sub_route_count
         FROM routes r
         WHERE r.route_name_zh LIKE ?
            OR r.route_name_en LIKE ?
            OR r.departure_stop_zh LIKE ?
            OR r.destination_stop_zh LIKE ?
         ORDER BY
           CASE
             WHEN r.route_name_zh = ? THEN 0
             WHEN r.route_name_zh LIKE ? THEN 1
             ELSE 2
           END,
           LENGTH(r.route_name_zh),
           r.route_name_zh
         LIMIT ?`
      : `SELECT r.route_uid, r.route_id, r.route_name_zh, r.route_name_en,
                r.departure_stop_zh, r.destination_stop_zh,
                (SELECT COUNT(*) FROM sub_routes s WHERE s.route_uid = r.route_uid) AS sub_route_count
         FROM routes r
         ORDER BY LENGTH(r.route_name_zh), r.route_name_zh
         LIMIT ?`;

    const rows = (
      q
        ? db.prepare(sql).all(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`, q, `${q}%`, limit)
        : db.prepare(sql).all(limit)
    ) as Array<{
      route_uid: string;
      route_id: string;
      route_name_zh: string;
      route_name_en: string;
      departure_stop_zh: string;
      destination_stop_zh: string;
      sub_route_count: number;
    }>;

    return rows.map((row) => ({
      routeUid: row.route_uid,
      routeId: row.route_id,
      routeNameZh: row.route_name_zh,
      routeNameEn: row.route_name_en,
      departureStopZh: row.departure_stop_zh,
      destinationStopZh: row.destination_stop_zh,
      subRouteCount: row.sub_route_count,
    }));
  }

  function mapSubRouteRow(row: {
    sub_route_key: string;
    route_uid: string;
    sub_route_uid: string;
    sub_route_id: string;
    sub_route_name_zh: string;
    direction: number;
    headsign: string;
    departure_stop_zh: string;
    destination_stop_zh: string;
    first_bus_time: string | null;
    last_bus_time: string | null;
    holiday_first_bus_time: string | null;
    holiday_last_bus_time: string | null;
  }): SubRouteInfo {
    return {
      subRouteKey: row.sub_route_key,
      routeUid: row.route_uid,
      subRouteUid: row.sub_route_uid,
      subRouteId: row.sub_route_id,
      subRouteNameZh: row.sub_route_name_zh,
      direction: row.direction,
      headsign: row.headsign,
      departureStopZh: row.departure_stop_zh,
      destinationStopZh: row.destination_stop_zh,
      firstBusTime: row.first_bus_time,
      lastBusTime: row.last_bus_time,
      holidayFirstBusTime: row.holiday_first_bus_time,
      holidayLastBusTime: row.holiday_last_bus_time,
    };
  }

  function mapStopRow(row: {
    sub_route_key: string;
    route_uid: string;
    sub_route_uid: string;
    direction: number;
    stop_sequence: number;
    stop_uid: string;
    stop_id: string;
    stop_name_zh: string;
    stop_name_en: string;
    lat: number | null;
    lon: number | null;
  }): RouteStop {
    return {
      subRouteKey: row.sub_route_key,
      routeUid: row.route_uid,
      subRouteUid: row.sub_route_uid,
      direction: row.direction,
      stopSequence: row.stop_sequence,
      stopUid: row.stop_uid,
      stopId: row.stop_id,
      stopNameZh: row.stop_name_zh,
      stopNameEn: row.stop_name_en,
      lat: row.lat,
      lon: row.lon,
    };
  }

  function getRouteDetail(routeUid: string): RouteDetail | null {
    const routeRow = db
      .prepare(
        `SELECT route_uid, route_id, route_name_zh, route_name_en,
                departure_stop_zh, destination_stop_zh
         FROM routes WHERE route_uid = ?`
      )
      .get(routeUid) as
      | {
          route_uid: string;
          route_id: string;
          route_name_zh: string;
          route_name_en: string;
          departure_stop_zh: string;
          destination_stop_zh: string;
        }
      | undefined;

    if (!routeRow) return null;

    const subRouteRows = db
      .prepare(
        `SELECT * FROM sub_routes
         WHERE route_uid = ?
         ORDER BY direction ASC, sub_route_name_zh ASC, sub_route_uid ASC`
      )
      .all(routeUid) as Parameters<typeof mapSubRouteRow>[0][];

    const subRoutes = subRouteRows.map(mapSubRouteRow);

    const stopRows = db
      .prepare(
        `SELECT * FROM route_stops
         WHERE route_uid = ?
         ORDER BY sub_route_key ASC, stop_sequence ASC`
      )
      .all(routeUid) as Parameters<typeof mapStopRow>[0][];

    const stopsBySubRoute: Record<string, RouteStop[]> = {};
    for (const sr of subRoutes) {
      stopsBySubRoute[sr.subRouteKey] = [];
    }
    for (const row of stopRows) {
      const stop = mapStopRow(row);
      if (!stopsBySubRoute[stop.subRouteKey]) {
        stopsBySubRoute[stop.subRouteKey] = [];
      }
      stopsBySubRoute[stop.subRouteKey].push(stop);
    }

    return {
      route: {
        routeUid: routeRow.route_uid,
        routeId: routeRow.route_id,
        routeNameZh: routeRow.route_name_zh,
        routeNameEn: routeRow.route_name_en,
        departureStopZh: routeRow.departure_stop_zh,
        destinationStopZh: routeRow.destination_stop_zh,
        subRouteCount: subRoutes.length,
      },
      subRoutes,
      stopsBySubRoute,
    };
  }

  function getSubRouteStops(subRouteKey: string): RouteStop[] {
    const rows = db
      .prepare(
        `SELECT * FROM route_stops
         WHERE sub_route_key = ?
         ORDER BY stop_sequence ASC`
      )
      .all(subRouteKey) as Parameters<typeof mapStopRow>[0][];
    return rows.map(mapStopRow);
  }

  function getSubRouteInfo(subRouteKey: string): SubRouteInfo | null {
    const row = db
      .prepare('SELECT * FROM sub_routes WHERE sub_route_key = ?')
      .get(subRouteKey) as Parameters<typeof mapSubRouteRow>[0] | undefined;
    return row ? mapSubRouteRow(row) : null;
  }

  function getSchedulesForSubRoute(subRouteUid: string, direction: number): ScheduleRecord[] {
    const rows = db
      .prepare(
        `SELECT route_uid, sub_route_uid, direction, service_days, kind,
                stop_uid, stop_sequence, time_hhmm, start_time, end_time,
                min_headway, max_headway
         FROM schedules
         WHERE sub_route_uid = ? AND direction = ?`
      )
      .all(subRouteUid, direction) as Array<{
      route_uid: string;
      sub_route_uid: string;
      direction: number;
      service_days: number;
      kind: 'timetable' | 'frequency';
      stop_uid: string | null;
      stop_sequence: number | null;
      time_hhmm: string | null;
      start_time: string | null;
      end_time: string | null;
      min_headway: number | null;
      max_headway: number | null;
    }>;

    return rows.map((r) => ({
      routeUid: r.route_uid,
      subRouteUid: r.sub_route_uid,
      direction: r.direction,
      serviceDays: r.service_days,
      kind: r.kind,
      stopUid: r.stop_uid,
      stopSequence: r.stop_sequence,
      timeHhmm: r.time_hhmm,
      startTime: r.start_time,
      endTime: r.end_time,
      minHeadway: r.min_headway,
      maxHeadway: r.max_headway,
    }));
  }

  function replaceStaticData(data: {
    routes: Array<{
      routeUid: string;
      routeId: string;
      routeNameZh: string;
      routeNameEn: string;
      departureStopZh: string;
      destinationStopZh: string;
    }>;
    subRoutes: SubRouteInfo[];
    stops: RouteStop[];
    schedules: ScheduleRecord[];
    syncedAt: string;
  }): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM route_stops');
      db.exec('DELETE FROM sub_routes');
      db.exec('DELETE FROM routes');
      db.exec('DELETE FROM schedules');

      const insertRoute = db.prepare(
        `INSERT OR REPLACE INTO routes
         (route_uid, route_id, route_name_zh, route_name_en, departure_stop_zh, destination_stop_zh, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const r of data.routes) {
        insertRoute.run(
          r.routeUid,
          r.routeId,
          r.routeNameZh,
          r.routeNameEn,
          r.departureStopZh,
          r.destinationStopZh,
          data.syncedAt
        );
      }

      const insertSubRoute = db.prepare(
        `INSERT OR REPLACE INTO sub_routes
         (sub_route_key, route_uid, sub_route_uid, sub_route_id, sub_route_name_zh, direction,
          headsign, departure_stop_zh, destination_stop_zh,
          first_bus_time, last_bus_time, holiday_first_bus_time, holiday_last_bus_time)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const sr of data.subRoutes) {
        insertSubRoute.run(
          sr.subRouteKey,
          sr.routeUid,
          sr.subRouteUid,
          sr.subRouteId,
          sr.subRouteNameZh,
          sr.direction,
          sr.headsign,
          sr.departureStopZh,
          sr.destinationStopZh,
          sr.firstBusTime,
          sr.lastBusTime,
          sr.holidayFirstBusTime,
          sr.holidayLastBusTime
        );
      }

      const insertStop = db.prepare(
        `INSERT OR REPLACE INTO route_stops
         (sub_route_key, route_uid, sub_route_uid, direction, stop_sequence,
          stop_uid, stop_id, stop_name_zh, stop_name_en, lat, lon)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const st of data.stops) {
        insertStop.run(
          st.subRouteKey,
          st.routeUid,
          st.subRouteUid,
          st.direction,
          st.stopSequence,
          st.stopUid,
          st.stopId,
          st.stopNameZh,
          st.stopNameEn,
          st.lat,
          st.lon
        );
      }

      const insertSchedule = db.prepare(
        `INSERT INTO schedules
         (route_uid, sub_route_uid, direction, service_days, kind,
          stop_uid, stop_sequence, time_hhmm, start_time, end_time, min_headway, max_headway)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const sc of data.schedules) {
        insertSchedule.run(
          sc.routeUid,
          sc.subRouteUid,
          sc.direction,
          sc.serviceDays,
          sc.kind,
          sc.stopUid,
          sc.stopSequence,
          sc.timeHhmm,
          sc.startTime,
          sc.endTime,
          sc.minHeadway,
          sc.maxHeadway
        );
      }

      setMeta('last_synced_at', data.syncedAt);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  function mapFavoriteRow(row: {
    id: number;
    route_uid: string;
    route_name_zh: string;
    sub_route_key: string;
    sub_route_uid: string;
    sub_route_name_zh: string;
    direction: number;
    headsign: string;
    stop_uid: string;
    stop_sequence: number;
    stop_name_zh: string;
    created_at: string;
  }): FavoriteItem {
    return {
      id: row.id,
      routeUid: row.route_uid,
      routeNameZh: row.route_name_zh,
      subRouteKey: row.sub_route_key,
      subRouteUid: row.sub_route_uid,
      subRouteNameZh: row.sub_route_name_zh,
      direction: row.direction,
      headsign: row.headsign,
      stopUid: row.stop_uid,
      stopSequence: row.stop_sequence,
      stopNameZh: row.stop_name_zh,
      createdAt: row.created_at,
    };
  }

  function listFavorites(): FavoriteItem[] {
    const rows = db
      .prepare('SELECT * FROM favorites ORDER BY created_at DESC, id DESC')
      .all() as Parameters<typeof mapFavoriteRow>[0][];
    return rows.map(mapFavoriteRow);
  }

  function addFavorite(fav: Omit<FavoriteItem, 'id' | 'createdAt'>): FavoriteItem {
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO favorites
       (route_uid, route_name_zh, sub_route_key, sub_route_uid, sub_route_name_zh,
        direction, headsign, stop_uid, stop_sequence, stop_name_zh, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sub_route_key, stop_uid, stop_sequence) DO UPDATE SET
         route_name_zh = excluded.route_name_zh,
         sub_route_name_zh = excluded.sub_route_name_zh,
         headsign = excluded.headsign,
         stop_name_zh = excluded.stop_name_zh`
    ).run(
      fav.routeUid,
      fav.routeNameZh,
      fav.subRouteKey,
      fav.subRouteUid,
      fav.subRouteNameZh,
      fav.direction,
      fav.headsign,
      fav.stopUid,
      fav.stopSequence,
      fav.stopNameZh,
      now
    );

    const row = db
      .prepare(
        `SELECT * FROM favorites
         WHERE sub_route_key = ? AND stop_uid = ? AND stop_sequence = ?`
      )
      .get(fav.subRouteKey, fav.stopUid, fav.stopSequence) as Parameters<typeof mapFavoriteRow>[0];

    return mapFavoriteRow(row);
  }

  function removeFavorite(id: number): boolean {
    const result = db.prepare('DELETE FROM favorites WHERE id = ?').run(id);
    return result.changes > 0;
  }

  function removeFavoriteByKey(
    subRouteKey: string,
    stopUid: string,
    stopSequence: number
  ): boolean {
    const result = db
      .prepare(
        'DELETE FROM favorites WHERE sub_route_key = ? AND stop_uid = ? AND stop_sequence = ?'
      )
      .run(subRouteKey, stopUid, stopSequence);
    return result.changes > 0;
  }

  return {
    db,
    close: () => db.close(),
    getStats,
    searchRoutes,
    getRouteDetail,
    getSubRouteStops,
    getSubRouteInfo,
    getSchedulesForSubRoute,
    replaceStaticData,
    listFavorites,
    addFavorite,
    removeFavorite,
    removeFavoriteByKey,
    getMeta,
    setMeta,
  };
}
