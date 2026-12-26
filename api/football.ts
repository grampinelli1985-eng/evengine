/**
 * Vercel Serverless Function — proxy seguro para API-Football (api-sports.io)
 * Rota: /api/football → https://v3.football.api-sports.io/{endpoint}
 *
 * Uso: /api/football?endpoint=fixtures&league=1&season=2026&status=FT
 *
 * A chave API_FOOTBALL_KEY fica apenas no servidor (process.env),
 * nunca exposta ao browser.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createClient } from '@supabase/supabase-js';

const API_BASE = 'https://v3.football.api-sports.io';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // Só usuários autenticados (sessão Supabase válida) podem consumir a cota.
  // A checagem vem antes da chave para não revelar o estado da configuração
  // a quem não está logado.
  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseServiceKey) {
    console.error('[Football proxy] Variáveis de ambiente Supabase faltando.');
    return res.status(500).json({ error: 'Servidor não configurado' });
  }

  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token de autenticação ausente' });
  }

  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let user: { id: string } | null = null;
  try {
    const { data, error: authError } = await supabaseAdmin.auth.getUser(authHeader.replace('Bearer ', ''));
    if (!authError) user = data.user;
  } catch (err) {
    console.error('[Football proxy] Falha ao validar token:', err);
    return res.status(503).json({ error: 'Não foi possível validar a sessão agora' });
  }
  if (!user) {
    return res.status(401).json({ error: 'Token JWT inválido ou expirado' });
  }

  const apiKey = process.env.API_FOOTBALL_KEY || '';

  if (!apiKey) {
    return res.status(500).json({ error: 'API_FOOTBALL_KEY não configurada no servidor' });
  }

  // Extrai o subpath e a query string a partir de req.url
  const fullUrl = req.url || '';
  const cleanPath = fullUrl.replace(/^\/api\/football/, '');

  let targetUrl = '';

  if (cleanPath.startsWith('/') && cleanPath !== '/' && !cleanPath.startsWith('/?')) {
    // Caso de uso: /api/football/fixtures?date=2026-07-05
    targetUrl = `${API_BASE}${cleanPath}`;
  } else {
    // Caso de uso: /api/football?endpoint=fixtures&league=1
    // Extrai o endpoint e os demais query params
    const { endpoint = '', ...queryParams } = req.query as Record<string, string>;

    if (!endpoint) {
      return res.status(400).json({ error: 'Parâmetro "endpoint" ou subpath obrigatório. Ex: /api/football/fixtures?league=1' });
    }

    const qs = new URLSearchParams(queryParams).toString();
    targetUrl = `${API_BASE}/${endpoint}${qs ? `?${qs}` : ''}`;
  }

  try {
    const apiRes = await fetch(targetUrl, {
      method: req.method || 'GET',
      headers: {
        'x-apisports-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: req.method !== 'GET' && req.method !== 'HEAD'
        ? JSON.stringify(req.body)
        : undefined,
    });

    const data = await apiRes.json();

    // Nunca cachear respostas com erros — a API-Football retorna status 200 mesmo em erros
    // (ex: "Your account is suspended"), o que faria o Vercel CDN cachear o erro por 5 min.
    const hasApiError = data?.errors && Object.keys(data.errors).length > 0;
    if (apiRes.ok && !hasApiError) {
      res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
    } else {
      res.setHeader('Cache-Control', 'no-store');
    }

    res.status(apiRes.status).json(data);
  } catch (err) {
    res.status(502).json({ error: 'Proxy error', detail: String(err) });
  }
}
