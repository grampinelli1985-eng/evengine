import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { analyzeMatch, callGeminiAPI } from '../src/services/geminiService';
import { GEMINI_MODEL, GEMINI_MODEL_FALLBACK } from '../src/config/ai';
import * as scoutingService from '../src/services/scoutingService';
import * as fixtureStatsService from '../src/services/fixtureStatsService';

// Mock the AI module globally so it doesn't make real network calls
const mockGenerateContent = vi.hoisted(() => vi.fn());
vi.mock('@google/genai', () => {
  return {
    GoogleGenAI: class {
      models = {
        generateContent: mockGenerateContent
      };
    },
    Type: { OBJECT: 'OBJECT', STRING: 'STRING', NUMBER: 'NUMBER', BOOLEAN: 'BOOLEAN' }
  };
});

describe('Auditoria v8.9 - Hotfix Gemini 404 Cascading', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. GEMINI_MODEL e GEMINI_MODEL_FALLBACK configurados corretamente', () => {
    expect(GEMINI_MODEL).toBeTruthy();
    expect(GEMINI_MODEL_FALLBACK).toBeTruthy();
    expect(GEMINI_MODEL.includes('flash')).toBe(true);
    expect(GEMINI_MODEL_FALLBACK.includes('flash')).toBe(true);
  });

  it('2. A chamada envia GEMINI_MODEL e GEMINI_MODEL_FALLBACK para o proxy (o fallback em 404 roda na Edge Function)', async () => {
    // Desde o gemini-proxy o SDK não é chamado no cliente: o fallback em 404
    // acontece em supabase/functions/gemini-proxy. Aqui validamos o contrato.
    const proxy = await import('../src/services/geminiProxyClient');
    const spy = vi.spyOn(proxy, 'callGeminiProxy').mockResolvedValueOnce('{"sucesso": true}');

    const result = await callGeminiAPI('system', 'user', 'json');

    expect(spy).toHaveBeenCalledTimes(1);
    const options = spy.mock.calls[0][2];
    expect(options?.model).toBe(GEMINI_MODEL);
    expect(options?.fallbackModel).toBe(GEMINI_MODEL_FALLBACK);
    expect(result.text).toBe('{"sucesso": true}');
    expect(result.usouFallbackEstatistico).toBe(false);
  });

  it('3. Mock de falha 404 em ambos os modelos ativa o fallback estatístico e marca dados_ia_indisponivel', async () => {
    // Falha em ambas as tentativas
    mockGenerateContent
      .mockRejectedValueOnce({ status: 404, message: 'not found' })
      .mockRejectedValueOnce({ status: 404, message: 'not found' });

    vi.spyOn(scoutingService, 'fetchRealScouting').mockResolvedValue({
      home_form: ['V', 'V', 'V', 'V', 'V'],
      away_form: ['V', 'V', 'V', 'V', 'V'],
    } as any);
    vi.spyOn(scoutingService, 'fetchInjuries').mockResolvedValue([]);
    vi.spyOn(fixtureStatsService, 'fetchMatchStats').mockResolvedValue({} as any);

    const match: any = {
      home_team: 'Home',
      away_team: 'Away',
      sport_key: 'soccer',
      commence_time: new Date().toISOString(),
      bookmakers: [],
    };

    const analysis = await analyzeMatch(match);
    
    expect(analysis.dados_ia_indisponivel).toBe(true);
    expect(analysis.resumo).toContain('[MODO DE SEGURANÇA]');
  });
});
