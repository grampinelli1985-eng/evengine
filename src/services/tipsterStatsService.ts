/**
 * Estatísticas do tipster usadas no score de confiança (tipsterAnalysisService).
 *
 * Antes, `winRate` recebia a nota de qualidade que o próprio Gemini dava à análise,
 * e `avgOdds`/`roi` eram constantes (2.0 e 0.08–0.10). Assim a "confiança" não tinha
 * relação com resultados reais. Agora as estatísticas vêm do histórico de apostas
 * liquidadas do usuário, com shrinkage para 50% quando a amostra é pequena.
 */
import { supabase } from './supabaseClient';
import type { Stats } from './tipsterAnalysisService';

export interface SettledBetRow {
  status: string;
  odd_taken: number;
  stake_amount: number;
  /** Retorno bruto: stake × odd em green, 0 em red. */
  result_amount: number | null;
}

/** Peso (em apostas) da taxa neutra de 50% no cálculo da taxa de acerto. */
export const PRIOR_WEIGHT = 10;
export const PRIOR_WIN_RATE = 0.5;
export const DAILY_LIMIT = 100;

/**
 * Função pura: converte apostas liquidadas em `Stats`.
 * - Só green/red contam (void e cashout ficam de fora).
 * - winRate encolhe para 50% com `PRIOR_WEIGHT` apostas virtuais: com 0 apostas
 *   vale 0.5, e só se afasta com amostra real.
 * - Sem histórico, avgOdds é a própria odd do pick, então o gate de odds não penaliza.
 */
export function computeTipsterStats(bets: SettledBetRow[], pickOdd: number): Stats {
  const settled = bets.filter(b => b.status === 'green' || b.status === 'red');
  const n = settled.length;
  const wins = settled.filter(b => b.status === 'green').length;

  const winRate = (wins + PRIOR_WIN_RATE * PRIOR_WEIGHT) / (n + PRIOR_WEIGHT);
  const avgOdds = n > 0
    ? settled.reduce((acc, b) => acc + b.odd_taken, 0) / n
    : pickOdd;

  const stake = settled.reduce((acc, b) => acc + (b.stake_amount || 0), 0);
  // result_amount é o retorno bruto (stake × odd em green, 0 em red): lucro = retorno − stake,
  // a mesma convenção de calculatePerformanceMetrics em betService.
  const net = settled.reduce((acc, b) => acc + ((b.result_amount ?? 0) - (b.stake_amount || 0)), 0);
  const roi = stake > 0 ? net / stake : 0;

  return { winRate, avgOdds, roi, dailyLimit: DAILY_LIMIT };
}

let historyCache: SettledBetRow[] = [];

/** Carrega o histórico liquidado do usuário logado. Falha mantém o cache anterior. */
export async function loadTipsterHistory(): Promise<void> {
  if (!supabase) return;
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    if (!userId) {
      historyCache = [];
      return;
    }
    const { data, error } = await supabase
      .from('bets')
      .select('status, odd_taken, stake_amount, result_amount')
      .eq('user_id', userId)
      .in('status', ['green', 'red']);
    if (error) return;
    historyCache = (data ?? []) as SettledBetRow[];
  } catch {
    /* sem histórico disponível: segue com o cache atual */
  }
}

/** Estatísticas a partir do cache atual, para usar em código síncrono. */
export function getTipsterStats(pickOdd: number): Stats {
  return computeTipsterStats(historyCache, pickOdd);
}
