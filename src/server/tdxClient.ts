import { SlidingWindowRateLimiter } from './rateLimiter.js';

export interface TdxNameType {
  Zh_tw?: string;
  En?: string;
}

export interface TdxSubRoute {
  SubRouteUID: string;
  SubRouteID?: string;
  SubRouteName?: TdxNameType;
  Headsign?: string;
  Direction?: number;
  FirstBusTime?: string;
  LastBusTime?: string;
  HolidayFirstBusTime?: string;
  HolidayLastBusTime?: string;
}

export interface TdxRoute {
  RouteUID: string;
  RouteID?: string;
  RouteName?: TdxNameType;
  DepartureStopNameZh?: string;
  DestinationStopNameZh?: string;
  SubRoutes?: TdxSubRoute[];
}

export interface TdxStopOfRouteItem {
  StopUID: string;
  StopID?: string;
  StopName?: TdxNameType;
  StopSequence: number;
  StopPosition?: {
    PositionLat?: number;
    PositionLon?: number;
  };
}

export interface TdxStopOfRoute {
  RouteUID: string;
  RouteID?: string;
  RouteName?: TdxNameType;
  SubRouteUID?: string;
  SubRouteID?: string;
  SubRouteName?: TdxNameType;
  Direction: number;
  Stops?: TdxStopOfRouteItem[];
}

export interface TdxServiceDay {
  Sunday?: number;
  Monday?: number;
  Tuesday?: number;
  Wednesday?: number;
  Thursday?: number;
  Friday?: number;
  Saturday?: number;
  NationalHolidays?: number;
}

export interface TdxSchedule {
  RouteUID: string;
  SubRouteUID?: string;
  Direction: number;
  Timetables?: Array<{
    TripID?: string;
    ServiceDay?: TdxServiceDay;
    StopTimes?: Array<{
      StopSequence?: number;
      StopUID?: string;
      ArrivalTime?: string;
      DepartureTime?: string;
    }>;
  }>;
  Frequencys?: Array<{
    ServiceDay?: TdxServiceDay;
    StartTime?: string;
    EndTime?: string;
    MinHeadwayMins?: number;
    MaxHeadwayMins?: number;
  }>;
}

export interface TdxEstimateItem {
  PlateNumb?: string;
  EstimateTime?: number;
  IsLastBus?: boolean;
}

export interface TdxEtaRecord {
  PlateNumb?: string;
  StopUID: string;
  StopID?: string;
  StopName?: TdxNameType;
  RouteUID?: string;
  RouteID?: string;
  RouteName?: TdxNameType;
  SubRouteUID?: string;
  SubRouteID?: string;
  SubRouteName?: TdxNameType;
  Direction?: number;
  EstimateTime?: number;
  StopSequence?: number;
  StopStatus?: number;
  NextBusTime?: string;
  Estimates?: TdxEstimateItem[];
  UpdateTime?: string;
}

export class TdxApiError extends Error {
  public readonly statusCode: number;
  public readonly detail: string;

  constructor(statusCode: number, message: string, detail = '') {
    super(message);
    this.name = 'TdxApiError';
    this.statusCode = statusCode;
    this.detail = detail;
  }
}

const TOKEN_URL =
  'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
const BASE_API = 'https://tdx.transportdata.tw/api/basic/v2/Bus';

export class TdxClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  public readonly rateLimiter: SlidingWindowRateLimiter;

  private cachedToken: string | null = null;
  private tokenExpiresAt = 0;

  constructor(
    clientId: string,
    clientSecret: string,
    rateLimiter = new SlidingWindowRateLimiter(5, 61_000)
  ) {
    this.clientId = clientId.trim();
    this.clientSecret = clientSecret.trim();
    this.rateLimiter = rateLimiter;
  }

  private async getAccessToken(): Promise<string> {
    if (!this.clientId || !this.clientSecret) {
      throw new TdxApiError(
        500,
        '尚未設定 TDX API 金鑰，請在 .env 填入 CLIENT_ID 與 CLIENT_SECRET'
      );
    }

    const now = Date.now();
    if (this.cachedToken && now < this.tokenExpiresAt - 5 * 60_000) {
      return this.cachedToken;
    }

    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.clientId,
        client_secret: this.clientSecret,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      if (res.status === 400 || res.status === 401) {
        throw new TdxApiError(
          401,
          'TDX API 金鑰驗證失敗（invalid_client），請確認 .env 中的 CLIENT_ID 與 CLIENT_SECRET 是否正確且已啟用',
          body
        );
      }
      throw new TdxApiError(res.status, `TDX 認證失敗 (HTTP ${res.status})`, body);
    }

    const json = (await res.json()) as { access_token: string; expires_in?: number };
    this.cachedToken = json.access_token;
    const expiresInSec = json.expires_in ?? 86400;
    this.tokenExpiresAt = now + expiresInSec * 1000;
    return this.cachedToken;
  }

  private async requestJson<T>(url: string): Promise<T> {
    this.rateLimiter.consume();
    const token = await this.getAccessToken();

    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    });

    if (res.status === 401) {
      // Clear token cache and retry once without double-charging if needed
      this.cachedToken = null;
      this.tokenExpiresAt = 0;
      throw new TdxApiError(401, 'TDX 存取權杖無效或已過期，請重新嘗試');
    }

    if (res.status === 429) {
      throw new TdxApiError(429, 'TDX API 回報超過頻率限制（每分鐘 5 次），請稍後再試');
    }

    if (!res.ok) {
      const body = await res.text();
      throw new TdxApiError(res.status, `TDX API 請求失敗 (HTTP ${res.status})`, body);
    }

    return (await res.json()) as T;
  }

  public async fetchAllRoutes(): Promise<TdxRoute[]> {
    return this.requestJson<TdxRoute[]>(
      `${BASE_API}/Route/City/Kaohsiung?$format=JSON`
    );
  }

  public async fetchAllStopsOfRoute(): Promise<TdxStopOfRoute[]> {
    return this.requestJson<TdxStopOfRoute[]>(
      `${BASE_API}/StopOfRoute/City/Kaohsiung?$format=JSON`
    );
  }

  public async fetchAllSchedules(): Promise<TdxSchedule[]> {
    return this.requestJson<TdxSchedule[]>(
      `${BASE_API}/Schedule/City/Kaohsiung?$format=JSON`
    );
  }

  public async fetchRouteEta(routeNameZh: string): Promise<TdxEtaRecord[]> {
    const encoded = encodeURIComponent(routeNameZh);
    return this.requestJson<TdxEtaRecord[]>(
      `${BASE_API}/EstimatedTimeOfArrival/City/Kaohsiung/${encoded}?$format=JSON`
    );
  }
}
