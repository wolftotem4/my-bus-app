import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBusDatabase } from '../src/server/db.js';
import { computeSubRouteEta } from '../src/server/eta.js';
import { RateLimitError, SlidingWindowRateLimiter } from '../src/server/rateLimiter.js';
import { buildStaticDataset } from '../src/server/syncService.js';
import type { RouteStop, SubRouteInfo } from '../src/shared/types.js';

describe('SlidingWindowRateLimiter (5 req/min)', () => {
  it('allows up to 5 requests in window and blocks the 6th', () => {
    const limiter = new SlidingWindowRateLimiter(5, 60_000);
    const t0 = 1_700_000_000_000;

    for (let i = 0; i < 5; i++) {
      limiter.consume(t0 + i * 1000);
    }
    assert.equal(limiter.getStatus(t0 + 5000).remaining, 0);
    assert.throws(() => limiter.consume(t0 + 6000), RateLimitError);

    // After 60.5 seconds, only the first slot (t0) expires
    assert.equal(limiter.canConsume(1, t0 + 60_500), true);
    limiter.consume(t0 + 60_500);
    assert.equal(limiter.getStatus(t0 + 60_500).remaining, 0);
  });
});

describe('ETA Calculation Rules', () => {
  const subRoute: SubRouteInfo = {
    subRouteKey: 'KHH56_0',
    routeUid: 'KHH56',
    subRouteUid: 'KHH56',
    subRouteId: '56',
    subRouteNameZh: '紅56',
    direction: 0,
    headsign: '往 高雄大學',
    departureStopZh: '捷運楠梓加工區站',
    destinationStopZh: '高雄大學',
    firstBusTime: '06:00',
    lastBusTime: '22:00',
    holidayFirstBusTime: '06:30',
    holidayLastBusTime: '21:30',
  };

  const stops: RouteStop[] = [1, 2, 3, 4, 5, 6].map((seq) => ({
    subRouteKey: 'KHH56_0',
    routeUid: 'KHH56',
    subRouteUid: 'KHH56',
    direction: 0,
    stopSequence: seq,
    stopUid: `STOP_${seq}`,
    stopId: `${seq}`,
    stopNameZh: `測試站 ${seq}`,
    stopNameEn: `Stop ${seq}`,
    lat: 22.7,
    lon: 120.3,
  }));

  it('formats 進站中, 將到站 (<=2 stops & <=3 min), and X 分 accurately', () => {
    const eta = computeSubRouteEta({
      stops,
      subRoute,
      schedules: [],
      now: new Date('2026-12-14T14:00:00+08:00'),
      tdxRecords: [
        // Stop 1: bus currently entering (< 1 stop) -> 進站中
        { StopUID: 'STOP_1', StopSequence: 1, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 0, EstimateTime: 40, PlateNumb: 'KKA-1111' },
        // Stop 2: 1 stop away, 2 min -> 將到站
        { StopUID: 'STOP_2', StopSequence: 2, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 0, EstimateTime: 120, PlateNumb: 'KKA-1111' },
        // Stop 3: 2 stops away, 3 min (180s) -> 將到站
        { StopUID: 'STOP_3', StopSequence: 3, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 0, EstimateTime: 180, PlateNumb: 'KKA-1111' },
        // Stop 4: 3 stops away, 3 min (175s) -> NOT 將到站 because > 2 stops -> 3 分
        { StopUID: 'STOP_4', StopSequence: 4, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 0, EstimateTime: 175, PlateNumb: 'KKA-1111' },
        // Stop 5: 4 stops away, 5 min (300s) -> 5 分
        { StopUID: 'STOP_5', StopSequence: 5, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 0, EstimateTime: 300, PlateNumb: 'KKA-1111' },
        // Stop 6: unknown bus with TDX NextBusTime -> HH:mm
        { StopUID: 'STOP_6', StopSequence: 6, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 1, NextBusTime: '2026-12-14T14:35:00+08:00' },
      ],
    });

    assert.equal(eta[0].displayText, '進站中');
    assert.equal(eta[0].kind, 'arriving');
    assert.equal(eta[1].displayText, '將到站');
    assert.equal(eta[1].kind, 'approaching');
    assert.equal(eta[2].displayText, '將到站');
    assert.equal(eta[2].kind, 'approaching');
    assert.equal(eta[3].displayText, '3 分');
    assert.equal(eta[3].kind, 'minutes');
    assert.equal(eta[4].displayText, '5 分');
    assert.equal(eta[4].kind, 'minutes');
    assert.equal(eta[5].displayText, '14:35');
    assert.equal(eta[5].kind, 'scheduled');
  });

  it('does not show 進站中 when next stop is still 3-5 mins away on a long stretch', () => {
    const eta = computeSubRouteEta({
      stops: [stops[0], stops[1]],
      subRoute,
      schedules: [],
      now: new Date('2026-12-14T14:00:00+08:00'),
      tdxRecords: [
        { StopUID: 'STOP_1', StopSequence: 1, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 0, EstimateTime: 180, PlateNumb: 'KKA-2222' },
        { StopUID: 'STOP_2', StopSequence: 2, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 0, EstimateTime: 300, PlateNumb: 'KKA-3333' },
      ],
    });
    assert.equal(eta[0].displayText, '將到站');
    assert.equal(eta[0].kind, 'approaching');
    assert.equal(eta[1].displayText, '5 分');
    assert.equal(eta[1].kind, 'minutes');
  });

  it('uses local SQLite timetable when bus is unknown, and shows 末班已過 after last bus', () => {
    const schedules = [
      {
        routeUid: 'KHH56',
        subRouteUid: 'KHH56',
        direction: 0,
        serviceDays: 0b11111111,
        kind: 'timetable' as const,
        stopUid: 'STOP_1',
        stopSequence: 1,
        timeHhmm: '15:10',
        startTime: null,
        endTime: null,
        minHeadway: null,
        maxHeadway: null,
      },
      {
        routeUid: 'KHH56',
        subRouteUid: 'KHH56',
        direction: 0,
        serviceDays: 0b11111111,
        kind: 'timetable' as const,
        stopUid: 'STOP_1',
        stopSequence: 1,
        timeHhmm: '18:00',
        startTime: null,
        endTime: null,
        minHeadway: null,
        maxHeadway: null,
      },
    ];

    // At 14:30 -> next scheduled bus is 15:10
    const beforeLast = computeSubRouteEta({
      stops: [stops[0]],
      subRoute,
      schedules,
      now: new Date('2026-12-14T14:30:00+08:00'),
      tdxRecords: [{ StopUID: 'STOP_1', StopSequence: 1, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 1 }],
    });
    assert.equal(beforeLast[0].displayText, '15:10');
    assert.equal(beforeLast[0].kind, 'scheduled');

    // At 19:00 -> missed last bus -> 末班已過
    const afterLast = computeSubRouteEta({
      stops: [stops[0]],
      subRoute,
      schedules,
      now: new Date('2026-12-14T19:00:00+08:00'),
      tdxRecords: [{ StopUID: 'STOP_1', StopSequence: 1, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 1 }],
    });
    assert.equal(afterLast[0].displayText, '末班已過');
    assert.equal(afterLast[0].kind, 'last_passed');

    // Explicit StopStatus === 3 -> 末班已過
    const explicitLast = computeSubRouteEta({
      stops: [stops[0]],
      subRoute,
      schedules: [],
      now: new Date('2026-12-14T14:30:00+08:00'),
      tdxRecords: [{ StopUID: 'STOP_1', StopSequence: 1, SubRouteUID: 'KHH56', Direction: 0, StopStatus: 3 }],
    });
    assert.equal(explicitLast[0].displayText, '末班已過');
    assert.equal(explicitLast[0].kind, 'last_passed');
  });
});

describe('SQLite Database & Favorites', () => {
  it('stores static Kaohsiung routes/stops/schedules and manages favorites', () => {
    const db = createBusDatabase(':memory:');
    try {
      const dataset = buildStaticDataset(
        [
          {
            RouteUID: 'KHH856',
            RouteID: '856',
            RouteName: { Zh_tw: '紅56', En: 'Red56' },
            DepartureStopNameZh: '捷運楠梓科技園區站',
            DestinationStopNameZh: '高雄大學',
            SubRoutes: [
              {
                SubRouteUID: 'KHH856A',
                SubRouteName: { Zh_tw: '紅56A' },
                Headsign: '往 高雄大學',
                Direction: 0,
              },
              {
                SubRouteUID: 'KHH856A',
                SubRouteName: { Zh_tw: '紅56A' },
                Headsign: '往 捷運楠梓科技園區站',
                Direction: 1,
              },
            ],
          },
        ],
        [
          {
            RouteUID: 'KHH856',
            SubRouteUID: 'KHH856A',
            Direction: 0,
            Stops: [
              { StopUID: 'S1', StopSequence: 1, StopName: { Zh_tw: '捷運楠梓科技園區站' } },
              { StopUID: 'S2', StopSequence: 2, StopName: { Zh_tw: '高雄大學' } },
            ],
          },
          {
            RouteUID: 'KHH856',
            SubRouteUID: 'KHH856A',
            Direction: 1,
            Stops: [
              { StopUID: 'S2', StopSequence: 1, StopName: { Zh_tw: '高雄大學' } },
              { StopUID: 'S1', StopSequence: 2, StopName: { Zh_tw: '捷運楠梓科技園區站' } },
            ],
          },
        ],
        []
      );

      db.replaceStaticData({ ...dataset, syncedAt: '2026-12-14T04:00:00.000Z' });

      const found = db.searchRoutes('紅56');
      assert.equal(found.length, 1);
      assert.equal(found[0].subRouteCount, 2);

      const detail = db.getRouteDetail('KHH856');
      assert.ok(detail);
      assert.equal(detail.subRoutes.length, 2);
      assert.equal(detail.stopsBySubRoute['KHH856A_0'].length, 2);

      const fav = db.addFavorite({
        routeUid: 'KHH856',
        routeNameZh: '紅56',
        subRouteKey: 'KHH856A_0',
        subRouteUid: 'KHH856A',
        subRouteNameZh: '紅56A',
        direction: 0,
        headsign: '往 高雄大學',
        stopUid: 'S2',
        stopSequence: 2,
        stopNameZh: '高雄大學',
      });
      assert.equal(db.listFavorites().length, 1);
      assert.equal(fav.stopNameZh, '高雄大學');

      assert.equal(db.removeFavorite(fav.id), true);
      assert.equal(db.listFavorites().length, 0);
    } finally {
      db.close();
    }
  });
});
