import { describe, it, expect } from 'vitest';
import { parseInvestorTrend, toNum, weekdaysBetween } from './naver-investor';

describe('parseInvestorTrend', () => {
  it('실측 응답에서 개인·외국인·기관 순매수를 뽑는다', () => {
    // 2026-12-28 실측 원문
    const json = { bizdate: '20260910', personalValue: '+3,802', foreignValue: '-26,217', institutionalValue: '+5,744' };
    expect(parseInvestorTrend(json, '20260910')).toEqual({
      date: '2026-09-10',
      individual_net: 3802,
      foreign_net: -26217,
      institution_net: 5744,
    });
  });

  it('휴장일의 0/0/0 은 수급 0 이 아니라 데이터 없음이다', () => {
    const json = { bizdate: '20261225', personalValue: '0', foreignValue: '0', institutionalValue: '0' };
    expect(parseInvestorTrend(json, '20261225')).toBeNull();
  });

  it('형식이 바뀌거나 다른 날짜가 오면 예외를 던진다', () => {
    expect(() => parseInvestorTrend({}, '20260910')).toThrow('형식 이상');
    expect(() => parseInvestorTrend(null, '20260910')).toThrow('형식 이상');
    const other = { bizdate: '20260909', personalValue: '1', foreignValue: '2', institutionalValue: '3' };
    expect(() => parseInvestorTrend(other, '20260910')).toThrow('형식 이상');
  });
});

describe('toNum', () => {
  it('부호·쉼표·유니코드 마이너스를 처리하고 빈 값은 null 이다', () => {
    expect(toNum('+15,421')).toBe(15421);
    expect(toNum('−1,000')).toBe(-1000);
    expect(toNum('')).toBeNull();
    expect(toNum('-')).toBeNull();
    expect(toNum(undefined)).toBeNull();
  });
});

describe('weekdaysBetween', () => {
  it('양끝을 포함하고 주말을 뺀다', () => {
    expect(weekdaysBetween('2026-12-24', '2026-12-28')).toEqual(['20261224', '20261225', '20261228']);
  });
});
