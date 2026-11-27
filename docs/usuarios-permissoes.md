# Usuários e permissões

Área exclusiva do superadministrador para criar contas, definir perfis, redefinir senhas e remover acessos, com registro de cada alteração. Referência visual: tela "Usuários e permissões" da MGA, adaptada ao sistema Cota.

## Por que tudo passa pelo banco

O Worker do Cloudflare usa só a chave publicável do Supabase (sem `service_role`). Criar conta, trocar senha de outra pessoa e bloquear acesso são funções `SECURITY DEFINER` no schema `viabil_private`, chamadas pela RPC `public.viabil_api` com o JWT de quem está logado. Toda função começa verificando, no servidor, que esse JWT é de um `super_admin` aprovado. Nenhuma senha em texto puro fica salva: a temporária é gerada no banco, gravada com bcrypt em `auth.users` e devolvida uma única vez.

## Perfis

| Perfil (`role`) | Rótulo | Pode |
|---|---|---|
| `super_admin` | Superadmin | Tudo, inclusive esta área, Administração e legislação geral |
| `corretor` | Corretor | Criar, salvar e compartilhar estudos; anexar documentos dos próprios terrenos |
| `incorporadora` | Incorporadora | O mesmo que Corretor |
| `arquiteto` | Arquiteto | O mesmo que Corretor |
| `consulta` | Consulta | Abrir estudos e simular sem salvar; não anexa documentos nem cria links |
| `user` | Usuário | Perfil legado das contas existentes; mesmas permissões de Corretor |

A matriz é aplicada no banco (`viabil_private.can(role, permission)`), não só escondida na tela.

## Situação da conta

- `pending`: aguardando aprovação (cadastro antigo).
- `approved`: ativa.
- `rejected`: recusada.
- `removed`: acesso removido pelo superadmin. A conta é banida no Auth e as sessões são revogadas. Pode ser reativada.

A senha temporária vale 48 horas (`profiles.temp_password_expires_at`). Enquanto `profiles.must_change_password` for verdadeiro, a sessão só permite trocar a senha.

## API (Worker → RPC)

Todas exigem sessão de `super_admin`, exceto `POST /api/auth/password`.

| Método e rota | Corpo | Resposta |
|---|---|---|
| `GET /api/admin/users?q=&role=&status=` | — | `{users:[User], roles:[{id,label}]}` |
| `POST /api/admin/users` | `{name,email,role}` | `{user:User, temporaryPassword, expiresAt}` |
| `PATCH /api/admin/users/:id` | `{name?, role?, mfaRequired?}` | `{user:User}` |
| `POST /api/admin/users/:id/reset-password` | `{}` | `{temporaryPassword, expiresAt}` |
| `POST /api/admin/users/:id/remove` | `{}` | `{user:User}` |
| `POST /api/admin/users/:id/restore` | `{}` | `{user:User}` |
| `GET /api/admin/changes?limit=` | — | `{changes:[Change]}` |
| `POST /api/auth/password` | `{password}` | `{ok:true}`; troca a própria senha e limpa `must_change_password` |

`User` = `{id, name, email, role, roleLabel, accountStatus, createdAt, lastSignInAt, mfa:'active'|'off', mfaRequired, mustChangePassword, tempPasswordExpiresAt, isSelf}` (datas em milissegundos).

`Change` = `{id, at, action, actor:{id,name,email}, target:{id,name,email}|null, detail}`, com `action` em `user.create`, `user.update`, `user.role`, `user.reset_password`, `user.remove`, `user.restore`, `user.password_changed` (a própria pessoa) e as já existentes `document.download`, `admin.overview`, `account.delete`.

Regras: ninguém age sobre a própria conta (exceto trocar a própria senha); não é possível remover o último `super_admin` ativo; e-mail não muda depois de criado; e-mail já existente responde 409.

`GET /api/auth/session` e o login passam a incluir `user.mustChangePassword` e `user.permissions` (lista de permissões do perfil).
