import { describe, it, expect } from 'vitest';
import { parseNaverBondPrices } from './naver-bond';

describe('parseNaverBondPrices', () => {
  it('날짜와 종가 수익률을 뽑는다', () => {
    // 2026-12-28 실측 응답에서 발췌
    const json = {
      isSuccess: true,
      result: [
        { localTradedAt: '2026-12-24T15:49:53+09:00', closePrice: '3.4560', fluctuations: '-0.0100' },
        { localTradedAt: '2026-12-23T16:17:51+09:00', closePrice: '3.4660', fluctuations: '-0.0090' },
      ],
    };
    expect(parseNaverBondPrices(json)).toEqual([
      { date: '2026-12-24', value: 3.456 },
      { date: '2026-12-23', value: 3.466 },
    ]);
  });

  it('값이 비었거나 형식이 다르면 건너뛴다', () => {
    expect(parseNaverBondPrices({ result: [null, { localTradedAt: '2026-12-24', closePrice: '-' }] })).toEqual([]);
    expect(parseNaverBondPrices({ result: 'getBondClosingPrices.pageSize: ...' })).toEqual([]);
    expect(parseNaverBondPrices(null)).toEqual([]);
  });
});
