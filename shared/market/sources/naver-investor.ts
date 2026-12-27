/**
 * 코스피 전체 일별 투자자 순매수 수집 — 네이버 모바일 지수 API.
 *
 * https://m.stock.naver.com/api/index/KOSPI/trend?bizdate=YYYYMMDD
 *   → {"bizdate":"20260917","personalValue":"+3,020","foreignValue":"-22,546","institutionalValue":"+2,480"}
 *
 * 이 파일은 다른 파일을 import 하지 않습니다 (배치·웹 공유 제약).
 *
 * 이전 소스인 finance.naver.com/sise/investorDealTrendDay.naver 는 2026-09-18 부터
 * HTTP 410 으로 폐기됐습니다. 2025-06-02 ~ 2026-09-16 중 11영업일을 대조해 새 API 가
 * 기존 적재값과 개인·외국인·기관 모두 일치함을 확인했습니다 (단위 억원).
 *
 * 호출당 하루치만 오며, 휴장일·미래·개장 전 날짜는 오류가 아니라 세 값이 모두 "0" 으로
 * 옵니다. 그대로 저장하면 가짜 수급 0 이 쌓이므로 null 로 걸러냅니다.
 */

export interface InvestorRow {
  date: string;
  individual_net: number;
  foreign_net: number;
  institution_net: number;
}

/** 숫자 문자열을 억원 단위 숫자로. 쉼표와 부호를 처리한다. */
export function toNum(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[,\s]/g, '').replace(/−/g, '-');
  if (cleaned === '') return null;
  const v = Number(cleaned);
  return Number.isFinite(v) ? v : null;
}

/**
 * 하루치 응답을 파싱한다. 거래가 없는 날이면 null.
 * 형식이 다르거나 다른 날짜가 오면 예외 — 스펙 변경을 휴장일로 오인하지 않기 위함이다.
 */
export function parseInvestorTrend(json: unknown, bizdate: string): InvestorRow | null {
  const r = (json ?? {}) as Record<string, unknown>;
  const individual = toNum(r.personalValue);
  const foreign = toNum(r.foreignValue);
  const institution = toNum(r.institutionalValue);
  if (r.bizdate !== bizdate || individual === null || foreign === null || institution === null) {
    throw new Error(`네이버 수급 응답 형식 이상 (bizdate=${bizdate})`);
  }
  if (individual === 0 && foreign === 0 && institution === 0) return null;
  return {
    date: `${bizdate.slice(0, 4)}-${bizdate.slice(4, 6)}-${bizdate.slice(6, 8)}`,
    individual_net: individual,
    foreign_net: foreign,
    institution_net: institution,
  };
}

/** from~to(YYYY-MM-DD, 양끝 포함) 사이 평일을 YYYYMMDD 로 나열한다. */
export function weekdaysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end; t += 86400000) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    out.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  }
  return out;
}

async function fetchInvestorDay(bizdate: string): Promise<InvestorRow | null> {
  const res = await fetch(`https://m.stock.naver.com/api/index/KOSPI/trend?bizdate=${bizdate}`, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`네이버 수급 HTTP ${res.status} (bizdate=${bizdate})`);
  return parseInvestorTrend(await res.json(), bizdate);
}

/**
 * from~to 구간의 일별 수급을 오름차순으로 가져온다.
 * 실패한 날짜는 errors 로 돌려주고 나머지는 살린다.
 */
export async function fetchInvestorRange(
  from: string,
  to: string,
): Promise<{ rows: InvestorRow[]; errors: string[] }> {
  const rows: InvestorRow[] = [];
  const errors: string[] = [];
  const days = weekdaysBetween(from, to);
  const CONCURRENCY = 5;
  for (let i = 0; i < days.length; i += CONCURRENCY) {
    const settled = await Promise.allSettled(days.slice(i, i + CONCURRENCY).map(fetchInvestorDay));
    for (const s of settled) {
      if (s.status === 'rejected') {
        errors.push(s.reason instanceof Error ? s.reason.message : String(s.reason));
      } else if (s.value) {
        rows.push(s.value);
      }
    }
  }
  return { rows, errors };
}
