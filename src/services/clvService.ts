/**
 * clvService.ts — Closing Line Value (CLV) Tracker
 *
 * CLV% = (Odd Utilizada / Odd de Fechamento sem margem - 1) × 100
 *
 * Padrão de mesa sharp: o fechamento de referência é a linha justa (sem
 * overround), obtida removendo a margem do mercado 1X2 da casa sharp
 * (devig multiplicativo). O último preço antes do kickoff é o fechamento.
 *
 * [M-01 FIX] Todas as chaves localStorage agora são prefixadas com userId,
 * impedindo que dados de CLV de um usuário vazem para outro no mesmo dispositivo.
 */

import { Match } from '../types';
import { getCachedProfile } from './planService';
import { supabase } from './supabaseClient';
import { getLineMovement } from './lineMovementService';

export interface CLVEntry {
  matchId: string;
  homeTeam: string;
  awayTeam: string;
  sportKey: string;
  commenceTime: string;
  mercado: string;
  oddUtilizada: number;
  oddFechamento: number | null;
  clvPct: number | null;
  resultado: 'GREEN' | 'RED' | 'VOID' | 'PENDENTE';
  analyzedAt: string;
  closedAt: string | null;
}

export interface CLVSummary {
  totalEntradas: number;
  comCLV: number;
  clvMedioGeral: number;
  clvMedioAprovadas: number;
  positivoCLVRate: number;
  isSharp: boolean;
}

// ─── Chaves userId-prefixadas ───────────────────────────────────────────────

function getCLVStorageKey(): string {
  const profile = getCachedProfile();
  return `evengine_clv_entries${profile?.id ? `_${profile.id}` : ''}`;
}

function getCLVClosingCacheKey(): string {
  const profile = getCachedProfile();
  return `evengine_clv_closing_odds${profile?.id ? `_${profile.id}` : ''}`;
}

// ─── Persistência ──────────────────────────────────────────────────────────

function loadEntries(): CLVEntry[] {
  try {
    const raw = localStorage.getItem(getCLVStorageKey());
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

function saveEntries(entries: CLVEntry[]): void {
  try { localStorage.setItem(getCLVStorageKey(), JSON.stringify(entries)); } catch {}
}

function loadClosingCache(): Record<string, { odd: number; ts: number }> {
  try {
    const raw = localStorage.getItem(getCLVClosingCacheKey());
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function saveClosingCache(data: Record<string, { odd: number; ts: number }>): void {
  try { localStorage.setItem(getCLVClosingCacheKey(), JSON.stringify(data)); } catch {}
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function calcCLV(oddUtilizada: number, oddFechamento: number): number {
  return parseFloat(((oddUtilizada / oddFechamento - 1) * 100).toFixed(2));
}

/**
 * Devig multiplicativo de um mercado 1X2: remove a margem proporcionalmente
 * e devolve a odd justa do alvo. Ex.: 2.00 / 3.60 / 3.40 → overround ≈ 7.2%.
 */
function devigOdd(prices: Array<{ name: string; price: number }>, alvoNome: string): number | null {
  const valid = prices.filter(p => p.price > 1);
  const alvo = valid.find(p => p.name === alvoNome);
  if (!alvo) return null;
  const somaImplicita = valid.reduce((acc, p) => acc + 1 / p.price, 0);
  if (somaImplicita <= 0) return null;
  const probJusta = (1 / alvo.price) / somaImplicita;
  return parseFloat((1 / probJusta).toFixed(3));
}

/**
 * Odd de fechamento sem margem (fair close) para uma seleção 1X2 da Pinnacle.
 * Mercados derivados (totais, BTTS, DC, DNB) mantêm a regra de getPinnacleOdd.
 */
function getPinnacleFairOdd(match: Match, mercado: string): number | null {
  const bk = match.bookmakers?.find(b => b.key === 'pinnacle') ?? match.bookmakers?.[0];
  const h2h = bk?.markets?.find(m => m.key === 'h2h');
  const m = mercado.toLowerCase();
  if (h2h) {
    const alvo =
      (m.startsWith('vitória casa') || m === 'home' || m === 'casa') ? match.home_team :
      (m.startsWith('vitória visitante') || m === 'away' || m === 'visitante') ? match.away_team :
      (m.startsWith('empate') || m === 'draw') ? 'Draw' : null;
    if (alvo) return devigOdd(h2h.outcomes, alvo);
  }
  return getPinnacleOdd(match, mercado);
}

/** Odd justa a partir de um snapshot de line movement (home/draw/away). */
function fairOddFromSnapshot(
  snap: { home: number; draw: number; away: number },
  mercado: string,
  homeTeam: string,
  awayTeam: string
): number | null {
  const prices = [
    { name: homeTeam, price: snap.home },
    { name: 'Draw', price: snap.draw },
    { name: awayTeam, price: snap.away },
  ];
  const m = mercado.toLowerCase();
  if (m.startsWith('vitória casa') || m === 'home' || m === 'casa') return devigOdd(prices, homeTeam);
  if (m.startsWith('vitória visitante') || m === 'away' || m === 'visitante') return devigOdd(prices, awayTeam);
  if (m.startsWith('empate') || m === 'draw') return devigOdd(prices, 'Draw');
  return null;
}

function getPinnacleOdd(match: Match, mercado: string): number | null {
  const bk = match.bookmakers?.find(b => b.key === 'pinnacle') ?? match.bookmakers?.[0];
  if (!bk) return null;

  const h2h = bk.markets?.find(m => m.key === 'h2h');
  const totals = bk.markets?.find(m => m.key === 'totals');
  const btts = bk.markets?.find(m => m.key === 'btts');
  const dcMarket = bk.markets?.find(m => m.key === 'double_chance');

  const m = mercado.toLowerCase();
  const imp = (odd: number) => odd > 1 ? 1 / odd : 0;

  if (m.startsWith('vitória casa') || m === 'home' || m === 'casa') {
    return h2h?.outcomes.find(o => o.name === match.home_team)?.price ?? null;
  }
  if (m.startsWith('vitória visitante') || m === 'away' || m === 'visitante') {
    return h2h?.outcomes.find(o => o.name === match.away_team)?.price ?? null;
  }
  if (m.startsWith('empate') || m === 'draw') {
    return h2h?.outcomes.find(o => o.name === 'Draw')?.price ?? null;
  }

  if (m.includes('dnb') || m.includes('draw no bet')) {
    if (!h2h) return null;
    const pHome = imp(h2h.outcomes.find(o => o.name === match.home_team)?.price ?? 0);
    const pAway = imp(h2h.outcomes.find(o => o.name === match.away_team)?.price ?? 0);
    if (pHome <= 0 || pAway <= 0) return null;
    if (m.includes('casa') || m.includes('home')) return parseFloat((1 / (pHome / (pHome + pAway))).toFixed(3));
    if (m.includes('visitante') || m.includes('away')) return parseFloat((1 / (pAway / (pHome + pAway))).toFixed(3));
    return null;
  }

  if (m.includes('dupla chance') || m.includes('double chance')) {
    if (dcMarket) {
      if (m.includes('1x')) return dcMarket.outcomes.find(o => o.name === '1X')?.price ?? null;
      if (m.includes('x2')) return dcMarket.outcomes.find(o => o.name === 'X2')?.price ?? null;
      if (m.includes('12')) return dcMarket.outcomes.find(o => o.name === '12')?.price ?? null;
    }
    if (!h2h) return null;
    const pH = imp(h2h.outcomes.find(o => o.name === match.home_team)?.price ?? 0);
    const pD = imp(h2h.outcomes.find(o => o.name === 'Draw')?.price ?? 0);
    const pA = imp(h2h.outcomes.find(o => o.name === match.away_team)?.price ?? 0);
    if (m.includes('1x')) return pH + pD > 0 ? parseFloat((1 / (pH + pD)).toFixed(3)) : null;
    if (m.includes('x2')) return pD + pA > 0 ? parseFloat((1 / (pD + pA)).toFixed(3)) : null;
    if (m.includes('12')) return pH + pA > 0 ? parseFloat((1 / (pH + pA)).toFixed(3)) : null;
    return null;
  }

  if (m.includes('over') || m.includes('under') || m.includes('mais de') || m.includes('menos de')) {
    if (totals) {
      const lineMatch = mercado.match(/(\d+[.,]\d+|\d+)/);
      const lineNum = lineMatch ? parseFloat(lineMatch[1].replace(',', '.')) : null;
      if (lineNum !== null) {
        const overOutcome = totals.outcomes.find(o =>
          o.name.toLowerCase().includes('over') && o.point !== undefined && o.point === lineNum
        ) ?? totals.outcomes.find(o => o.name === 'Over');
        const underOutcome = totals.outcomes.find(o =>
          o.name.toLowerCase().includes('under') && o.point !== undefined && o.point === lineNum
        ) ?? totals.outcomes.find(o => o.name === 'Under');
        if (m.includes('over') || m.includes('mais de')) return overOutcome?.price ?? null;
        if (m.includes('under') || m.includes('menos de')) return underOutcome?.price ?? null;
      }
      if (m.includes('over') || m.includes('mais de')) return totals.outcomes.find(o => o.name === 'Over')?.price ?? null;
      if (m.includes('under') || m.includes('menos de')) return totals.outcomes.find(o => o.name === 'Under')?.price ?? null;
    }
    return null;
  }

  if (m.includes('btts') || m.includes('ambas marcam') || m.includes('both teams')) {
    if (btts) {
      if (m.includes('sim') || m.includes('yes')) return btts.outcomes.find(o => o.name === 'Yes')?.price ?? null;
      if (m.includes('não') || m.includes('no')) return btts.outcomes.find(o => o.name === 'No')?.price ?? null;
    }
    return null;
  }

  return null;
}

// ─── API pública ───────────────────────────────────────────────────────────

export function registrarEntradaCLV(params: {
  matchId: string;
  homeTeam: string;
  awayTeam: string;
  sportKey: string;
  commenceTime: string;
  mercado: string;
  oddUtilizada: number;
  apostaConfirmada?: boolean;
}): void {
  const entries = loadEntries();
  if (entries.find(e => e.matchId === params.matchId && e.mercado === params.mercado)) return;

  const now = new Date().toISOString();
  entries.push({
    ...params,
    oddFechamento: null,
    clvPct: null,
    resultado: 'PENDENTE',
    analyzedAt: now,
    closedAt: null
  });

  saveEntries(entries);

  // Sincronizar com Supabase para captura server-side de odds de fechamento
  if (supabase) {
    const profile = getCachedProfile();
    supabase.from('clv_entries').upsert({
      match_id: params.matchId,
      mercado: params.mercado,
      home_team: params.homeTeam,
      away_team: params.awayTeam,
      sport_key: params.sportKey,
      commence_time: params.commenceTime,
      odd_utilizada: params.oddUtilizada,
      resultado: 'PENDENTE',
      analyzed_at: now,
      user_id: profile?.id ?? null,
    }, { onConflict: 'match_id,mercado' }).then(({ error }) => {
      if (error) console.warn('[CLV] Falha ao sincronizar com Supabase:', error.message);
    });
  }
}

export function capturarOddsFechamento(matchesAtivos: Match[]): void {
  const entries = loadEntries();
  const closingCache = loadClosingCache();
  let changed = false;

  const now = Date.now();
  const KICKOFF_WINDOW_MS = 30 * 60 * 1000;

  entries.forEach(entry => {
    if (entry.oddFechamento !== null) return;
    if (entry.resultado !== 'PENDENTE') return;

    const kickoff = new Date(entry.commenceTime).getTime();
    const afterKickoff = now >= kickoff;
    const withinWindow = now - kickoff <= KICKOFF_WINDOW_MS;

    if (!afterKickoff) return;

    const cacheKey = `${entry.matchId}_${entry.mercado}`;
    if (closingCache[cacheKey]) {
      entry.oddFechamento = closingCache[cacheKey].odd;
      entry.clvPct = calcCLV(entry.oddUtilizada, entry.oddFechamento);
      entry.closedAt = new Date(closingCache[cacheKey].ts).toISOString();
      changed = true;
      return;
    }

    if (!withinWindow) {
      // Fora da janela de captura: o fechamento é o último preço da Pinnacle
      // registrado até o kickoff (+5 min de tolerância), sem margem.
      try {
        const lm = getLineMovement(entry.matchId);
        if (lm?.snapshots?.length) {
          const antes = lm.snapshots.filter(s => s.ts <= kickoff + 5 * 60 * 1000);
          const alvo = antes.length > 0 ? antes[antes.length - 1] : null;
          const odd = alvo ? fairOddFromSnapshot(alvo as any, entry.mercado, entry.homeTeam, entry.awayTeam) : null;
          if (alvo && odd) {
            entry.oddFechamento = odd;
            entry.clvPct = calcCLV(entry.oddUtilizada, odd);
            entry.closedAt = new Date(alvo.ts).toISOString();
            closingCache[cacheKey] = { odd, ts: alvo.ts };
            changed = true;
          }
        }
      } catch { /* sem snapshot utilizável: a entrada fica pendente */ }
      return;
    }

    const match = matchesAtivos.find(m => m.id === entry.matchId);
    if (!match) return;

    const odd = getPinnacleFairOdd(match, entry.mercado);
    if (!odd) return;

    entry.oddFechamento = odd;
    entry.clvPct = calcCLV(entry.oddUtilizada, odd);
    entry.closedAt = new Date().toISOString();

    closingCache[cacheKey] = { odd, ts: Date.now() };
    changed = true;
  });

  if (changed) {
    saveEntries(entries);
    saveClosingCache(closingCache);
  }
}

/**
 * Entrada CLV de um jogo. Com `mercado`, prefere a entrada exata (jogo + mercado); sem
 * casar, só aceita o fallback por jogo se houver uma única entrada para ele — com várias,
 * escolher a primeira poderia gravar o resultado no mercado errado.
 */
function findEntryFor(entries: CLVEntry[], matchId: string, mercado?: string): CLVEntry | undefined {
  const byMatch = entries.filter(e => e.matchId === matchId);
  if (!mercado) return byMatch[0];
  return byMatch.find(e => e.mercado === mercado) ?? (byMatch.length === 1 ? byMatch[0] : undefined);
}

export function atualizarResultadoCLV(matchId: string, resultado: 'GREEN' | 'RED' | 'VOID', mercado?: string): void {
  const entries = loadEntries();
  const entry = findEntryFor(entries, matchId, mercado);
  if (entry) {
    entry.resultado = resultado;
    saveEntries(entries);
  }
}

export function getEntradasCLV(): CLVEntry[] {
  return loadEntries();
}

export function getCLVSummary(): CLVSummary {
  const entries = loadEntries();
  const comCLV = entries.filter(e => e.clvPct !== null);

  const clvMedioGeral = comCLV.length > 0
    ? parseFloat((comCLV.reduce((s, e) => s + (e.clvPct ?? 0), 0) / comCLV.length).toFixed(2))
    : 0;

  const greens = comCLV.filter(e => e.resultado === 'GREEN');
  const clvMedioAprovadas = greens.length > 0
    ? parseFloat((greens.reduce((s, e) => s + (e.clvPct ?? 0), 0) / greens.length).toFixed(2))
    : 0;

  const positivoCLVRate = comCLV.length > 0
    ? parseFloat(((comCLV.filter(e => (e.clvPct ?? 0) > 0).length / comCLV.length) * 100).toFixed(1))
    : 0;

  return {
    totalEntradas: entries.length,
    comCLV: comCLV.length,
    clvMedioGeral,
    clvMedioAprovadas,
    positivoCLVRate,
    isSharp: clvMedioGeral >= 1.5 && comCLV.length >= 10
  };
}

export interface CLVScoreLiga {
  fator: number;        // multiplicador de confiança (1.0 = neutro)
  amostras: number;
  clvMedio: number;
  motivo: string | null;
}

/**
 * [CLV-GATE] Até aqui, CLV era só métrica de dashboard — nunca retroalimentava
 * a confiança de novas entradas. Times sharp de verdade usam CLV negativo
 * persistente numa liga/mercado como sinal de que o próprio modelo/timing de
 * execução está com problema ali, e reduzem a confiança automaticamente até
 * o quadro melhorar. Requer amostra mínima (10, mesmo piso usado em
 * `isSharp`) para não penalizar por ruído de poucas entradas.
 */
export function getCLVScorePorLiga(sportKey: string, mercado?: string): CLVScoreLiga {
  const entries = loadEntries().filter(e =>
    e.sportKey === sportKey &&
    e.clvPct !== null &&
    e.resultado !== 'PENDENTE' &&
    (mercado ? e.mercado === mercado : true)
  );

  if (entries.length < 10) {
    return { fator: 1.0, amostras: entries.length, clvMedio: 0, motivo: null };
  }

  const clvMedio = parseFloat((entries.reduce((s, e) => s + (e.clvPct ?? 0), 0) / entries.length).toFixed(2));

  let fator = 1.0;
  let motivo: string | null = null;
  if (clvMedio < -3) {
    fator = 0.7;
    motivo = `CLV médio ${clvMedio}% nesta liga nas últimas ${entries.length} entradas — confiança reduzida (histórico de comprar pior que o fechamento)`;
  } else if (clvMedio < -1) {
    fator = 0.85;
    motivo = `CLV médio ${clvMedio}% nesta liga nas últimas ${entries.length} entradas — confiança levemente reduzida`;
  }

  return { fator, amostras: entries.length, clvMedio, motivo };
}

export function limparEntradasAntigas(): void {
  const CUTOFF_90D = Date.now() - 90 * 24 * 60 * 60 * 1000;
  // Jogo encerrado: kickoff + 3h já passou
  const CUTOFF_GAME_OVER = Date.now() - 3 * 60 * 60 * 1000;

  const entries = loadEntries();
  let changed = false;

  const kept = entries.filter(e => {
    // Remove entradas com mais de 90 dias
    if (new Date(e.analyzedAt).getTime() <= CUTOFF_90D) {
      changed = true;
      return false;
    }
    return true;
  });

  // Marca como VOID entradas PENDENTE cujo kickoff + 3h já passou (partida definitivamente encerrada)
  kept.forEach(e => {
    if (
      e.resultado === 'PENDENTE' &&
      e.oddFechamento === null &&
      new Date(e.commenceTime).getTime() < CUTOFF_GAME_OVER
    ) {
      e.resultado = 'VOID';
      e.closedAt = new Date().toISOString();
      changed = true;
      console.info(`[CLV] Entrada expirada → VOID: ${e.homeTeam} × ${e.awayTeam} (${e.commenceTime})`);
    }
  });

  if (changed) saveEntries(kept);
}

export function exportarCLVcsv(): string {
  const entries = loadEntries();
  const header = 'Data,Casa,Visitante,Mercado,Odd Utilizada,Odd Fechamento,CLV%,Resultado';
  const rows = entries.map(e => [
    e.analyzedAt.split('T')[0],
    e.homeTeam,
    e.awayTeam,
    e.mercado,
    e.oddUtilizada,
    e.oddFechamento ?? '',
    e.clvPct ?? '',
    e.resultado
  ].join(','));
  return [header, ...rows].join('\n');
}

export function corrigirEntradaCLV(matchId: string, novoMercado: string, novaOdd: number): boolean {
  const entries = loadEntries();
  const entry = entries.find(e => e.matchId === matchId);
  if (!entry) return false;

  if (entry.mercado === novoMercado && entry.oddUtilizada === novaOdd) return false;

  entry.mercado = novoMercado;
  entry.oddUtilizada = novaOdd;

  if (entry.oddFechamento !== null) {
    entry.clvPct = calcCLV(novaOdd, entry.oddFechamento);
  }

  saveEntries(entries);
  return true;
}

/**
 * Sincroniza o resultado (GREEN/RED/VOID) de uma entrada CLV com o Supabase.
 * Chamado automaticamente após auto-resolve de apostas.
 */
export async function sincronizarResultadoCLV(
  matchId: string,
  resultado: 'GREEN' | 'RED' | 'VOID',
  mercado?: string
): Promise<void> {
  // O local vem antes do Supabase: é o que o painel de CLV lê, e não pode ficar
  // dependente de o cliente Supabase existir ou de a chamada de rede funcionar.
  const entries = loadEntries();
  const entry = findEntryFor(entries, matchId, mercado);
  // VOID local sem resultado real é o que limparEntradasAntigas grava quando o jogo passa de
  // kickoff+3h sem odd de fechamento — o placar que chega depois deve sobrescrever isso.
  if (entry && (entry.resultado === 'PENDENTE' || (entry.resultado === 'VOID' && resultado !== 'VOID'))) {
    entry.resultado = resultado;
    saveEntries(entries);
  }

  if (!supabase) return;
  try {
    const profile = getCachedProfile();
    let query = supabase
      .from('clv_entries')
      .update({ resultado })
      .eq('match_id', matchId)
      .eq('resultado', 'PENDENTE')
      .eq('user_id', profile?.id ?? '');
    if (mercado) query = query.eq('mercado', mercado);
    await query;
  } catch (e) {
    console.warn('[CLV] Falha ao sincronizar resultado:', e);
  }
}

/**
 * [M-01 FIX] Limpa todas as chaves CLV do usuário no logout.
 * Chamar no handler SIGNED_OUT do supabaseClient.
 */
export function clearCLVOnSignOut(userId: string): void {
  localStorage.removeItem(`evengine_clv_entries_${userId}`);
  localStorage.removeItem(`evengine_clv_closing_odds_${userId}`);
}
