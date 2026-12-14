import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Bus,
  CheckCircle2,
  ChevronRight,
  Database,
  Download,
  MapPin,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import type {
  FavoriteItem,
  RateLimitStatus,
  RouteSummary,
  SyncStatus,
} from '../shared/types';
import { api, ApiError } from './api';
import { RouteDetailView } from './components/RouteDetailView';

type TabId = 'search' | 'favorites' | 'sync';

interface SelectedRouteState {
  routeUid: string;
  subRouteKey?: string;
  targetStopUid?: string;
  targetStopSequence?: number;
}

const QUICK_CHIPS = [
  { label: '全部', query: '' },
  { label: '紅線', query: '紅' },
  { label: '橘線', query: '橘' },
  { label: '黃線', query: '黃' },
  { label: '綠線', query: '綠' },
  { label: '幹線', query: '幹線' },
  { label: '快線', query: '快線' },
];

function getRouteBadgeClass(name: string): string {
  if (name.startsWith('紅')) return 'red';
  if (name.startsWith('橘')) return 'orange';
  if (name.startsWith('黃')) return 'yellow';
  if (name.startsWith('綠')) return 'green';
  if (name.includes('快') || name.includes('幹線')) return 'express';
  return '';
}

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('search');
  const [selectedRoute, setSelectedRoute] = useState<SelectedRouteState | null>(null);

  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [routes, setRoutes] = useState<RouteSummary[]>([]);
  const [loadingRoutes, setLoadingRoutes] = useState(false);
  const [favorites, setFavorites] = useState<FavoriteItem[]>([]);

  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(
    null
  );

  const loadStatus = useCallback(async () => {
    try {
      const s = await api.getStatus();
      setStatus(s);
    } catch {
      // ignore transient error on initial load
    }
  }, []);

  const loadFavorites = useCallback(async () => {
    try {
      const { favorites: list } = await api.listFavorites();
      setFavorites(list);
    } catch {
      // ignore
    }
  }, []);

  const loadRoutes = useCallback(async (q: string) => {
    setLoadingRoutes(true);
    try {
      const { routes: list } = await api.searchRoutes(q);
      setRoutes(list);
    } catch {
      setRoutes([]);
    } finally {
      setLoadingRoutes(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
    loadFavorites();
  }, [loadStatus, loadFavorites]);

  // Debounced local SQLite search
  useEffect(() => {
    const timer = window.setTimeout(() => {
      loadRoutes(searchQuery);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [searchQuery, loadRoutes]);

  // Refresh quota display every 10s when quota is used
  useEffect(() => {
    if (!status || status.rateLimit.usedInWindow === 0) return;
    const timer = window.setInterval(() => {
      loadStatus();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [status, loadStatus]);

  const handleRateLimitUpdate = useCallback((rateLimit: RateLimitStatus) => {
    setStatus((prev) => (prev ? { ...prev, rateLimit } : prev));
  }, []);

  const handleSync = async () => {
    setSyncing(true);
    setSyncMessage(null);
    try {
      const res = await api.syncData();
      setSyncMessage({
        type: 'success',
        text: `更新完成！已下載 ${res.routeCount} 條路線、${res.subRouteCount} 條方向與 ${res.stopCount.toLocaleString()} 個站點。`,
      });
      await loadStatus();
      await loadRoutes(searchQuery);
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
          ? err.message
          : '更新站台資料失敗';
      setSyncMessage({ type: 'error', text: msg });
      await loadStatus();
    } finally {
      setSyncing(false);
    }
  };

  const handleToggleFavorite = async (
    payload: Omit<FavoriteItem, 'id' | 'createdAt'>,
    isSaved: boolean
  ) => {
    try {
      if (isSaved) {
        await api.removeFavoriteByKey(
          payload.subRouteKey,
          payload.stopUid,
          payload.stopSequence
        );
      } else {
        await api.addFavorite(payload);
      }
      await loadFavorites();
    } catch {
      // ignore
    }
  };

  const handleRemoveFavorite = async (id: number) => {
    try {
      await api.removeFavorite(id);
      await loadFavorites();
    } catch {
      // ignore
    }
  };

  const handleOpenFavorite = (fav: FavoriteItem) => {
    setSelectedRoute({
      routeUid: fav.routeUid,
      subRouteKey: fav.subRouteKey,
      targetStopUid: fav.stopUid,
      targetStopSequence: fav.stopSequence,
    });
  };

  const formatDateTime = (iso: string | null | undefined) => {
    if (!iso) return '尚未更新';
    return new Date(iso).toLocaleString('zh-TW', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  };

  const quota = status?.rateLimit;

  if (selectedRoute) {
    return (
      <div className="app-shell">
        <RouteDetailView
          routeUid={selectedRoute.routeUid}
          initialSubRouteKey={selectedRoute.subRouteKey}
          targetStopUid={selectedRoute.targetStopUid}
          targetStopSequence={selectedRoute.targetStopSequence}
          favorites={favorites}
          onToggleFavorite={handleToggleFavorite}
          onRateLimitUpdate={handleRateLimitUpdate}
          onBack={() => setSelectedRoute(null)}
        />
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="top-header">
        <div className="header-row">
          <h1 className="header-title">
            <Bus size={22} />
            <span>高雄公車即時通</span>
          </h1>
          {quota && (
            <span className={`quota-pill ${quota.remaining <= 1 ? 'low' : ''}`}>
              API {quota.remaining}/{quota.limitPerMinute}
              {quota.remaining === 0 && quota.nextSlotInSec > 0
                ? ` (${quota.nextSlotInSec}s)`
                : ''}
            </span>
          )}
        </div>

        {activeTab === 'search' && (
          <div className="search-wrap">
            <Search size={18} className="search-icon" />
            <input
              type="search"
              className="search-input"
              placeholder="搜尋路線編號或起訖站（如：紅56、168、左營）"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                className="search-clear"
                onClick={() => setSearchQuery('')}
                aria-label="清除搜尋"
              >
                <X size={16} />
              </button>
            )}
          </div>
        )}
      </header>

      {/* Search Tab */}
      {activeTab === 'search' && (
        <>
          <div className="chip-row">
            {QUICK_CHIPS.map((c) => (
              <button
                key={c.label}
                className={`chip ${searchQuery === c.query ? 'active' : ''}`}
                onClick={() => setSearchQuery(c.query)}
              >
                {c.label}
              </button>
            ))}
          </div>

          <main className="main-content">
            {syncMessage && (
              <div className={`alert-banner ${syncMessage.type}`}>
                {syncMessage.type === 'success' ? (
                  <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 1 }} />
                ) : (
                  <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 1 }} />
                )}
                <span>{syncMessage.text}</span>
              </div>
            )}

            {status && !status.hasData ? (
              <div className="empty-state">
                <Database size={40} color="var(--primary)" />
                <h3>尚未下載高雄公車站台資料</h3>
                <p>
                  先下載高雄市公車路線、站點與時刻表至本機 SQLite
                  資料庫，之後搜尋路線完全不消耗 TDX API 額度。
                </p>
                <button
                  className="primary-btn"
                  onClick={handleSync}
                  disabled={syncing}
                >
                  <Download size={18} className={syncing ? 'spin' : ''} />
                  {syncing ? '正在下載站台資料...' : '立即更新站台資料'}
                </button>
              </div>
            ) : loadingRoutes && routes.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 30, color: 'var(--text-secondary)' }}>
                搜尋路線中...
              </div>
            ) : routes.length === 0 ? (
              <div className="empty-state">
                <Search size={36} color="var(--text-muted)" />
                <h3>找不到符合「{searchQuery}」的公車路線</h3>
                <p>試試其他路線名稱或關鍵字，或至「站台資料」更新最新路線。</p>
              </div>
            ) : (
              <div className="route-list">
                {routes.map((route) => (
                  <button
                    key={route.routeUid}
                    className="route-card"
                    onClick={() => setSelectedRoute({ routeUid: route.routeUid })}
                  >
                    <div
                      className={`route-badge ${getRouteBadgeClass(route.routeNameZh)}`}
                    >
                      {route.routeNameZh}
                    </div>
                    <div className="route-info">
                      <div className="route-endpoints">
                        {route.departureStopZh && route.destinationStopZh
                          ? `${route.departureStopZh} ⇄ ${route.destinationStopZh}`
                          : route.routeNameEn || route.routeNameZh}
                      </div>
                      <div className="route-submeta">
                        {route.subRouteCount > 1
                          ? `${route.subRouteCount} 條方向 / 支線`
                          : '單向 / 循環線'}
                      </div>
                    </div>
                    <ChevronRight size={18} color="var(--text-muted)" />
                  </button>
                ))}
              </div>
            )}
          </main>
        </>
      )}

      {/* Favorites Tab */}
      {activeTab === 'favorites' && (
        <main className="main-content">
          {favorites.length === 0 ? (
            <div className="empty-state">
              <Star size={40} color="var(--star)" />
              <h3>尚無收藏站牌</h3>
              <p>
                點進任意公車路線並點擊站牌右側的星號，即可將「公車 + 終點線 +
                指定站點」加入收藏，下次一鍵查詢並自動捲動至該站。
              </p>
            </div>
          ) : (
            <div className="route-list">
              {favorites.map((fav) => (
                <div key={fav.id} className="fav-card">
                  <div
                    className={`route-badge ${getRouteBadgeClass(fav.routeNameZh)}`}
                    onClick={() => handleOpenFavorite(fav)}
                    style={{ cursor: 'pointer' }}
                  >
                    {fav.routeNameZh}
                  </div>
                  <div
                    className="fav-card-main"
                    onClick={() => handleOpenFavorite(fav)}
                  >
                    <div className="fav-stop-title">
                      <MapPin
                        size={14}
                        style={{ verticalAlign: '-2px', marginRight: 4, color: 'var(--primary)' }}
                      />
                      {fav.stopNameZh}
                    </div>
                    <div className="fav-route-sub">
                      {fav.headsign} ・ 第 {fav.stopSequence} 站
                    </div>
                  </div>
                  <button
                    className="delete-btn"
                    onClick={() => handleRemoveFavorite(fav.id)}
                    aria-label="移除收藏"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </main>
      )}

      {/* Data Sync & Rate Limit Tab */}
      {activeTab === 'sync' && (
        <main className="main-content">
          {syncMessage && (
            <div className={`alert-banner ${syncMessage.type}`}>
              {syncMessage.type === 'success' ? (
                <CheckCircle2 size={18} style={{ flexShrink: 0, marginTop: 1 }} />
              ) : (
                <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 1 }} />
              )}
              <span>{syncMessage.text}</span>
            </div>
          )}

          <div className="panel-card">
            <h2 className="panel-title">
              <Database size={18} color="var(--primary)" />
              本機站台資料庫 (SQLite)
            </h2>
            <div className="stats-grid">
              <div className="stat-box">
                <div className="stat-value">{status?.routeCount ?? 0}</div>
                <div className="stat-label">已快取公車路線</div>
              </div>
              <div className="stat-box">
                <div className="stat-value">{status?.subRouteCount ?? 0}</div>
                <div className="stat-label">方向 / 子路線</div>
              </div>
              <div className="stat-box">
                <div className="stat-value">
                  {(status?.stopCount ?? 0).toLocaleString()}
                </div>
                <div className="stat-label">站牌序號資料</div>
              </div>
              <div className="stat-box">
                <div className="stat-value">
                  {(status?.scheduleCount ?? 0).toLocaleString()}
                </div>
                <div className="stat-label">時刻表筆數</div>
              </div>
            </div>
            <div
              style={{
                fontSize: 12,
                color: 'var(--text-secondary)',
                marginBottom: 14,
              }}
            >
              上次更新時間：{formatDateTime(status?.lastSyncedAt)}
            </div>
            <button
              className="primary-btn"
              onClick={handleSync}
              disabled={syncing}
            >
              <Download size={18} className={syncing ? 'spin' : ''} />
              {syncing ? '正在更新站台資料（約需數秒）...' : '更新站台資料'}
            </button>
          </div>

          <div className="panel-card">
            <h2 className="panel-title">
              <Bus size={18} color="var(--primary)" />
              TDX API 頻率保護（每分鐘 5 次）
            </h2>
            <p
              style={{
                fontSize: 13,
                color: 'var(--text-secondary)',
                lineHeight: 1.6,
                margin: 0,
              }}
            >
              • 本分鐘剩餘可用請求：
              <strong>
                {quota ? `${quota.remaining} / ${quota.limitPerMinute}` : '-'}
              </strong>
              <br />
              • 搜尋路線、檢視站牌順序與收藏皆讀取本機 SQLite，完全不消耗 API。
              <br />
              • 同一公車路線即時動態會快取 25 秒，切換不同終點站標籤頁不會重複請求。
              <br />• 更新站台資料一次僅消耗 2 次 API 請求（路線與站點順序）。
            </p>
          </div>
        </main>
      )}

      {/* Mobile Bottom Navigation */}
      <nav className="bottom-nav" aria-label="主導覽">
        <button
          className={`nav-item ${activeTab === 'search' ? 'active' : ''}`}
          onClick={() => setActiveTab('search')}
        >
          <Search size={21} />
          <span>搜尋公車</span>
        </button>
        <button
          className={`nav-item ${activeTab === 'favorites' ? 'active' : ''}`}
          onClick={() => setActiveTab('favorites')}
        >
          <Star size={21} />
          <span>收藏站牌 ({favorites.length})</span>
        </button>
        <button
          className={`nav-item ${activeTab === 'sync' ? 'active' : ''}`}
          onClick={() => setActiveTab('sync')}
        >
          <Database size={21} />
          <span>站台資料</span>
        </button>
      </nav>
    </div>
  );
}
