-- ==========================================================
-- ORTOSTEP — v9: tablero del panel (estadísticas) y respuestas rápidas
-- Ejecuta este archivo completo en: Supabase → SQL Editor → New query (+) → Run
-- Va después de schema.sql, v3, v4, v5, v6, v7 y v8.
-- Es seguro ejecutarlo más de una vez: NO pisa las respuestas rápidas que ya hayas editado.
-- Si vuelves a ejecutar la v4, ejecuta otra vez esta: la v4 repone wa_pasar_a_persona sin el registro de pases.
-- Si vuelves a ejecutar esta, después ejecuta otra vez la v10 (2x1 de apertura): esta repone wa_tablero sin los pares,
-- la v11 (logística y avisos) y al final la v12 (pedidos de Amazon).
--
-- Qué crea:
--   wa_eventos             → cada vez que un chat pasa a una persona (y por qué), para contar cuántos
--                            pasan y cuánto tarda el equipo en contestar.
--   wa_respuestas_rapidas  → textos listos para contestar más rápido desde el panel. Los editas en el
--                            panel, pestaña "Respuestas rápidas". Puedes usar {precio_clasica} y los
--                            demás datos de la tabla ajustes.
--   wa_tablero(dias)       → los números de la pestaña "Resumen" del panel: mensajes, pedidos y ventas
--                            de los últimos días, en hora del centro de México. Los pedidos de prueba
--                            no cuentan.
--   etapa_pedido(...)      → en qué va un pedido (la misma regla que usa el WhatsApp para contestar
--                            "¿cómo va mi pedido?").
-- Todo es solo para el servidor (clave secreta): la página no puede leer nada de esto.
-- ==========================================================

-- ---------- 1) Registro de pases a una persona ----------
create table if not exists public.wa_eventos (
  id        bigint generated always as identity primary key,
  telefono  text not null references public.wa_conversaciones(telefono) on delete cascade,
  tipo      text not null check (tipo in ('pase_a_persona')),
  motivo    text not null default '',
  creado    timestamptz not null default now()
);
alter table public.wa_eventos enable row level security;
create index if not exists wa_eventos_creado on public.wa_eventos (creado);
create index if not exists wa_eventos_chat on public.wa_eventos (telefono, id);
-- El resumen cuenta los mensajes por fecha: con este índice sigue rápido aunque haya muchos.
create index if not exists wa_mensajes_creado on public.wa_mensajes (creado);

-- Igual que en la v4 (el asistente se calla y el chat queda en rojo) y además anota el pase.
-- Si el chat ya esperaba a una persona por ese mismo motivo no se anota otra vez: así, cuando la base
-- tarda en contestar y el servidor repite la llamada, el mismo pase no cuenta dos veces.
-- El "for update" hace que dos llamadas al mismo tiempo se formen: la segunda ya ve el chat en espera.
create or replace function public.wa_pasar_a_persona(p_telefono text, p_motivo text)
returns void language sql security definer set search_path = public as $$
  insert into wa_eventos (telefono, tipo, motivo)
  select telefono, 'pase_a_persona', left(coalesce(p_motivo, ''), 500)
    from wa_conversaciones
   where telefono = p_telefono
     and not (modo = 'humano' and pendiente and motivo = left(coalesce(p_motivo, ''), 500))
     for update;
  update wa_conversaciones
     set modo = 'humano', pendiente = true, motivo = left(coalesce(p_motivo, ''), 500), humano_desde = now()
   where telefono = p_telefono;
$$;

-- ---------- 2) Respuestas rápidas del panel ----------
-- El atajo es lo que escribes después de "/" en un chat: /saludo, /precios…
create table if not exists public.wa_respuestas_rapidas (
  id           bigint generated always as identity primary key,
  atajo        text not null unique check (atajo ~ '^[a-z0-9][a-z0-9_-]{0,29}$'),
  texto        text not null check (length(trim(texto)) > 0 and length(texto) <= 2000),
  orden        integer not null default 100,
  creado       timestamptz not null default now(),
  actualizado  timestamptz not null default now()
);
alter table public.wa_respuestas_rapidas enable row level security;
drop trigger if exists wa_respuestas_rapidas_actualizado on public.wa_respuestas_rapidas;
create trigger wa_respuestas_rapidas_actualizado before update on public.wa_respuestas_rapidas
  for each row execute function public.tocar_actualizado();

-- Las {clave} se rellenan con los datos de "ajustes" al mostrarlas en el panel.
insert into public.wa_respuestas_rapidas (atajo, texto, orden) values
  ('saludo',  '¡Hola! Gracias por escribir a ORTOSTEP. ¿En qué te ayudo?', 10),
  ('pedido',  'Tu pedido se hace desde tu celular en {enlace_pagina}: eliges tu producto, sigues los pasos del escaneo y al final recibes tu folio.', 20),
  ('precios', 'Precios por par, con envío gratis a todo México: Plantilla Clásica ${precio_clasica}, Plantilla Deportiva ${precio_deportiva} y Bostoniana ${precio_bostoniana}.', 30),
  ('gracias', '¡Gracias a ti! Si te surge cualquier duda, aquí estamos.', 40)
on conflict (atajo) do nothing;

-- ---------- 3) En qué va un pedido ----------
-- Misma regla que pedidos_por_whatsapp (v4). p_diseno: estado del diseño de mayor versión, o null si no hay.
create or replace function public.etapa_pedido(p_estado text, p_pagado boolean, p_gratis boolean, p_diseno text)
returns text language sql immutable set search_path = public as $$
  select case
           when p_estado = 'cancelado'  then 'cancelado'
           when p_estado = 'entregado'  then 'entregado'
           when p_estado = 'enviado'    then 'enviado'
           when p_estado = 'en_produccion' then 'en_fabricacion'
           when p_diseno = 'stl_validado' then 'diseno_terminado'
           when p_diseno = 'en_cola_diseno' then 'en_diseno'
           when p_diseno in ('requiere_revision', 'rechazado') then 'revision'
           when not (p_pagado or p_gratis) then 'esperando_pago'
           else 'por_entrar_a_diseno'
         end;
$$;

-- ---------- 4) Los números del tablero ----------
-- Periodo: los últimos p_dias días de calendario en hora del centro de México, incluido hoy
-- (desde la medianoche del primer día hasta este momento). Los pedidos marcados de_prueba no cuentan.
create or replace function public.wa_tablero(p_dias integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_zona  constant text := 'America/Mexico_City';
  v_hoy   date := (now() at time zone 'America/Mexico_City')::date;
  v_desde date;
  v_ini   timestamptz;
  v_fin   timestamptz := now();
begin
  if p_dias is null or p_dias < 1 or p_dias > 366 then
    raise exception 'Periodo no válido';
  end if;
  v_desde := v_hoy - (p_dias - 1);
  v_ini := v_desde::timestamp at time zone v_zona;

  return (
    with
    -- Mensajes y pases del periodo.
    msj as (
      select telefono, autor, envio, creado from wa_mensajes where creado >= v_ini and creado <= v_fin
    ),
    pase as (
      select telefono, motivo, creado from wa_eventos
       where tipo = 'pase_a_persona' and creado >= v_ini and creado <= v_fin
    ),
    -- Cada pase con la primera respuesta del equipo a partir de ese momento (null: nadie ha contestado).
    espera as (
      select pase.creado as inicio,
             (select min(x.creado) from wa_mensajes x
               where x.telefono = pase.telefono and x.autor = 'asesor' and x.creado >= pase.creado) as respuesta
        from pase
    ),
    -- Pedidos creados en el periodo, con su etapa de hoy.
    ped as (
      select p.folio, p.creado, p.producto, p.total_mxn, p.pagado, p.gratis, p.estado,
             right(regexp_replace(coalesce(p.whatsapp, ''), '[^0-9]', '', 'g'), 10) as diez,
             etapa_pedido(p.estado, p.pagado, p.gratis, d.estado) as etapa
        from pedidos p
        left join lateral (select x.estado from disenos x where x.pedido = p.id order by x.version desc limit 1) d on true
       where not p.de_prueba and p.creado >= v_ini and p.creado <= v_fin
    ),
    -- Pedidos pagados en el periodo (cuenta la fecha del pago, no la del pedido). Sin cortesías ni cancelados.
    pag as (
      select producto, total_mxn from pedidos
       where not de_prueba and pagado and not gratis and estado <> 'cancelado'
         and pagado_en >= v_ini and pagado_en <= v_fin
    ),
    calendario as (
      select v_desde + g as dia from generate_series(0, p_dias - 1) g
    ),
    msj_dia as (
      select (creado at time zone v_zona)::date as dia,
             count(*) filter (where autor = 'cliente') as recibidos,
             count(*) filter (where autor in ('bot', 'asesor')) as respondidos
        from msj group by 1
    ),
    ped_dia as (
      select (creado at time zone v_zona)::date as dia, count(*) as pedidos from ped group by 1
    ),
    msj_hora as (
      select extract(hour from creado at time zone v_zona)::integer as hora, count(*) as n
        from msj where autor = 'cliente' group by 1
    ),
    motivo_top as (
      select coalesce(nullif(btrim(motivo, E' \t\r\n'), ''), 'Sin motivo') as motivo, count(*) as veces
        from pase group by 1 order by 2 desc, 1 limit 8
    ),
    ped_ultimos as (
      select * from ped order by creado desc, folio desc limit 15
    )
    select jsonb_build_object(
      'dias',  p_dias,
      'desde', to_char(v_desde::timestamp, 'YYYY-MM-DD'),
      'hasta', to_char(v_hoy::timestamp, 'YYYY-MM-DD'),
      'whatsapp', jsonb_build_object(
        'personas',        (select count(distinct telefono) from msj where autor = 'cliente'),
        'personas_nuevas', (select count(*) from wa_conversaciones where creado >= v_ini and creado <= v_fin),
        'recibidos',       (select count(*) from msj where autor = 'cliente'),
        'del_asistente',   (select count(*) from msj where autor = 'bot'),
        'del_equipo',      (select count(*) from msj where autor = 'asesor'),
        'no_entregados',   (select count(*) from msj where autor in ('bot', 'asesor') and envio in ('failed', 'undelivered')),
        'pases',           (select count(*) from pase),
        'solo_asistente',  (select count(distinct m.telefono) from msj m
                             where m.autor = 'cliente' and not exists (select 1 from pase where pase.telefono = m.telefono)),
        'esperando_ahora', (select count(*) from wa_conversaciones where pendiente),
        'respuesta_equipo_min', (select round((percentile_cont(0.5) within group (
                                          order by (extract(epoch from respuesta - inicio) / 60)::float8))::numeric, 1)
                                   from espera where respuesta is not null),
        'pases_sin_respuesta', (select count(*) from espera where respuesta is null)
      ),
      'pedidos', jsonb_build_object(
        'nuevos',     (select count(*) from ped),
        'pagados',    (select count(*) from pag),
        'ventas_mxn', (select coalesce(sum(total_mxn), 0) from pag),
        'ticket_promedio_mxn', (select case when count(*) > 0 then round(sum(total_mxn)::numeric / count(*))::integer end from pag),
        'cortesias',  (select count(*) from ped where gratis),
        'cancelados', (select count(*) from ped where estado = 'cancelado'),
        -- Escribió al WhatsApp antes de hacer su pedido (mismos últimos 10 dígitos).
        'desde_whatsapp', (select count(*) from ped
                            where length(ped.diez) = 10 and exists (
                              select 1 from wa_conversaciones c
                               where c.creado < ped.creado
                                 and right(regexp_replace(c.telefono, '[^0-9]', '', 'g'), 10) = ped.diez)),
        'por_producto', (select jsonb_agg(jsonb_build_object(
                                  'producto',   t.producto,
                                  'pedidos',    (select count(*) from ped where ped.producto = t.producto),
                                  'pagados',    (select count(*) from pag where pag.producto = t.producto),
                                  'ventas_mxn', (select coalesce(sum(total_mxn), 0) from pag where pag.producto = t.producto))
                                order by t.n)
                           from unnest(array['clasica', 'deportiva', 'sandalia', 'bostoniana']) with ordinality as t(producto, n)),
        'por_etapa', (select jsonb_agg(jsonb_build_object(
                               'etapa',   t.etapa,
                               'pedidos', (select count(*) from ped where ped.etapa = t.etapa))
                             order by t.n)
                        from unnest(array['esperando_pago', 'por_entrar_a_diseno', 'en_diseno', 'revision', 'diseno_terminado',
                                          'en_fabricacion', 'enviado', 'entregado', 'cancelado']) with ordinality as t(etapa, n))
      ),
      'por_dia', (select jsonb_agg(jsonb_build_object(
                           'dia',         to_char(d.dia::timestamp, 'YYYY-MM-DD'),
                           'recibidos',   coalesce(m.recibidos, 0),
                           'respondidos', coalesce(m.respondidos, 0),
                           'pedidos',     coalesce(p.pedidos, 0))
                         order by d.dia)
                    from calendario d
                    left join msj_dia m on m.dia = d.dia
                    left join ped_dia p on p.dia = d.dia),
      'por_hora', (select jsonb_agg(coalesce(h.n, 0) order by g.hora)
                     from generate_series(0, 23) as g(hora)
                     left join msj_hora h on h.hora = g.hora),
      'motivos', (select coalesce(jsonb_agg(jsonb_build_object('motivo', motivo, 'veces', veces) order by veces desc, motivo), '[]'::jsonb)
                    from motivo_top),
      'ultimos_pedidos', (select coalesce(jsonb_agg(jsonb_build_object(
                                   'folio',     folio,
                                   'fecha',     to_char(creado at time zone v_zona, 'YYYY-MM-DD'),
                                   'producto',  producto,
                                   'total_mxn', total_mxn,
                                   'pago',      case when gratis then 'cortesia'
                                                     when pagado then 'pagado'
                                                     when estado = 'cancelado' then 'cancelado'
                                                     else 'pendiente' end,
                                   'etapa',     etapa)
                                 order by creado desc, folio desc), '[]'::jsonb)
                            from ped_ultimos)
    )
  );
end;
$$;

-- ---------- 5) Permisos ----------
-- Solo el servidor (clave secreta). La página (anon) no puede leer ni llamar nada de esto.
revoke all on public.wa_eventos, public.wa_respuestas_rapidas from public, anon, authenticated;
grant usage on schema public to service_role;
grant select, insert, update, delete on public.wa_eventos, public.wa_respuestas_rapidas to service_role;
do $$
declare s text;
begin
  foreach s in array array[pg_get_serial_sequence('public.wa_eventos', 'id'),
                           pg_get_serial_sequence('public.wa_respuestas_rapidas', 'id')] loop
    execute 'revoke all on sequence ' || s || ' from public, anon, authenticated';
    execute 'grant usage, select on sequence ' || s || ' to service_role';
  end loop;
end $$;

revoke all on function public.etapa_pedido(text, boolean, boolean, text) from public, anon, authenticated;
revoke all on function public.wa_tablero(integer) from public, anon, authenticated;
revoke all on function public.wa_pasar_a_persona(text, text) from public, anon, authenticated;
grant execute on function public.wa_tablero(integer) to service_role;
grant execute on function public.wa_pasar_a_persona(text, text) to service_role;

-- Avisa a la API de Supabase que hay tablas y funciones nuevas.
notify pgrst, 'reload schema';

-- Para ver los números de los últimos 30 días:
--   select public.wa_tablero(30);
-- Para ver y cambiar las respuestas rápidas: panel del WhatsApp, pestaña "Respuestas rápidas",
-- o Table Editor → wa_respuestas_rapidas.
