// .github/scripts/batch/step12-investor-daily.ts
//
// 코스피 전체 일별 투자자 순매수 수집 (단위: 억원).
//
// 기존 step2-investor-data 는 종목별 최근 5영업일 스냅숏을 stock_cache 에
// 덮어써 일별 이력이 남지 않습니다. 시황 판정과 백테스트에는 지수 전체의
// 일별 시계열이 필요하므로 별도 테이블 market_investor_daily 에 적재합니다.
//
// 파싱·수집 로직은 shared/market/sources/naver-investor.ts 에 있습니다.
// 이 step 은 그것을 호출해 DB 적재와 오류 보고만 담당합니다 —
// shared/market/ 은 배치(ESM)와 웹(번들러)이 함께 읽는 자족 모듈이라
// vitest 로 고정 문자열 테스트를 붙일 수 있는 위치가 그쪽뿐입니다.
//
// 마지막 적재일부터 오늘까지 다시 받으므로, 소스가 며칠 끊겼다가 복구되면
// 빈 기간이 다음 실행에서 저절로 채워집니다.
import { supabase } from '../shared/supabase.js';
import { log } from '../shared/logger.js';
import { fetchInvestorRange } from '../../../shared/market/sources/naver-investor.js';

/** 항상 다시 받는 최근 일수. 장중 잠정치를 확정치로 덮고 연휴도 넉넉히 덮는다. */
const REFRESH_DAYS = 14;
/** 한 번에 소급할 상한 (달력일). */
const MAX_BACKFILL_DAYS = 180;

/** KST(UTC+9) 기준 n일 전 날짜(YYYY-MM-DD). */
function kstDaysAgo(n: number): string {
  return new Date(Date.now() + 9 * 3600000 - n * 86400000).toISOString().slice(0, 10);
}

export async function runStep12InvestorDaily(): Promise<{ errors: string[]; collected: number }> {
  const errors: string[] = [];

  const { data: last, error: lastError } = await supabase
    .from('market_investor_daily')
    .select('date')
    .order('date', { ascending: false })
    .limit(1);
  if (lastError) {
    errors.push(`step12 마지막 적재일 조회: ${lastError.message}`);
    return { errors, collected: 0 };
  }

  const lastDate = (last?.[0]?.date as string | undefined) ?? kstDaysAgo(MAX_BACKFILL_DAYS);
  const recent = kstDaysAgo(REFRESH_DAYS);
  const oldest = kstDaysAgo(MAX_BACKFILL_DAYS);
  const wanted = lastDate < recent ? lastDate : recent;
  const from = wanted < oldest ? oldest : wanted;
  const to = kstDaysAgo(0);
  log('step12', `코스피 일별 수급 수집 시작 (${from} ~ ${to})`);

  const { rows, errors: fetchErrors } = await fetchInvestorRange(from, to);
  if (fetchErrors.length > 0) {
    errors.push(`step12 수급 ${fetchErrors.length}일 실패: ${fetchErrors[0]}`);
  }
  if (rows.length === 0) {
    // 14일 넘게 거래일이 하루도 없을 수는 없다 — 소스 이상이다.
    errors.push(`step12 수급 0건 (${from} ~ ${to})`);
    return { errors, collected: 0 };
  }

  const collectedAt = new Date().toISOString();
  const { error } = await supabase
    .from('market_investor_daily')
    .upsert(rows.map((r) => ({ ...r, collected_at: collectedAt })), { onConflict: 'date' });
  if (error) {
    errors.push(`step12 market_investor_daily upsert (${rows.length}건): ${error.message}`);
    log('step12', `upsert 오류: ${error.message}`);
    return { errors, collected: 0 };
  }

  log('step12', `완료: ${rows.length}일치 수급 적재`);
  return { errors, collected: rows.length };
}
