import type { RouteStop, StopEtaItem, SubRouteInfo } from '../shared/types.js';
import type { ScheduleRecord } from './db.js';
import type { TdxEtaRecord } from './tdxClient.js';

/**
 * Get current Taipei time components (UTC+8).
 */
export function getTaipeiClock(now = new Date()): {
  dayOfWeek: number; // 0=Sun..6=Sat
  minutesOfDay: number;
  hhmm: string;
} {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(now);
  const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const normalizedHour = hour === 24 ? 0 : hour;

  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  const dayOfWeek = weekdayMap[weekdayStr] ?? 1;
  const minutesOfDay = normalizedHour * 60 + minute;
  const hhmm = `${String(normalizedHour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  return { dayOfWeek, minutesOfDay, hhmm };
}

export function parseHhmmToMinutes(hhmm: string | null | undefined): number | null {
  if (!hhmm) return null;
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (Number.isNaN(h) || Number.isNaN(min)) return null;
  return h * 60 + min;
}

export function formatMinutesToHhmm(totalMinutes: number): string {
  const wrapped = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatIsoToTaipeiHhmm(isoString: string | null | undefined): {
  hhmm: string;
  minutesOfDay: number;
} | null {
  if (!isoString) return null;
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) {
    // Try direct HH:mm extraction
    const mins = parseHhmmToMinutes(isoString);
    if (mins !== null) {
      return { hhmm: formatMinutesToHhmm(mins), minutesOfDay: mins };
    }
    return null;
  }
  const clock = getTaipeiClock(d);
  return { hhmm: clock.hhmm, minutesOfDay: clock.minutesOfDay };
}

/**
 * Look up next scheduled arrival time (HH:mm) and whether the last bus has passed,
 * using SQLite schedule records + subRoute first/last bus times.
 */
function lookupScheduleFallback(
  stop: RouteStop,
  stopIndex: number,
  subRoute: SubRouteInfo | null,
  schedules: ScheduleRecord[],
  nowClock: { dayOfWeek: number; minutesOfDay: number }
): { nextHhmm: string | null; isLastPassed: boolean } {
  const dayBit = 1 << nowClock.dayOfWeek;
  const todaySchedules = schedules.filter((s) => (s.serviceDays & dayBit) !== 0);

  // 1. Check timetable entries (prefer exact stop match, else first-stop departure + offset)
  const exactStopTimes = todaySchedules
    .filter((s) => s.kind === 'timetable' && s.timeHhmm && (s.stopUid === stop.stopUid || s.stopSequence === stop.stopSequence))
    .map((s) => parseHhmmToMinutes(s.timeHhmm))
    .filter((m): m is number => m !== null)
    .sort((a, b) => a - b);

  if (exactStopTimes.length > 0) {
    const next = exactStopTimes.find((m) => m >= nowClock.minutesOfDay);
    if (next !== undefined) {
      return { nextHhmm: formatMinutesToHhmm(next), isLastPassed: false };
    }
    return { nextHhmm: null, isLastPassed: true };
  }

  // Fallback to origin departure times (stopSequence 1) + estimated 1.5 min/stop
  const originTimes = todaySchedules
    .filter((s) => s.kind === 'timetable' && s.timeHhmm && (s.stopSequence === 1 || s.stopSequence === null))
    .map((s) => parseHhmmToMinutes(s.timeHhmm))
    .filter((m): m is number => m !== null)
    .sort((a, b) => a - b);

  if (originTimes.length > 0) {
    const offsetMins = Math.round(stopIndex * 1.5);
    const arrivalTimes = originTimes.map((m) => m + offsetMins);
    const next = arrivalTimes.find((m) => m >= nowClock.minutesOfDay);
    if (next !== undefined) {
      return { nextHhmm: formatMinutesToHhmm(next), isLastPassed: false };
    }
    return { nextHhmm: null, isLastPassed: true };
  }

  // 2. Check frequency entries
  const freqs = todaySchedules
    .filter((s) => s.kind === 'frequency' && s.startTime && s.endTime)
    .map((s) => ({
      start: parseHhmmToMinutes(s.startTime)!,
      end: parseHhmmToMinutes(s.endTime)!,
      headway: s.minHeadway || s.maxHeadway || 20,
    }))
    .filter((f) => f.start !== null && f.end !== null)
    .sort((a, b) => a.start - b.start);

  if (freqs.length > 0) {
    const offsetMins = Math.round(stopIndex * 1.5);
    for (const f of freqs) {
      const effStart = f.start + offsetMins;
      const effEnd = f.end + offsetMins;
      if (nowClock.minutesOfDay <= effStart) {
        return { nextHhmm: formatMinutesToHhmm(effStart), isLastPassed: false };
      }
      if (nowClock.minutesOfDay <= effEnd) {
        const elapsed = nowClock.minutesOfDay - effStart;
        const steps = Math.ceil(elapsed / Math.max(1, f.headway));
        const nextMin = effStart + steps * Math.max(1, f.headway);
        if (nextMin <= effEnd) {
          return { nextHhmm: formatMinutesToHhmm(nextMin), isLastPassed: false };
        }
      }
    }
    const maxEnd = Math.max(...freqs.map((f) => f.end + offsetMins));
    if (nowClock.minutesOfDay > maxEnd) {
      return { nextHhmm: null, isLastPassed: true };
    }
  }

  // 3. Check subRoute lastBusTime / holidayLastBusTime
  if (subRoute) {
    const isWeekend = nowClock.dayOfWeek === 0 || nowClock.dayOfWeek === 6;
    const lastStr = isWeekend
      ? subRoute.holidayLastBusTime || subRoute.lastBusTime
      : subRoute.lastBusTime;
    const firstStr = isWeekend
      ? subRoute.holidayFirstBusTime || subRoute.firstBusTime
      : subRoute.firstBusTime;

    const lastMins = parseHhmmToMinutes(lastStr);
    const firstMins = parseHhmmToMinutes(firstStr);
    const offsetMins = Math.round(stopIndex * 1.5);

    if (firstMins !== null && nowClock.minutesOfDay < firstMins + offsetMins) {
      return { nextHhmm: formatMinutesToHhmm(firstMins + offsetMins), isLastPassed: false };
    }
    if (lastMins !== null && nowClock.minutesOfDay > lastMins + offsetMins) {
      return { nextHhmm: null, isLastPassed: true };
    }
  }

  return { nextHhmm: null, isLastPassed: false };
}

/**
 * Extract the best EstimateTime & PlateNumb from a TDX ETA record.
 */
function extractBestEstimate(rec: TdxEtaRecord | undefined): {
  estimateSeconds: number | null;
  plateNumb: string | null;
  stopStatus: number | null;
  nextBusTimeIso: string | null;
} {
  if (!rec) {
    return { estimateSeconds: null, plateNumb: null, stopStatus: null, nextBusTimeIso: null };
  }

  let estimateSeconds: number | null =
    typeof rec.EstimateTime === 'number' && Number.isFinite(rec.EstimateTime)
      ? rec.EstimateTime
      : null;
  let plateNumb: string | null = rec.PlateNumb?.trim() || null;

  if (Array.isArray(rec.Estimates) && rec.Estimates.length > 0) {
    const valid = rec.Estimates.filter(
      (e) => typeof e.EstimateTime === 'number' && Number.isFinite(e.EstimateTime)
    ).sort((a, b) => (a.EstimateTime as number) - (b.EstimateTime as number));

    if (valid.length > 0) {
      const best = valid[0];
      if (estimateSeconds === null || (best.EstimateTime as number) < estimateSeconds) {
        estimateSeconds = best.EstimateTime as number;
      }
      if (!plateNumb && best.PlateNumb) {
        plateNumb = best.PlateNumb.trim();
      }
    }
  }

  const stopStatus = typeof rec.StopStatus === 'number' ? rec.StopStatus : null;
  const nextBusTimeIso = rec.NextBusTime || null;

  return { estimateSeconds, plateNumb, stopStatus, nextBusTimeIso };
}

/**
 * Compute stopsAway for each stop index along a direction's ordered stop list.
 * - Uses PlateNumb when available to locate the earliest stop where each active bus appears.
 * - Falls back to local minima of EstimateTime along stop order.
 * Returns an array parallel to `stops` where `0` means < 1 stop away (at/entering stop).
 */
function computeStopsAway(
  extracted: Array<{ estimateSeconds: number | null; plateNumb: string | null; stopStatus: number | null }>
): Array<number | null> {
  const n = extracted.length;
  const result: Array<number | null> = new Array(n).fill(null);

  // Track earliest active stop index per PlateNumb
  const plateHeadIndex = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const item = extracted[i];
    if (item.stopStatus === 0 && item.estimateSeconds !== null && item.plateNumb) {
      const prev = plateHeadIndex.get(item.plateNumb);
      if (prev === undefined || item.estimateSeconds < (extracted[prev].estimateSeconds ?? Infinity)) {
        plateHeadIndex.set(item.plateNumb, i);
      }
    }
  }

  // Assign stopsAway from PlateNumb if available
  for (let i = 0; i < n; i++) {
    const item = extracted[i];
    if (item.stopStatus !== 0 || item.estimateSeconds === null) continue;
    if (item.plateNumb && plateHeadIndex.has(item.plateNumb)) {
      const headIdx = plateHeadIndex.get(item.plateNumb)!;
      if (i >= headIdx) {
        result[i] = i - headIdx;
      }
    }
  }

  // Fallback for active stops without PlateNumb: detect local minima of EstimateTime
  let lastBusAnchorIdx: number | null = null;
  let prevEstimate: number | null = null;

  for (let i = 0; i < n; i++) {
    const item = extracted[i];
    if (item.stopStatus !== 0 || item.estimateSeconds === null) {
      prevEstimate = null;
      continue;
    }

    // A bus is right at/before stop i if:
    // - EstimateTime dropped compared to previous stop (new bus ahead of previous bus)
    // - Or there was no active bus before this stop AND estimate is small (<= 180s)
    // - Or EstimateTime <= 60s
    const isDrop = prevEstimate !== null && item.estimateSeconds < prevEstimate - 15;
    const isFreshNear = prevEstimate === null && item.estimateSeconds <= 180;
    const isImmediate = item.estimateSeconds <= 60;

    if (isDrop || isFreshNear || isImmediate) {
      lastBusAnchorIdx = i;
    }

    if (result[i] === null && lastBusAnchorIdx !== null) {
      result[i] = i - lastBusAnchorIdx;
    }

    prevEstimate = item.estimateSeconds;
  }

  return result;
}

/**
 * Compute full ETA display items for all stops of a sub-route.
 */
export function computeSubRouteEta(params: {
  stops: RouteStop[];
  subRoute: SubRouteInfo | null;
  tdxRecords: TdxEtaRecord[];
  schedules: ScheduleRecord[];
  now?: Date;
}): StopEtaItem[] {
  const { stops, subRoute, tdxRecords, schedules, now = new Date() } = params;
  const nowClock = getTaipeiClock(now);

  // Filter TDX records relevant to this sub-route/direction
  const targetSubRouteUid = subRoute?.subRouteUid ?? stops[0]?.subRouteUid;
  const targetDirection = subRoute?.direction ?? stops[0]?.direction ?? 0;

  // Prefer exact SubRouteUID + Direction match, fallback to Direction match
  const exactRecords = tdxRecords.filter(
    (r) =>
      r.SubRouteUID === targetSubRouteUid &&
      (r.Direction === undefined || r.Direction === targetDirection)
  );
  const relevantRecords =
    exactRecords.length > 0
      ? exactRecords
      : tdxRecords.filter((r) => r.Direction === undefined || r.Direction === targetDirection);

  // Index records by StopUID + StopSequence, and fallback by StopUID
  const byUidAndSeq = new Map<string, TdxEtaRecord>();
  const byUid = new Map<string, TdxEtaRecord>();

  for (const rec of relevantRecords) {
    if (rec.StopUID && rec.StopSequence !== undefined) {
      byUidAndSeq.set(`${rec.StopUID}_${rec.StopSequence}`, rec);
    }
    if (rec.StopUID) {
      const existing = byUid.get(rec.StopUID);
      if (
        !existing ||
        (typeof rec.EstimateTime === 'number' &&
          (typeof existing.EstimateTime !== 'number' || rec.EstimateTime < existing.EstimateTime))
      ) {
        byUid.set(rec.StopUID, rec);
      }
    }
  }

  const extracted = stops.map((stop) => {
    const rec =
      byUidAndSeq.get(`${stop.stopUid}_${stop.stopSequence}`) ?? byUid.get(stop.stopUid);
    return extractBestEstimate(rec);
  });

  const stopsAwayList = computeStopsAway(extracted);

  return stops.map((stop, idx) => {
    const info = extracted[idx];
    const stopsAway = stopsAwayList[idx];

    // Special status: Traffic control / no stop
    if (info.stopStatus === 2) {
      return {
        stopUid: stop.stopUid,
        stopSequence: stop.stopSequence,
        stopNameZh: stop.stopNameZh,
        displayText: '交管不停靠',
        kind: 'no_stop',
        estimateSeconds: null,
        stopsAway: null,
        plateNumb: null,
        nextBusTime: null,
        stopStatus: 2,
      };
    }

    // Special status: Not operating today
    if (info.stopStatus === 4) {
      return {
        stopUid: stop.stopUid,
        stopSequence: stop.stopSequence,
        stopNameZh: stop.stopNameZh,
        displayText: '今日未營運',
        kind: 'not_operating',
        estimateSeconds: null,
        stopsAway: null,
        plateNumb: null,
        nextBusTime: null,
        stopStatus: 4,
      };
    }

    // Active operating bus (StopStatus === 0 or null with valid EstimateTime)
    if (
      info.estimateSeconds !== null &&
      info.estimateSeconds >= 0 &&
      (info.stopStatus === 0 || info.stopStatus === null)
    ) {
      // Rule: 不到一站顯示為「進站中」 (arriving imminently: <= 60s, or < 1 stop away & <= 90s)
      if (
        info.estimateSeconds <= 60 ||
        (stopsAway !== null && stopsAway < 1 && info.estimateSeconds <= 90)
      ) {
        return {
          stopUid: stop.stopUid,
          stopSequence: stop.stopSequence,
          stopNameZh: stop.stopNameZh,
          displayText: '進站中',
          kind: 'arriving',
          estimateSeconds: info.estimateSeconds,
          stopsAway: stopsAway ?? 0,
          plateNumb: info.plateNumb,
          nextBusTime: null,
          stopStatus: 0,
        };
      }

      // Rule: 二站內並且在3分內顯示為「將到站」
      const withinTwoStops = stopsAway !== null ? stopsAway <= 2 : true;
      if (withinTwoStops && info.estimateSeconds <= 180) {
        return {
          stopUid: stop.stopUid,
          stopSequence: stop.stopSequence,
          stopNameZh: stop.stopNameZh,
          displayText: '將到站',
          kind: 'approaching',
          estimateSeconds: info.estimateSeconds,
          stopsAway,
          plateNumb: info.plateNumb,
          nextBusTime: null,
          stopStatus: 0,
        };
      }

      // Rule: 顯示下班公車的預估抵達時間，範例格式為 `5 分`
      const mins = Math.max(1, Math.round(info.estimateSeconds / 60));
      return {
        stopUid: stop.stopUid,
        stopSequence: stop.stopSequence,
        stopNameZh: stop.stopNameZh,
        displayText: `${mins} 分`,
        kind: 'minutes',
        estimateSeconds: info.estimateSeconds,
        stopsAway,
        plateNumb: info.plateNumb,
        nextBusTime: null,
        stopStatus: 0,
      };
    }

    // Explicit last bus passed from TDX
    if (info.stopStatus === 3) {
      return {
        stopUid: stop.stopUid,
        stopSequence: stop.stopSequence,
        stopNameZh: stop.stopNameZh,
        displayText: '末班已過',
        kind: 'last_passed',
        estimateSeconds: null,
        stopsAway: null,
        plateNumb: null,
        nextBusTime: null,
        stopStatus: 3,
      };
    }

    // Next bus unknown -> check TDX NextBusTime first
    const tdxNext = formatIsoToTaipeiHhmm(info.nextBusTimeIso);
    if (tdxNext && tdxNext.minutesOfDay >= nowClock.minutesOfDay) {
      return {
        stopUid: stop.stopUid,
        stopSequence: stop.stopSequence,
        stopNameZh: stop.stopNameZh,
        displayText: tdxNext.hhmm,
        kind: 'scheduled',
        estimateSeconds: null,
        stopsAway: null,
        plateNumb: null,
        nextBusTime: tdxNext.hhmm,
        stopStatus: info.stopStatus,
      };
    }

    // Fallback to local SQLite schedule table
    const sched = lookupScheduleFallback(stop, idx, subRoute, schedules, nowClock);
    if (sched.nextHhmm) {
      return {
        stopUid: stop.stopUid,
        stopSequence: stop.stopSequence,
        stopNameZh: stop.stopNameZh,
        displayText: sched.nextHhmm,
        kind: 'scheduled',
        estimateSeconds: null,
        stopsAway: null,
        plateNumb: null,
        nextBusTime: sched.nextHhmm,
        stopStatus: info.stopStatus,
      };
    }

    if (sched.isLastPassed) {
      return {
        stopUid: stop.stopUid,
        stopSequence: stop.stopSequence,
        stopNameZh: stop.stopNameZh,
        displayText: '末班已過',
        kind: 'last_passed',
        estimateSeconds: null,
        stopsAway: null,
        plateNumb: null,
        nextBusTime: null,
        stopStatus: info.stopStatus,
      };
    }

    return {
      stopUid: stop.stopUid,
      stopSequence: stop.stopSequence,
      stopNameZh: stop.stopNameZh,
      displayText: '尚未發車',
      kind: 'unknown',
      estimateSeconds: null,
      stopsAway: null,
      plateNumb: null,
      nextBusTime: null,
      stopStatus: info.stopStatus,
    };
  });
}
