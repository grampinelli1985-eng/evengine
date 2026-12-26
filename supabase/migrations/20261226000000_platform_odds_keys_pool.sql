-- Pool de chaves da The Odds API com troca automática.
--
-- odds-proxy usa as chaves desta tabela em ordem. Quando uma chave esgota os
-- créditos ou fica abaixo do limite, a próxima é usada na mesma requisição, sem
-- intervenção manual. A tabela segue o mesmo padrão de platform_secrets: RLS
-- ativa, sem políticas e sem grants para o cliente, então só o service role
-- (edge functions) lê ou escreve. As chaves nunca vão para o navegador nem para o
-- repositório.
--
-- Para carregar as chaves, rode no SQL Editor do Supabase (não versionar):
--   insert into public.platform_odds_keys (api_key) values
--     ('chave1'), ('chave2') /* ... */
--   on conflict (api_key) do nothing;

CREATE TABLE IF NOT EXISTS public.platform_odds_keys (
  id            bigserial PRIMARY KEY,
  api_key       text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Esgotada (sem créditos ou abaixo do limite) a partir deste instante; volta a ser testada após o cooldown.
  exhausted_at  timestamptz,
  -- Recusada pela API (INVALID_KEY). Não entra mais em rotação.
  disabled      boolean NOT NULL DEFAULT false,
  last_remaining integer,
  last_used_at  timestamptz
);

ALTER TABLE public.platform_odds_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_odds_keys FROM anon, authenticated;
