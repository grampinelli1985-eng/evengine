/**
 * Pool de chaves da The Odds API — lógica pura (sem I/O), testável em Node.
 *
 * Quando uma chave esgota os créditos (401 OUT_OF_USAGE_CREDITS) ou fica abaixo do
 * limite de créditos, o proxy passa para a próxima chave do pool na mesma
 * requisição. Chaves esgotadas voltam a ser testadas após um cooldown, porque a
 * cota da The Odds API renova periodicamente. Chaves recusadas (INVALID_KEY) são
 * desativadas de vez.
 */

export const EXHAUSTED_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/** Créditos restantes a partir dos quais a chave é tratada como esgotada. */
export const LOW_CREDITS_THRESHOLD = 3;

export interface PoolKeyRow {
  id: number;
  api_key: string;
  exhausted_at: string | null;
  disabled: boolean;
}

export type KeyOutcome =
  | 'ok'            // resposta válida
  | 'exhausted'     // créditos esgotados
  | 'invalid'       // chave recusada
  | 'rate_limited'  // 429: limite por segundo/minuto
  | 'unknown_401'   // 401 sem código conhecido
  | 'other';        // demais erros (422, 5xx...): não troca de chave

/** Chaves que podem ser usadas agora, na ordem do pool (id crescente). */
export function usableKeys(rows: PoolKeyRow[], nowMs: number): PoolKeyRow[] {
  return rows
    .filter((r) => !r.disabled)
    .filter((r) => {
      if (!r.exhausted_at) return true;
      const exhaustedAt = Date.parse(r.exhausted_at);
      return Number.isFinite(exhaustedAt) && nowMs - exhaustedAt >= EXHAUSTED_COOLDOWN_MS;
    })
    .sort((a, b) => a.id - b.id);
}

/** Classifica a resposta da The Odds API para decidir o que fazer com a chave. */
export function classifyUpstream(status: number, body: string): KeyOutcome {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 429) return 'rate_limited';
  if (status === 401) {
    if (/OUT_OF_USAGE_CREDITS|out of usage credits/i.test(body)) return 'exhausted';
    if (/INVALID_KEY|invalid api key/i.test(body)) return 'invalid';
    return 'unknown_401';
  }
  return 'other';
}

/** Vale tentar a próxima chave para este resultado? */
export function shouldRotate(outcome: KeyOutcome): boolean {
  return outcome === 'exhausted' || outcome === 'invalid' || outcome === 'rate_limited' || outcome === 'unknown_401';
}

/** `x-requests-remaining` abaixo do limite: a chave deve sair de rotação. */
export function remainingIsLow(header: string | null, threshold = LOW_CREDITS_THRESHOLD): boolean {
  if (header === null || header === '') return false;
  const n = Number.parseInt(header, 10);
  return Number.isFinite(n) && n <= threshold;
}

/** Atualização a gravar na linha da chave após uma resposta. null = nada a gravar. */
export interface KeyUpdate {
  exhausted_at?: string | null;
  disabled?: boolean;
  last_remaining?: number | null;
  last_used_at: string;
}

export function keyUpdateFor(
  outcome: KeyOutcome,
  remainingHeader: string | null,
  nowIso: string
): KeyUpdate {
  const parsed = remainingHeader && remainingHeader !== '' ? Number.parseInt(remainingHeader, 10) : NaN;
  const update: KeyUpdate = {
    last_used_at: nowIso,
    last_remaining: Number.isFinite(parsed) ? parsed : null,
  };
  if (outcome === 'exhausted') update.exhausted_at = nowIso;
  if (outcome === 'invalid') update.disabled = true;
  if (outcome === 'ok' && remainingIsLow(remainingHeader)) update.exhausted_at = nowIso;
  if (outcome === 'ok' && !remainingIsLow(remainingHeader)) update.exhausted_at = null;
  return update;
}
