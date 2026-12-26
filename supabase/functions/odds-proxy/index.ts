/**
 * supabase/functions/odds-proxy/index.ts
 * Auth-gated proxy for The Odds API (api.the-odds-api.com). ODDS_API_KEY stays
 * server-side only — the browser never sees the platform key.
 *
 * Sharp-plan users may supply their own Odds API key (profiles.api_key_own);
 * this function resolves per-caller which key to use so the "bring your own
 * key" feature keeps working without exposing either key to the client.
 *
 * Usage: GET {SUPABASE_URL}/functions/v1/odds-proxy/sports/soccer_epl/odds/?bookmakers=...
 *        Authorization: Bearer <user_jwt>
 *
 * Forwards the upstream status code and the x-requests-remaining/
 * x-requests-used headers unchanged so existing client-side quota/error
 * handling (401/429/422) keeps working. Returns 401 when no key could be
 * resolved (no platform key configured and the caller has none of their
 * own) — callers already treat 401 as "invalid key" and fall back to mock
 * data, so no new status code is needed.
 *
 * Deploy: supabase functions deploy odds-proxy --no-verify-jwt
 *
 * Platform key, in priority order:
 *   1. Pool: platform_odds_keys (carregado pelo SQL Editor, ver a migração).
 *      Chaves são usadas em ordem; esgotada ou abaixo do limite de créditos,
 *      a próxima é tentada na mesma requisição. Esgotadas voltam a ser testadas
 *      após um cooldown; chaves recusadas (INVALID_KEY) são desativadas.
 *   2. platform_secrets.ODDS_API_KEY — set from the app by an admin (set-odds-key)
 *   3. supabase secrets set ODDS_API_KEY=<platform key>
 *   4. the already-configured VITE_ODDS_API_KEY secret
 *
 * Key rotation: every response carries `x-odds-key-id` (truncated SHA-256 of the
 * key that answered). oddsProxyClient compares it with the last one it saw and
 * clears stale per-key state when it changes, so swapping keys needs no manual
 * cache clearing on the client.
 */

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  classifyUpstream,
  keyUpdateFor,
  shouldRotate,
  usableKeys,
  type KeyOutcome,
  type PoolKeyRow,
} from "./keyPool.ts";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  // Sem isso o browser esconde os headers customizados de cross-origin e o cliente
  // nunca enxerga a cota restante nem o id da chave.
  "Access-Control-Expose-Headers": "x-requests-remaining, x-requests-used, x-odds-key-id",
};

const UPSTREAM_BASE = "https://api.the-odds-api.com/v4";

/**
 * Identificador não reversível da chave em uso (12 primeiros hex do SHA-256). Deixa o
 * cliente perceber que a chave foi trocada (secret rotacionado) e descartar o estado
 * da chave antiga (flag 401/429, cota restante) sem que a chave saia do servidor.
 */
async function keyFingerprint(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest))
    .slice(0, 6)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

interface Candidate {
  /** id da linha em platform_odds_keys; null para chaves fora do pool (legado ou própria). */
  id: number | null;
  key: string;
}

/** Grava o resultado da chave no pool. Falha aqui não pode derrubar a resposta ao usuário. */
async function recordKeyOutcome(
  client: ReturnType<typeof createClient>,
  id: number,
  outcome: KeyOutcome,
  remaining: string | null
): Promise<void> {
  try {
    await client
      .from("platform_odds_keys")
      .update(keyUpdateFor(outcome, remaining, new Date().toISOString()))
      .eq("id", id);
  } catch {
    /* pool indisponível: a próxima requisição reavalia a chave */
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) {
    return new Response(JSON.stringify({ error: "Missing authorization header" }), {
      status: 401,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const userClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY") ?? "", {
    global: { headers: { Authorization: authHeader } },
  });

  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const adminClient = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "");
  const [{ data: profile }, { data: stored }, { data: poolRows }] = await Promise.all([
    adminClient.from("profiles").select("plan, api_key_own").eq("id", user.id).single(),
    // Chave trocada pelo app (set-odds-key) tem prioridade sobre o secret do Supabase.
    // Se a tabela não existir/falhar, `stored` fica null e cai no secret.
    adminClient.from("platform_secrets").select("value").eq("name", "ODDS_API_KEY").maybeSingle(),
    // Pool de chaves. Se a tabela ainda não existir, `poolRows` fica null e segue o caminho legado.
    adminClient.from("platform_odds_keys").select("id, api_key, exhausted_at, disabled"),
  ]);

  // trim: um secret colado com \n/espaço ao final faria a Odds API responder 401.
  const platformKey = (
    (stored?.value as string | undefined) ||
    Deno.env.get("ODDS_API_KEY") ||
    Deno.env.get("VITE_ODDS_API_KEY") ||
    ""
  ).trim();

  let candidates: Candidate[];
  if (profile?.plan === "sharp" && profile?.api_key_own) {
    // Chave própria do usuário: sem pool e sem rotação.
    candidates = [{ id: null, key: (profile.api_key_own as string).trim() }];
  } else {
    const pool = usableKeys((poolRows ?? []) as PoolKeyRow[], Date.now())
      .map((r) => ({ id: r.id, key: r.api_key.trim() }));
    candidates = pool.length > 0
      ? pool
      : (platformKey ? [{ id: null, key: platformKey }] : []);
  }

  if (candidates.length === 0) {
    return new Response(JSON.stringify({ error: "NO_API_KEY" }), {
      status: 401,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  const url = new URL(req.url);
  const cleanPath = url.pathname.split("/odds-proxy")[1] ?? "";

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const qs = new URLSearchParams(url.search);
    qs.set("apiKey", cand.key);

    let upstreamRes: Response;
    let body: string;
    try {
      upstreamRes = await fetch(`${UPSTREAM_BASE}${cleanPath}?${qs.toString()}`, {
        signal: AbortSignal.timeout(8000),
      });
      body = await upstreamRes.text();
    } catch (err) {
      // Erro de rede/timeout não é problema da chave: não rotaciona.
      return new Response(JSON.stringify({ error: "Proxy error", detail: String(err) }), {
        status: 502,
        headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
      });
    }

    const outcome = classifyUpstream(upstreamRes.status, body);
    const remaining = upstreamRes.headers.get("x-requests-remaining");
    if (cand.id !== null) await recordKeyOutcome(adminClient, cand.id, outcome, remaining);

    const isLast = i === candidates.length - 1;
    if (!shouldRotate(outcome) || isLast) {
      return new Response(body, {
        status: upstreamRes.status,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": upstreamRes.headers.get("content-type") ?? "application/json",
          "x-requests-remaining": remaining ?? "",
          "x-requests-used": upstreamRes.headers.get("x-requests-used") ?? "",
          "x-odds-key-id": await keyFingerprint(cand.key),
        },
      });
    }
    // Esgotada, inválida, limitada ou 401 desconhecido: tenta a próxima chave.
  }

  // Inalcançável: o laço sempre retorna na última tentativa.
  return new Response(JSON.stringify({ error: "NO_API_KEY" }), {
    status: 401,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
});
