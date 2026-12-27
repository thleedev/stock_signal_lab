/**
 * 네이버 채권 일별 시세 — 국고채 3년(KR3YT=RR) 등.
 *
 * https://m.stock.naver.com/front-api/marketIndex/prices?category=bond&reutersCode=...&page=N&pageSize=60
 *
 * 이전 소스인 finance.naver.com/marketindex/interestDailyQuote.naver 는 2026-09-17 부터
 * HTTP 410 으로 폐기됐습니다. 새 API 는 고시 기준이 달라 기존 적재값과 약 0.02%p 안팎
 * 차이가 납니다 (2026-08-25 ~ 09-16 대조). 임계값 간격(0.6%p 이상)에 비해 작아 이어 씁니다.
 *
 * pageSize 는 10~60 만 허용되고 최신이 1페이지입니다.
 */

export interface BondPoint {
  date: string;
  value: number;
}

const PAGE_SIZE = 60;

export function parseNaverBondPrices(json: unknown): BondPoint[] {
  const rows = (json as { result?: unknown } | null)?.result;
  if (!Array.isArray(rows)) return [];
  const out: BondPoint[] = [];
  for (const r of rows as Array<Record<string, unknown> | null>) {
    const date = String(r?.localTradedAt ?? '').slice(0, 10);
    const value = parseFloat(String(r?.closePrice ?? ''));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(value)) continue;
    out.push({ date, value });
  }
  return out;
}

/** fromDate(YYYY-MM-DD) 이후의 일별 수익률을 오름차순으로 반환합니다. */
export async function fetchNaverBondDaily(
  code: string,
  fromDate: string,
  opts?: { maxPages?: number },
): Promise<BondPoint[]> {
  const maxPages = opts?.maxPages ?? 5;
  const byDate = new Map<string, BondPoint>();

  for (let page = 1; page <= maxPages; page++) {
    const url =
      `https://m.stock.naver.com/front-api/marketIndex/prices?category=bond` +
      `&reutersCode=${encodeURIComponent(code)}&page=${page}&pageSize=${PAGE_SIZE}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`네이버 채권 ${code} HTTP ${res.status}`);
    const points = parseNaverBondPrices(await res.json());
    if (page === 1 && points.length === 0) throw new Error(`네이버 채권 ${code} 파싱 0건`);
    for (const p of points) byDate.set(p.date, p);
    if (points.length < PAGE_SIZE || points[points.length - 1].date <= fromDate) break;
  }

  return [...byDate.values()]
    .filter((p) => p.date >= fromDate)
    .sort((a, b) => a.date.localeCompare(b.date));
}
