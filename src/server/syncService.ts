import type { RouteStop, SubRouteInfo } from '../shared/types.js';
import type { BusDatabase, ScheduleRecord } from './db.js';
import { RateLimitError } from './rateLimiter.js';
import type { TdxClient, TdxRoute, TdxSchedule, TdxServiceDay, TdxStopOfRoute } from './tdxClient.js';

function normalizeHhmm(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim();
  if (/^\d{4}$/.test(cleaned)) {
    return `${cleaned.slice(0, 2)}:${cleaned.slice(2, 4)}`;
  }
  const m = cleaned.match(/^(\d{1,2}):(\d{2})/);
  if (m) {
    return `${m[1].padStart(2, '0')}:${m[2]}`;
  }
  return null;
}

function encodeServiceDays(sd?: TdxServiceDay): number {
  if (!sd) return 0b11111111; // default every day
  let mask = 0;
  if (sd.Sunday) mask |= 1 << 0;
  if (sd.Monday) mask |= 1 << 1;
  if (sd.Tuesday) mask |= 1 << 2;
  if (sd.Wednesday) mask |= 1 << 3;
  if (sd.Thursday) mask |= 1 << 4;
  if (sd.Friday) mask |= 1 << 5;
  if (sd.Saturday) mask |= 1 << 6;
  if (sd.NationalHolidays) mask |= 1 << 7;
  return mask === 0 ? 0b11111111 : mask;
}

function formatHeadsign(rawHeadsign: string | undefined, terminalStop: string, direction: number): string {
  const trimmed = rawHeadsign?.trim() || '';
  // Kaohsiung TDX often puts "起點－終點" (identical for both directions) in Headsign.
  // Prefer explicit "往 <終點站>" when terminalStop is known.
  if (terminalStop) {
    return `往 ${terminalStop}`;
  }
  if (trimmed && !trimmed.includes('－') && !trimmed.includes('-')) {
    return trimmed.startsWith('往') ? trimmed : `往 ${trimmed}`;
  }
  return direction === 0 ? '去程' : direction === 1 ? '返程' : '循環線';
}

export function buildStaticDataset(
  tdxRoutes: TdxRoute[],
  tdxStops: TdxStopOfRoute[],
  tdxSchedules: TdxSchedule[]
) {
  const routesMap = new Map<
    string,
    {
      routeUid: string;
      routeId: string;
      routeNameZh: string;
      routeNameEn: string;
      departureStopZh: string;
      destinationStopZh: string;
    }
  >();

  const subRoutesMap = new Map<string, SubRouteInfo>();

  for (const r of tdxRoutes) {
    const routeNameZh = r.RouteName?.Zh_tw?.trim() || r.RouteID || r.RouteUID;
    const routeNameEn = r.RouteName?.En?.trim() || '';
    const dep = r.DepartureStopNameZh?.trim() || '';
    const dest = r.DestinationStopNameZh?.trim() || '';

    routesMap.set(r.RouteUID, {
      routeUid: r.RouteUID,
      routeId: r.RouteID || r.RouteUID,
      routeNameZh,
      routeNameEn,
      departureStopZh: dep,
      destinationStopZh: dest,
    });

    for (const sr of r.SubRoutes ?? []) {
      const direction = sr.Direction ?? 0;
      const subRouteUid = sr.SubRouteUID || r.RouteUID;
      const subRouteKey = `${subRouteUid}_${direction}`;
      const subRouteNameZh = sr.SubRouteName?.Zh_tw?.trim() || routeNameZh;
      const fallbackDest = direction === 1 ? dep : dest;
      const fallbackDep = direction === 1 ? dest : dep;
      const headsign = formatHeadsign(sr.Headsign, fallbackDest, direction);

      subRoutesMap.set(subRouteKey, {
        subRouteKey,
        routeUid: r.RouteUID,
        subRouteUid,
        subRouteId: sr.SubRouteID || subRouteUid,
        subRouteNameZh,
        direction,
        headsign,
        departureStopZh: fallbackDep,
        destinationStopZh: fallbackDest,
        firstBusTime: normalizeHhmm(sr.FirstBusTime),
        lastBusTime: normalizeHhmm(sr.LastBusTime),
        holidayFirstBusTime: normalizeHhmm(sr.HolidayFirstBusTime),
        holidayLastBusTime: normalizeHhmm(sr.HolidayLastBusTime),
      });
    }
  }

  const stopsList: RouteStop[] = [];
  const seenStops = new Set<string>();

  for (const sor of tdxStops) {
    const direction = sor.Direction ?? 0;
    const subRouteUid = sor.SubRouteUID || sor.RouteUID;
    const subRouteKey = `${subRouteUid}_${direction}`;
    const sortedStops = [...(sor.Stops ?? [])].sort((a, b) => a.StopSequence - b.StopSequence);

    const firstStopName = sortedStops[0]?.StopName?.Zh_tw?.trim() || '';
    const lastStopName = sortedStops[sortedStops.length - 1]?.StopName?.Zh_tw?.trim() || '';

    // Ensure route exists even if missing in Route endpoint
    if (!routesMap.has(sor.RouteUID)) {
      routesMap.set(sor.RouteUID, {
        routeUid: sor.RouteUID,
        routeId: sor.RouteID || sor.RouteUID,
        routeNameZh: sor.RouteName?.Zh_tw?.trim() || sor.RouteUID,
        routeNameEn: sor.RouteName?.En?.trim() || '',
        departureStopZh: firstStopName,
        destinationStopZh: lastStopName,
      });
    }

    // Ensure sub-route exists and enrich headsign with actual terminal stop name
    const existingSub = subRoutesMap.get(subRouteKey);
    if (!existingSub) {
      subRoutesMap.set(subRouteKey, {
        subRouteKey,
        routeUid: sor.RouteUID,
        subRouteUid,
        subRouteId: sor.SubRouteID || subRouteUid,
        subRouteNameZh: sor.SubRouteName?.Zh_tw?.trim() || sor.RouteName?.Zh_tw?.trim() || sor.RouteUID,
        direction,
        headsign: lastStopName ? `往 ${lastStopName}` : direction === 0 ? '去程' : '返程',
        departureStopZh: firstStopName,
        destinationStopZh: lastStopName,
        firstBusTime: null,
        lastBusTime: null,
        holidayFirstBusTime: null,
        holidayLastBusTime: null,
      });
    } else {
      if (firstStopName) {
        existingSub.departureStopZh = firstStopName;
      }
      if (lastStopName) {
        existingSub.destinationStopZh = lastStopName;
        existingSub.headsign = `往 ${lastStopName}`;
      }
    }

    for (const st of sortedStops) {
      const dedupKey = `${subRouteKey}__${st.StopSequence}`;
      if (seenStops.has(dedupKey)) continue;
      seenStops.add(dedupKey);

      stopsList.push({
        subRouteKey,
        routeUid: sor.RouteUID,
        subRouteUid,
        direction,
        stopSequence: st.StopSequence,
        stopUid: st.StopUID,
        stopId: st.StopID || st.StopUID,
        stopNameZh: st.StopName?.Zh_tw?.trim() || st.StopUID,
        stopNameEn: st.StopName?.En?.trim() || '',
        lat: st.StopPosition?.PositionLat ?? null,
        lon: st.StopPosition?.PositionLon ?? null,
      });
    }
  }

  // Filter out sub-routes that have zero stops if the route already has sub-routes with stops
  const subRouteStopCounts = new Map<string, number>();
  for (const s of stopsList) {
    subRouteStopCounts.set(s.subRouteKey, (subRouteStopCounts.get(s.subRouteKey) ?? 0) + 1);
  }
  const finalSubRoutes = Array.from(subRoutesMap.values()).filter(
    (sr) => (subRouteStopCounts.get(sr.subRouteKey) ?? 0) > 0
  );

  const schedulesList: ScheduleRecord[] = [];
  for (const sc of tdxSchedules) {
    const subRouteUid = sc.SubRouteUID || sc.RouteUID;
    const direction = sc.Direction ?? 0;

    for (const tt of sc.Timetables ?? []) {
      const serviceDays = encodeServiceDays(tt.ServiceDay);
      for (const st of tt.StopTimes ?? []) {
        const timeHhmm = normalizeHhmm(st.ArrivalTime || st.DepartureTime);
        if (!timeHhmm) continue;
        schedulesList.push({
          routeUid: sc.RouteUID,
          subRouteUid,
          direction,
          serviceDays,
          kind: 'timetable',
          stopUid: st.StopUID || null,
          stopSequence: st.StopSequence ?? null,
          timeHhmm,
          startTime: null,
          endTime: null,
          minHeadway: null,
          maxHeadway: null,
        });
      }
    }

    for (const fq of sc.Frequencys ?? []) {
      const startTime = normalizeHhmm(fq.StartTime);
      const endTime = normalizeHhmm(fq.EndTime);
      if (!startTime || !endTime) continue;
      schedulesList.push({
        routeUid: sc.RouteUID,
        subRouteUid,
        direction,
        serviceDays: encodeServiceDays(fq.ServiceDay),
        kind: 'frequency',
        stopUid: null,
        stopSequence: null,
        timeHhmm: null,
        startTime,
        endTime,
        minHeadway: fq.MinHeadwayMins ?? null,
        maxHeadway: fq.MaxHeadwayMins ?? null,
      });
    }
  }

  return {
    routes: Array.from(routesMap.values()),
    subRoutes: finalSubRoutes,
    stops: stopsList,
    schedules: schedulesList,
  };
}

export class SyncService {
  private readonly db: BusDatabase;
  private readonly tdx: TdxClient;
  private syncing = false;
  private syncStage: string | null = null;

  constructor(db: BusDatabase, tdx: TdxClient) {
    this.db = db;
    this.tdx = tdx;
  }

  public getSyncState() {
    return {
      syncing: this.syncing,
      syncStage: this.syncStage,
    };
  }

  public async syncKaohsiungData(): Promise<{
    routeCount: number;
    subRouteCount: number;
    stopCount: number;
    scheduleCount: number;
    syncedAt: string;
  }> {
    if (this.syncing) {
      throw new Error('資料更新正在進行中，請稍候');
    }

    // Need 2 API calls (Route + StopOfRoute) — saves quota since Kaohsiung ETA provides NextBusTime
    if (!this.tdx.rateLimiter.canConsume(2)) {
      const status = this.tdx.rateLimiter.getStatus();
      throw new RateLimitError(Math.max(status.nextSlotInSec, 15));
    }

    this.syncing = true;
    try {
      this.syncStage = '下載公車路線資料 (1/2)...';
      const routes = await this.tdx.fetchAllRoutes();

      this.syncStage = '下載各路線站點順序 (2/2)...';
      const stops = await this.tdx.fetchAllStopsOfRoute();

      const schedules: TdxSchedule[] = [];

      this.syncStage = '寫入 SQLite 資料庫...';
      const dataset = buildStaticDataset(routes, stops, schedules);
      const syncedAt = new Date().toISOString();

      this.db.replaceStaticData({
        ...dataset,
        syncedAt,
      });

      return {
        routeCount: dataset.routes.length,
        subRouteCount: dataset.subRoutes.length,
        stopCount: dataset.stops.length,
        scheduleCount: dataset.schedules.length,
        syncedAt,
      };
    } finally {
      this.syncing = false;
      this.syncStage = null;
    }
  }
}
