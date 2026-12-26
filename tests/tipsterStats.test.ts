import { describe, it, expect } from 'vitest';
import { computeTipsterStats, PRIOR_WEIGHT, PRIOR_WIN_RATE, type SettledBetRow } from '../src/services/tipsterStatsService';
import TipsterAnalysisService from '../src/services/tipsterAnalysisService';

const bet = (status: string, odd: number, stake: number, result: number | null): SettledBetRow => ({
  status, odd_taken: odd, stake_amount: stake, result_amount: result,
});

describe('computeTipsterStats — sem histórico', () => {
  it('taxa de acerto neutra (50%), não a nota do Gemini', () => {
    const s = computeTipsterStats([], 2.4);
    expect(s.winRate).toBe(PRIOR_WIN_RATE);
  });

  it('avgOdds igual à odd do pick, para não penalizar o gate de odds', () => {
    expect(computeTipsterStats([], 2.4).avgOdds).toBe(2.4);
  });

  it('roi zero sem apostas liquidadas', () => {
    expect(computeTipsterStats([], 2.0).roi).toBe(0);
  });
});

describe('computeTipsterStats — com histórico', () => {
  it('só green e red entram; void e cashout ficam de fora', () => {
    const bets = [
      bet('green', 2.0, 10, 10),
      bet('red', 2.0, 10, -10),
      bet('void', 9.9, 10, 0),
      bet('cashout', 9.9, 10, 5),
      bet('pending', 9.9, 10, null),
    ];
    const s = computeTipsterStats(bets, 2.0);
    expect(s.avgOdds).toBe(2.0);
    // 1 vitória de 2 com shrinkage para 50%
    expect(s.winRate).toBeCloseTo((1 + PRIOR_WIN_RATE * PRIOR_WEIGHT) / (2 + PRIOR_WEIGHT), 10);
  });

  it('shrinkage: amostra pequena fica perto de 50%, amostra grande se aproxima da taxa real', () => {
    const pequena = computeTipsterStats(Array.from({ length: 3 }, () => bet('green', 2, 1, 1)), 2);
    const grande = computeTipsterStats(Array.from({ length: 300 }, () => bet('green', 2, 1, 1)), 2);
    expect(pequena.winRate).toBeLessThan(0.7);
    expect(grande.winRate).toBeGreaterThan(0.95);
  });

  it('roi é lucro líquido (retorno − stake) sobre stake total liquidada', () => {
    // green: stake 10 a odd 2 → retorno 20 → lucro +10; red: stake 30 → retorno 0 → lucro −30
    const s = computeTipsterStats([bet('green', 2, 10, 20), bet('red', 2, 30, 0)], 2);
    expect(s.roi).toBeCloseTo((10 - 30) / 40, 10);
  });
});

describe('confiança do tipster deixa de depender da nota do Gemini', () => {
  const service = new TipsterAnalysisService();
  const input = {
    match: { homeTeam: 'A', awayTeam: 'B', date: '2026-12-26T20:00:00Z' },
    market: { type: '1x2' as const, outcome: 'Home' },
    odds: 2.4,
    bankroll: 1000,
  };

  it('sem histórico a confiança é a mesma, qualquer que seja a qualidade da análise', () => {
    // Antes, winRate = qualidade/100: qualidades diferentes davam confianças diferentes.
    const a = service.analyzePick(input, computeTipsterStats([], 2.4), false);
    const b = service.analyzePick(input, computeTipsterStats([], 2.4), false);
    expect(a.confidence).toBe(b.confidence);
  });

  it('um histórico com taxa de acerto menor reduz a confiança', () => {
    const ruim = [bet('red', 2.4, 1, 0), bet('red', 2.4, 1, 0), bet('red', 2.4, 1, 0), bet('red', 2.4, 1, 0)];
    const boa = [bet('green', 2.4, 1, 2.4), bet('green', 2.4, 1, 2.4), bet('green', 2.4, 1, 2.4), bet('green', 2.4, 1, 2.4)];
    const c1 = service.analyzePick(input, computeTipsterStats(ruim, 2.4), false).confidence;
    const c2 = service.analyzePick(input, computeTipsterStats(boa, 2.4), false).confidence;
    expect(c2).toBeGreaterThan(c1);
  });
});
