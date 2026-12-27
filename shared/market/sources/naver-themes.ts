/**
 * 네이버 테마 목록·구성 종목 — 모바일 API.
 *
 * 이전 소스인 finance.naver.com/sise/theme.naver 는 2026-09-10 경 새 사이트로
 * 이전(302)돼, HTML 파서가 오류 없이 0건을 내며 수집이 조용히 멈췄습니다.
 * 그래서 여기서는 형식이 다르거나 0건이면 예외를 던집니다.
 *
 * 이 파일은 다른 파일을 import 하지 않습니다 (배치·웹 공유 제약).
 */

export interface ThemeSummary {
  theme_id: string;
  theme_name: string;
  avg_change_pct: number;
  stock_count: number;
}

export interface ThemeStock {
  symbol: string;
  name: string;
  change_pct: number;
  /** 시세 기준일 (YYYY-MM-DD). 휴장일에 돌아도 직전 거래일이 온다 */
  traded_on: string | null;
}

const API = 'https://m.stock.naver.com/api/stocks/theme';
const PAGE_SIZE = 100;

export function parseThemePage(json: unknown): { themes: ThemeSummary[]; total: number } {
  const j = json as { groups?: Array<Record<string, unknown>>; totalCount?: number } | null;
  if (!Array.isArray(j?.groups)) throw new Error('네이버 테마 목록 응답 형식 이상');
  const themes: ThemeSummary[] = [];
  for (const g of j.groups) {
    const change = parseFloat(String(g.changeRate ?? ''));
    if (g.no == null || !g.name || !Number.isFinite(change)) continue;
    themes.push({
      theme_id: String(g.no),
      theme_name: String(g.name),
      avg_change_pct: change,
      stock_count: Number(g.totalCount) || 0,
    });
  }
  return { themes, total: Number(j.totalCount) || 0 };
}

export function parseThemeStocks(json: unknown): { stocks: ThemeStock[]; total: number } {
  const j = json as { stocks?: Array<Record<string, unknown>>; totalCount?: number } | null;
  if (!Array.isArray(j?.stocks)) throw new Error('네이버 테마 종목 응답 형식 이상');
  const stocks: ThemeStock[] = [];
  for (const s of j.stocks) {
    const change = parseFloat(String(s.fluctuationsRatio ?? ''));
    if (!s.itemCode || !Number.isFinite(change)) continue;
    const day = String(s.localTradedAt ?? '').slice(0, 10);
    stocks.push({
      symbol: String(s.itemCode),
      name: String(s.stockName ?? s.itemCode),
      change_pct: change,
      traded_on: /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
    });
  }
  return { stocks, total: Number(j.totalCount) || 0 };
}

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`네이버 테마 HTTP ${res.status}: ${url}`);
  return res.json();
}

/** 전체 테마를 등락률 내림차순으로 반환한다. */
export async function fetchThemes(): Promise<ThemeSummary[]> {
  const byId = new Map<string, ThemeSummary>();
  for (let page = 1; page <= 10; page++) {
    const { themes, total } = parseThemePage(await getJson(`${API}?page=${page}&pageSize=${PAGE_SIZE}`));
    for (const t of themes) byId.set(t.theme_id, t);
    if (themes.length === 0 || page * PAGE_SIZE >= total) break;
  }
  if (byId.size === 0) throw new Error('네이버 테마 목록 0건');
  return [...byId.values()].sort((a, b) => b.avg_change_pct - a.avg_change_pct);
}

export async function fetchThemeStocks(themeId: string): Promise<ThemeStock[]> {
  const bySymbol = new Map<string, ThemeStock>();
  for (let page = 1; page <= 10; page++) {
    const { stocks, total } = parseThemeStocks(
      await getJson(`${API}/${encodeURIComponent(themeId)}?page=${page}&pageSize=${PAGE_SIZE}`),
    );
    for (const s of stocks) bySymbol.set(s.symbol, s);
    if (stocks.length === 0 || page * PAGE_SIZE >= total) break;
  }
  return [...bySymbol.values()];
}
