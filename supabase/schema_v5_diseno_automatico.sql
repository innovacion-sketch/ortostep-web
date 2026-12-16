-- ==========================================================
-- ORTOSTEP — v5: diseño automático de todos los pedidos (mientras duran las pruebas)
-- Ejecuta este archivo completo en: Supabase → SQL Editor → New query (+) → Run
-- Es seguro ejecutarlo más de una vez. Requiere schema.sql, v3 y v4.
-- Si algún día vuelves a ejecutar la v3 o la v4, ejecuta también este archivo después.
--
-- Decisión del usuario (2026-12-16): por ahora, cada pedido que llega se diseña y sus STL se
-- dejan en Drive sin esperar el pago y sin que nadie lo libere a mano.
--
-- Es un interruptor. ENCENDIDO ('si'), el sistema de plantillas recibe también:
--   · los pedidos sin pagar;
--   · los que se detenían por una bandera (por ejemplo, un video que no sirve), si llegaron
--     después de encenderlo. La bandera se conserva y la diseñadora la ve.
-- Sigue sin pasar lo que no se puede diseñar o no se debe: pedidos sin talla («Otra talla»),
-- cancelados y los que diseño ya rechazó.
--
--   Apagarlo:    update public.ajustes set valor = 'no' where clave = 'diseno_automatico';
--   Encenderlo:  update public.ajustes set valor = 'si' where clave = 'diseno_automatico';
--
-- Diseñar no es fabricar: en panel_pedidos los pedidos sin pago dicen «SIN PAGAR».
-- ==========================================================

insert into public.ajustes (clave, valor, descripcion, publico, orden) values
  ('diseno_automatico', 'si', 'Escribe si o no. Con si, cada pedido que llega se diseña aunque no esté pagado. Con no, solo se diseñan los pagados o gratis.', false, 60)
on conflict (clave) do nothing;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'ajustes_diseno_automatico_valido') then
    alter table public.ajustes add constraint ajustes_diseno_automatico_valido
      check (clave <> 'diseno_automatico' or valor in ('si', 'no'));
  end if;
end $$;

-- La fecha de un ajuste cambia solo si cambia su valor: encender dos veces no detiene a los pedidos que esperan turno.
drop trigger if exists ajustes_actualizado on public.ajustes;
create trigger ajustes_actualizado before update on public.ajustes
  for each row when (old.valor is distinct from new.valor) execute function public.tocar_actualizado();

-- Desde cuándo está encendido el diseño automático; null si está apagado.
create or replace function public.diseno_automatico_desde()
returns timestamptz language sql stable security definer set search_path = public as $$
  select actualizado from ajustes where clave = 'diseno_automatico' and valor = 'si';
$$;

-- ¿Esta ficha detenida se puede diseñar sin que la libere una persona?
-- Sin talla no hay nada que diseñar, y una detenida de antes de encenderlo se queda como está.
create or replace function public.ficha_pasa_sola(p_creado timestamptz, p_banderas jsonb)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(p_creado >= diseno_automatico_desde(), false)
     and not coalesce(p_banderas, '[]'::jsonb) @> '[{"codigo": "sin_talla"}]'::jsonb;
$$;

-- ---------- Tomar fichas (la misma función de la v3, con el interruptor) ----------
create or replace function public.tomar_para_diseno(p_limite integer default 10)
returns table (pedido uuid, folio text, version integer, para_diseno text, medidas text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_auto boolean := diseno_automatico_desde() is not null;
begin
  return query
  with elegidas as (
    select d.id, d.estado as antes from disenos d
    join pedidos p on p.id = d.pedido
    where p.estado <> 'cancelado'
      and (p.pagado or p.gratis or v_auto)
      and (d.estado = 'ficha_lista'
           or (d.estado = 'en_cola_diseno' and d.caso_externo is null and d.tomado_en < now() - interval '15 minutes')
           or (d.estado = 'requiere_revision' and ficha_pasa_sola(d.creado, d.banderas)))
    order by d.creado
    limit greatest(1, least(coalesce(p_limite, 10), 50))
    for update of d skip locked
  ), marcadas as (
    update disenos d set estado = 'en_cola_diseno', tomado_en = now(),
           aprobado_por = case when e.antes = 'requiere_revision' then 'Automático (nadie revisó las banderas)' else d.aprobado_por end,
           aprobado_en  = case when e.antes = 'requiere_revision' then now() else d.aprobado_en end
    from elegidas e where d.id = e.id
    returning d.pedido, d.version, d.archivos, e.antes
  ), liberados as (
    -- Igual que liberar_ficha: el pedido deja de verse como detenido.
    update pedidos p set estado = 'ficha_lista'
    from marcadas m where p.id = m.pedido and m.antes = 'requiere_revision' and p.estado = 'requiere_revision'
    returning p.id
  )
  select m.pedido, p.folio, m.version, m.archivos->>'para_diseno', m.archivos->>'medidas'
  from marcadas m join pedidos p on p.id = m.pedido;
end;
$$;

-- ---------- Panel para el equipo: dice cuáles van sin pagar ----------
create or replace view public.panel_pedidos as
select p.folio, p.creado, p.datos->>'nombre' as nombre, p.producto, p.total_mxn, p.gratis, p.pagado, p.pagado_en,
       p.estado as estado_pedido, d.version, d.estado as estado_diseno,
       coalesce(jsonb_array_length(d.banderas), 0) as banderas,
       (select count(*) from jsonb_array_elements(d.banderas) b where (b->>'bloquea')::boolean) as banderas_que_detienen,
       case
         when p.estado = 'cancelado' then 'cancelado'
         when d.id is null and p.estado = 'error_ficha' then 'FALLÓ la ficha: cambia su estado a «nuevo» para reintentar'
         when d.id is null then 'esperando ficha'
         when d.estado = 'requiere_revision' and ficha_pasa_sola(d.creado, d.banderas)
              then 'listo: lo toma el sistema de plantillas'
         when d.estado = 'requiere_revision' and d.banderas @> '[{"codigo": "sin_talla"}]'::jsonb then 'detenido: falta la talla'
         when d.estado = 'requiere_revision' then 'detenido: revisar banderas'
         when d.estado = 'ficha_lista' and not (p.pagado or p.gratis) and diseno_automatico_desde() is null then 'esperando pago'
         when d.estado = 'ficha_lista' then 'listo: lo toma el sistema de plantillas'
         when d.estado = 'en_cola_diseno' then 'en diseño (cola de las diseñadoras)'
         when d.estado = 'stl_validado' then 'STL listos'
         when d.estado = 'rechazado' then 'rechazado por diseño'
         else d.estado
       end
       || case when not (p.pagado or p.gratis) and p.estado <> 'cancelado'
                    and (d.estado in ('en_cola_diseno', 'stl_validado')
                         or (d.estado = 'ficha_lista' and diseno_automatico_desde() is not null)
                         or (d.estado = 'requiere_revision' and ficha_pasa_sola(d.creado, d.banderas)))
               then ' · SIN PAGAR' else '' end as situacion,
       d.stl
from pedidos p
left join lateral (select * from disenos x where x.pedido = p.id order by x.version desc limit 1) d on true
order by p.creado desc;
revoke all on public.panel_pedidos from public, anon, authenticated;
grant select on public.panel_pedidos to service_role;

-- ---------- Permisos: solo el servidor (clave secreta) ----------
revoke all on function public.diseno_automatico_desde()            from public, anon, authenticated;
revoke all on function public.ficha_pasa_sola(timestamptz, jsonb)  from public, anon, authenticated;
revoke all on function public.tomar_para_diseno(integer)           from public, anon, authenticated;
grant execute on function public.diseno_automatico_desde()           to service_role;
grant execute on function public.ficha_pasa_sola(timestamptz, jsonb) to service_role;
grant execute on function public.tomar_para_diseno(integer)          to service_role;

notify pgrst, 'reload schema';

-- Cómo quedó: la columna «situacion» dice en qué va cada pedido.
select folio, nombre, producto, pagado, gratis, situacion from public.panel_pedidos;
