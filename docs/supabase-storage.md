# PDFs no Supabase Storage

Os PDFs novos ficam no bucket privado `documents` do Supabase Storage. A tabela
`viabil_private.documents` guarda só os metadados e o caminho (`storage_path`). Os documentos antigos
continuam com o conteúdo em `bytea` (`pdf`) e são baixados como antes. Nada é migrado automaticamente.

O recurso fica desligado até a variável `STORAGE_ENABLED=true` ser definida no Cloudflare Pages.
Sem ela, a Worker grava o PDF em `bytea`, como hoje.

## Como funciona

| Passo | Quem | Detalhe |
|---|---|---|
| Reserva | `viabil_api('document-reserve')` | Valida metadados, cotas (100 arquivos / 100 MB) e cria a linha `status='uploading'` com `storage_path = <uid>/<id>.pdf`. |
| Envio | Worker (rota `POST /api/documents`) ou navegador (URL assinada) | A Worker envia os bytes com o JWT do usuário. No envio direto, `POST /api/documents/upload` devolve `upload.url` (PUT, assinado). |
| Confirmação | Worker (`POST /api/documents/:id/complete` ou automático) | A Worker baixa o objeto, confere `%PDF-`/`%%EOF`, tamanho e SHA-256, e chama `document-complete` (`status='registered'`). |
| Download | Worker | `GET /api/documents/:id/file` responde `303` para uma URL assinada válida por 60 s (`download=<nome>`). |
| Exclusão | Worker | Apaga a linha via RPC e depois o objeto (melhor esforço). |

As políticas em `storage.objects` usam duas funções `security definer`, as duas com `GRANT` só para `authenticated`:

- `public.viabil_storage_reserved(name)`: permite `INSERT` só na pasta do próprio usuário e só para uma reserva `uploading` dele.
- `public.viabil_storage_can_read(name)`: o dono sempre lê. Documentos `registered` da biblioteca podem ser lidos por qualquer conta aprovada. O superadministrador aprovado lê todos.
- `DELETE`: só objetos na pasta `<auth.uid()>/`.

## Passos manuais (uma vez)

1. Aplique `supabase/migrations/202611260001_operacao.sql` no SQL Editor (veja `docs/operacao-2026-11.md`).
   O bloco final cria o bucket e as três políticas. Se aparecer o aviso
   `Sem permissão para criar o bucket/políticas`, faça os passos 2 e 3 pelo painel.
2. **Storage → New bucket**: nome `documents`, *Public* desligado, limite de arquivo de 10 MB e MIME `application/pdf`.
3. **Storage → Policies → documents**: crie as políticas para o papel `authenticated`:
   ```sql
   create policy viabil_documents_insert on storage.objects for insert to authenticated
     with check (bucket_id='documents' and (storage.foldername(name))[1]=(select auth.uid()::text)
       and public.viabil_storage_reserved(name));
   create policy viabil_documents_select on storage.objects for select to authenticated
     using (bucket_id='documents' and public.viabil_storage_can_read(name));
   create policy viabil_documents_delete on storage.objects for delete to authenticated
     using (bucket_id='documents' and (storage.foldername(name))[1]=(select auth.uid()::text));
   ```
4. Confira:
   ```sql
   select id, public, file_size_limit from storage.buckets where id='documents';      -- public = false
   select policyname from pg_policies where schemaname='storage' and tablename='objects'
     and policyname like 'viabil_documents_%';                                       -- 3 linhas
   ```
5. No Cloudflare Pages, em **Settings → Variables**, defina `STORAGE_ENABLED=true` (Production) e faça um novo deploy.
6. Teste com uma conta comum: envie um PDF, baixe e exclua. O objeto deve aparecer em `documents/<uid>/` e sumir depois da exclusão.

## Envio direto (arquivos grandes, opcional)

O fluxo atual de `dist/documents.js` (base64 em `POST /api/documents`) continua funcionando. Para não passar os bytes pela Worker:

1. `POST /api/documents/upload` com os mesmos campos, sem `pdf`, mais `size` (bytes) e `sha256` (hex minúsculo, `crypto.subtle.digest`).
2. `PUT` do arquivo em `upload.url`, com os cabeçalhos de `upload.headers`.
3. `POST` em `upload.complete` (`/api/documents/:id/complete`).

Para isso, a CSP precisa liberar `connect-src https://<projeto>.supabase.co`.

## Limitações

- Reservas abandonadas expiram em 24 h e são liberadas na próxima reserva do mesmo usuário. Se um objeto ficar órfão, ele continua privado e pode ser apagado pelo painel.
- O backup diário (`supabase-backup.yml`) não inclui os objetos do Storage. Para isso, use o backup do próprio Supabase ou `supabase storage cp`.
- Para mover os PDFs antigos (`bytea`) para o Storage, é preciso um script à parte (fora do escopo). As duas formas convivem.
