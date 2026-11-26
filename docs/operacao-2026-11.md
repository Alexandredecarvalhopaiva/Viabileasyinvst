# Operação — atualização de novembro de 2026

Este pacote altera o back-end (Worker do Cloudflare Pages, Supabase e back-end Python local). A Worker
nova funciona mesmo **antes** de a migração ser aplicada:

- a lista resumida de estudos é montada na própria Worker;
- a foto do perfil sai do `avatar` da sessão;
- os recursos que dependem da migração respondem `503` com `code: "MIGRATION_REQUIRED"` e a mensagem
  “Este recurso depende da atualização do banco de dados (migração 202611260001)…”.

Esses recursos são: links compartilháveis, exportação e exclusão de conta, auditoria e Storage.

## 1. SQL no Supabase (nesta ordem)

Use o SQL Editor do projeto de produção, com uma janela de manutenção curta.

1. Confirme que as migrações anteriores já estão aplicadas: `202610300001_pages.sql` e `202610300002_signup_profiles.sql`.
2. Faça um backup antes (rode o workflow `Supabase backup` manualmente ou use **Database → Backups**).
3. Execute `supabase/migrations/202611260001_operacao.sql` inteiro. Ela é idempotente e pode ser reexecutada.
4. A consulta final deve retornar `status=ready`, `share_function=true` e `audit_append_only=true`.
5. Se aparecer o aviso sobre Storage, siga `docs/supabase-storage.md`.

O que a migração faz:

| Item | Detalhe |
|---|---|
| `viabil_private.study_shares` | Links: guarda só o SHA-256 do token, a cópia congelada (`lot`, `scenario`, `polygon`), a validade de 30 dias e as visualizações. É apagada em cascata com o estudo. |
| `viabil_private.audit_log` | Só aceita inserção (gatilhos bloqueiam `UPDATE`/`DELETE`/`TRUNCATE`). Registra `document.download` por superadministrador, `admin.overview` e `account.delete`. |
| `documents` | `pdf` passa a aceitar nulo e ganha `storage_path` e `status` (`registered`/`uploading`). Os documentos antigos não mudam. |
| `validate_study` | Valida e limpa `lot.meta` (tipos e tamanho, até 4 KB). Chaves desconhecidas são descartadas. |
| `public_user` | Devolve `hasAvatar` e `avatar` como URL (`/api/profile/photo?v=…`), nunca o data URL. |
| `viabil_api` | Novas operações: `studies-summary`, `share-create`, `shares`, `share-delete`, `account-export`, `account-delete`, `photo-get`, `audit`, `document-reserve`, `document-complete`. |
| `public.viabil_share(token)` | Leitura anônima (anon) de um link. Incrementa as visualizações. |
| `public.viabil_ready()` | Faz um `select` real em `viabil_private.profiles` e devolve `{"status":"ready","schema":"202611260001"}`. |
| Storage | Bucket privado `documents` e três políticas (veja `docs/supabase-storage.md`). |

## 2. Variáveis e secrets novos

### Cloudflare Pages (Production)

| Variável | Valor | Obrigatória |
|---|---|---|
| `STORAGE_ENABLED` | `true` para gravar os PDFs novos no Storage | Não (padrão: `bytea`) |
| `LOGIN_MAX_ATTEMPTS` | Tentativas de login por IP a cada 15 min, por isolate | Não (padrão: `10`) |

As variáveis já existentes (`SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `APP_URL`, `BACKEND`) não mudam.

### GitHub (Settings → Secrets and variables → Actions)

| Nome | Tipo | Uso |
|---|---|---|
| `APP_URL` | Variable | Keepalive. Padrão: `https://viabileasy.pages.dev`. |
| `SUPABASE_DB_URL` | Secret | Backup. Use a *connection string* do **Session pooler** (porta 5432), com a senha do banco. |
| `BACKUP_PASSPHRASE` | Secret | Senha da criptografia simétrica GPG (AES256) do backup. Guarde uma cópia fora do GitHub. |

Sem esses secrets, o workflow de backup termina com sucesso e mostra um aviso.

## 3. Workflows novos

- `.github/workflows/supabase-keepalive.yml`: a cada 2 dias (e manualmente), faz `curl {APP_URL}/api/ready`.
  Como `/api/ready` executa `viabil_ready()` (um `select` real), o projeto gratuito não é pausado.
  A Worker agora responde `503` quando o banco não está pronto, e então o job falha.
- `.github/workflows/supabase-backup.yml`: todo dia, faz `pg_dump` (cliente PostgreSQL 17, formato custom)
  dos schemas `viabil_private`, `auth` e `public`, cifra com GPG e publica como artifact com retenção de 14 dias.
  Para restaurar:
  `gpg --decrypt viabileasy-<data>.dump.gpg > db.dump && pg_restore --no-owner -d "<destino>" db.dump`.
  Os objetos do Storage não entram neste backup.

## 4. Deploy (ZIP com `_worker.js`)

- O `_worker.js` continua sendo gerado da mesma forma: `server/pages-supabase.mjs` + `functions/api/[[path]].js`,
  removendo o `import {supabaseAPI}` e trocando `export` por funções. `server/pages-supabase.mjs` continua sem imports.
  O teste `Worker bundle` em `test/pages-supabase.test.mjs` verifica essa concatenação.
- O ZIP precisa incluir os arquivos novos `dist/share.html` e `dist/share.js`.
- A CSP (outro responsável) deve permitir, em `share.html`: `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`,
  `font-src https://fonts.gstatic.com`, `script-src 'self'` e `connect-src 'self'`.
  O envio direto ao Storage precisa ainda de `connect-src https://<projeto>.supabase.co`.
- Ordem recomendada: (1) deploy da Worker e do `dist` novos (compatíveis com o banco antigo);
  (2) aplicar a migração; (3) definir `STORAGE_ENABLED=true` e fazer novo deploy, se for usar o Storage;
  (4) configurar os secrets do GitHub.

## 5. Rotas novas

| Rota | Login | Observação |
|---|---|---|
| `GET /api/studies?limit=&cursor=` | sim | Resumo `{studies:[{id,name,area,updatedAt,lastOpenedAt,scenario:{use},kpis}],hasMore,nextCursor,total,format:"summary"}`. Use `?full=1` para o formato antigo. |
| `POST /api/studies/:id/share` | sim | `201 {share:{id,studyId,createdAt,expiresAt,revokedAt,views,lastViewedAt,status}, token, url}`. O `url` (`/share.html#t=…`) só aparece nesta resposta. |
| `GET /api/studies/:id/shares` | sim | `{shares:[…]}` (até 50, com `status` `active`/`expired`/`revoked`). |
| `DELETE /api/studies/:id/share/:shareId` | sim | Revoga o link e descarta a cópia. |
| `GET /api/share/:token` | não | `{report:{lot,scenario,polygon,studyUpdatedAt},createdAt,expiresAt,views}`, com `X-Robots-Tag: noindex`. |
| `GET /api/account/export` | sim | JSON (anexo) com perfil, estudos, metadados de documentos, extrato de créditos e links. |
| `DELETE /api/account` | sim | Corpo `{"confirm":"EXCLUIR"}`. Apaga os dados do app, revoga as sessões (`logout?scope=global`) e limpa os cookies. |
| `GET /api/profile/photo` | sim | Imagem com `Cache-Control: private, max-age=300`. |
| `GET /api/admin/audit` | superadmin | Últimas 100 entradas do `audit_log`. |
| `POST /api/documents/upload`, `POST /api/documents/:id/complete` | sim | Só com `STORAGE_ENABLED=true` (veja `docs/supabase-storage.md`). |
| `GET /api/gis/point?lat=&lng=` | não | Proxy somente leitura do WFS da Prefeitura (URL fixa). Aceita só pontos dentro do recorte de João Pessoa. Cache público de 1 dia. |

`PUT /api/studies/:id` aceita `lot.meta = {engineVersion, rulesVersion, savedAt (ms ou ISO), thesis?, result:{residual, residualPV, vgv, units, computable, ca, height}}`.
Em `result`, todos os valores são números ou `null`. O snapshot não altera a identidade da análise, então não consome crédito.

## 6. Exclusão de conta (LGPD): passo do administrador

`DELETE /api/account` apaga perfil, estudos, links, extrato e documentos (e os objetos do Storage), e registra
`account.delete` no `audit_log`. **O usuário do Supabase Auth continua existindo.** Para concluir:

1. Consulte as exclusões pendentes:
   ```sql
   select a.target as user_id, to_timestamp(a.created_at/1000) as pedido, u.email
   from viabil_private.audit_log a join auth.users u on u.id::text = a.target
   where a.action = 'account.delete';
   ```
2. Em **Authentication → Users**, localize cada e-mail e use **Delete user**.

Se a pessoa entrar de novo antes disso, o sistema cria um perfil vazio com status `pending`, sem estudos nem créditos.
Contas de superadministrador não podem se excluir pela API: rebaixe o papel e remova a conta pelo painel.

## 7. Segurança da Worker

- Login: limite de tentativas por `CF-Connecting-IP` (padrão de 10 a cada 15 min), guardado num `Map` em memória por isolate.
  É melhor esforço: cada isolate tem seu contador, e os limites do Supabase Auth continuam valendo.
  Um login bem-sucedido zera o contador daquele IP.
- Os tokens de compartilhamento têm 32 bytes aleatórios (`crypto.getRandomValues`) e só o hash fica no banco.
  O token vai no fragmento (`#t=`), então não aparece em logs nem no `Referer`.
