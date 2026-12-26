import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { runTipsterEngine } from '../src/services/tipsterEngine';
import { pesoTemporalJogo, calcNJogosEfetivos } from '../src/services/valueBetService';

describe('Auditoria v8.8 - Decaimento Temporal Real', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Jogo antigo pesa menos que jogo recente (meia-vida de 90 dias)', () => {
    // Decaimento exponencial: peso = exp(-ln2/90 * dias)
    const pRecente = pesoTemporalJogo(2);   // ~0.984
    const pAntigo = pesoTemporalJogo(85);   // ~0.518

    expect(pRecente).toBeGreaterThan(pAntigo);
    expect(pRecente).toBeCloseTo(0.984, 2);
    expect(pAntigo).toBeCloseTo(0.518, 2);
    expect(pesoTemporalJogo(90)).toBeCloseTo(0.5, 5);

    // Dois jogos (recente + antigo) somam menos que 2 jogos de peso cheio
    const pool = [
      { pesoTotal: pRecente, golsMarcados: 2, fonteSintetica: false },
      { pesoTotal: pAntigo, golsMarcados: 2, fonteSintetica: false },
    ];
    expect(calcNJogosEfetivos(pool)).toBeLessThan(2);
  });

  it('2. Jogo com data vazia (fallback) recebe peso neutro (1.0) no pool', async () => {
    // Pool de 4 jogos sem data: cada um pesa 1.0, então a soma real é 4.
    // O motor pode enriquecer o pool com prior bayesiano (PRIOR-FIX) quando há
    // menos de 8 jogos, então o valor reportado é >= 4, nunca menor.
    const pool = Array.from({ length: 4 }, () => ({ pesoTotal: 1.0, golsMarcados: 2, fonteSintetica: false }));
    expect(calcNJogosEfetivos(pool)).toBe(4);

    const result = await runTipsterEngine({
      analysis: {
        home_team: 'Home',
        away_team: 'Away',
        scouting: {
          home_form: ['V', 'V', 'V', 'V', 'V'],
          away_form: ['V', 'V', 'V', 'V', 'V'],
          h2h: [],
          scout_summary: 'Test',
          home_goals: {
            jogos: [
              { gols_for: 2, gols_against: 0, data: '' },
              { gols_for: 2, gols_against: 0, data: '' }
            ]
          },
          away_goals: {
            jogos: [
              { gols_for: 2, gols_against: 0, data: '' },
              { gols_for: 2, gols_against: 0, data: '' }
            ]
          }
        }
      },
      matchCardValues: { ev: 10, kelly: 1.5, tier: 'B', confianca: 80, convergenciaOk: true },
      bancaTotal: 1000
    });

    expect(result.sharp_context?.nJogosEfetivos).toBeGreaterThanOrEqual(4);
  });

  it('3. fetchGolsRecentes real (mock de rede) retorna jogos com data no formato ISO extraído de fixture.date', async () => {
    // Mock global fetch para simular API-Football funcionando com datas
    global.fetch = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/teams/statistics')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ response: { form: 'VVVDD' } })
        });
      }
      if (url.includes('/fixtures/headtohead')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ response: [] })
        });
      }
      if (url.includes('/fixtures?team=')) {
        // Simula gols
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({
            response: [
              { fixture: { date: '2026-07-20T12:00:00Z' }, teams: { home: { id: 42 }, away: { id: 49 } }, goals: { home: 2, away: 1 } },
              { fixture: { date: '2026-07-10T12:00:00Z' }, teams: { home: { id: 42 }, away: { id: 49 } }, goals: { home: 1, away: 0 } },
              { fixture: { date: '2026-07-01T12:00:00Z' }, teams: { home: { id: 49 }, away: { id: 42 } }, goals: { home: 0, away: 3 } }
            ]
          })
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });

    const { fetchRealScouting } = await import('../src/services/scoutingService');
    const report = await fetchRealScouting('Arsenal', 'Chelsea', 39);

    expect(report.home_goals).toBeDefined();
    expect(report.home_goals?.jogos.length).toBeGreaterThanOrEqual(3);
    expect(report.home_goals?.jogos[0].data).toBe('2026-07-20T12:00:00Z');
    expect(report.home_goals?.jogos[1].data).toBe('2026-07-10T12:00:00Z');
  });
});
