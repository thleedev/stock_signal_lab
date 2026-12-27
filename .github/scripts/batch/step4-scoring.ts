import { supabase } from '../shared/supabase.js';
import { log } from '../shared/logger.js';
import { calcCompositeScore } from '../../../web/src/lib/scoring/composite-score.js';

const SCORE_CHUNK = 200; // 스코어 upsert 청크 크기
// 90일 = 최대 65거래일. 15종목 × 65행 = 975행으로 Supabase max_rows(1000) 아래에 머문다.
const PRICE_SYMBOLS = 15;
const PRICE_CONCURRENCY = 6;

// ─── 우선주 보정 헬퍼 ──────────────────────────────────────────────────────
/**
 * 한국 우선주 판별: 6자리 종목코드 마지막 자리가 '5' 또는 '7'
 * 예) 005935(삼성전자우), 000155(두산우), 000257(삼성물산우)
 *
 * 네이버 API는 아래 지표를 본주와 동일하게 반환함 → 수정 필요:
 *   - target_price (consensusInfo.priceTargetMean): 본주 애널리스트 목표주가 그대로
 *   - invest_opinion (consensusInfo.recommMean): 본주 투자의견 그대로
 *
 * 아래 지표는 네이버가 이미 우선주 현재가 기준으로 계산해 반환함 → 수정 불필요:
 *   - per (= 우선주 현재가 / EPS)  ✅
 *   - pbr (= 우선주 현재가 / BPS)  ✅
 *   - cnsPer (= 우선주 현재가 / cnsEps) ✅
 *   - dividendYieldRatio           ✅
 *   - highPriceOf52Weeks / lowPriceOf52Weeks (우선주 자체 52주 고저가) ✅
 */
function isPreferredStock(symbol: string): boolean {
  const last = symbol[5];
  return last === '5' || last === '7';
}

/**
 * 우선주 코드에서 본주 코드 추출
 * 예) 005935 → 005930, 000155 → 000150, 000257 → 000250
 */
function getParentSymbol(symbol: string): string {
  return symbol.slice(0, 5) + '0';
}

/**
 * Step 4: 통합 점수 계산
 * stock_cache + daily_prices + stock_dart_info + signals 를 조합하여
 * calcCompositeScore 엔진으로 종목별 점수를 계산한 뒤 stock_scores 에 저장한다.
 */
export async function runStep4Scoring(opts: { date: string }): Promise<{ scored: number; errors: string[] }> {
  const { date } = opts;
  log('step4', `점수 계산 시작 date=${date}`);
  const errors: string[] = [];
  let scored = 0;

  try {
    // 기본 캐시 데이터 전체 조회 - Supabase max_rows(1000) 우회를 위해 페이지네이션
    const COLS = 'symbol, name, market, current_price, price_change_pct, per, pbr, roe, forward_per, target_price, invest_opinion, dividend_yield, high_52w, low_52w, foreign_net_qty, institution_net_qty, foreign_net_5d, institution_net_5d, foreign_streak, institution_streak, short_sell_ratio, market_cap, is_managed, volume, float_shares, signal_count_30d, latest_signal_price, latest_signal_date';
    const cacheRows: Record<string, unknown>[] = [];
    let from = 0;
    const PAGE = 1000;
    while (true) {
      const { data, error } = await supabase
        .from('stock_cache')
        .select(COLS)
        .not('current_price', 'is', null)
        .range(from, from + PAGE - 1);
      if (error) throw new Error(`stock_cache 조회 실패: ${error.message}`);
      if (!data || data.length === 0) break;
      cacheRows.push(...(data as Record<string, unknown>[]));
      if (data.length < PAGE) break;
      from += PAGE;
    }

    if (cacheRows.length === 0) throw new Error('stock_cache 조회 결과 없음');
    log('step4', `${cacheRows.length}종목 기본 데이터 조회 완료`);

    // O(1) 조회용 Map 빌드 (우선주 목표주가 보정 시 본주 데이터 참조에 사용)
    const cacheMap = new Map<string, Record<string, unknown>>();
    for (const r of cacheRows) cacheMap.set(r.symbol as string, r);

    // DART 재무/공시 데이터 전체 조회 후 Map 으로 변환
    const { data: dartRows } = await supabase
      .from('stock_dart_info')
      .select('symbol, has_recent_cbw, major_shareholder_pct, major_shareholder_delta, audit_opinion, has_treasury_buyback');
    const dartMap = new Map((dartRows ?? []).map(r => [r.symbol as string, r]));

    // 최근 30일 매수 시그널 조회 후 종목별 source 목록으로 집계
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const { data: signalRows } = await supabase
      .from('signals')
      .select('symbol, source, timestamp')
      .in('signal_type', ['BUY', 'BUY_FORECAST'])
      .gte('timestamp', `${thirtyDaysAgo}T00:00:00+09:00`);

    // 종목별 30일 신호 소스 목록
    const signalSourceMap = new Map<string, string[]>();
    // 종목별 오늘(batch date) 신호 소스 수
    const todaySignalCountMap = new Map<string, Set<string>>();

    for (const s of signalRows ?? []) {
      const sym = s.symbol as string;
      // 30일 소스 목록
      const arr = signalSourceMap.get(sym) ?? [];
      if (s.source && !arr.includes(s.source as string)) arr.push(s.source as string);
      signalSourceMap.set(sym, arr);
      // 오늘 신호인지 확인 (timestamp 앞 10자리 = YYYY-MM-DD)
      const sigDate = String(s.timestamp ?? '').slice(0, 10);
      if (sigDate === date && s.source) {
        const set = todaySignalCountMap.get(sym) ?? new Set<string>();
        set.add(s.source as string);
        todaySignalCountMap.set(sym, set);
      }
    }

    const symbols = cacheRows.map(r => r.symbol as string);
    const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);

    // 종목 묶음별로 (symbol, date) 인덱스를 타고 읽는다.
    // 이전에는 90일치 약 21만 행을 날짜순 offset 으로 넘겨 읽었는데, 페이지마다 전체를
    // 훑고 정렬해 statement timeout 이 났고, 동일 날짜 안의 순서가 정해지지 않아
    // 페이지 경계에서 행이 중복·누락될 수 있었다.
    const priceMap = new Map<string, { date: string; open: number; high: number; low: number; close: number; volume: number }[]>();
    const loadPrices = async (chunk: string[]) => {
      const { data, error } = await supabase
        .from('daily_prices')
        .select('symbol, date, open, high, low, close, volume')
        .in('symbol', chunk)
        .gte('date', since)
        .order('symbol', { ascending: true })
        .order('date', { ascending: true });
      if (error) throw new Error(`daily_prices 조회 실패: ${error.message}`);
      if ((data ?? []).length >= 1000) throw new Error('daily_prices 조회가 1000행 상한에 닿아 잘렸을 수 있음');
      for (const p of data ?? []) {
        const arr = priceMap.get(p.symbol as string) ?? [];
        arr.push({
          date: p.date as string,
          open: Number(p.open),
          high: Number(p.high),
          low: Number(p.low),
          close: Number(p.close),
          volume: Number(p.volume),
        });
        priceMap.set(p.symbol as string, arr);
      }
    };
    const priceChunks: string[][] = [];
    for (let i = 0; i < symbols.length; i += PRICE_SYMBOLS) priceChunks.push(symbols.slice(i, i + PRICE_SYMBOLS));
    for (let i = 0; i < priceChunks.length; i += PRICE_CONCURRENCY) {
      await Promise.all(priceChunks.slice(i, i + PRICE_CONCURRENCY).map(loadPrices));
    }
    log('step4', `일봉 데이터 로드 완료: ${priceMap.size}종목`);

    // 200종목 단위 청크로 스코어 계산 및 upsert
    for (let i = 0; i < symbols.length; i += SCORE_CHUNK) {
      const chunk = symbols.slice(i, i + SCORE_CHUNK);
      const scoreRows: Record<string, unknown>[] = [];

      for (const symbol of chunk) {
        const cache = cacheRows.find(r => r.symbol === symbol);
        if (!cache) continue;

        const prices = priceMap.get(symbol) ?? []; // oldest-first
        const dart: Record<string, unknown> = dartMap.get(symbol) ?? {};
        const signalSources = signalSourceMap.get(symbol) ?? [];
        const todaySourceCount = todaySignalCountMap.get(symbol)?.size ?? 0;

        // latestSignalDaysAgo 계산
        const latestSignalDateStr = (cache.latest_signal_date as string) ?? null;
        const latestSignalDaysAgo = latestSignalDateStr
          ? Math.floor((Date.now() - new Date(latestSignalDateStr).getTime()) / 86400000)
          : null;

        // 당일/20일평균 거래대금 계산 (최신일 = prices 배열 마지막 항목)
        const todayPrice = prices[prices.length - 1];
        const dailyTradingValue = todayPrice ? todayPrice.close * todayPrice.volume : null;
        const avgTradingValue20d = prices.length >= 20
          ? prices.slice(-20).reduce((s, p) => s + p.close * p.volume, 0) / 20
          : null;

        // 회전율 계산
        const floatShares = (cache.float_shares as number) ?? null;
        const turnoverRate = todayPrice && floatShares && floatShares > 0
          ? (todayPrice.volume / floatShares) * 100
          : null;

        // ── 우선주 지표 보정 ────────────────────────────────────────────────
        // target_price: 본주 목표주가 × (우선주 현재가 / 본주 현재가) 로 환산
        // invest_opinion: 우선주에 대한 별도 애널리스트 커버 없으므로 null 처리
        let effectiveTargetPrice: number | null = (cache.target_price as number) ?? null;
        let effectiveInvestOpinion: number | null = (cache.invest_opinion as number) ?? null;

        if (isPreferredStock(symbol)) {
          const parentSymbol = getParentSymbol(symbol);
          const parentCache = cacheMap.get(parentSymbol);
          const prefPrice = (cache.current_price as number) ?? null;
          const commonPrice = (parentCache?.current_price as number) ?? null;
          const commonTarget = (parentCache?.target_price as number) ?? null;

          if (parentCache && prefPrice && commonPrice > 0 && commonTarget) {
            // 비율 보정: 우선주 목표주가 = 본주 목표주가 × (우선주 가격 / 본주 가격)
            effectiveTargetPrice = Math.round(commonTarget * (prefPrice / commonPrice));
          } else {
            // 본주 데이터 없으면 목표주가 제거 (잘못된 값 반영 방지)
            effectiveTargetPrice = null;
          }

          // 우선주는 애널리스트 별도 커버 없음 → 투자의견 null
          effectiveInvestOpinion = null;
        }

        // 통합 점수 엔진 실행 (balanced 스타일)
        const result = calcCompositeScore({
          prices,
          high52w: (cache.high_52w as number) ?? null,
          low52w: (cache.low_52w as number) ?? null,
          foreignStreak: (cache.foreign_streak as number) ?? null,
          institutionStreak: (cache.institution_streak as number) ?? null,
          foreignNetQty: (cache.foreign_net_qty as number) ?? null,
          institutionNetQty: (cache.institution_net_qty as number) ?? null,
          foreignNet5d: (cache.foreign_net_5d as number) ?? null,
          institutionNet5d: (cache.institution_net_5d as number) ?? null,
          shortSellRatio: (cache.short_sell_ratio as number) ?? null,
          currentPrice: (cache.current_price as number) ?? null,
          targetPrice: effectiveTargetPrice,
          forwardPer: (cache.forward_per as number) ?? null,
          per: (cache.per as number) ?? null,
          pbr: (cache.pbr as number) ?? null,
          roe: (cache.roe as number) ?? null,
          dividendYield: (cache.dividend_yield as number) ?? null,
          investOpinion: effectiveInvestOpinion,
          todaySourceCount,
          daysSinceLastSignal: latestSignalDaysAgo,
          recentCount30d: (cache.signal_count_30d as number) ?? 0,
          lastSignalPrice: (cache.latest_signal_price as number) ?? null,
          marketCap: (cache.market_cap as number) ?? null,
          isManaged: (cache.is_managed as boolean) ?? false,
          hasRecentCbw: (dart.has_recent_cbw as boolean) ?? false,
          auditOpinion: (dart.audit_opinion as string) ?? null,
          majorShareholderPct: (dart.major_shareholder_pct as number) ?? null,
          majorShareholderDelta: (dart.major_shareholder_delta as number) ?? null,
          hasTreasuryBuyback: (dart.has_treasury_buyback as boolean) ?? false,
          dailyTradingValue,
          avgTradingValue20d,
          turnoverRate,
        }, 'balanced');

        // score_risk: calcRiskScore는 음수 반환 → 0~100 양수 스케일로 변환
        const scoreRisk = Math.min(100, Math.abs(result.score_risk));

        // 전일 종가: 오름차순 배열에서 끝에서 두 번째 항목
        const prevClose = prices.length >= 2
          ? prices[prices.length - 2].close
          : (cache.current_price as number) ?? 0;

        scoreRows.push({
          symbol,
          scored_at: date,
          prev_close: prevClose,
          score_value: result.score_valuation,
          score_growth: result.score_valuation,
          score_supply: result.score_supply,
          score_momentum: result.score_technical,
          score_reversal: result.score_reversal,
          score_risk: scoreRisk,
          score_signal: result.score_signal,
          score_total: result.score_total,
          checklist_tech_pass:  result.checklist_tech_pass,
          checklist_tech_total: result.checklist_tech_total,
          checklist_sup_pass:   result.checklist_sup_pass,
          checklist_sup_total:  result.checklist_sup_total,
          checklist_val_pass:   result.checklist_val_pass,
          checklist_val_total:  result.checklist_val_total,
          checklist_sig_pass:   result.checklist_sig_pass,
          checklist_sig_total:  result.checklist_sig_total,
          updated_at: new Date().toISOString(),
        });
      }

      if (scoreRows.length > 0) {
        const { error } = await supabase
          .from('stock_scores')
          .upsert(scoreRows, { onConflict: 'symbol' });
        if (error) errors.push(`step4 upsert chunk ${i}: ${error.message}`);
        else scored += scoreRows.length;
      }

      // 청크마다 진행 상황 로그
      if ((i / SCORE_CHUNK) % 5 === 0) {
        log('step4', `진행 ${Math.min(i + SCORE_CHUNK, symbols.length)}/${symbols.length} scored=${scored}`);
      }
    }

    log('step4', `완료: ${scored}종목 점수 저장`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    errors.push(`step4 오류: ${msg}`);
    log('step4', `실패: ${msg}`);
  }

  return { scored, errors };
}
