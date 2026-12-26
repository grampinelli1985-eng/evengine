import { describe, it, expect } from 'vitest';
import {
  EXHAUSTED_COOLDOWN_MS,
  classifyUpstream,
  keyUpdateFor,
  remainingIsLow,
  shouldRotate,
  usableKeys,
  type PoolKeyRow,
} from '../supabase/functions/odds-proxy/keyPool';

const NOW = Date.parse('2026-12-26T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

const row = (over: Partial<PoolKeyRow> & { id: number }): PoolKeyRow => ({
  api_key: `key${over.id}`,
  exhausted_at: null,
  disabled: false,
  ...over,
});

const OUT_OF_CREDITS_BODY = JSON.stringify({
  message: 'Usage quota has been reached. Please upgrade your plan.',
  error_code: 'OUT_OF_USAGE_CREDITS',
});
const INVALID_KEY_BODY = JSON.stringify({ message: 'Invalid API key', error_code: 'INVALID_KEY' });

describe('usableKeys — seleção no pool', () => {
  it('ordena por id e ignora chaves desativadas', () => {
    const rows = [row({ id: 3 }), row({ id: 1, disabled: true }), row({ id: 2 })];
    expect(usableKeys(rows, NOW).map((r) => r.id)).toEqual([2, 3]);
  });

  it('pula chave esgotada dentro do cooldown e volta a incluí-la depois', () => {
    const recente = row({ id: 1, exhausted_at: iso(NOW - 60 * 1000) });
    const antiga = row({ id: 2, exhausted_at: iso(NOW - EXHAUSTED_COOLDOWN_MS - 1000) });
    expect(usableKeys([recente, antiga], NOW).map((r) => r.id)).toEqual([2]);
  });

  it('trata data de exaustão inválida como esgotada (não usa a chave às cegas)', () => {
    expect(usableKeys([row({ id: 1, exhausted_at: 'nao-e-data' })], NOW)).toEqual([]);
  });

  it('pool vazio resulta em nenhuma chave', () => {
    expect(usableKeys([], NOW)).toEqual([]);
  });
});

describe('classifyUpstream — o que a resposta diz sobre a chave', () => {
  it('2xx é ok', () => {
    expect(classifyUpstream(200, '[]')).toBe('ok');
  });

  it('401 com OUT_OF_USAGE_CREDITS é exhausted', () => {
    expect(classifyUpstream(401, OUT_OF_CREDITS_BODY)).toBe('exhausted');
  });

  it('401 com INVALID_KEY é invalid', () => {
    expect(classifyUpstream(401, INVALID_KEY_BODY)).toBe('invalid');
  });

  it('401 sem código conhecido é unknown_401', () => {
    expect(classifyUpstream(401, '{"message":"?"}')).toBe('unknown_401');
  });

  it('429 é rate_limited', () => {
    expect(classifyUpstream(429, '')).toBe('rate_limited');
  });

  it('422 e 5xx são other (não rotacionam)', () => {
    expect(classifyUpstream(422, '')).toBe('other');
    expect(classifyUpstream(500, '')).toBe('other');
  });
});

describe('shouldRotate', () => {
  it('rotaciona em esgotada, inválida, limitada e 401 desconhecido', () => {
    for (const o of ['exhausted', 'invalid', 'rate_limited', 'unknown_401'] as const) {
      expect(shouldRotate(o)).toBe(true);
    }
  });

  it('não rotaciona em ok nem em other', () => {
    expect(shouldRotate('ok')).toBe(false);
    expect(shouldRotate('other')).toBe(false);
  });
});

describe('remainingIsLow — limiar de créditos', () => {
  it('ausente ou inválido não é baixo', () => {
    expect(remainingIsLow(null)).toBe(false);
    expect(remainingIsLow('')).toBe(false);
    expect(remainingIsLow('abc')).toBe(false);
  });

  it('até o limite (3) é baixo; acima não', () => {
    expect(remainingIsLow('0')).toBe(true);
    expect(remainingIsLow('3')).toBe(true);
    expect(remainingIsLow('4')).toBe(false);
    expect(remainingIsLow('480')).toBe(false);
  });
});

describe('keyUpdateFor — o que gravar no pool', () => {
  it('esgotada grava exhausted_at', () => {
    const u = keyUpdateFor('exhausted', '0', iso(NOW));
    expect(u.exhausted_at).toBe(iso(NOW));
    expect(u.last_remaining).toBe(0);
  });

  it('inválida desativa a chave', () => {
    expect(keyUpdateFor('invalid', null, iso(NOW)).disabled).toBe(true);
  });

  it('ok com créditos baixos marca como esgotada para a próxima requisição', () => {
    const u = keyUpdateFor('ok', '2', iso(NOW));
    expect(u.exhausted_at).toBe(iso(NOW));
    expect(u.last_remaining).toBe(2);
  });

  it('ok com créditos suficientes limpa o cooldown anterior (renovação mensal)', () => {
    const u = keyUpdateFor('ok', '480', iso(NOW));
    expect(u.exhausted_at).toBeNull();
    expect(u.last_remaining).toBe(480);
  });

  it('rate_limited só registra o uso, sem marcar esgotamento nem desativar', () => {
    const u = keyUpdateFor('rate_limited', null, iso(NOW));
    expect(u.exhausted_at).toBeUndefined();
    expect(u.disabled).toBeUndefined();
    expect(u.last_used_at).toBe(iso(NOW));
  });
});

describe('cenário de troca automática', () => {
  it('a chave esgotada sai da rotação e a próxima assume', () => {
    // Primeira chave esgota agora; o pool atualizado não a devolve, e a segunda é a escolhida.
    const pool = [row({ id: 1 }), row({ id: 2 })];
    const apos = pool.map((r) => (r.id === 1
      ? { ...r, exhausted_at: keyUpdateFor(classifyUpstream(401, OUT_OF_CREDITS_BODY), '0', iso(NOW)).exhausted_at ?? null }
      : r));
    expect(usableKeys(apos, NOW).map((r) => r.id)).toEqual([2]);
  });
});
