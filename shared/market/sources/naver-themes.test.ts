import { describe, it, expect } from 'vitest';
import { parseThemePage, parseThemeStocks } from './naver-themes';

// 2026-12-28 실측 응답에서 발췌
describe('parseThemePage', () => {
  it('테마 번호·이름·등락률·종목 수를 뽑는다', () => {
    const json = {
      groups: [
        { no: 99, name: '지능형로봇/인공지능(AI)', totalCount: 73, changeRate: '3.53' },
        { no: 445, name: '2차전지(장비)', totalCount: 46, changeRate: '-0.71' },
      ],
      totalCount: 264,
    };
    expect(parseThemePage(json)).toEqual({
      themes: [
        { theme_id: '99', theme_name: '지능형로봇/인공지능(AI)', avg_change_pct: 3.53, stock_count: 73 },
        { theme_id: '445', theme_name: '2차전지(장비)', avg_change_pct: -0.71, stock_count: 46 },
      ],
      total: 264,
    });
  });

  it('형식이 바뀌면 0건으로 넘기지 않고 예외를 던진다', () => {
    expect(() => parseThemePage({})).toThrow('형식 이상');
    expect(() => parseThemePage(null)).toThrow('형식 이상');
  });
});

describe('parseThemeStocks', () => {
  it('영문이 섞인 종목코드와 기준일을 처리한다', () => {
    const json = {
      stocks: [
        { itemCode: '0158J0', stockName: '제논', fluctuationsRatio: '203.13', localTradedAt: '2026-12-24T20:20:21+09:00' },
        { itemCode: '000001', stockName: '정지', fluctuationsRatio: 'N/A', localTradedAt: '' },
      ],
      totalCount: 2,
    };
    expect(parseThemeStocks(json).stocks).toEqual([
      { symbol: '0158J0', name: '제논', change_pct: 203.13, traded_on: '2026-12-24' },
    ]);
  });

  it('형식이 바뀌면 예외를 던진다', () => {
    expect(() => parseThemeStocks({ error: 1 })).toThrow('형식 이상');
  });
});
