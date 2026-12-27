// .github/scripts/batch/step10-crawl-themes.ts
import { SupabaseClient } from '@supabase/supabase-js';
import { fetchThemes, fetchThemeStocks, type ThemeStock } from '../../../shared/market/sources/naver-themes.js';

interface StockInTheme extends ThemeStock {
  theme_id: string;
}

/**
 * 구성 종목까지 저장할 상위 테마 수. 이전 소스가 1페이지(40개)만 주던 것과 같은 폭이다.
 * 전체 264개의 종목을 매일 쌓으면 무료 DB 용량(500MB)을 빠르게 소진한다.
 */
const DETAIL_THEMES = 40;

/**
 * 네이버 테마 전체의 등락률과, 상위 테마의 구성 종목을 수집한다.
 * 실패는 예외로 알린다 — 호출부(index.ts)가 배치 오류로 기록한다.
 */
export async function crawlThemes(supabase: SupabaseClient): Promise<void> {
  console.log('[step10] 네이버 테마 수집 시작');

  // Step A: 테마 목록 수집 (등락률 내림차순)
  const themes = await fetchThemes();
  const detailThemes = themes.slice(0, DETAIL_THEMES);
  console.log(`[step10] 테마 ${themes.length}개 수집`);

  // Step B: 상위 테마의 종목 수집 (동시성 제한: 5개씩)
  const allStocks: StockInTheme[] = [];
  const failures: string[] = [];
  const CHUNK = 5;
  for (let i = 0; i < detailThemes.length; i += CHUNK) {
    const chunk = detailThemes.slice(i, i + CHUNK);
    const results = await Promise.allSettled(chunk.map((t) => fetchThemeStocks(t.theme_id)));
    results.forEach((res, j) => {
      if (res.status === 'fulfilled') {
        allStocks.push(...res.value.map((s) => ({ ...s, theme_id: chunk[j].theme_id })));
      } else {
        failures.push(`${chunk[j].theme_name}: ${(res.reason as Error).message}`);
      }
    });
    await new Promise((r) => setTimeout(r, 200));
  }

  // 저장 날짜는 실행일이 아니라 시세 기준일이다. 휴장일 실행이나 자정을 넘긴 지연 실행이
  // 직전 거래일 시세를 새 날짜로 복제하지 않게 한다.
  const tradedOn = allStocks.map((s) => s.traded_on).filter((d): d is string => d !== null).sort().pop();
  if (!tradedOn) throw new Error('테마 종목에서 시세 기준일을 찾지 못함');

  // Step C: momentum_score 정규화 (min-max)
  const changePcts = themes.map((t) => t.avg_change_pct);
  const minPct = Math.min(...changePcts);
  const maxPct = Math.max(...changePcts);
  const span = maxPct - minPct || 1;

  const themeRows = themes.map((t) => {
    const momentum_score = Math.round(((t.avg_change_pct - minPct) / span) * 100 * 10) / 10;
    return {
      theme_id: t.theme_id,
      theme_name: t.theme_name,
      avg_change_pct: t.avg_change_pct,
      top_change_pct: null as number | null,
      stock_count: t.stock_count,
      momentum_score,
      is_hot: false,
      date: tradedOn,
      updated_at: new Date().toISOString(),
    };
  });

  // is_hot = 상위 40개 중 10%(4개). 전체 264개의 10% 로 넓히면 과열 배지가 흔해져 의미를 잃는다.
  const sortedScores = [...themeRows].sort((a, b) => (b.momentum_score ?? 0) - (a.momentum_score ?? 0));
  const hotCount = Math.max(1, Math.ceil(detailThemes.length * 0.1));
  const hotIds = new Set(sortedScores.slice(0, hotCount).map((t) => t.theme_id));
  themeRows.forEach((t) => { if (hotIds.has(t.theme_id)) t.is_hot = true; });

  // Step D: 주도주 판별 (stock_cache 데이터 활용)
  // max_rows(1000) 때문에 나눠 읽는다.
  type CacheRow = {
    symbol: string;
    volume: number | null;
    current_price: number | null;
    foreign_net_qty: number | null;
    institution_net_qty: number | null;
  };
  const cacheMap = new Map<string, CacheRow>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('stock_cache')
      .select('symbol, volume, current_price, foreign_net_qty, institution_net_qty')
      .order('symbol', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`stock_cache 조회 실패: ${error.message}`);
    for (const c of (data ?? []) as CacheRow[]) cacheMap.set(c.symbol, c);
    if ((data ?? []).length < 1000) break;
  }
  const avgTurnover =
    [...cacheMap.values()].reduce((sum, c) => sum + (c.volume ?? 0) * (c.current_price ?? 0), 0) /
    Math.max(cacheMap.size, 1);

  const leaderSymbols = new Set<string>();
  const themeGrouped = new Map<string, StockInTheme[]>();
  for (const s of allStocks) {
    if (!themeGrouped.has(s.theme_id)) themeGrouped.set(s.theme_id, []);
    themeGrouped.get(s.theme_id)!.push(s);
  }

  for (const [, stocks] of themeGrouped) {
    const sorted = [...stocks].sort((a, b) => b.change_pct - a.change_pct);
    const top30Count = Math.max(1, Math.ceil(sorted.length * 0.3));
    const top30 = new Set(sorted.slice(0, top30Count).map((s) => s.symbol));

    for (const stock of stocks) {
      const cache = cacheMap.get(stock.symbol);
      const myTurnover = (cache?.volume ?? 0) * (cache?.current_price ?? 0);
      const volumeSurge = myTurnover > avgTurnover * 1.5;
      const smartMoney =
        (cache?.foreign_net_qty ?? 0) > 0 || (cache?.institution_net_qty ?? 0) > 0;
      const priceTop = top30.has(stock.symbol);

      const conditionsMet = [priceTop, volumeSurge, smartMoney].filter(Boolean).length;
      if (conditionsMet >= 2) leaderSymbols.add(stock.symbol);
    }
  }

  // Step E: DB 저장
  const { error: themeErr } = await supabase
    .from('stock_themes')
    .upsert(themeRows, { onConflict: 'theme_id,date' });
  if (themeErr) throw new Error(`stock_themes 저장 실패: ${themeErr.message}`);

  const stockRows = allStocks.map((s) => ({
    theme_id: s.theme_id,
    symbol: s.symbol,
    name: s.name,
    change_pct: s.change_pct,
    is_leader: leaderSymbols.has(s.symbol),
    date: tradedOn,
  }));

  const BATCH = 500;
  for (let i = 0; i < stockRows.length; i += BATCH) {
    const { error } = await supabase
      .from('theme_stocks')
      .upsert(stockRows.slice(i, i + BATCH), { onConflict: 'theme_id,symbol,date' });
    if (error) failures.push(`theme_stocks 저장: ${error.message}`);
  }

  console.log(
    `[step10] 완료 — 테마 ${themeRows.length}개, 종목 ${stockRows.length}건, 주도주 ${leaderSymbols.size}개`
  );

  if (failures.length > 0) throw new Error(`일부 실패 ${failures.length}건 — ${failures[0]}`);
}
