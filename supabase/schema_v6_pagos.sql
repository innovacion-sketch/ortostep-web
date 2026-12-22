-- ============================================================
-- ORTOSTEP · Pagos en línea (Mercado Pago y PayPal)
-- Ejecuta este archivo completo en Supabase → SQL Editor, después de schema.sql, v3, v4 y v5.
-- Si vuelves a ejecutar la v3, ejecuta otra vez la v5 y esta: la v3 repone funciones viejas.
-- Si vuelves a ejecutar esta, después ejecuta otra vez la v10 (2x1 de apertura): esta repone pago_ver, panel_pagos y marcar_pagado sin el 2x1,
-- la v11 (logística y avisos) y al final la v12 (pedidos de Amazon).
-- Se puede ejecutar varias veces: no borra pagos.
--
-- El cobro es OPCIONAL: el pedido y su diseño no esperan al pago (eso lo decide schema_v5).
-- Quien habla con Mercado Pago y con PayPal es el servicio de la carpeta /pagos; aquí solo se guarda
-- qué cobro se abrió, en qué quedó, y se marca el pedido como pagado.
-- ============================================================

create table if not exists public.pagos (
  id           bigint generated always as identity primary key,
  pedido       uuid not null references public.pedidos(id) on delete restrict,   -- un pedido con cobros no se borra por accidente
  proveedor    text not null check (proveedor in ('mercadopago', 'paypal')),
  prueba       boolean not null,                              -- true: claves de prueba, no hubo dinero real
  orden        text unique,                                   -- identificador de la orden en Mercado Pago (ORD…) o en PayPal
  intento      uuid not null unique default gen_random_uuid(),-- llave para no cobrar dos veces si se repite una petición
  monto_mxn    integer not null check (monto_mxn > 0),
  estado       text not null default 'creado'
               check (estado in ('creado', 'pendiente', 'pagado', 'vencido', 'cancelado', 'fallido',
                                 'duplicado', 'revisar', 'devuelto', 'devuelto_parcial', 'contracargo')),
  metodo       text,                                          -- visa, oxxo, paypal…
  liga         text,                                          -- dirección donde paga el cliente
  ficha        text,                                          -- ficha de OXXO u otro pago en efectivo, si la hay
  pagado_mxn   numeric(12, 2),
  detalle      text,
  vence        timestamptz,
  revisado     timestamptz,                                   -- última vez que se le preguntó al proveedor
  creado       timestamptz not null default now(),
  actualizado  timestamptz not null default now()
);
alter table public.pagos enable row level security;
create index if not exists pagos_pedido on public.pagos (pedido, id desc);
-- Una sola liga sin usar por pedido, proveedor y modo.
create unique index if not exists pagos_una_liga on public.pagos (pedido, proveedor, prueba) where estado = 'creado';

-- En modo de prueba solo se puede pagar un pedido que TÚ marcaste como de prueba. No basta con que el cliente
-- escriba «prueba» en su nombre: las tarjetas de prueba son públicas y dejaría su pedido como pagado.
--   update public.pedidos set de_prueba = true where folio = 'OS-…';
alter table public.pedidos add column if not exists de_prueba boolean not null default false;

-- Dirección pública del servicio de pagos, para armar las ligas en panel_pagos. La llenas tú; nunca se borra al re-ejecutar.
insert into public.ajustes (clave, valor, descripcion, publico, orden) values
  ('pagos_url', '', 'Dirección del servicio de pagos, por ejemplo https://pagos.ortostep.com.mx (sin diagonal al final). Vacío: aún no hay pagos en línea.', false, 61)
on conflict (clave) do nothing;

-- ---------- 1) Qué mostrarle al cliente ----------
create or replace function public.pago_ver(p_pedido uuid, p_prueba boolean)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_p pedidos%rowtype; v_pend jsonb; v_ultimos jsonb;
begin
  select * into v_p from pedidos where id = p_pedido;
  if not found then return jsonb_build_object('situacion', 'no_existe'); end if;
  select jsonb_build_object('proveedor', c.proveedor, 'liga', coalesce(c.ficha, c.liga)) into v_pend
    from pagos c where c.pedido = p_pedido and c.prueba = p_prueba and c.estado = 'pendiente' order by c.id desc limit 1;
  select coalesce(jsonb_object_agg(u.proveedor, u.estado), '{}') into v_ultimos
    from (select distinct on (proveedor) proveedor, estado from pagos
           where pedido = p_pedido and prueba = p_prueba and orden is not null order by proveedor, id desc) u;
  return jsonb_build_object('folio', v_p.folio, 'producto', v_p.producto, 'total', v_p.total_mxn, 'pendiente', v_pend, 'ultimos', v_ultimos,
    'situacion', case
      when v_p.gratis or v_p.total_mxn <= 0 then 'gratis'
      when v_p.pagado then 'pagado'
      -- Ya se cobró algo que una persona tiene que revisar: no se le pide otro pago.
      when exists (select 1 from pagos c where c.pedido = p_pedido and c.prueba = p_prueba and c.estado in ('revisar', 'duplicado')) then 'en_revision'
      when v_p.estado = 'cancelado' then 'cancelado'
      when p_prueba and not v_p.de_prueba then 'solo_pruebas'
      when v_pend is not null then 'pendiente'
      else 'por_pagar' end);
end; $$;

-- ---------- 2) Abrir (o reutilizar) un cobro ----------
-- El monto sale de pedidos.total_mxn: ni la página ni el cliente lo mandan.
create or replace function public.pago_abrir(p_pedido uuid, p_proveedor text, p_prueba boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_ver jsonb; v_p pedidos%rowtype; v_c pagos%rowtype; v_viejas jsonb;
begin
  select * into v_p from pedidos where id = p_pedido for update;
  v_ver := pago_ver(p_pedido, p_prueba);
  if v_ver->>'situacion' not in ('por_pagar', 'pendiente') then return v_ver; end if;
  -- La liga vieja ya no sirve si venció o si cambió el precio del pedido. El servicio también la cancela con el proveedor.
  with x as (
    update pagos set estado = 'vencido', actualizado = now()
     where pedido = p_pedido and proveedor = p_proveedor and prueba = p_prueba and estado = 'creado'
       and (vence < now() or monto_mxn <> v_p.total_mxn)
    returning orden, intento)
  select coalesce(jsonb_agg(jsonb_build_object('orden', orden, 'intento', intento)) filter (where orden is not null), '[]') into v_viejas from x;
  select * into v_c from pagos where pedido = p_pedido and proveedor = p_proveedor and prueba = p_prueba and estado = 'creado';
  if not found then
    if (select count(*) from pagos where pedido = p_pedido and creado > now() - interval '1 day') >= 20 then
      return v_ver || jsonb_build_object('situacion', 'demasiados');
    end if;
    insert into pagos (pedido, proveedor, prueba, monto_mxn) values (p_pedido, p_proveedor, p_prueba, v_p.total_mxn) returning * into v_c;
  end if;
  return v_ver || jsonb_build_object('situacion', 'abierto', 'pago', v_c.id, 'intento', v_c.intento, 'total', v_c.monto_mxn,
    'orden', v_c.orden, 'liga', v_c.liga, 'reemplazadas', v_viejas);
end; $$;

-- ---------- 3) Guardar la orden que devolvió el proveedor ----------
create or replace function public.pago_guardar_liga(p_intento uuid, p_orden text, p_liga text, p_vence timestamptz)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update pagos set orden = p_orden, liga = p_liga, vence = p_vence, actualizado = now()
   where intento = p_intento and estado = 'creado' and (orden is null or orden = p_orden);
  return found;
end; $$;

-- Cerrar un intento que el proveedor no aceptó, para que el siguiente clic abra uno nuevo.
create or replace function public.pago_descartar(p_intento uuid, p_detalle text)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  update pagos set estado = 'fallido', detalle = left(p_detalle, 300), actualizado = now()
   where intento = p_intento and estado = 'creado' and orden is null;
  return found;
end; $$;

-- ---------- 4) ¿De qué cobro habla este aviso? ----------
create or replace function public.pago_buscar(p_orden text default null, p_intento uuid default null, p_factura text default null)
returns jsonb language sql stable security definer set search_path = public as $$
  select to_jsonb(c) || jsonb_build_object('folio', p.folio)
    from pagos c join pedidos p on p.id = c.pedido
   where c.orden = p_orden or c.intento = p_intento or p.folio || '-' || c.id = p_factura limit 1;
$$;

-- ---------- 5) Aplicar lo que dice el proveedor ----------
-- Siempre DESPUÉS de consultarle la orden: lo que trae un aviso por internet no basta para dar por pagado un pedido.
-- Devuelve qué pasó (resultado), cómo quedó el cobro (estado) y, si hace falta una persona, un aviso.
create or replace function public.pago_aplicar(p_orden text, p_estado text, p_folio text default null, p_moneda text default null,
                                               p_total numeric default null, p_pagado numeric default null,
                                               p_metodo text default null, p_detalle text default null, p_ficha text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_pedido uuid; v_c pagos%rowtype; v_p pedidos%rowtype; v_otro pagos%rowtype; v_nuevo text; v_aviso text;
begin
  if p_estado not in ('creado', 'pendiente', 'pagado', 'vencido', 'cancelado', 'fallido', 'devuelto', 'devuelto_parcial', 'contracargo') then
    raise exception 'Estado de pago desconocido: %', p_estado;
  end if;
  select pedido into v_pedido from pagos where orden = p_orden;
  if not found then return jsonb_build_object('resultado', 'orden_desconocida'); end if;
  select * into v_p from pedidos where id = v_pedido for update;        -- mismo orden de candados que pago_abrir
  select * into v_c from pagos where orden = p_orden for update;
  update pagos set revisado = now() where id = v_c.id;

  -- A) Todavía no hay dinero.
  if p_estado in ('creado', 'pendiente', 'vencido', 'cancelado', 'fallido') then
    if v_c.estado in ('pagado', 'duplicado', 'revisar', 'devuelto', 'devuelto_parcial', 'contracargo') then   -- lo cobrado no retrocede
      return jsonb_build_object('resultado', 'ignorado', 'estado', v_c.estado, 'folio', v_p.folio);
    elsif p_estado = 'creado' then
      return jsonb_build_object('resultado', 'sin_cambio', 'estado', v_c.estado, 'folio', v_p.folio);
    end if;
    update pagos set estado = p_estado, metodo = coalesce(p_metodo, metodo), ficha = coalesce(p_ficha, ficha), detalle = p_detalle,
           actualizado = case when estado = p_estado then actualizado else now() end where id = v_c.id;
    return jsonb_build_object('resultado', case when v_c.estado = p_estado then 'ya_aplicado' else p_estado end, 'estado', p_estado, 'folio', v_p.folio);
  end if;

  -- B) Se cobró. (Una devolución parcial también es un cobro, si todavía no lo habíamos visto.)
  if p_estado = 'pagado' or (p_estado = 'devuelto_parcial' and v_c.estado not in ('pagado', 'devuelto', 'devuelto_parcial', 'contracargo')) then
    if v_c.estado = 'pagado' then
      return jsonb_build_object('resultado', 'ya_aplicado', 'estado', 'pagado', 'folio', v_p.folio);
    elsif v_c.estado in ('devuelto', 'devuelto_parcial', 'contracargo') then
      return jsonb_build_object('resultado', 'ignorado', 'estado', v_c.estado, 'folio', v_p.folio);
    end if;
    if v_p.pagado and v_p.pago_referencia = p_orden then
      v_nuevo := 'pagado';                                              -- una persona ya confirmó este mismo cobro
    elsif p_folio is distinct from v_p.folio or p_moneda is distinct from 'MXN'
          or p_total is distinct from v_c.monto_mxn or coalesce(p_pagado, 0) < v_c.monto_mxn then
      v_nuevo := 'revisar'; v_aviso := 'el pago no coincide con el pedido (folio, moneda o monto)';
    elsif v_p.gratis then
      v_nuevo := 'duplicado'; v_aviso := 'el pedido es gratis. Devuelve este cobro';
    elsif v_p.pagado and exists (select 1 from pagos c where c.pedido = v_p.id and c.id <> v_c.id and c.estado in ('pagado', 'devuelto_parcial')) then
      v_nuevo := 'duplicado'; v_aviso := 'pagó dos veces. Devuelve este cobro, no el otro';
    elsif v_p.pagado then
      v_nuevo := 'revisar'; v_aviso := 'el pedido ya estaba marcado como pagado a mano. Si es este mismo pago, confírmalo con marcar_pagado; si es otro, devuélvelo';
    elsif v_p.estado = 'cancelado' then
      v_nuevo := 'revisar'; v_aviso := 'pagó un pedido cancelado. Devuelve el cobro o reactiva el pedido';
    elsif v_c.monto_mxn <> v_p.total_mxn then
      v_nuevo := 'revisar'; v_aviso := format('pagó $%s y el pedido ahora cuesta $%s', v_c.monto_mxn, v_p.total_mxn);
    else
      v_nuevo := 'pagado';
    end if;
    v_aviso := v_c.proveedor || ' ' || p_orden || ': ' || v_aviso;      -- queda null si no hay aviso
    update pagos set estado = v_nuevo, metodo = coalesce(p_metodo, metodo), pagado_mxn = coalesce(p_pagado, pagado_mxn), detalle = v_aviso,
           actualizado = case when estado = v_nuevo then actualizado else now() end where id = v_c.id;
    if v_nuevo = 'pagado' then
      update pedidos set pagado = true, pagado_en = case when pagado then pagado_en else now() end, pago_referencia = p_orden,
             pago_metodo = case when v_c.prueba then 'PRUEBA ' else '' end || v_c.proveedor || coalesce(' · ' || p_metodo, '')
       where id = v_p.id;
    end if;
    if p_estado = 'pagado' or v_nuevo <> 'pagado' then
      return jsonb_build_object('resultado', case when v_c.estado = v_nuevo then 'ya_aplicado' else v_nuevo end, 'estado', v_nuevo, 'folio', v_p.folio,
                                'aviso', case when v_c.estado <> v_nuevo then v_aviso end);
    end if;
    v_c.estado := 'pagado';                                             -- sigue: falta anotar que se devolvió una parte
  end if;

  -- C) Se devolvió o se disputó.
  if p_estado = v_c.estado then
    if p_estado = 'contracargo' and p_detalle in ('reimbursed', 'settled') then
      -- Mercado Pago: «reimbursed» es que ganó la tienda; «settled», que el cliente recuperó su dinero.
      update pagos set actualizado = now(), detalle = v_c.proveedor || ' ' || p_orden || ': la disputa terminó (' || p_detalle || '). ' || case p_detalle
               when 'reimbursed' then 'La ganaste: confirma allá que tienes el dinero y usa marcar_pagado'
               else 'El cliente recuperó su dinero: si ya te pagó de otra forma, usa marcar_pagado; si no se va a fabricar, cancela el pedido' end
       where id = v_c.id and detalle not like '%(' || p_detalle || ')%';
    end if;
    return jsonb_build_object('resultado', 'ya_aplicado', 'estado', v_c.estado, 'folio', v_p.folio);
  elsif p_estado = 'devuelto_parcial' then
    if v_c.estado <> 'pagado' then return jsonb_build_object('resultado', 'ignorado', 'estado', v_c.estado, 'folio', v_p.folio); end if;
    update pagos set estado = p_estado, detalle = 'Se devolvió una parte del pago', actualizado = now() where id = v_c.id;
    return jsonb_build_object('resultado', p_estado, 'estado', p_estado, 'folio', v_p.folio);
  end if;
  v_aviso := v_c.proveedor || ' ' || p_orden || ': ' || case p_estado when 'devuelto' then 'se devolvió el pago completo'
                                                              else 'el cliente disputó el cobro. Respóndelo allá' end;
  if v_p.pagado and v_p.pago_referencia = p_orden then
    select * into v_otro from pagos where pedido = v_p.id and prueba = v_c.prueba and estado = 'duplicado' and monto_mxn = v_p.total_mxn order by id limit 1;
    if found then
      -- Había pagado dos veces: el otro cobro pasa a ser el bueno.
      update pagos set estado = 'pagado', detalle = null, actualizado = now() where id = v_otro.id;
      update pedidos set pago_referencia = v_otro.orden,
             pago_metodo = case when v_otro.prueba then 'PRUEBA ' else '' end || v_otro.proveedor || coalesce(' · ' || v_otro.metodo, '') where id = v_p.id;
    else
      update pedidos set pagado = false where id = v_p.id;
      v_aviso := v_aviso || '. El pedido vuelve a quedar sin pagar: si no se va a fabricar, cancélalo';
    end if;
  end if;
  update pagos set estado = p_estado, detalle = v_aviso, actualizado = now() where id = v_c.id;
  return jsonb_build_object('resultado', p_estado, 'estado', p_estado, 'folio', v_p.folio, 'aviso', v_aviso);
end; $$;

-- ---------- 6) Repaso: a cuáles hay que preguntarles, por si un aviso se perdió ----------
-- Los que están en el aire, cada 5 minutos al principio y cada vez más espaciado; los que esperan a una persona, cada hora;
-- los ya cobrados, una vez al día (devoluciones y disputas). Primero los más nuevos, para que una avalancha de ligas
-- sin usar no tape el pago de un cliente.
create or replace function public.pagos_por_revisar(p_prueba boolean, p_max integer default 20)
returns setof public.pagos language sql security definer set search_path = public as $$
  update pagos set revisado = now() where id in (
    select id from pagos
     where prueba = p_prueba and orden is not null and (
       (estado in ('creado', 'pendiente') and coalesce(revisado, creado) < now() - greatest(interval '5 minutes', (now() - creado) / 5))
       or (estado in ('vencido', 'cancelado', 'fallido') and creado > now() - interval '10 days' and coalesce(revisado, creado) < now() - interval '6 hours')
       or (estado = 'revisar' and creado > now() - interval '30 days' and coalesce(revisado, creado) < now() - interval '1 hour')
       or (estado in ('pagado', 'devuelto_parcial', 'duplicado', 'revisar', 'contracargo') and creado > now() - interval '300 days'
           and coalesce(revisado, creado) < now() - interval '1 day'))
     order by case estado when 'pendiente' then 0 when 'creado' then 1 else 2 end, creado desc
     limit least(greatest(coalesce(p_max, 20), 1), 100)
     for update skip locked)
  returning *;
$$;

-- Marcar un pago a mano (la misma función de la v3, con un cambio): si pasa a otra forma de pago y no escribes la
-- referencia, se borra la anterior. Si se quedara, devolver el cobro viejo dejaría el pedido sin pagar.
create or replace function public.marcar_pagado(p_pedido text, p_metodo text default null, p_referencia text default null)
returns text language plpgsql security definer set search_path = public as $$
declare v_folio text;
begin
  update pedidos set pagado = true, pagado_en = now(), pago_metodo = coalesce(p_metodo, pago_metodo),
         pago_referencia = coalesce(p_referencia,
           case when p_metodo is null or position(lower(p_metodo) in lower(pago_metodo)) > 0 then pago_referencia end)
   where folio = upper(trim(p_pedido)) or id::text = lower(trim(p_pedido))
  returning folio into v_folio;
  if not found then raise exception 'No existe el pedido %', p_pedido; end if;
  return v_folio;
end; $$;

-- ---------- 7) Panel: en qué va el dinero de cada pedido, y su liga para mandársela al cliente ----------
-- Un REVISAR se quita solo cuando haces lo que dice, o al confirmar el cobro con:
--   select marcar_pagado('OS-…', 'mercadopago', 'ORD…');
create or replace view public.panel_pagos with (security_invoker = true) as
select p.folio, p.creado, p.nombre, p.whatsapp, p.producto, p.total_mxn,
       case when problema.texto is not null then 'REVISAR: ' || problema.texto
            when p.gratis then 'gratis'
            when p.pagado then 'pagado' || coalesce(' (' || p.pago_metodo || ')', '')
            when p.estado = 'cancelado' then 'cancelado'
            when ultimo.estado = 'pendiente' then 'en proceso (por ejemplo, ficha de OXXO sin pagar)'
            when ultimo.estado = 'fallido' then 'sin pagar: su último intento falló'
            else 'sin pagar' end as pago,
       p.pagado_en,
       case when not (p.pagado or p.gratis) and p.estado <> 'cancelado' and a.valor like 'https://%'
            then rtrim(a.valor, '/') || '/pagar/' || p.id end as liga_de_pago,
       (select count(*) from pagos c where c.pedido = p.id) as intentos
from pedidos p
left join ajustes a on a.clave = 'pagos_url'
-- Una ficha de OXXO viva cuenta más que un intento posterior que no terminó.
left join lateral (select estado from pagos c where c.pedido = p.id order by c.estado = 'pendiente' desc, c.id desc limit 1) ultimo on true
-- «is not true» en lugar de «not»: un pedido marcado a mano puede no tener referencia, y con null se perdería el aviso.
left join lateral (
  select coalesce(c.proveedor || ' ' || c.orden || ': ' || case
           when c.estado = 'pagado' and p.estado = 'cancelado' then 'el pedido está cancelado y este cobro no se ha devuelto'
           when c.estado in ('pagado', 'devuelto_parcial') then 'se cobró en línea y además se marcó como pagado a mano. Si es el mismo pago, confírmalo con marcar_pagado; si es otro, devuelve uno'
         end, c.detalle, c.estado) as texto
    from pagos c where c.pedido = p.id and (
    (c.estado in ('duplicado', 'revisar') and (p.pagado and c.orden = p.pago_referencia) is not true)
    or (c.estado in ('pagado', 'devuelto_parcial') and p.pagado and c.orden is distinct from p.pago_referencia)
    or (c.estado = 'pagado' and p.estado = 'cancelado' and not c.prueba)
    or (c.estado = 'devuelto' and c.orden = p.pago_referencia and not (p.pagado or p.gratis) and p.estado not in ('cancelado', 'entregado'))
    -- De PayPal no sabemos cuándo termina una disputa: al cancelar el pedido se da por atendida.
    or (c.estado = 'contracargo'
        and (p.estado <> 'cancelado' or (c.proveedor = 'mercadopago' and c.detalle not like '%la disputa terminó%'))
        and not (p.estado = 'entregado' and c.detalle like '%la disputa terminó (settled)%')      -- perdida y entregado: ya no hay nada que hacer
        and (p.pagado and (c.orden = p.pago_referencia or p.pagado_en > c.actualizado)) is not true))
  order by c.id desc limit 1) problema on true
order by p.creado desc;

-- ---------- Permisos: solo el servidor (clave secreta) ----------
revoke all on public.pagos, public.panel_pagos from public, anon, authenticated;
grant select on public.pagos, public.panel_pagos to service_role;
do $$
declare f text;
begin
  foreach f in array array['pago_ver(uuid, boolean)', 'pago_abrir(uuid, text, boolean)',
    'pago_guardar_liga(uuid, text, text, timestamptz)', 'pago_descartar(uuid, text)', 'pago_buscar(text, uuid, text)',
    'pago_aplicar(text, text, text, text, numeric, numeric, text, text, text)', 'pagos_por_revisar(boolean, integer)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
end $$;

notify pgrst, 'reload schema';

-- Cómo quedó:
select folio, nombre, total_mxn, pago, liga_de_pago from public.panel_pagos;
