import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  Bus,
  Clock,
  RefreshCw,
  Star,
} from 'lucide-react';
import type {
  FavoriteItem,
  RateLimitStatus,
  RouteDetail,
  RouteEtaResponse,
  StopEtaItem,
} from '../../shared/types';
import { api, ApiError } from '../api';

interface RouteDetailViewProps {
  routeUid: string;
  initialSubRouteKey?: string;
  targetStopUid?: string;
  targetStopSequence?: number;
  favorites: FavoriteItem[];
  onToggleFavorite: (payload: Omit<FavoriteItem, 'id' | 'createdAt'>, isSaved: boolean) => Promise<void>;
  onRateLimitUpdate: (rateLimit: RateLimitStatus) => void;
  onBack: () => void;
}

export function RouteDetailView({
  routeUid,
  initialSubRouteKey,
  targetStopUid,
  targetStopSequence,
  favorites,
  onToggleFavorite,
  onRateLimitUpdate,
  onBack,
}: RouteDetailViewProps) {
  const [detail, setDetail] = useState<RouteDetail | null>(null);
  const [activeSubRouteKey, setActiveSubRouteKey] = useState<string>(initialSubRouteKey || '');
  const [etaData, setEtaData] = useState<RouteEtaResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(true);
  const [loadingEta, setLoadingEta] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [etaError, setEtaError] = useState<string | null>(null);
  const [highlightedStopKey, setHighlightedStopKey] = useState<string | null>(null);

  const stopRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const hasScrolledRef = useRef(false);

  // Load static route & stop list from SQLite (0 TDX API calls)
  useEffect(() => {
    let cancelled = false;
    setLoadingDetail(true);
    setError(null);
    hasScrolledRef.current = false;

    api
      .getRouteDetail(routeUid)
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        const preferred =
          initialSubRouteKey &&
          res.subRoutes.some((sr) => sr.subRouteKey === initialSubRouteKey)
            ? initialSubRouteKey
            : res.subRoutes[0]?.subRouteKey || '';
        setActiveSubRouteKey(preferred);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '無法載入路線資料');
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });

    return () => {
      cancelled = true;
    };
  }, [routeUid, initialSubRouteKey]);

  // Fetch live ETA for active subRouteKey
  const fetchEta = useCallback(
    async (subKey: string, force = false) => {
      if (!subKey) return;
      setLoadingEta(true);
      setEtaError(null);
      try {
        const res = await api.getRouteEta(routeUid, subKey, force);
        setEtaData(res);
        onRateLimitUpdate(res.rateLimit);
      } catch (err) {
        if (err instanceof ApiError) {
          setEtaError(err.message);
        } else {
          setEtaError(err instanceof Error ? err.message : '無法取得即時到站時間');
        }
      } finally {
        setLoadingEta(false);
      }
    },
    [routeUid, onRateLimitUpdate]
  );

  useEffect(() => {
    if (activeSubRouteKey) {
      fetchEta(activeSubRouteKey, false);
    }
  }, [activeSubRouteKey, fetchEta]);

  // Auto-scroll to bookmarked stop once stops are rendered
  useEffect(() => {
    if (
      !detail ||
      !activeSubRouteKey ||
      !targetStopUid ||
      hasScrolledRef.current
    ) {
      return;
    }
    const stops = detail.stopsBySubRoute[activeSubRouteKey] ?? [];
    const match = stops.find(
      (s) =>
        s.stopUid === targetStopUid &&
        (targetStopSequence === undefined || s.stopSequence === targetStopSequence)
    );
    if (!match) return;

    const key = `${match.stopUid}_${match.stopSequence}`;
    const timer = window.setTimeout(() => {
      const el = stopRefs.current[key];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setHighlightedStopKey(key);
        hasScrolledRef.current = true;
      }
    }, 120);

    return () => window.clearTimeout(timer);
  }, [detail, activeSubRouteKey, targetStopUid, targetStopSequence]);

  const activeSubRoute = useMemo(
    () => detail?.subRoutes.find((s) => s.subRouteKey === activeSubRouteKey) ?? null,
    [detail, activeSubRouteKey]
  );

  const stops = useMemo(
    () => (detail && activeSubRouteKey ? detail.stopsBySubRoute[activeSubRouteKey] ?? [] : []),
    [detail, activeSubRouteKey]
  );

  const etaByKey = useMemo(() => {
    const map = new Map<string, StopEtaItem>();
    if (etaData && etaData.subRouteKey === activeSubRouteKey) {
      for (const item of etaData.stops) {
        map.set(`${item.stopUid}_${item.stopSequence}`, item);
      }
    }
    return map;
  }, [etaData, activeSubRouteKey]);

  const favoriteKeys = useMemo(() => {
    const set = new Set<string>();
    for (const f of favorites) {
      set.add(`${f.subRouteKey}__${f.stopUid}__${f.stopSequence}`);
    }
    return set;
  }, [favorites]);

  const hasMultipleSubRouteNames = useMemo(() => {
    if (!detail) return false;
    const names = new Set(detail.subRoutes.map((s) => s.subRouteNameZh));
    return names.size > 1;
  }, [detail]);

  const formatTime = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleTimeString('zh-TW', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  };

  return (
    <>
      <header className="top-header">
        <div className="header-row">
          <button className="icon-btn" onClick={onBack} aria-label="返回">
            <ArrowLeft size={20} />
          </button>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1 className="header-title" style={{ fontSize: 18 }}>
              <Bus size={18} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {detail ? detail.route.routeNameZh : '載入中...'}
              </span>
            </h1>
            {activeSubRoute && (
              <div style={{ fontSize: 12, opacity: 0.9, marginTop: 2 }}>
                {activeSubRoute.headsign}
              </div>
            )}
          </div>
          <button
            className="icon-btn"
            onClick={() => fetchEta(activeSubRouteKey, true)}
            disabled={loadingEta || !activeSubRouteKey}
            aria-label="重新整理即時動態"
            title="立即更新到站時間"
          >
            <RefreshCw size={18} className={loadingEta ? 'spin' : ''} />
          </button>
        </div>
      </header>

      <div className="route-detail-content">
        {loadingDetail && (
          <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-secondary)' }}>
            載入路線站點中...
          </div>
        )}

        {error && (
          <div style={{ padding: 14 }}>
            <div className="alert-banner error">
              <AlertCircle size={18} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{error}</span>
            </div>
          </div>
        )}

        {detail && detail.subRoutes.length > 0 && (
          <>
            {/* Multiple terminal / direction tabs */}
            <div className="tabs-container" role="tablist">
              {detail.subRoutes.map((sr) => {
                const isActive = sr.subRouteKey === activeSubRouteKey;
                return (
                  <button
                    key={sr.subRouteKey}
                    role="tab"
                    aria-selected={isActive}
                    className={`terminal-tab ${isActive ? 'active' : ''}`}
                    onClick={() => setActiveSubRouteKey(sr.subRouteKey)}
                  >
                    {hasMultipleSubRouteNames && (
                      <span className="tab-subname">{sr.subRouteNameZh}</span>
                    )}
                    {sr.headsign}
                  </button>
                );
              })}
            </div>

            {/* Live ETA status strip */}
            <div className="eta-status-bar">
              <span>
                {loadingEta
                  ? '更新即時到站中...'
                  : etaData && etaData.subRouteKey === activeSubRouteKey
                  ? `更新於 ${formatTime(etaData.fetchedAt)}${
                      etaData.fromCache ? '（快取省流量）' : ''
                    }`
                  : '尚未取得即時資料'}
              </span>
              <button
                className="refresh-text-btn"
                onClick={() => fetchEta(activeSubRouteKey, true)}
                disabled={loadingEta}
              >
                <RefreshCw size={12} className={loadingEta ? 'spin' : ''} />
                重新整理
              </button>
            </div>

            {etaError && (
              <div style={{ padding: '10px 14px 0' }}>
                <div className="alert-banner error" style={{ marginBottom: 8 }}>
                  <AlertCircle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{etaError}</span>
                </div>
              </div>
            )}

            {/* Stops timeline */}
            <div className="stop-list">
              {stops.map((stop) => {
                const key = `${stop.stopUid}_${stop.stopSequence}`;
                const eta = etaByKey.get(key);
                const isFav = favoriteKeys.has(
                  `${stop.subRouteKey}__${stop.stopUid}__${stop.stopSequence}`
                );
                const isHighlighted = highlightedStopKey === key;
                const isBusHere =
                  eta?.kind === 'arriving' || eta?.kind === 'approaching';

                return (
                  <div
                    key={key}
                    ref={(el) => {
                      stopRefs.current[key] = el;
                    }}
                    className={`stop-row ${isHighlighted ? 'highlighted' : ''} ${
                      isBusHere ? 'active-bus' : ''
                    }`}
                  >
                    <div className="stop-seq">{stop.stopSequence}</div>

                    <div className="stop-main">
                      <div className="stop-name">{stop.stopNameZh}</div>
                      <div className="stop-meta">
                        {eta?.plateNumb && (
                          <span className="plate-tag">
                            <Bus size={11} />
                            {eta.plateNumb}
                          </span>
                        )}
                        {eta?.stopsAway !== null &&
                          eta?.stopsAway !== undefined &&
                          eta.stopsAway > 0 &&
                          (eta.kind === 'approaching' || eta.kind === 'minutes') && (
                            <span>距離 {eta.stopsAway} 站</span>
                          )}
                      </div>
                    </div>

                    <div className={`eta-badge ${eta?.kind ?? 'unknown'}`}>
                      {eta?.kind === 'arriving' && <span className="pulse-dot" />}
                      {eta?.kind === 'scheduled' && <Clock size={12} />}
                      <span>{eta ? eta.displayText : loadingEta ? '...' : '--'}</span>
                    </div>

                    <button
                      className={`star-btn ${isFav ? 'saved' : ''}`}
                      aria-label={isFav ? '取消收藏此站' : '收藏此站'}
                      onClick={() => {
                        if (!activeSubRoute) return;
                        onToggleFavorite(
                          {
                            routeUid: detail.route.routeUid,
                            routeNameZh: detail.route.routeNameZh,
                            subRouteKey: activeSubRoute.subRouteKey,
                            subRouteUid: activeSubRoute.subRouteUid,
                            subRouteNameZh: activeSubRoute.subRouteNameZh,
                            direction: activeSubRoute.direction,
                            headsign: activeSubRoute.headsign,
                            stopUid: stop.stopUid,
                            stopSequence: stop.stopSequence,
                            stopNameZh: stop.stopNameZh,
                          },
                          isFav
                        );
                      }}
                    >
                      <Star size={20} fill={isFav ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    </>
  );
}
