-- Execute after 202610300001_pages.sql and 202610300002_signup_profiles.sql (Supabase SQL Editor).
-- Idempotent and additive: existing studies, profiles, documents (bytea) and grants are preserved.
-- Adds: summarized study listing, lot.meta snapshot validation, read-only share links,
-- LGPD export/deletion, append-only audit log, avatar outside the session payload,
-- Supabase Storage for new PDFs (bucket "documents") and a readiness probe that reads a table.
begin;

-- ---------------------------------------------------------------- tables
create table if not exists viabil_private.study_shares (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  study_id text not null,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  snapshot jsonb not null,
  created_at bigint not null, expires_at bigint not null, revoked_at bigint,
  views integer not null default 0 check (views >= 0), last_viewed_at bigint,
  foreign key (user_id, study_id) references viabil_private.studies(user_id, id) on delete cascade
);
create index if not exists viabil_share_study on viabil_private.study_shares(user_id, study_id, created_at desc);

-- No foreign keys: audit entries must survive account deletion and can never be cascaded away.
create table if not exists viabil_private.audit_log (
  id bigint generated always as identity primary key,
  actor_id uuid not null,
  action text not null check (action in ('document.download','admin.overview','account.delete')),
  target text,
  details jsonb not null default '{}'::jsonb,
  created_at bigint not null
);
create index if not exists viabil_audit_date on viabil_private.audit_log(created_at desc);

create or replace function viabil_private.audit_append_only()
returns trigger language plpgsql set search_path='' as $$
begin
  raise exception 'audit_log aceita somente inserções.' using errcode='42501';
end $$;
drop trigger if exists viabil_audit_append_only on viabil_private.audit_log;
create trigger viabil_audit_append_only before update or delete on viabil_private.audit_log
  for each row execute function viabil_private.audit_append_only();
drop trigger if exists viabil_audit_no_truncate on viabil_private.audit_log;
create trigger viabil_audit_no_truncate before truncate on viabil_private.audit_log
  for each statement execute function viabil_private.audit_append_only();

-- PDFs: new files live in Supabase Storage; legacy rows keep their bytea content.
alter table viabil_private.documents alter column pdf drop not null;
alter table viabil_private.documents add column if not exists storage_path text;
alter table viabil_private.documents add column if not exists status text not null default 'registered';
do $$
begin
  if not exists (select 1 from pg_constraint where conname='viabil_document_content') then
    alter table viabil_private.documents add constraint viabil_document_content
      check (pdf is not null or storage_path is not null);
  end if;
  if not exists (select 1 from pg_constraint where conname='viabil_document_status') then
    alter table viabil_private.documents add constraint viabil_document_status
      check (status in ('registered','uploading') and (status='registered' or storage_path is not null));
  end if;
end $$;
create unique index if not exists viabil_document_storage on viabil_private.documents(storage_path) where storage_path is not null;

alter table viabil_private.study_shares enable row level security;
alter table viabil_private.audit_log enable row level security;
revoke all on all tables in schema viabil_private from public,anon,authenticated;

-- ---------------------------------------------------------------- helpers
-- lot.meta = {engineVersion, rulesVersion, savedAt, thesis?, result:{residual,residualPV,vgv,units,computable,ca,height}}
-- Unknown keys are dropped; wrong types or oversized values are rejected.
create or replace function viabil_private.clean_meta(meta jsonb)
returns jsonb language plpgsql immutable set search_path='' as $$
declare cleaned jsonb:='{}'::jsonb; result jsonb; output jsonb:='{}'::jsonb; key text; value jsonb;
begin
  if meta is null or meta='null'::jsonb then return null; end if;
  if jsonb_typeof(meta)<>'object' or octet_length(meta::text)>4000 then
    perform viabil_private.fail(400,'Resumo do resultado inválido.');
  end if;
  foreach key in array array['engineVersion','rulesVersion'] loop
    if nullif(meta->key,'null') is not null then
      if jsonb_typeof(meta->key)<>'string' or length(meta->>key) not between 1 and 40 then
        perform viabil_private.fail(400,'Versão do motor de cálculo inválida.');
      end if;
      cleaned:=cleaned||jsonb_build_object(key,meta->key);
    end if;
  end loop;
  value:=nullif(meta->'savedAt','null');
  if value is not null then
    if not ((jsonb_typeof(value)='number' and (value#>>'{}')::numeric between 0 and 1e14)
      or (jsonb_typeof(value)='string' and value#>>'{}' ~ '^\d{4}-\d{2}-\d{2}T[0-9:.+Z-]{1,30}$')) then
      perform viabil_private.fail(400,'Data do resultado inválida.');
    end if;
    cleaned:=cleaned||jsonb_build_object('savedAt',value);
  end if;
  if nullif(meta->'thesis','null') is not null then
    if jsonb_typeof(meta->'thesis')<>'string' or length(meta->>'thesis')>300 then
      perform viabil_private.fail(400,'Tese do estudo inválida.');
    end if;
    cleaned:=cleaned||jsonb_build_object('thesis',meta->'thesis');
  end if;
  result:=nullif(meta->'result','null');
  if result is not null then
    if jsonb_typeof(result)<>'object' then perform viabil_private.fail(400,'Resumo do resultado inválido.'); end if;
    foreach key in array array['residual','residualPV','vgv','units','computable','ca','height'] loop
      value:=result->key;
      if value is not null and value<>'null'::jsonb then
        if jsonb_typeof(value)<>'number' or abs((value#>>'{}')::numeric)>1e15 then
          perform viabil_private.fail(400,'Resumo do resultado inválido.');
        end if;
        output:=output||jsonb_build_object(key,value);
      elsif value is not null then output:=output||jsonb_build_object(key,null);
      end if;
    end loop;
    cleaned:=cleaned||jsonb_build_object('result',output);
  end if;
  return cleaned;
end $$;

create or replace function viabil_private.validate_study(identifier text, data jsonb)
returns jsonb language plpgsql immutable set search_path='' as $$
declare lot jsonb:=data->'lot'; scenario jsonb:=data->'scenario'; key text; point jsonb; points jsonb; value numeric; meta jsonb;
begin
  if identifier is null or identifier !~ '^[a-zA-Z0-9_-]{1,80}$' or jsonb_typeof(lot) is distinct from 'object'
    or lot->>'id' is distinct from identifier or jsonb_typeof(scenario) is distinct from 'object' then
    perform viabil_private.fail(400,'Terreno ou cenário inválido.');
  end if;
  perform viabil_private.field(lot->'name',120,1);
  value:=viabil_private.number(lot->'area',0,1000000);
  if value=0 then perform viabil_private.fail(400,'Área inválida.'); end if;
  foreach key in array array['width','depth'] loop
    value:=viabil_private.number(lot->key,0,20000);
    if value=0 then perform viabil_private.fail(400,'Dimensões inválidas.'); end if;
  end loop;
  foreach key in array array['lat','lng'] loop
    if nullif(lot->key,'null') is not null then
      perform viabil_private.number(lot->key,case when key='lat' then -90 else -180 end,case when key='lat' then 90 else 180 end);
    end if;
  end loop;
  if nullif(lot->'geometry','null') is not null then
    if jsonb_typeof(lot->'geometry') is distinct from 'object' or jsonb_typeof(lot#>'{geometry,vertices}') is distinct from 'array' then
      perform viabil_private.fail(400,'Geometria inválida.');
    end if;
    foreach key in array array['vertices','geographic','metricCoordinates'] loop
      points:=nullif(lot->'geometry'->key,'null');
      if points is not null then
        if jsonb_typeof(points) is distinct from 'array' then perform viabil_private.fail(400,'Geometria inválida.'); end if;
        if jsonb_array_length(points)<3 or jsonb_array_length(points)>(case when key='vertices' then 120 else 121 end) then
          perform viabil_private.fail(400,'Geometria inválida.');
        end if;
        for point in select * from jsonb_array_elements(points) loop
          if jsonb_typeof(point) is distinct from 'array' then perform viabil_private.fail(400,'Coordenadas inválidas.'); end if;
          if jsonb_array_length(point)<>2 then perform viabil_private.fail(400,'Coordenadas inválidas.'); end if;
          perform viabil_private.number(point->0,-1e15,1e15); perform viabil_private.number(point->1,-1e15,1e15);
        end loop;
      end if;
    end loop;
    if nullif(lot#>'{geometry,crs}','null') is not null then perform viabil_private.field(lot#>'{geometry,crs}',100,1); end if;
  end if;
  meta:=viabil_private.clean_meta(lot->'meta');
  lot:=case when meta is null then lot-'meta' else lot||jsonb_build_object('meta',meta) end;
  foreach key in array array['floors','to','efficiency','unitArea','price','cost','landPrice','indirect','profit'] loop
    perform viabil_private.number(scenario->key,0,1e12);
  end loop;
  value:=(scenario->>'floors')::numeric;
  if value<>floor(value) or value<1 or value>80 or (scenario->>'unitArea')::numeric<=0
    or (scenario->>'efficiency')::numeric<=0 or (scenario->>'efficiency')::numeric>100 or (scenario->>'to')::numeric>100
    or coalesce(scenario->>'use','') not in ('H1','H3','Comercial','Flats','Misto') then perform viabil_private.fail(400,'Cenário inválido.'); end if;
  data:=jsonb_build_object('lot',lot,'scenario',scenario,'polygon',data->'polygon','draft',data->'draft','context',data->'context');
  if octet_length(data::text)>150000 then perform viabil_private.fail(413,'Este estudo excede o tamanho permitido.'); end if;
  return data;
end $$;

-- Session payload carries a short URL instead of the base64 image (kept as "avatar" for older clients).
create or replace function viabil_private.public_user(profile viabil_private.profiles)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',profile.id,'email',profile.email,'name',profile.name,'role',profile.role,
    'accountStatus',profile.account_status,'googleConnected',exists(select 1 from auth.identities where user_id=profile.id and provider='google'),'hasPassword',exists(select 1 from auth.identities where user_id=profile.id and provider='email'),
    'hasAvatar',profile.avatar is not null,
    'avatar',case when profile.avatar is null then null else '/api/profile/photo?v='||profile.updated_at end,
    'usage',case when profile.account_status='approved' then viabil_private.usage(profile) else '{"unlimited":false,"balance":0,"used":0}'::jsonb end)
$$;

create or replace function viabil_private.document_json(document viabil_private.documents)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',document.id,'ownerId',document.user_id,
    'ownerName',(select name from viabil_private.profiles where id=document.user_id),
    'scope',document.scope,'lotId',document.lot_id,'lotName',document.lot_name,
    'title',document.title,'issuer',document.issuer,'reference',document.reference,'category',document.category,
    'sourceURL',document.source_url,'notes',document.notes,'filename',document.filename,'size',document.size,
    'sha256',document.sha256,'createdAt',document.created_at,'url','/api/documents/'||document.id||'/file',
    'storage',case when document.storage_path is null then 'database' else 'storage' end,'status',document.status)
$$;

create or replace function viabil_private.study_summary(study viabil_private.studies)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',study.id,'name',study.payload#>>'{lot,name}','area',study.payload#>'{lot,area}',
    'updatedAt',study.updated_at,'lastOpenedAt',study.last_opened_at,
    'scenario',jsonb_build_object('use',study.payload#>>'{scenario,use}'),
    'kpis',case when jsonb_typeof(study.payload#>'{lot,meta,result}')='object' then study.payload#>'{lot,meta,result}' else null end)
$$;

-- Frozen public copy: no draft, lookup context, owner id or e-mail.
create or replace function viabil_private.share_snapshot(payload jsonb, updated bigint)
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object('lot',payload->'lot','scenario',payload->'scenario','polygon',payload->'polygon','studyUpdatedAt',updated)
$$;

create or replace function viabil_private.share_json(link_row viabil_private.study_shares, stamp bigint)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object('id',link_row.id,'studyId',link_row.study_id,'createdAt',link_row.created_at,'expiresAt',link_row.expires_at,
    'revokedAt',link_row.revoked_at,'views',link_row.views,'lastViewedAt',link_row.last_viewed_at,
    'status',case when link_row.revoked_at is not null then 'revoked' when link_row.expires_at<=stamp then 'expired' else 'active' end)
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
  if operation='session' then return jsonb_build_object('user',viabil_private.public_user(profile)); end if;
  -- Pending or rejected people may still read their photo, export or erase their own data (LGPD).
  if profile.account_status<>'approved' and operation not in ('photo-get','account-export','account-delete') then
    perform viabil_private.fail(403,case when profile.account_status='pending' then 'Seu cadastro aguarda aprovação do administrador.' else 'Seu cadastro não foi aprovado.' end,
      case when profile.account_status='pending' then 'ACCOUNT_PENDING' else 'ACCOUNT_REJECTED' end);
  end if;
  if operation in ('overview','review','credits','audit') and profile.role<>'super_admin' then perform viabil_private.fail(403,'Este recurso exige acesso de superadministrador.'); end if;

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
    insert into viabil_private.audit_log(actor_id,action,target,created_at) values(uid,'account.delete',uid::text,stamp);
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
    if payload->>'scope'='library' and profile.role<>'super_admin' then perform viabil_private.fail(403,'Somente o administrador pode cadastrar legislação geral.'); end if;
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

-- ---------------------------------------------------------------- anonymous share view
create or replace function public.viabil_share(token text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare stamp bigint:=floor(extract(epoch from clock_timestamp())*1000); link_row viabil_private.study_shares;
begin
  if token is null or token !~ '^[A-Za-z0-9_-]{43}$' then
    return jsonb_build_object('error','Link inválido.','status',400);
  end if;
  update viabil_private.study_shares set views=views+1,last_viewed_at=stamp
    where token_hash=encode(sha256(convert_to(token,'UTF8')),'hex') and revoked_at is null and expires_at>stamp
    returning * into link_row;
  if not found then return jsonb_build_object('error','Este link expirou, foi revogado ou não existe.','status',404); end if;
  return jsonb_build_object('report',link_row.snapshot,'createdAt',link_row.created_at,'expiresAt',link_row.expires_at,'views',link_row.views);
end $$;

-- ---------------------------------------------------------------- storage policy helpers
create or replace function public.viabil_storage_can_read(object_name text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from viabil_private.documents d join viabil_private.profiles p on p.id=auth.uid()
    where d.storage_path=object_name and (d.user_id=p.id
      or (d.status='registered' and p.account_status='approved' and (d.scope='library' or p.role='super_admin'))))
$$;
create or replace function public.viabil_storage_reserved(object_name text)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from viabil_private.documents d
    where d.storage_path=object_name and d.user_id=auth.uid() and d.status='uploading')
$$;

-- Readiness reads a real table, so the keepalive request also exercises the database.
create or replace function public.viabil_ready() returns jsonb language plpgsql security definer set search_path='' as $$
declare probe bigint;
begin
  select count(*) into probe from (select 1 from viabil_private.profiles limit 1) sample;
  return jsonb_build_object('status','ready','schema','202611260001');
exception when others then
  return jsonb_build_object('status','unavailable');
end $$;

-- ---------------------------------------------------------------- grants
revoke all on all functions in schema viabil_private from public,anon,authenticated;
revoke all on function public.viabil_api(text,jsonb) from public,anon,authenticated;
grant execute on function public.viabil_api(text,jsonb) to authenticated;
revoke all on function public.viabil_ready() from public;
grant execute on function public.viabil_ready() to anon,authenticated;
revoke all on function public.viabil_share(text) from public;
grant execute on function public.viabil_share(text) to anon,authenticated;
revoke all on function public.viabil_storage_can_read(text) from public,anon;
revoke all on function public.viabil_storage_reserved(text) from public,anon;
grant execute on function public.viabil_storage_can_read(text) to authenticated;
grant execute on function public.viabil_storage_reserved(text) to authenticated;

-- ---------------------------------------------------------------- Supabase Storage (skipped on plain PostgreSQL)
do $storage$
begin
  if to_regclass('storage.objects') is null or to_regclass('storage.buckets') is null then
    raise notice 'Supabase Storage não encontrado: bucket e políticas não foram criados.';
    return;
  end if;
  insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
    values('documents','documents',false,10485760,array['application/pdf'])
    on conflict (id) do update set public=false,file_size_limit=excluded.file_size_limit,allowed_mime_types=excluded.allowed_mime_types;
  drop policy if exists viabil_documents_insert on storage.objects;
  drop policy if exists viabil_documents_select on storage.objects;
  drop policy if exists viabil_documents_delete on storage.objects;
  -- Uploads only into the caller's folder and only for a reservation created by viabil_api.
  create policy viabil_documents_insert on storage.objects for insert to authenticated
    with check (bucket_id='documents' and (storage.foldername(name))[1]=(select auth.uid()::text)
      and public.viabil_storage_reserved(name));
  create policy viabil_documents_select on storage.objects for select to authenticated
    using (bucket_id='documents' and public.viabil_storage_can_read(name));
  create policy viabil_documents_delete on storage.objects for delete to authenticated
    using (bucket_id='documents' and (storage.foldername(name))[1]=(select auth.uid()::text));
exception when insufficient_privilege then
  raise notice 'Sem permissão para criar o bucket/políticas: siga docs/supabase-storage.md no painel.';
end $storage$;

notify pgrst, 'reload schema';
commit;

-- Expected: status=ready, share_function=true, audit_append_only=true.
select public.viabil_ready()->>'status' as status,
  to_regprocedure('public.viabil_share(text)') is not null as share_function,
  exists(select 1 from pg_trigger where tgname='viabil_audit_append_only') as audit_append_only;
