-- Execute after 202611260001_operacao.sql (Supabase SQL Editor). Idempotent: it can be re-run.
-- Adds: user management by the super administrator (create, edit, reset password, remove, restore),
-- profile permissions enforced in the database (viabil_private.can), temporary passwords that must be
-- replaced on first access, and an audit trail of every administrative change.
-- Contract: docs/usuarios-permissoes.md. No plain-text password is ever stored or logged: the
-- temporary one is generated here, written to auth.users with bcrypt and returned once.
begin;

-- ---------------------------------------------------------------- pgcrypto (crypt, gen_salt, gen_random_bytes)
-- Supabase installs it in "extensions"; the helpers below resolve its schema at run time.
do $$
begin
  if not exists (select 1 from pg_extension where extname='pgcrypto') then
    create schema if not exists extensions;
    create extension pgcrypto with schema extensions;
  end if;
end $$;

-- ---------------------------------------------------------------- profiles
alter table viabil_private.profiles add column if not exists must_change_password boolean not null default false;
alter table viabil_private.profiles add column if not exists temp_password_expires_at bigint;
alter table viabil_private.profiles add column if not exists mfa_required boolean not null default false;
-- SHA-256 of the bcrypt hash written by the administrator (never the password): password-changed
-- only clears must_change_password after auth.users really holds a different hash.
alter table viabil_private.profiles add column if not exists temp_password_fingerprint text;

do $$
declare item record;
begin
  for item in select conname from pg_constraint
      where conrelid='viabil_private.profiles'::regclass and contype='c'
        and (pg_get_constraintdef(oid) ~ '\mrole\M' or pg_get_constraintdef(oid) ~ '\maccount_status\M') loop
    execute format('alter table viabil_private.profiles drop constraint %I', item.conname);
  end loop;
  alter table viabil_private.profiles add constraint viabil_profile_role
    check (role in ('user','super_admin','corretor','incorporadora','arquiteto','consulta'));
  alter table viabil_private.profiles add constraint viabil_profile_status
    check (account_status in ('pending','approved','rejected','removed'));
  for item in select conname from pg_constraint
      where conrelid='viabil_private.audit_log'::regclass and contype='c' and pg_get_constraintdef(oid) ~ '\maction\M' loop
    execute format('alter table viabil_private.audit_log drop constraint %I', item.conname);
  end loop;
  alter table viabil_private.audit_log add constraint viabil_audit_action
    check (action in ('document.download','admin.overview','account.delete','user.create','user.update','user.role',
      'user.reset_password','user.remove','user.restore','user.password_changed'));
end $$;
create index if not exists viabil_profile_listing on viabil_private.profiles(created_at desc, id);

-- ---------------------------------------------------------------- roles and permissions
-- Matrix of docs/usuarios-permissoes.md. 'user' is the legacy profile and keeps the Corretor permissions.
create or replace function viabil_private.can(role text, permission text)
returns boolean language sql immutable set search_path='' as $$
  select case
    when $1='super_admin' then $2 in ('study.save','study.share','document.add','document.library','admin.users','admin.overview')
    when $1 in ('user','corretor','incorporadora','arquiteto') then $2 in ('study.save','study.share','document.add')
    else false end
$$;

create or replace function viabil_private.role_label(role text)
returns text language sql immutable set search_path='' as $$
  select case $1 when 'super_admin' then 'Superadmin' when 'corretor' then 'Corretor' when 'incorporadora' then 'Incorporadora'
    when 'arquiteto' then 'Arquiteto' when 'consulta' then 'Consulta' when 'user' then 'Usuário' else $1 end
$$;

create or replace function viabil_private.role_options()
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_agg(jsonb_build_object('id',r,'label',viabil_private.role_label(r)) order by n)
  from unnest(array['super_admin','corretor','incorporadora','arquiteto','consulta','user']) with ordinality as x(r,n)
$$;

create or replace function viabil_private.permissions(role text)
returns jsonb language sql immutable set search_path='' as $$
  select coalesce(jsonb_agg(p order by n) filter (where viabil_private.can($1,p)),'[]'::jsonb)
  from unnest(array['study.save','study.share','document.add','document.library','admin.users','admin.overview']) with ordinality as x(p,n)
$$;

-- ---------------------------------------------------------------- Supabase Auth helpers
-- Optional GoTrue columns/tables are looked up in the catalog so an older Auth schema never breaks the listing.
create or replace function viabil_private.auth_column(column_name text)
returns boolean language sql stable set search_path='' as $$
  select exists(select 1 from pg_catalog.pg_attribute
    where attrelid='auth.users'::regclass and attname=$1 and attnum>0 and not attisdropped)
$$;

create or replace function viabil_private.auth_facts(target uuid)
returns jsonb language plpgsql stable set search_path='' as $$
declare signed bigint; banned bigint; verified boolean:=false;
begin
  if viabil_private.auth_column('last_sign_in_at') then
    execute 'select floor(extract(epoch from last_sign_in_at)*1000)::bigint from auth.users where id=$1' into signed using target;
  end if;
  if viabil_private.auth_column('banned_until') then
    execute 'select floor(extract(epoch from banned_until)*1000)::bigint from auth.users where id=$1 and banned_until>now()'
      into banned using target;
  end if;
  if to_regclass('auth.mfa_factors') is not null and exists(select 1 from pg_catalog.pg_attribute
      where attrelid='auth.mfa_factors'::regclass and attname='status' and attnum>0 and not attisdropped) then
    execute 'select exists(select 1 from auth.mfa_factors where user_id=$1 and status::text=''verified'')' into verified using target;
  end if;
  return jsonb_build_object('lastSignInAt',signed,'bannedUntil',banned,'mfa',case when verified then 'active' else 'off' end);
end $$;

-- Ends every Auth session of the account: refresh tokens can no longer be exchanged.
create or replace function viabil_private.revoke_sessions(target uuid)
returns void language plpgsql set search_path='' as $$
begin
  if to_regclass('auth.refresh_tokens') is not null then
    execute 'delete from auth.refresh_tokens where user_id=$1' using target::text;
  end if;
  if to_regclass('auth.sessions') is not null then
    execute 'delete from auth.sessions where user_id=$1' using target;
  end if;
end $$;

create or replace function viabil_private.set_banned(target uuid, banned boolean)
returns void language plpgsql set search_path='' as $$
begin
  if viabil_private.auth_column('banned_until') then
    execute 'update auth.users set banned_until=$2, updated_at=now() where id=$1'
      using target, case when banned then now()+interval '100 years' else null end;
  end if;
end $$;

create or replace function viabil_private.pgcrypto_schema()
returns text language plpgsql stable set search_path='' as $$
declare found_schema text;
begin
  select n.nspname into found_schema from pg_catalog.pg_extension e join pg_catalog.pg_namespace n on n.oid=e.extnamespace
    where e.extname='pgcrypto';
  if found_schema is null then perform viabil_private.fail(503,'A extensão pgcrypto não está instalada no banco.','PGCRYPTO_MISSING'); end if;
  return found_schema;
end $$;

-- 18 characters from a 56-symbol alphabet without look-alikes (~104 bits), with upper, lower and digits.
-- Rejection sampling (byte < 224 = 4*56) avoids modulo bias.
create or replace function viabil_private.temporary_password()
returns text language plpgsql volatile set search_path='' as $$
declare
  alphabet constant text:='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  bytes bytea; secret text; value integer; position_index integer;
begin
  loop
    execute format('select %I.gen_random_bytes(64)', viabil_private.pgcrypto_schema()) into bytes;
    secret:='';
    for position_index in 0..63 loop
      value:=get_byte(bytes,position_index);
      if value<224 then secret:=secret||substr(alphabet,(value%56)+1,1); end if;
      exit when length(secret)=18;
    end loop;
    exit when length(secret)=18 and secret ~ '[A-Z]' and secret ~ '[a-z]' and secret ~ '[0-9]';
  end loop;
  return secret;
end $$;

create or replace function viabil_private.hash_password(secret text)
returns text language plpgsql volatile set search_path='' as $$
declare schema_name text:=viabil_private.pgcrypto_schema(); hashed text;
begin
  -- Passed as a parameter, never interpolated into the statement text.
  execute format('select %I.crypt($1, %I.gen_salt(''bf'', 10))', schema_name, schema_name) into hashed using secret;
  return hashed;
end $$;

create or replace function viabil_private.fingerprint(hashed text)
returns text language sql immutable set search_path='' as $$
  select encode(sha256(convert_to(coalesce($1,''),'UTF8')),'hex')
$$;

-- Removing or demoting the last active super administrator is refused.
create or replace function viabil_private.ensure_other_admin(target uuid)
returns void language plpgsql set search_path='' as $$
begin
  if exists(select 1 from viabil_private.profiles where id=target and role='super_admin' and account_status='approved')
    and not exists(select 1 from viabil_private.profiles where id<>target and role='super_admin' and account_status='approved') then
    perform viabil_private.fail(409,'Não é possível remover o último superadministrador ativo.','LAST_SUPER_ADMIN');
  end if;
end $$;

-- ---------------------------------------------------------------- JSON shapes
create or replace function viabil_private.public_user(profile viabil_private.profiles)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',profile.id,'email',profile.email,'name',profile.name,'role',profile.role,
    'roleLabel',viabil_private.role_label(profile.role),
    'permissions',case when profile.account_status='approved' then viabil_private.permissions(profile.role) else '[]'::jsonb end,
    'mustChangePassword',profile.must_change_password,'tempPasswordExpiresAt',profile.temp_password_expires_at,
    'mfaRequired',profile.mfa_required,
    'accountStatus',profile.account_status,'googleConnected',exists(select 1 from auth.identities where user_id=profile.id and provider='google'),'hasPassword',exists(select 1 from auth.identities where user_id=profile.id and provider='email'),
    'hasAvatar',profile.avatar is not null,
    'avatar',case when profile.avatar is null then null else '/api/profile/photo?v='||profile.updated_at end,
    'usage',case when profile.account_status='approved' then viabil_private.usage(profile) else '{"unlimited":false,"balance":0,"used":0}'::jsonb end)
$$;

-- User = {id,name,email,role,roleLabel,accountStatus,createdAt,lastSignInAt,mfa,mfaRequired,mustChangePassword,tempPasswordExpiresAt,isSelf}
create or replace function viabil_private.admin_user_json(profile viabil_private.profiles, actor uuid)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',profile.id,'name',btrim(profile.name),'email',profile.email,'role',profile.role,
    'roleLabel',viabil_private.role_label(profile.role),'accountStatus',profile.account_status,'createdAt',profile.created_at,
    'lastSignInAt',facts->'lastSignInAt','mfa',facts->'mfa','mfaRequired',profile.mfa_required,
    'mustChangePassword',profile.must_change_password,'tempPasswordExpiresAt',profile.temp_password_expires_at,
    'isSelf',profile.id=actor)
  from (select viabil_private.auth_facts(profile.id) as facts) f
$$;

create or replace function viabil_private.change_detail(action text, details jsonb)
returns text language sql immutable set search_path='' as $$
  select case $1
    when 'user.create' then 'Conta criada com o perfil '||viabil_private.role_label($2->>'role')||'; senha temporária gerada.'
    when 'user.role' then 'Perfil alterado de '||viabil_private.role_label($2->>'from')||' para '||viabil_private.role_label($2->>'to')||'.'
    when 'user.update' then nullif(concat_ws(' ',
        case when $2->'fields' ? 'name' then 'Nome alterado.' end,
        case when $2->'fields' ? 'mfaRequired' then case when ($2->>'mfaRequired')::boolean
          then 'Verificação em duas etapas passou a ser obrigatória.' else 'Verificação em duas etapas deixou de ser obrigatória.' end end),'')
    when 'user.reset_password' then 'Senha temporária gerada; sessões encerradas.'
    when 'user.remove' then 'Acesso removido; sessões encerradas.'
    when 'user.restore' then 'Acesso reativado.'
    when 'user.password_changed' then 'Senha alterada pela própria pessoa.'
    when 'document.download' then 'Download do documento '||coalesce($2->>'filename','')||'.'
    when 'admin.overview' then 'Consulta ao painel de administração.'
    when 'account.delete' then 'Exclusão dos próprios dados (LGPD).'
    else null end
$$;

-- Change = {id, at, action, actor:{id,name,email}, target:{id,name,email}|null, detail}
create or replace function viabil_private.change_json(entry viabil_private.audit_log)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',entry.id,'at',entry.created_at,'action',entry.action,
    'actor',jsonb_build_object('id',entry.actor_id,'name',btrim(actor.name),'email',actor.email),
    'target',case when entry.action like 'user.%' or entry.action='account.delete' then
      jsonb_build_object('id',entry.target,'name',coalesce(btrim(person.name),entry.details->>'name'),'email',coalesce(person.email,entry.details->>'email'))
      else null end,
    'detail',viabil_private.change_detail(entry.action,entry.details))
  from (select 1) one
  left join viabil_private.profiles actor on actor.id=entry.actor_id
  left join viabil_private.profiles person on person.id::text=entry.target
$$;

-- ---------------------------------------------------------------- dispatcher
create or replace function public.viabil_api(operation text, payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid:=auth.uid(); profile viabil_private.profiles; target viabil_private.profiles;
  identity_user auth.users; study viabil_private.studies; document viabil_private.documents;
  link_row viabil_private.study_shares;
  stamp bigint:=floor(extract(epoch from clock_timestamp())*1000); result jsonb; items jsonb; paths jsonb;
  identifier text:=payload->>'id'; data jsonb; identity_value jsonb; charged boolean:=false; duplicate boolean:=false;
  op_key text; amount integer; previous integer; total bigint; bytes_total bigint; raw bytea; hash text;
  page integer; lot_filter text; filename text; source_url text; image text; rate_count integer;
  title text; issuer text; reference_text text; notes text; error_detail text;
  cursor_activity bigint; cursor_updated bigint; cursor_id text; declared_size integer; new_id uuid;
  secret text; person_name text; email_value text; role_value text; status_value text; search_text text;
  expires bigint; fields jsonb; mfa_value boolean; previous_role text;
begin
  if operation='ready' then return jsonb_build_object('status','ready'); end if;
  if uid is null then return jsonb_build_object('error','Entre na sua conta para continuar.','status',401); end if;
  select * into identity_user from auth.users where id=uid;
  if not found or identity_user.email_confirmed_at is null or identity_user.email is null then
    return jsonb_build_object('error','Solicite ao administrador a validação da sua conta.','status',403);
  end if;
  if jsonb_typeof(payload) is distinct from 'object' or octet_length(payload::text)>15728640 then return jsonb_build_object('error','Dados acima do limite.','status',413); end if;
  -- Per-account limit also applies to direct RPC clients, not just the Pages interface.
  insert into viabil_private.rate_limits values(uid,1,stamp+900000)
    on conflict(user_id) do update set count=case when viabil_private.rate_limits.expires_at>stamp then viabil_private.rate_limits.count+1 else 1 end,
      expires_at=case when viabil_private.rate_limits.expires_at>stamp then viabil_private.rate_limits.expires_at else stamp+900000 end
    returning count into rate_count;
  if rate_count>600 then return jsonb_build_object('error','Muitas tentativas. Aguarde alguns minutos.','status',429); end if;
  -- The identity, email and initial name come from Supabase Auth, never from the request payload.
  insert into viabil_private.profiles(id,email,name,created_at,updated_at,last_seen_at)
    values(uid,identity_user.email,
      left(coalesce(nullif(btrim(identity_user.raw_user_meta_data->>'full_name'),''),nullif(split_part(identity_user.email,'@',1),''),'Usuário')||' ',100),stamp,stamp,stamp)
    on conflict(id) do update set email=excluded.email,last_seen_at=stamp;
  select * into profile from viabil_private.profiles where id=uid for update;
  -- Keep rate accounting outside the mutation subtransaction so rejected requests
  -- still count, while a failed save rolls back its credit debit and document writes.
  begin
  -- Removed accounts and expired temporary passwords cannot even open a session.
  if profile.account_status='removed' then
    perform viabil_private.fail(403,'Seu acesso foi removido. Fale com o administrador.','ACCOUNT_REMOVED');
  end if;
  if profile.must_change_password and profile.temp_password_expires_at is not null and profile.temp_password_expires_at<=stamp then
    perform viabil_private.fail(403,'Sua senha temporária venceu. Peça uma nova ao administrador.','TEMP_PASSWORD_EXPIRED');
  end if;
  if operation='session' then return jsonb_build_object('user',viabil_private.public_user(profile)); end if;
  if operation='password-changed' then
    -- Called by the Worker after PUT /auth/v1/user. A direct call cannot skip the change:
    -- the bcrypt hash written by the administrator must have been replaced.
    if profile.must_change_password and profile.temp_password_fingerprint is not null
        and profile.temp_password_fingerprint=viabil_private.fingerprint(identity_user.encrypted_password) then
      perform viabil_private.fail(409,'Sua senha ainda não foi alterada. Tente novamente.','PASSWORD_UNCHANGED');
    end if;
    update viabil_private.profiles set must_change_password=false,temp_password_expires_at=null,temp_password_fingerprint=null,updated_at=stamp
      where id=uid returning * into profile;
    insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
      values(uid,'user.password_changed',uid::text,jsonb_build_object('name',btrim(profile.name),'email',profile.email),stamp);
    return jsonb_build_object('ok',true,'user',viabil_private.public_user(profile));
  end if;
  if profile.must_change_password then
    perform viabil_private.fail(403,'Crie sua senha para continuar.','PASSWORD_CHANGE_REQUIRED');
  end if;
  -- Pending or rejected people may still read their photo, export or erase their own data (LGPD).
  if profile.account_status<>'approved' and operation not in ('photo-get','account-export','account-delete') then
    perform viabil_private.fail(403,case when profile.account_status='pending' then 'Seu cadastro aguarda aprovação do administrador.' else 'Seu cadastro não foi aprovado.' end,
      case when profile.account_status='pending' then 'ACCOUNT_PENDING' else 'ACCOUNT_REJECTED' end);
  end if;
  if operation in ('overview','review','credits','audit') and not viabil_private.can(profile.role,'admin.overview') then
    perform viabil_private.fail(403,'Este recurso exige acesso de superadministrador.');
  end if;
  if operation like 'admin-%' and not viabil_private.can(profile.role,'admin.users') then
    perform viabil_private.fail(403,'Este recurso exige acesso de superadministrador.','ADMIN_REQUIRED');
  end if;
  -- Profile matrix (docs/usuarios-permissoes.md), enforced here and not only hidden in the interface.
  if (operation in ('save-study','delete-study') and not viabil_private.can(profile.role,'study.save'))
      or (operation in ('share-create','share-delete') and not viabil_private.can(profile.role,'study.share'))
      or (operation in ('add-document','document-reserve','document-complete','delete-document') and not viabil_private.can(profile.role,'document.add')) then
    perform viabil_private.fail(403,'O perfil '||viabil_private.role_label(profile.role)||' permite abrir estudos e simular, mas não salvar, compartilhar nem anexar documentos.','PERMISSION_DENIED');
  end if;

  case operation
  when 'usage' then return jsonb_build_object('usage',viabil_private.usage(profile));
  when 'profile' then
    update viabil_private.profiles set name=viabil_private.field(payload->'name',100,2),updated_at=stamp where id=uid returning * into profile;
    return jsonb_build_object('user',viabil_private.public_user(profile));
  when 'photo' then
    if payload->'image'='null' then image:=null;
    else image:=viabil_private.field(payload->'image',610000);
      if image !~ '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$' then perform viabil_private.fail(400,'Selecione uma imagem PNG, JPEG ou WebP.'); end if;
    end if;
    if image is not null then
      raw:=decode(split_part(image,',',2),'base64');
      if octet_length(raw)<12 or octet_length(raw)>450000 or not (
        (image like 'data:image/jpeg;%' and substring(raw from 1 for 3)=decode('ffd8ff','hex')) or
        (image like 'data:image/png;%' and substring(raw from 1 for 8)=decode('89504e470d0a1a0a','hex')) or
        (image like 'data:image/webp;%' and substring(raw from 1 for 4)=convert_to('RIFF','UTF8') and substring(raw from 9 for 4)=convert_to('WEBP','UTF8'))
      ) then perform viabil_private.fail(400,'Imagem inválida ou acima de 450 KB.'); end if;
    end if;
    update viabil_private.profiles set avatar=image,updated_at=stamp where id=uid returning * into profile;
    return jsonb_build_object('user',viabil_private.public_user(profile));
  when 'photo-get' then
    if profile.avatar is null then perform viabil_private.fail(404,'Foto não encontrada.'); end if;
    return jsonb_build_object('image',profile.avatar,'updatedAt',profile.updated_at);
  when 'studies' then
    select coalesce(jsonb_agg(s.payload||jsonb_build_object('updatedAt',s.updated_at,'lastOpenedAt',s.last_opened_at)
      order by greatest(s.updated_at,coalesce(s.last_opened_at,0)) desc,s.updated_at desc,s.id),'[]') into items
      from viabil_private.studies s where s.user_id=uid;
    return jsonb_build_object('studies',items);
  when 'studies-summary' then
    if coalesce(payload->>'limit','50') !~ '^\d{1,3}$' then perform viabil_private.fail(400,'Limite inválido.'); end if;
    amount:=least(greatest(coalesce(payload->>'limit','50')::integer,1),100);
    if nullif(payload->'cursor','null') is not null then
      if jsonb_typeof(payload->'cursor')<>'object' then perform viabil_private.fail(400,'Página inválida.'); end if;
      cursor_activity:=viabil_private.number(payload#>'{cursor,a}',0,1e15)::bigint;
      cursor_updated:=viabil_private.number(payload#>'{cursor,u}',0,1e15)::bigint;
      cursor_id:=viabil_private.field(payload#>'{cursor,i}',80,1);
    end if;
    select coalesce(jsonb_agg(viabil_private.study_summary(s) order by greatest(s.updated_at,coalesce(s.last_opened_at,0)) desc,s.updated_at desc,s.id),'[]')
      into items from (
        select * from viabil_private.studies st where st.user_id=uid and (cursor_id is null
          or greatest(st.updated_at,coalesce(st.last_opened_at,0))<cursor_activity
          or (greatest(st.updated_at,coalesce(st.last_opened_at,0))=cursor_activity
            and (st.updated_at<cursor_updated or (st.updated_at=cursor_updated and st.id>cursor_id))))
        order by greatest(st.updated_at,coalesce(st.last_opened_at,0)) desc,st.updated_at desc,st.id limit amount+1) s;
    select count(*) into total from viabil_private.studies where user_id=uid;
    return jsonb_build_object('studies',case when jsonb_array_length(items)>amount then items-amount else items end,
      'hasMore',jsonb_array_length(items)>amount,'total',total);
  when 'study','open-study','save-study','delete-study' then
    if identifier is null or identifier !~ '^[a-zA-Z0-9_-]{1,80}$' then perform viabil_private.fail(400,'Identificação do estudo inválida.'); end if;
    select * into study from viabil_private.studies where user_id=uid and id=identifier;
    if operation='save-study' then
      data:=viabil_private.validate_study(identifier,payload); identity_value:=viabil_private.identity(data->'lot');
      if study.id is null and (select count(*) from viabil_private.studies where user_id=uid)>=500 then perform viabil_private.fail(409,'Sua conta atingiu o limite de 500 estudos.'); end if;
      op_key:='study:'||identifier||':'||md5(identity_value::text);
      if profile.role<>'super_admin' and (study.id is null or study.identity<>identity_value) and not exists(
        select 1 from viabil_private.ledger l where l.user_id=uid and l.kind='use' and l.operation_key=op_key) then
        if profile.balance<1 then perform viabil_private.fail(409,'Seus usos acabaram. Solicite uma nova liberação.','NO_CREDITS'); end if;
        update viabil_private.profiles set balance=balance-1 where id=uid returning * into profile;
        insert into viabil_private.ledger(user_id,actor_id,kind,operation_key,delta,balance_after,note,created_at)
          values(uid,uid,'use',op_key,-1,profile.balance,'Orçamento gerado',stamp); charged:=true;
      end if;
      insert into viabil_private.studies(user_id,id,payload,identity,updated_at) values(uid,identifier,data,identity_value,stamp)
        on conflict(user_id,id) do update set payload=excluded.payload,identity=excluded.identity,updated_at=excluded.updated_at returning * into study;
      return jsonb_build_object('study',study.payload||jsonb_build_object('updatedAt',study.updated_at,'lastOpenedAt',study.last_opened_at),
        'usage',viabil_private.usage(profile),'charged',charged);
    end if;
    if study.id is null then perform viabil_private.fail(404,'Estudo não encontrado na sua conta.'); end if;
    if operation='delete-study' then
      select coalesce(jsonb_agg(storage_path),'[]') into paths from viabil_private.documents
        where user_id=uid and scope='lot' and lot_id=identifier and storage_path is not null;
      delete from viabil_private.documents where user_id=uid and scope='lot' and lot_id=identifier;
      delete from viabil_private.studies where user_id=uid and id=identifier;
      return jsonb_build_object('ok',true,'storagePaths',paths);
    elsif operation='open-study' then
      update viabil_private.studies set last_opened_at=stamp where user_id=uid and id=identifier;
      return jsonb_build_object('updatedAt',study.updated_at,'lastOpenedAt',stamp);
    end if;
    return jsonb_build_object('study',study.payload||jsonb_build_object('updatedAt',study.updated_at,'lastOpenedAt',study.last_opened_at));
  when 'share-create','shares','share-delete' then
    if identifier is null or identifier !~ '^[a-zA-Z0-9_-]{1,80}$' then perform viabil_private.fail(400,'Identificação do estudo inválida.'); end if;
    select * into study from viabil_private.studies where user_id=uid and id=identifier;
    if not found then perform viabil_private.fail(404,'Estudo não encontrado na sua conta.'); end if;
    if operation='share-create' then
      -- The 32-byte token is generated by the Worker; only its SHA-256 is stored.
      if coalesce(payload->>'token','') !~ '^[A-Za-z0-9_-]{43}$' then perform viabil_private.fail(400,'Link inválido.'); end if;
      if (select count(*) from viabil_private.study_shares x where x.user_id=uid and x.study_id=identifier
          and x.revoked_at is null and x.expires_at>stamp)>=20 then
        perform viabil_private.fail(409,'Este estudo já tem 20 links ativos. Revogue algum antes de criar outro.');
      end if;
      insert into viabil_private.study_shares(user_id,study_id,token_hash,snapshot,created_at,expires_at)
        values(uid,identifier,encode(sha256(convert_to(payload->>'token','UTF8')),'hex'),
          viabil_private.share_snapshot(study.payload,study.updated_at),stamp,stamp+30::bigint*86400000)
        returning * into link_row;
      return jsonb_build_object('share',viabil_private.share_json(link_row,stamp));
    elsif operation='shares' then
      select coalesce(jsonb_agg(viabil_private.share_json(x,stamp) order by x.created_at desc,x.id),'[]') into items
        from (select * from viabil_private.study_shares where user_id=uid and study_id=identifier order by created_at desc,id limit 50) x;
      return jsonb_build_object('shares',items);
    end if;
    if coalesce(payload->>'shareId','') !~ '^[0-9a-fA-F-]{36}$' then perform viabil_private.fail(400,'Link inválido.'); end if;
    -- Revocation keeps the counter for the owner but discards the frozen copy.
    update viabil_private.study_shares set revoked_at=stamp,snapshot='{}'::jsonb
      where id=(payload->>'shareId')::uuid and user_id=uid and study_id=identifier and revoked_at is null returning * into link_row;
    if not found then perform viabil_private.fail(404,'Link não encontrado ou já revogado.'); end if;
    return jsonb_build_object('ok',true,'share',viabil_private.share_json(link_row,stamp));
  when 'account-export' then
    return jsonb_build_object('format','viabileasy-account-export','version',1,'exportedAt',stamp,
      'notice','Cópia dos dados mantidos pelo ViabilEasy para esta conta. Senhas e tokens de acesso não são armazenados pelo aplicativo.',
      'profile',jsonb_build_object('id',profile.id,'email',profile.email,'name',profile.name,'role',profile.role,
        'accountStatus',profile.account_status,'creditBalance',profile.balance,'avatar',profile.avatar,
        'createdAt',profile.created_at,'updatedAt',profile.updated_at,'lastSeenAt',profile.last_seen_at,'reviewedAt',profile.reviewed_at),
      'studies',(select coalesce(jsonb_agg(s.payload||jsonb_build_object('updatedAt',s.updated_at,'lastOpenedAt',s.last_opened_at) order by s.updated_at desc,s.id),'[]')
        from viabil_private.studies s where s.user_id=uid),
      'documents',(select coalesce(jsonb_agg(viabil_private.document_json(d) order by d.created_at desc,d.id),'[]')
        from viabil_private.documents d where d.user_id=uid),
      'creditLedger',(select coalesce(jsonb_agg(jsonb_build_object('kind',l.kind,'delta',l.delta,'balanceAfter',l.balance_after,'note',l.note,'createdAt',l.created_at) order by l.created_at,l.id),'[]')
        from viabil_private.ledger l where l.user_id=uid),
      'shares',(select coalesce(jsonb_agg(viabil_private.share_json(x,stamp) order by x.created_at desc,x.id),'[]')
        from viabil_private.study_shares x where x.user_id=uid));
  when 'account-delete' then
    if coalesce(payload->>'confirm','')<>'EXCLUIR' then perform viabil_private.fail(400,'Digite EXCLUIR para confirmar a exclusão.','CONFIRMATION_REQUIRED'); end if;
    if profile.role='super_admin' then
      perform viabil_private.fail(409,'Contas de superadministrador são removidas pelo responsável técnico no painel do Supabase.','ADMIN_ACCOUNT');
    end if;
    select coalesce(jsonb_agg(storage_path),'[]') into paths from viabil_private.documents where user_id=uid and storage_path is not null;
    update viabil_private.profiles set reviewed_by=null where reviewed_by=uid;
    -- Cascades remove studies, shares, ledger entries and documents. The Auth user stays until an admin removes it.
    delete from viabil_private.profiles where id=uid;
    insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
      values(uid,'account.delete',uid::text,jsonb_build_object('name',btrim(profile.name),'email',profile.email),stamp);
    return jsonb_build_object('ok',true,'storagePaths',paths,'authUserRemains',true);
  when 'overview' then
    insert into viabil_private.audit_log(actor_id,action,created_at) values(uid,'admin.overview',stamp);
    select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'email',p.email,'name',p.name,'role',p.role,
      'accountStatus',p.account_status,'createdAt',p.created_at,'reviewedAt',p.reviewed_at,
      'reviewerName',(select name from viabil_private.profiles where id=p.reviewed_by),
      'studyCount',(select count(*) from viabil_private.studies where user_id=p.id),
      'creditBalance',p.balance,'usedCredits',(select count(*) from viabil_private.ledger where user_id=p.id and kind='use')) order by p.created_at desc,p.id),'[]')
      into items from (select * from viabil_private.profiles order by created_at desc,id limit 100) p;
    select jsonb_build_object('totals',jsonb_build_object('users',count(*),'superAdmins',count(*) filter(where role='super_admin'),
      'pendingUsers',count(*) filter(where account_status='pending'),'activeSessions',count(*) filter(where last_seen_at>stamp-1800000),
      'sessionLabel','CONTAS RECENTES','sessionDescription','Contas com atividade nos últimos 30 minutos',
      'studies',(select count(*) from viabil_private.studies)),'users',items) into result from viabil_private.profiles;
    select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'email',p.email,'name',p.name,'role',p.role,'createdAt',p.created_at) order by p.created_at,p.id),'[]')
      into items from (select * from viabil_private.profiles where account_status='pending' order by created_at,id limit 100) p;
    result:=result||jsonb_build_object('pendingUsers',items);
    select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.payload#>>'{lot,name}','updatedAt',s.updated_at,
      'ownerName',p.name,'ownerEmail',p.email) order by s.updated_at desc,s.user_id,s.id),'[]') into items
      from (select * from viabil_private.studies order by updated_at desc,user_id,id limit 20) s join viabil_private.profiles p on p.id=s.user_id;
    return result||jsonb_build_object('recentStudies',items);
  when 'audit' then
    select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'actorId',a.actor_id,
      'actorName',(select name from viabil_private.profiles where id=a.actor_id),'action',a.action,'target',a.target,
      'details',a.details,'createdAt',a.created_at) order by a.created_at desc,a.id desc),'[]') into items
      from (select * from viabil_private.audit_log order by created_at desc,id desc limit 100) a;
    return jsonb_build_object('entries',items);
  when 'review','credits' then
    select * into target from viabil_private.profiles where id=identifier::uuid for update;
    if not found then perform viabil_private.fail(404,'Conta não encontrada.'); end if;
    if operation='review' then
      if target.id=uid then perform viabil_private.fail(400,'Você não pode validar o próprio cadastro.'); end if;
      if coalesce(payload->>'decision','') not in ('approved','rejected') then perform viabil_private.fail(400,'Escolha aprovar ou recusar.'); end if;
      if target.account_status<>'pending' then perform viabil_private.fail(409,'Este cadastro já foi analisado. Atualize a lista.'); end if;
      update viabil_private.profiles set account_status=payload->>'decision',reviewed_by=uid,reviewed_at=stamp,updated_at=stamp where id=target.id returning * into target;
      return jsonb_build_object('user',viabil_private.public_user(target));
    end if;
    if target.account_status<>'approved' then perform viabil_private.fail(403,'A conta precisa estar aprovada para utilizar créditos.'); end if;
    if target.role='super_admin' then perform viabil_private.fail(400,'O superadministrador já possui uso sem limite.'); end if;
    amount:=viabil_private.number(payload->'amount',1,1000)::integer;
    if (payload->>'amount')::numeric<>amount then perform viabil_private.fail(400,'Informe uma quantidade inteira de créditos.'); end if;
    op_key:=viabil_private.field(payload->'requestKey',180,1);
    if op_key !~ '^[a-zA-Z0-9:_-]+$' then perform viabil_private.fail(400,'Identificação da operação inválida.'); end if;
    notes:=viabil_private.field(coalesce(payload->'note','""'::jsonb),250);
    select l.delta into previous from viabil_private.ledger l where user_id=target.id and kind='grant' and l.operation_key=op_key;
    if found then
      if previous<>amount then perform viabil_private.fail(409,'Esta operação já foi utilizada para outra quantidade de créditos.'); end if;
      duplicate:=true;
    else
      if target.balance+amount>1000000 then perform viabil_private.fail(409,'Saldo máximo atingido.'); end if;
      update viabil_private.profiles set balance=balance+amount where id=target.id returning * into target;
      insert into viabil_private.ledger(user_id,actor_id,kind,operation_key,delta,balance_after,note,created_at)
        values(target.id,uid,'grant',op_key,amount,target.balance,notes,stamp);
    end if;
    return jsonb_build_object('usage',viabil_private.usage(target)||jsonb_build_object('duplicate',duplicate));
  -- ------------------------------------------------------------ user management (super_admin only, checked above)
  when 'admin-users' then
    search_text:=lower(btrim(coalesce(payload->>'q','')));
    role_value:=coalesce(payload->>'role',''); status_value:=coalesce(payload->>'status','');
    if length(search_text)>100 then perform viabil_private.fail(400,'Busca muito longa.'); end if;
    if role_value<>'' and role_value not in ('user','super_admin','corretor','incorporadora','arquiteto','consulta') then
      perform viabil_private.fail(400,'Perfil inválido.');
    end if;
    if status_value<>'' and status_value not in ('pending','approved','rejected','removed') then
      perform viabil_private.fail(400,'Situação inválida.');
    end if;
    -- position() instead of LIKE: the search text is never a pattern.
    select coalesce(jsonb_agg(viabil_private.admin_user_json(p,uid) order by p.created_at desc,p.id),'[]') into items from (
      select * from viabil_private.profiles x
        where (search_text='' or position(search_text in lower(x.name))>0 or position(search_text in lower(x.email))>0)
          and (role_value='' or x.role=role_value) and (status_value='' or x.account_status=status_value)
        order by x.created_at desc,x.id limit 500) p;
    return jsonb_build_object('users',items,'roles',viabil_private.role_options());
  when 'admin-user-create' then
    person_name:=viabil_private.field(payload->'name',100,2);
    email_value:=lower(viabil_private.field(payload->'email',254,3));
    role_value:=coalesce(payload->>'role','');
    if email_value !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' then perform viabil_private.fail(400,'Informe um e-mail válido.'); end if;
    if role_value not in ('user','super_admin','corretor','incorporadora','arquiteto','consulta') then
      perform viabil_private.fail(400,'Escolha um perfil válido.');
    end if;
    if exists(select 1 from auth.users u where lower(u.email)=email_value)
        or exists(select 1 from viabil_private.profiles x where lower(x.email)=email_value) then
      perform viabil_private.fail(409,'Já existe uma conta com este e-mail.','EMAIL_TAKEN');
    end if;
    secret:=viabil_private.temporary_password(); hash:=viabil_private.hash_password(secret);
    new_id:=gen_random_uuid(); expires:=stamp+48::bigint*3600000;
    -- Same shape GoTrue writes for a confirmed e-mail user; the token columns must be '' (not null) for GoTrue.
    insert into auth.users(instance_id,id,aud,role,email,encrypted_password,email_confirmed_at,
        raw_app_meta_data,raw_user_meta_data,created_at,updated_at,
        confirmation_token,recovery_token,email_change_token_new,email_change,email_change_token_current,reauthentication_token)
      values(coalesce(identity_user.instance_id,'00000000-0000-0000-0000-000000000000'::uuid),new_id,'authenticated','authenticated',
        email_value,hash,now(),
        jsonb_build_object('provider','email','providers',jsonb_build_array('email')),
        jsonb_build_object('full_name',person_name,'email_verified',true),now(),now(),
        '','','','','','');
    insert into auth.identities(id,provider_id,user_id,identity_data,provider,last_sign_in_at,created_at,updated_at)
      values(gen_random_uuid(),new_id::text,new_id,
        jsonb_build_object('sub',new_id::text,'email',email_value,'email_verified',true,'phone_verified',false),
        'email',null,now(),now());
    -- The signup trigger may already have queued a pending profile; it is approved here with the chosen role.
    insert into viabil_private.profiles(id,email,name,role,account_status,balance,reviewed_by,reviewed_at,created_at,updated_at,last_seen_at,
        must_change_password,temp_password_expires_at,temp_password_fingerprint)
      values(new_id,email_value,person_name,role_value,'approved',0,uid,stamp,stamp,stamp,0,true,expires,viabil_private.fingerprint(hash))
      on conflict(id) do update set email=excluded.email,name=excluded.name,role=excluded.role,account_status='approved',
        reviewed_by=excluded.reviewed_by,reviewed_at=excluded.reviewed_at,updated_at=excluded.updated_at,must_change_password=true,
        temp_password_expires_at=excluded.temp_password_expires_at,temp_password_fingerprint=excluded.temp_password_fingerprint
      returning * into target;
    insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
      values(uid,'user.create',new_id::text,jsonb_build_object('name',person_name,'email',email_value,'role',role_value),stamp);
    return jsonb_build_object('user',viabil_private.admin_user_json(target,uid),'temporaryPassword',secret,'expiresAt',expires);
  when 'admin-user-update','admin-user-reset-password','admin-user-remove','admin-user-restore' then
    if identifier is null or identifier !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      perform viabil_private.fail(400,'Conta inválida.');
    end if;
    if identifier::uuid=uid then
      perform viabil_private.fail(400,'Você não pode alterar a própria conta por aqui.','SELF_ACTION');
    end if;
    select * into target from viabil_private.profiles where id=identifier::uuid for update;
    if not found then perform viabil_private.fail(404,'Conta não encontrada.'); end if;
    if operation='admin-user-update' then
      fields:='[]'::jsonb; previous_role:=target.role;
      if payload ? 'name' then
        person_name:=viabil_private.field(payload->'name',100,2);
        if person_name<>btrim(target.name) then fields:=fields||'["name"]'::jsonb; else person_name:=null; end if;
      end if;
      if payload ? 'role' then
        role_value:=coalesce(payload->>'role','');
        if role_value not in ('user','super_admin','corretor','incorporadora','arquiteto','consulta') then
          perform viabil_private.fail(400,'Escolha um perfil válido.');
        end if;
        if role_value=target.role then role_value:=null;
        elsif target.role='super_admin' then perform viabil_private.ensure_other_admin(target.id);
        end if;
      end if;
      if payload ? 'mfaRequired' then
        if jsonb_typeof(payload->'mfaRequired') is distinct from 'boolean' then perform viabil_private.fail(400,'Confira os campos enviados.'); end if;
        mfa_value:=(payload->>'mfaRequired')::boolean;
        if mfa_value=target.mfa_required then mfa_value:=null; else fields:=fields||'["mfaRequired"]'::jsonb; end if;
      end if;
      update viabil_private.profiles set name=coalesce(person_name,name),role=coalesce(role_value,role),
          mfa_required=coalesce(mfa_value,mfa_required),
          updated_at=case when person_name is null and role_value is null and mfa_value is null then updated_at else stamp end
        where id=target.id returning * into target;
      if role_value is not null then
        insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
          values(uid,'user.role',target.id::text,jsonb_build_object('from',previous_role,'to',role_value,'name',btrim(target.name),'email',target.email),stamp);
      end if;
      if jsonb_array_length(fields)>0 then
        insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
          values(uid,'user.update',target.id::text,jsonb_build_object('fields',fields,'mfaRequired',target.mfa_required,
            'name',btrim(target.name),'email',target.email),stamp);
      end if;
      return jsonb_build_object('user',viabil_private.admin_user_json(target,uid));
    elsif operation='admin-user-reset-password' then
      if target.account_status='removed' then
        perform viabil_private.fail(409,'Reative o acesso antes de gerar uma nova senha.','ACCOUNT_REMOVED');
      end if;
      secret:=viabil_private.temporary_password(); hash:=viabil_private.hash_password(secret); expires:=stamp+48::bigint*3600000;
      update auth.users set encrypted_password=hash,email_confirmed_at=coalesce(email_confirmed_at,now()),updated_at=now() where id=target.id;
      if not found then perform viabil_private.fail(404,'Conta não encontrada no Supabase Auth.'); end if;
      if not exists(select 1 from auth.identities where user_id=target.id and provider='email') then
        insert into auth.identities(id,provider_id,user_id,identity_data,provider,last_sign_in_at,created_at,updated_at)
          values(gen_random_uuid(),target.id::text,target.id,
            jsonb_build_object('sub',target.id::text,'email',target.email,'email_verified',true,'phone_verified',false),
            'email',null,now(),now());
      end if;
      perform viabil_private.revoke_sessions(target.id);
      update viabil_private.profiles set must_change_password=true,temp_password_expires_at=expires,
          temp_password_fingerprint=viabil_private.fingerprint(hash),updated_at=stamp
        where id=target.id returning * into target;
      insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
        values(uid,'user.reset_password',target.id::text,jsonb_build_object('name',btrim(target.name),'email',target.email),stamp);
      return jsonb_build_object('temporaryPassword',secret,'expiresAt',expires,'user',viabil_private.admin_user_json(target,uid));
    elsif operation='admin-user-remove' then
      if target.account_status='removed' then perform viabil_private.fail(409,'Este acesso já foi removido.'); end if;
      perform viabil_private.ensure_other_admin(target.id);
      status_value:=target.account_status;
      update viabil_private.profiles set account_status='removed',updated_at=stamp where id=target.id returning * into target;
      perform viabil_private.set_banned(target.id,true);
      perform viabil_private.revoke_sessions(target.id);
      insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
        values(uid,'user.remove',target.id::text,jsonb_build_object('previousStatus',status_value,'name',btrim(target.name),'email',target.email),stamp);
      return jsonb_build_object('user',viabil_private.admin_user_json(target,uid));
    end if;
    if target.account_status<>'removed' then perform viabil_private.fail(409,'Esta conta não está removida.'); end if;
    update viabil_private.profiles set account_status='approved',reviewed_by=uid,reviewed_at=stamp,updated_at=stamp
      where id=target.id returning * into target;
    perform viabil_private.set_banned(target.id,false);
    insert into viabil_private.audit_log(actor_id,action,target,details,created_at)
      values(uid,'user.restore',target.id::text,jsonb_build_object('name',btrim(target.name),'email',target.email),stamp);
    return jsonb_build_object('user',viabil_private.admin_user_json(target,uid));
  when 'admin-changes' then
    if coalesce(payload->>'limit','50') !~ '^\d{1,3}$' then perform viabil_private.fail(400,'Limite inválido.'); end if;
    amount:=least(greatest(coalesce(payload->>'limit','50')::integer,1),200);
    select coalesce(jsonb_agg(viabil_private.change_json(a) order by a.created_at desc,a.id desc),'[]') into items
      from (select * from viabil_private.audit_log order by created_at desc,id desc limit amount) a;
    return jsonb_build_object('changes',items);
  when 'documents' then
    if coalesce(payload->>'page','0') !~ '^\d{1,5}$' then perform viabil_private.fail(400,'Página inválida.'); end if;
    page:=coalesce(payload->>'page','0')::integer; lot_filter:=coalesce(payload->>'lotId','');
    if lot_filter<>'' and lot_filter !~ '^[a-zA-Z0-9_-]{1,80}$' then perform viabil_private.fail(400,'Terreno inválido.'); end if;
    select count(*) into total from viabil_private.documents d where d.status='registered' and (profile.role='super_admin' or d.scope='library' or d.user_id=uid)
      and (lot_filter='' or d.scope='library' or (d.user_id=uid and d.lot_id=lot_filter));
    select coalesce(jsonb_agg(viabil_private.document_json(d) order by d.created_at desc,d.id),'[]') into items from (
      select * from viabil_private.documents d where d.status='registered' and (profile.role='super_admin' or d.scope='library' or d.user_id=uid)
      and (lot_filter='' or d.scope='library' or (d.user_id=uid and d.lot_id=lot_filter)) order by d.created_at desc,d.id limit 25 offset page*25) d;
    return jsonb_build_object('documents',items,'total',total,'page',page,'pageSize',25);
  when 'add-document','document-reserve' then
    if coalesce(payload->>'scope','') not in ('library','lot') then perform viabil_private.fail(400,'Selecione o destino do documento.'); end if;
    if payload->>'scope'='library' and not viabil_private.can(profile.role,'document.library') then perform viabil_private.fail(403,'Somente o administrador pode cadastrar legislação geral.'); end if;
    title:=viabil_private.field(payload->'title',160,1); issuer:=viabil_private.field(payload->'issuer',160,1);
    reference_text:=viabil_private.field(coalesce(payload->'reference','""'::jsonb),250);
    notes:=viabil_private.field(coalesce(payload->'notes','""'::jsonb),1500);
    filename:=regexp_replace(viabil_private.field(payload->'filename',180,1),'^.*[/\\]','');
    source_url:=viabil_private.field(coalesce(payload->'sourceURL','""'::jsonb),1500);
    if filename !~* '\.pdf$' or coalesce(payload->>'category','') not in ('legislacao','certidao','planta','matricula','outro') then perform viabil_private.fail(400,'Selecione a categoria e um arquivo PDF.'); end if;
    if source_url<>'' and source_url !~ '^https?://[^/@\s:]+(:[0-9]+)?([/?#][^\s]*)?$' then perform viabil_private.fail(400,'Informe um link HTTP ou HTTPS válido.'); end if;
    if payload->>'scope'='lot' then
      select * into study from viabil_private.studies where user_id=uid and id=viabil_api.payload->>'lotId';
      if not found then perform viabil_private.fail(404,'Salve o estudo na sua conta antes de anexar documentos.'); end if;
    end if;
    if operation='document-reserve' then
      -- Storage upload: the Worker (or the browser, with a signed URL) sends the bytes to the private bucket.
      declared_size:=viabil_private.number(payload->'size',12,10485760)::integer;
      if (payload->>'size')::numeric<>declared_size then perform viabil_private.fail(400,'Tamanho do arquivo inválido.'); end if;
      hash:=coalesce(payload->>'sha256','');
      if hash !~ '^[0-9a-f]{64}$' then perform viabil_private.fail(400,'Resumo SHA-256 do arquivo inválido.'); end if;
      -- Abandoned or retried reservations are released; their objects are removed by the Worker.
      with released as (delete from viabil_private.documents where user_id=uid and status='uploading'
          and (created_at<stamp-86400000 or (sha256=hash and scope=payload->>'scope' and coalesce(lot_id,'')=coalesce(study.id,'')))
          returning storage_path)
        select coalesce(jsonb_agg(storage_path),'[]') into paths from released;
      select count(*),coalesce(sum(size),0) into total,bytes_total from viabil_private.documents where user_id=uid;
      if total>=100 or bytes_total+declared_size>104857600 then perform viabil_private.fail(409,'Limite de 100 documentos ou 100 MB atingido.'); end if;
      new_id:=gen_random_uuid();
      insert into viabil_private.documents(id,user_id,scope,lot_id,lot_name,title,issuer,reference,category,source_url,notes,filename,size,sha256,pdf,storage_path,status,created_at)
        values(new_id,uid,payload->>'scope',study.id,study.payload#>>'{lot,name}',title,issuer,reference_text,payload->>'category',source_url,notes,filename,
          declared_size,hash,null,uid::text||'/'||new_id::text||'.pdf','uploading',stamp)
        returning * into document;
      return jsonb_build_object('document',viabil_private.document_json(document),'path',document.storage_path,'releasedPaths',paths);
    end if;
    if jsonb_typeof(payload->'pdf') is distinct from 'string' or length(payload->>'pdf')>13981016 then perform viabil_private.fail(413,'Use um PDF de até 10 MB.'); end if;
    if payload->>'pdf' !~ '^[A-Za-z0-9+/]+={0,2}$' then perform viabil_private.fail(400,'PDF inválido.'); end if;
    raw:=decode(payload->>'pdf','base64');
    if octet_length(raw)>10485760 then perform viabil_private.fail(413,'Use um PDF de até 10 MB.'); end if;
    if substring(raw from 1 for 5)<>convert_to('%PDF-','UTF8') or position(convert_to('%%EOF','UTF8') in substring(raw from greatest(1,octet_length(raw)-2047)))=0 then
      perform viabil_private.fail(400,'O arquivo não possui a estrutura esperada de um PDF.'); end if;
    select count(*),coalesce(sum(size),0) into total,bytes_total from viabil_private.documents where user_id=uid;
    if total>=100 or bytes_total+octet_length(raw)>104857600 then perform viabil_private.fail(409,'Limite de 100 documentos ou 100 MB atingido.'); end if;
    hash:=encode(sha256(raw),'hex');
    insert into viabil_private.documents(user_id,scope,lot_id,lot_name,title,issuer,reference,category,source_url,notes,filename,size,sha256,pdf,created_at)
      values(uid,payload->>'scope',study.id,study.payload#>>'{lot,name}',title,issuer,reference_text,payload->>'category',source_url,notes,filename,octet_length(raw),hash,raw,stamp)
      returning * into document;
    return jsonb_build_object('document',viabil_private.document_json(document));
  when 'document-complete' then
    select * into document from viabil_private.documents where id=identifier::uuid and user_id=uid and status='uploading' for update;
    if not found then perform viabil_private.fail(404,'Envio não encontrado ou já concluído.'); end if;
    if coalesce(payload->>'sha256','')<>document.sha256 or coalesce(payload->>'size','')<>document.size::text then
      perform viabil_private.fail(409,'O arquivo enviado não corresponde ao PDF informado.');
    end if;
    update viabil_private.documents set status='registered' where id=document.id returning * into document;
    return jsonb_build_object('document',viabil_private.document_json(document));
  when 'file','delete-document' then
    select * into document from viabil_private.documents d where id=identifier::uuid and
      (profile.role='super_admin' or d.user_id=uid or (operation='file' and d.scope='library'));
    if not found or (operation='file' and document.status<>'registered') then perform viabil_private.fail(404,'Documento não encontrado ou sem acesso.'); end if;
    if operation='delete-document' then
      delete from viabil_private.documents where id=document.id;
      return jsonb_build_object('ok',true,'storagePath',document.storage_path);
    end if;
    if profile.role='super_admin' then
      insert into viabil_private.audit_log(actor_id,action,target,details,created_at) values(uid,'document.download',document.id::text,
        jsonb_build_object('ownerId',document.user_id,'scope',document.scope,'filename',document.filename),stamp);
    end if;
    if document.pdf is null then return jsonb_build_object('storagePath',document.storage_path,'filename',document.filename); end if;
    return jsonb_build_object('pdf',encode(document.pdf,'base64'),'filename',document.filename);
  else perform viabil_private.fail(404,'Recurso não encontrado.');
  end case;
  return '{}';
exception
  when sqlstate 'P0001' then
    get stacked diagnostics error_detail=pg_exception_detail;
    return jsonb_build_object('error',sqlerrm)||error_detail::jsonb;
  when unique_violation then return jsonb_build_object('error','Este registro já existe neste destino.','status',409);
  when invalid_text_representation or numeric_value_out_of_range or invalid_parameter_value then
    return jsonb_build_object('error','Confira os dados enviados.','status',400);
  end;
end $$;

-- ---------------------------------------------------------------- storage policy helpers
-- Removed accounts lose access to their objects too.
create or replace function public.viabil_storage_can_read(object_name text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from viabil_private.documents d join viabil_private.profiles p on p.id=auth.uid()
    where d.storage_path=object_name and p.account_status<>'removed' and (d.user_id=p.id
      or (d.status='registered' and p.account_status='approved' and (d.scope='library' or p.role='super_admin'))))
$$;
create or replace function public.viabil_storage_reserved(object_name text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from viabil_private.documents d join viabil_private.profiles p on p.id=d.user_id
    where d.storage_path=object_name and d.user_id=auth.uid() and d.status='uploading'
      and p.account_status='approved' and not p.must_change_password and viabil_private.can(p.role,'document.add'))
$$;

create or replace function public.viabil_ready() returns jsonb language plpgsql security definer set search_path='' as $$
declare probe bigint;
begin
  select count(*) into probe from (select 1 from viabil_private.profiles limit 1) sample;
  return jsonb_build_object('status','ready','schema','202611270001');
exception when others then
  return jsonb_build_object('status','unavailable');
end $$;

-- ---------------------------------------------------------------- grants
revoke all on all tables in schema viabil_private from public,anon,authenticated;
revoke all on all functions in schema viabil_private from public,anon,authenticated;
revoke all on function public.viabil_api(text,jsonb) from public,anon,authenticated;
grant execute on function public.viabil_api(text,jsonb) to authenticated;
revoke all on function public.viabil_ready() from public;
grant execute on function public.viabil_ready() to anon,authenticated;
revoke all on function public.viabil_storage_can_read(text) from public,anon;
revoke all on function public.viabil_storage_reserved(text) from public,anon;
grant execute on function public.viabil_storage_can_read(text) to authenticated;
grant execute on function public.viabil_storage_reserved(text) to authenticated;

notify pgrst, 'reload schema';
commit;

-- Expected: schema=202611270001, can_matrix=true, roles=6.
select public.viabil_ready()->>'schema' as schema,
  (viabil_private.can('consulta','study.save') is false and viabil_private.can('corretor','study.save')
    and viabil_private.can('super_admin','admin.users') and not viabil_private.can('arquiteto','admin.users')) as can_matrix,
  jsonb_array_length(viabil_private.role_options()) as roles;
