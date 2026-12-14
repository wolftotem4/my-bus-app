import type {
  FavoriteItem,
  RouteDetail,
  RouteEtaResponse,
  RouteSummary,
  SyncStatus,
} from '../shared/types';

export class ApiError extends Error {
  public readonly status: number;
  public readonly retryAfterSec?: number;

  constructor(status: number, message: string, retryAfterSec?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.retryAfterSec = retryAfterSec;
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.error || `請求失敗 (HTTP ${res.status})`,
      data.retryAfterSec
    );
  }
  return data as T;
}

export const api = {
  getStatus: () => request<SyncStatus>('/api/status'),

  syncData: () =>
    request<{
      ok: boolean;
      routeCount: number;
      subRouteCount: number;
      stopCount: number;
      scheduleCount: number;
      syncedAt: string;
    }>('/api/sync', { method: 'POST' }),

  searchRoutes: (q: string) =>
    request<{ routes: RouteSummary[] }>(
      `/api/routes?q=${encodeURIComponent(q)}&limit=100`
    ),

  getRouteDetail: (routeUid: string) =>
    request<RouteDetail>(`/api/routes/${encodeURIComponent(routeUid)}`),

  getRouteEta: (routeUid: string, subRouteKey: string, force = false) =>
    request<RouteEtaResponse>(
      `/api/routes/${encodeURIComponent(routeUid)}/eta?subRouteKey=${encodeURIComponent(
        subRouteKey
      )}${force ? '&force=1' : ''}`
    ),

  listFavorites: () => request<{ favorites: FavoriteItem[] }>('/api/favorites'),

  addFavorite: (payload: Omit<FavoriteItem, 'id' | 'createdAt'>) =>
    request<{ favorite: FavoriteItem }>('/api/favorites', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  removeFavorite: (id: number) =>
    request<{ ok: boolean }>(`/api/favorites/${id}`, { method: 'DELETE' }),

  removeFavoriteByKey: (subRouteKey: string, stopUid: string, stopSequence: number) =>
    request<{ ok: boolean }>('/api/favorites', {
      method: 'DELETE',
      body: JSON.stringify({ subRouteKey, stopUid, stopSequence }),
    }),
};
