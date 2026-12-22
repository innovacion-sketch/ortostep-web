-- ==========================================================
-- ORTOSTEP — v3: integración con el sistema de diseño de plantillas
-- Ejecuta este archivo en Supabase → SQL Editor → New query → Run
-- (después de schema.sql). Incluye todo lo de schema_v2_disenos.sql.
-- Es seguro ejecutarlo más de una vez, pero después ejecuta otra vez la v5, la v6 y la v7: esta repone funciones viejas.
-- Y después ejecuta otra vez la v10 (2x1 de apertura), la v11 (logística y avisos) y la v12 (pedidos de Amazon).
--
-- Flujo (decisiones del usuario, 2026-11-24):
--   1. El programa de extracción deja la ficha:      disenos.estado = 'ficha_lista'
--      Con banderas queda en 'requiere_revision'; el ortesista la libera con
--      liberar_ficha() (o cambiando el estado en el Table Editor).
--   2. El sistema de plantillas la toma:             tomar_para_diseno()     → 'en_cola_diseno'
--      crea el caso y lo confirma:                   confirmar_caso_diseno() (guarda caso_externo)
--      Si se cae antes de confirmar, a los 15 min la ficha se vuelve a entregar.
--   3. Validada por la diseñadora, sube los 2 STL a disenos/{id_pedido}/v{version}/stl/
--      y llama:                                      registrar_stl()         → 'stl_validado'  (pedido: 'stl_listo')
--      Si reabre un caso ya validado:                retirar_stl()           → 'en_cola_diseno' (sin STL)
--      Si no se puede diseñar:                       marcar_diseno_rechazado() → 'rechazado'
--   Las funciones solo funcionan con la clave SECRETA (servidor), nunca desde la página.
-- ==========================================================

-- ---------- Tabla y bucket de diseños (no hace nada si ya existen) ----------
create table if not exists public.disenos (
  id                 bigint generated always as identity primary key,
  pedido             uuid not null references public.pedidos(id) on delete cascade,
  version            integer not null default 1,
  creado             timestamptz not null default now(),
  estado             text not null,
  requiere_revision  boolean not null default true,
  banderas           jsonb not null default '[]'::jsonb,
  ficha              jsonb not null,
  archivos           jsonb not null default '{}'::jsonb,
  diseno_log         jsonb,
  aprobado_por       text,
  aprobado_en        timestamptz,
  notas              text,
  unique (pedido, version)
);
alter table public.disenos enable row level security;
create index if not exists disenos_estado_idx on public.disenos (estado);

insert into storage.buckets (id, name, public, file_size_limit)
values ('disenos', 'disenos', false, 52428800)
on conflict (id) do update set public = false;

alter table public.disenos add column if not exists caso_externo          text;        -- caso en el sistema de plantillas
alter table public.disenos add column if not exists tomado_en             timestamptz;
alter table public.disenos add column if not exists stl                   jsonb;       -- {"L": "ruta", "R": "ruta"} en el bucket disenos
alter table public.disenos add column if not exists validado_por          text;
alter table public.disenos add column if not exists validado_en           timestamptz;
alter table public.disenos add column if not exists estado_pedido_previo  text;        -- estado del pedido antes de 'stl_listo'

-- ---------- crear_pedido corregido (2026-11-29) ----------
-- Igual al de schema.sql: el folio se alarga si choca con otro del mismo día.
-- (Antes, dos pedidos con el mismo inicio de id el mismo día hacían fallar al segundo.)
create or replace function public.crear_pedido(
  p_id uuid, p_producto text, p_datos jsonb, p_archivos jsonb, p_cupon text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_precio integer;
  v_gratis boolean := false;
  v_folio  text;
  v_codigo text := nullif(upper(regexp_replace(coalesce(p_cupon, ''), '\s', '', 'g')), '');
  v_prev   record;
begin
  -- Reintento del mismo pedido: devuelve lo ya registrado.
  select folio, gratis, total_mxn into v_prev from pedidos where id = p_id;
  if found then
    return jsonb_build_object('folio', v_prev.folio, 'gratis', v_prev.gratis, 'total', v_prev.total_mxn);
  end if;

  v_precio := case p_producto
    when 'clasica'    then 1798
    when 'deportiva'  then 1998
    when 'sandalia'   then 2798
    when 'bostoniana' then 2858
  end;
  if v_precio is null then raise exception 'Producto no válido'; end if;
  if p_datos is null or coalesce(p_datos->>'nombre', '') = '' then raise exception 'Faltan datos'; end if;
  if pg_column_size(p_datos) > 200000 then raise exception 'Datos demasiado grandes'; end if;

  -- Folio OS-AAMMDD-XXXXX con los primeros 5 caracteres del id; si ya existe ese folio
  -- (dos pedidos el mismo día con el mismo inicio), se alarga hasta que sea único.
  for n in 5..32 loop
    v_folio := 'OS-' || to_char(now() at time zone 'America/Mexico_City', 'YYMMDD') || '-' ||
               upper(substr(replace(p_id::text, '-', ''), 1, n));
    begin
      insert into pedidos (id, folio, producto, precio_mxn, total_mxn, nombre, correo, whatsapp, datos, archivos)
      values (p_id, v_folio, p_producto, v_precio, v_precio,
              p_datos->>'nombre', p_datos->>'correo', p_datos->>'whatsapp', p_datos, coalesce(p_archivos, '{}'::jsonb));
      exit;
    exception when unique_violation then
      -- Mismo pedido enviado dos veces a la vez: devuelve lo registrado.
      select folio, gratis, total_mxn into v_prev from pedidos where id = p_id;
      if found then
        return jsonb_build_object('folio', v_prev.folio, 'gratis', v_prev.gratis, 'total', v_prev.total_mxn);
      end if;
      if n = 32 then raise; end if;
    end;
  end loop;

  if v_codigo is not null then
    update cupones set usado = true, usado_en = now(), pedido = p_id
    where codigo = v_codigo and activo and not usado;
    if found then
      v_gratis := true;
      update pedidos set gratis = true, cupon = v_codigo, total_mxn = 0 where id = p_id;
    end if;
  end if;

  return jsonb_build_object('folio', v_folio, 'gratis', v_gratis, 'total', case when v_gratis then 0 else v_precio end);
end;
$$;

-- ---------- Pago (decisión del usuario 2026-11-29: diseñar solo pedidos pagados) ----------
-- Un pedido entra a diseño solo si está pagado o es gratis por código (pedidos.gratis).
-- Se marca pagado desde el SQL Editor:  select marcar_pagado('OS-...', 'transferencia', 'referencia');
-- o con la casilla «pagado» en Table Editor → pedidos.
alter table public.pedidos add column if not exists pagado           boolean not null default false;
alter table public.pedidos add column if not exists pagado_en        timestamptz;
alter table public.pedidos add column if not exists pago_metodo      text;
alter table public.pedidos add column if not exists pago_referencia  text;

-- Firmas anteriores (sin versión explícita): se eliminan.
drop function if exists public.registrar_stl(uuid, jsonb, text, text);
drop function if exists public.marcar_diseno_rechazado(uuid, text, text);

-- ---------- 1. Tomar fichas (atómico) ----------
-- Entrega las 'ficha_lista' y, además, las tomadas hace más de 15 minutos que nunca
-- se confirmaron (el sistema se cayó antes de crear el caso).
-- Solo pedidos PAGADOS (o gratis por código) y no cancelados. Las fichas con un video que no
-- sirve quedan en 'requiere_revision' (las marca el programa de extracción) y no llegan aquí.
create or replace function public.tomar_para_diseno(p_limite integer default 10)
returns table (pedido uuid, folio text, version integer, para_diseno text, medidas text)
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with elegidas as (
    select d.id from disenos d
    join pedidos p on p.id = d.pedido
    where p.estado <> 'cancelado'
      and (p.pagado or p.gratis)
      and (d.estado = 'ficha_lista'
           or (d.estado = 'en_cola_diseno' and d.caso_externo is null and d.tomado_en < now() - interval '15 minutes'))
    order by d.creado
    limit greatest(1, least(coalesce(p_limite, 10), 50))
    for update of d skip locked
  ), marcadas as (
    update disenos d set estado = 'en_cola_diseno', tomado_en = now()
    from elegidas e where d.id = e.id
    returning d.pedido, d.version, d.archivos
  )
  select m.pedido, p.folio, m.version, m.archivos->>'para_diseno', m.archivos->>'medidas'
  from marcadas m join pedidos p on p.id = m.pedido;
end;
$$;

-- ---------- 1b. Confirmar que el caso se creó ----------
create or replace function public.confirmar_caso_diseno(p_pedido uuid, p_version integer, p_caso text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update disenos set caso_externo = p_caso
  where pedido = p_pedido and version = p_version and estado = 'en_cola_diseno';
  if not found then
    raise exception 'El diseño % v% no está en cola (en_cola_diseno)', p_pedido, p_version;
  end if;
end;
$$;

-- ---------- 2/4. Registrar STL validados ----------
create or replace function public.registrar_stl(p_pedido uuid, p_version integer, p_stl jsonb,
                                                p_caso text default null, p_validado_por text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_diseno text;
  v_pedido text;
begin
  if p_stl is null
     or coalesce(jsonb_typeof(p_stl->'L'), '') <> 'string'
     or coalesce(jsonb_typeof(p_stl->'R'), '') <> 'string' then
    raise exception 'p_stl debe traer "L" y "R" como texto';
  end if;
  select d.estado into v_diseno from disenos d
  where d.pedido = p_pedido and d.version = p_version for update;
  if not found then
    raise exception 'No existe el diseño % v%', p_pedido, p_version;
  end if;
  if v_diseno not in ('en_cola_diseno', 'stl_validado') then
    raise exception 'El diseño % v% está en estado %; no se pueden registrar STL', p_pedido, p_version, v_diseno;
  end if;
  select pe.estado into v_pedido from pedidos pe where pe.id = p_pedido for update;
  update disenos d set
    estado = 'stl_validado', stl = p_stl,
    caso_externo = coalesce(p_caso, d.caso_externo),
    validado_por = p_validado_por, validado_en = now(),
    estado_pedido_previo = case when v_diseno = 'en_cola_diseno' and v_pedido <> 'stl_listo'
                                then v_pedido else d.estado_pedido_previo end
  where d.pedido = p_pedido and d.version = p_version;
  if v_pedido not in ('cancelado', 'en_produccion', 'enviado', 'entregado') then
    update pedidos set estado = 'stl_listo' where id = p_pedido;
  end if;
end;
$$;

-- ---------- 3. Retirar STL (caso reabierto) ----------
create or replace function public.retirar_stl(p_pedido uuid, p_version integer, p_motivo text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prev text;
begin
  update disenos set estado = 'en_cola_diseno', stl = null, validado_por = null, validado_en = null, notas = p_motivo
  where pedido = p_pedido and version = p_version and estado = 'stl_validado'
  returning estado_pedido_previo into v_prev;
  if not found then
    raise exception 'El diseño % v% no tiene STL validados', p_pedido, p_version;
  end if;
  update pedidos set estado = coalesce(v_prev, 'ficha_lista') where id = p_pedido and estado = 'stl_listo';
end;
$$;

-- ---------- 2. Rechazar (no se puede diseñar) ----------
create or replace function public.marcar_diseno_rechazado(p_pedido uuid, p_version integer, p_motivo text,
                                                          p_caso text default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update disenos set estado = 'rechazado', stl = null, notas = p_motivo, caso_externo = coalesce(p_caso, caso_externo)
  where pedido = p_pedido and version = p_version;
  if not found then
    raise exception 'No existe el diseño % v%', p_pedido, p_version;
  end if;
  update pedidos set estado = 'requiere_revision'
  where id = p_pedido and estado not in ('cancelado', 'en_produccion', 'enviado', 'entregado');
end;
$$;

-- ---------- Liberar una ficha con banderas (la usa el ortesista) ----------
-- Desde el SQL Editor:  select liberar_ficha('<id del pedido>', 1, 'Nombre del ortesista');
create or replace function public.liberar_ficha(p_pedido uuid, p_version integer, p_ortesista text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update disenos set estado = 'ficha_lista', requiere_revision = false, aprobado_por = p_ortesista, aprobado_en = now()
  where pedido = p_pedido and version = p_version and estado in ('requiere_revision', 'rechazado');
  if not found then
    raise exception 'El diseño % v% no está en requiere_revision ni rechazado', p_pedido, p_version;
  end if;
  update pedidos set estado = 'ficha_lista' where id = p_pedido and estado = 'requiere_revision';
end;
$$;

-- ---------- Marcar pago (la usa el equipo desde el SQL Editor) ----------
-- Acepta el folio (OS-...) o el id del pedido. Devuelve el folio.
create or replace function public.marcar_pagado(p_pedido text, p_metodo text default null, p_referencia text default null)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_folio text;
begin
  update pedidos set pagado = true, pagado_en = now(),
         pago_metodo = coalesce(p_metodo, pago_metodo), pago_referencia = coalesce(p_referencia, pago_referencia)
  where folio = upper(trim(p_pedido)) or id::text = lower(trim(p_pedido))
  returning folio into v_folio;
  if not found then
    raise exception 'No existe el pedido %', p_pedido;
  end if;
  return v_folio;
end;
$$;

-- ---------- Panel para el equipo (Table Editor o SQL Editor) ----------
-- select * from panel_pedidos;   → cada pedido con su pago, su ficha y si ya tiene STL.
drop view if exists public.panel_pedidos;
create view public.panel_pedidos as
select p.folio, p.creado, p.datos->>'nombre' as nombre, p.producto, p.total_mxn, p.gratis, p.pagado, p.pagado_en,
       p.estado as estado_pedido, d.version, d.estado as estado_diseno,
       coalesce(jsonb_array_length(d.banderas), 0) as banderas,
       (select count(*) from jsonb_array_elements(d.banderas) b where (b->>'bloquea')::boolean) as banderas_que_detienen,
       case
         when d.id is null then 'esperando ficha'
         when d.estado = 'requiere_revision' then 'detenido: revisar banderas'
         when d.estado = 'ficha_lista' and not (p.pagado or p.gratis) then 'esperando pago'
         when d.estado = 'ficha_lista' then 'listo: lo toma el sistema de plantillas'
         when d.estado = 'en_cola_diseno' then 'en diseño (cola de las diseñadoras)'
         when d.estado = 'stl_validado' then 'STL listos'
         when d.estado = 'rechazado' then 'rechazado por diseño'
         else d.estado
       end as situacion,
       d.stl
from pedidos p
left join lateral (select * from disenos x where x.pedido = p.id order by x.version desc limit 1) d on true
order by p.creado desc;
revoke all on public.panel_pedidos from public, anon, authenticated;
grant select on public.panel_pedidos to service_role;

-- ---------- Permisos de tablas para el servidor (clave secreta = service_role) ----------
-- En este proyecto las tablas nuevas no reciben permisos automáticos, así que se dan aquí.
-- La página (anon) sigue SIN acceso a las tablas: solo usa las funciones crear_pedido y validar_cupon.
grant usage on schema public to service_role;
grant select, insert, update, delete on public.pedidos, public.disenos, public.cupones to service_role;
grant usage, select on all sequences in schema public to service_role;

-- ---------- Permisos de funciones: solo el servidor (clave secreta) ----------
revoke all on function public.tomar_para_diseno(integer)                         from public, anon, authenticated;
revoke all on function public.confirmar_caso_diseno(uuid, integer, text)          from public, anon, authenticated;
revoke all on function public.registrar_stl(uuid, integer, jsonb, text, text)     from public, anon, authenticated;
revoke all on function public.retirar_stl(uuid, integer, text)                    from public, anon, authenticated;
revoke all on function public.marcar_diseno_rechazado(uuid, integer, text, text)  from public, anon, authenticated;
revoke all on function public.liberar_ficha(uuid, integer, text)                  from public, anon, authenticated;
revoke all on function public.marcar_pagado(text, text, text)                     from public, anon, authenticated;
grant execute on function public.marcar_pagado(text, text, text)                   to service_role;
grant execute on function public.tomar_para_diseno(integer)                        to service_role;
grant execute on function public.confirmar_caso_diseno(uuid, integer, text)         to service_role;
grant execute on function public.registrar_stl(uuid, integer, jsonb, text, text)    to service_role;
grant execute on function public.retirar_stl(uuid, integer, text)                   to service_role;
grant execute on function public.marcar_diseno_rechazado(uuid, integer, text, text) to service_role;
grant execute on function public.liberar_ficha(uuid, integer, text)                 to service_role;
