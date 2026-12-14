export interface RouteSummary {
  routeUid: string;
  routeId: string;
  routeNameZh: string;
  routeNameEn: string;
  departureStopZh: string;
  destinationStopZh: string;
  subRouteCount: number;
}

export interface SubRouteInfo {
  subRouteKey: string; // `${subRouteUid}_${direction}`
  routeUid: string;
  subRouteUid: string;
  subRouteId: string;
  subRouteNameZh: string;
  direction: number; // 0: 去程, 1: 返程, 2: 迴圈, 255: 未知
  headsign: string;
  departureStopZh: string;
  destinationStopZh: string;
  firstBusTime: string | null;
  lastBusTime: string | null;
  holidayFirstBusTime: string | null;
  holidayLastBusTime: string | null;
}

export interface RouteStop {
  subRouteKey: string;
  routeUid: string;
  subRouteUid: string;
  direction: number;
  stopSequence: number;
  stopUid: string;
  stopId: string;
  stopNameZh: string;
  stopNameEn: string;
  lat: number | null;
  lon: number | null;
}

export interface RouteDetail {
  route: RouteSummary;
  subRoutes: SubRouteInfo[];
  stopsBySubRoute: Record<string, RouteStop[]>;
}

export type EtaDisplayKind =
  | 'arriving'      // 進站中 (< 1 stop)
  | 'approaching'   // 將到站 (<= 2 stops && <= 3 min)
  | 'minutes'       // e.g. 5 分
  | 'scheduled'     // HH:mm
  | 'last_passed'   // 末班已過
  | 'not_operating' // 今日未營運
  | 'no_stop'       // 交管不停靠
  | 'unknown';      // 尚未發車 / 未知

export interface StopEtaItem {
  stopUid: string;
  stopSequence: number;
  stopNameZh: string;
  displayText: string;
  kind: EtaDisplayKind;
  estimateSeconds: number | null;
  stopsAway: number | null;
  plateNumb: string | null;
  nextBusTime: string | null; // HH:mm
  stopStatus: number | null;
}

export interface RouteEtaResponse {
  routeUid: string;
  routeNameZh: string;
  subRouteKey: string;
  fetchedAt: string;
  fromCache: boolean;
  cacheExpiresInSec: number;
  rateLimit: RateLimitStatus;
  stops: StopEtaItem[];
}

export interface FavoriteItem {
  id: number;
  routeUid: string;
  routeNameZh: string;
  subRouteKey: string;
  subRouteUid: string;
  subRouteNameZh: string;
  direction: number;
  headsign: string;
  stopUid: string;
  stopSequence: number;
  stopNameZh: string;
  createdAt: string;
}

export interface RateLimitStatus {
  limitPerMinute: number;
  usedInWindow: number;
  remaining: number;
  nextSlotInSec: number;
}

export interface SyncStatus {
  hasData: boolean;
  routeCount: number;
  subRouteCount: number;
  stopCount: number;
  scheduleCount: number;
  lastSyncedAt: string | null;
  syncing: boolean;
  syncStage: string | null;
  rateLimit: RateLimitStatus;
}
