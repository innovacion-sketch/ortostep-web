-- ============================================================
-- ORTOSTEP — v10: 2x1 de apertura
-- Ejecuta este archivo completo en Supabase → SQL Editor → New query (+) → Run,
-- después de schema.sql, v3, v4, v5, v6, v7, v8 y v9.
-- Se puede ejecutar varias veces sin dañar nada: NO pisa la fecha de fin que hayas editado.
-- Si vuelves a ejecutar schema.sql, la v3, la v4, la v5, la v6, la v7 o la v9, ejecuta otra vez esta al final:
-- reponen funciones sin el 2x1 (los pedidos se siguen registrando, pero de 1 par).
-- Después de esta va la v11 (logística y avisos): si vuelves a ejecutar esta o cualquiera de las anteriores, ejecuta
-- otra vez la v11 al final, y después ejecuta otra vez la v12 (pedidos de Amazon).
--
-- Reglas (decididas por el dueño):
--   · Vale para los pedidos que se REGISTRAN hasta el día que diga promo_2x1_hasta (tabla ajustes), a las 23:59:59
--     hora del centro de México. Después se apaga sola: en la página, en la base y en el WhatsApp.
--   · La misma persona, con un solo escaneo, pide 2 pares de Plantilla Clásica o Plantilla Deportiva, iguales o
--     mezclados, y paga un solo precio: el del par más caro (con los precios de la tabla ajustes).
--   · La Sandalia y la Bostoniana no entran nunca. Con código de cortesía (pedido en $0) no hay 2x1: solo 1 par.
--
-- Cómo queda en la base («pedido hermano»): cada par es su propio pedido para diseño y taller.
--   · Pedido principal (el que se cobra): producto = el primer par que eligió el cliente, producto2 = el segundo,
--     promo = '2x1_apertura', total = el precio del par más caro.
--   · Pedido hermano (el 2.º par): folio del principal + '-2', producto = el 2.º par, total $0, promo = '2x1_apertura',
--     pedido_principal = el principal. Usa los mismos videos y fotos. Se diseña y se fabrica como cualquier pedido
--     (también si los dos pares son iguales) y nunca se cobra. Su pago y su cancelación siguen solos al principal.
--   · Marcar pagado: usa el folio del principal. Si usas el del -2 (select marcar_pagado('OS-…-2', …)), el pago se
--     aplica al principal (contesta su folio) y el -2 lo copia.
--   · Fabricación, envío y entrega: cambia el principal (en_produccion, enviado, entregado) y el -2 lo sigue solo si
--     su diseño ya terminó (stl_listo o disenado en adelante): van juntos. Si su diseño no ha terminado, se queda
--     como va. Si mandas los pares por separado, cambia el -2 a mano.
--
-- Cambiar el último día (o apagarlo): panel del WhatsApp, pestaña Datos, o aquí:
--   update public.ajustes set valor = '2027-01-15' where clave = 'promo_2x1_hasta';   → hasta el 15 de enero
--   update public.ajustes set valor = '' where clave = 'promo_2x1_hasta';             → sin 2x1
-- Quitar a mano el 2.º par de un pedido (por ejemplo, para regalarlo con cortesía). El -2 se cancela solo:
--   update public.pedidos set producto2 = null, promo = null, precio_mxn = precio_de(producto), total_mxn = precio_de(producto)
--    where folio = 'OS-…';
-- Si cancelas un pedido 2x1 y luego lo reactivas (lo pasas de cancelado a otro estado), su -2 vuelve solo a 'nuevo'
-- y el worker rehace su ficha. Si de verdad quieres 1 solo par, quítale el 2.º par (arriba) en lugar de reactivarlo.
-- Ver los pedidos 2x1:
--   select p.folio, p.producto, p.producto2, p.total_mxn, p.pagado, h.folio as folio_2, h.estado as estado_2
--     from public.pedidos p join public.pedidos h on h.pedido_principal = p.id order by p.creado desc;
-- ============================================================

-- ---------- 1) Columnas nuevas en pedidos ----------
-- producto2: SOLO en el principal, el 2.º par.  promo: en el principal y en el hermano.  pedido_principal: SOLO en el hermano.
alter table public.pedidos add column if not exists producto2 text;
alter table public.pedidos add column if not exists promo text;
alter table public.pedidos add column if not exists pedido_principal uuid references public.pedidos(id) on delete cascade;
-- Un solo hermano por principal.
create unique index if not exists pedidos_un_hermano on public.pedidos (pedido_principal) where pedido_principal is not null;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'pedidos_producto2_valido') then
    alter table public.pedidos add constraint pedidos_producto2_valido check (producto2 in ('clasica', 'deportiva'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_promo_valida') then
    alter table public.pedidos add constraint pedidos_promo_valida check (promo in ('2x1_apertura'));
  end if;
  -- Con cortesía, 1 solo par. Para regalar un pedido 2x1, primero quítale el 2.º par (ver arriba).
  if not exists (select 1 from pg_constraint where conname = 'pedidos_cortesia_un_par') then
    alter table public.pedidos add constraint pedidos_cortesia_un_par check (not (gratis and producto2 is not null));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_producto2_con_promo') then
    alter table public.pedidos add constraint pedidos_producto2_con_promo check (producto2 is null or promo is not null);
  end if;
  -- El hermano es el 2.º par: no lleva otro par, no se cobra y siempre dice de qué promoción viene.
  if not exists (select 1 from pg_constraint where conname = 'pedidos_hermano_coherente') then
    alter table public.pedidos add constraint pedidos_hermano_coherente
      check (pedido_principal is null or (producto2 is null and total_mxn = 0 and promo is not null and pedido_principal <> id));
  end if;
  -- El último día del 2x1: AAAA-MM-DD o vacío. (Un 29 de febrero de un año que no es bisiesto pasa, pero cuenta como apagado.)
  if not exists (select 1 from pg_constraint where conname = 'ajustes_promo_2x1_valida') then
    alter table public.ajustes add constraint ajustes_promo_2x1_valida
      check (clave <> 'promo_2x1_hasta' or valor = ''
             or valor ~ '^20[0-9]{2}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-9]))$');
  end if;
end $$;

-- ---------- 2) Hasta cuándo vale ----------
insert into public.ajustes (clave, valor, descripcion, publico, orden) values
  ('promo_2x1_hasta', '2026-12-31', 'Último día del 2x1 de apertura (termina a las 23:59:59, hora del centro de México). Escríbelo como AAAA-MM-DD, por ejemplo 2026-12-31. Vacío: sin 2x1. Solo Plantilla Clásica y Plantilla Deportiva; con código de cortesía no aplica.', true, 24)
on conflict (clave) do nothing;

-- ¿Vale el 2x1 en este momento? Falso si el ajuste falta, está vacío o no es una fecha real.
-- p_cuando sirve para revisar otro momento (por ejemplo, en las pruebas).
create or replace function public.promo_2x1_vigente(p_cuando timestamptz default now())
returns boolean language plpgsql stable security definer set search_path = public as $$
declare v_hasta text;
begin
  select valor into v_hasta from ajustes where clave = 'promo_2x1_hasta';
  if coalesce(btrim(v_hasta), '') = '' or p_cuando is null then return false; end if;
  return p_cuando < ((v_hasta::date + 1)::timestamp at time zone 'America/Mexico_City');
exception when others then
  return false;
end; $$;

-- Los datos públicos, para la página (igual que en la v4) y además promo_2x1 = 'si' o 'no', calculado aquí con la hora
-- del servidor: la página no depende del reloj del celular.
create or replace function public.ajustes_publicos()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce((select jsonb_object_agg(clave, valor) from ajustes where publico), '{}'::jsonb)
         || jsonb_build_object('promo_2x1', case when promo_2x1_vigente() then 'si' else 'no' end);
$$;

-- ---------- 3) Precio de un par (igual que en la v4, con los precios de respaldo nuevos) ----------
-- El precio sale de la tabla ajustes; estos números solo se usan si ahí falta el precio.
create or replace function public.precio_de(p_producto text)
returns integer
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_valor text;
begin
  if p_producto is null or p_producto not in ('clasica', 'deportiva', 'sandalia', 'bostoniana') then
    return null;
  end if;
  if to_regclass('public.ajustes') is not null then
    select valor into v_valor from ajustes where clave = 'precio_' || p_producto;
  end if;
  return coalesce(v_valor::integer, case p_producto
    when 'clasica'    then 1598
    when 'deportiva'  then 1798
    when 'sandalia'   then 2498
    when 'bostoniana' then 2858
  end);
end;
$$;

-- ---------- 4) Registrar pedido (la misma de la v7, con el 2x1) ----------
-- La página manda el 2.º par dentro de p_datos:
--   segundo_par: {producto: 'clasica'|'deportiva', producto_nombre, actividad: {uso, deporte, frecuencia, horas_de_pie, calzado, ancho, marca_modelo}}
-- Contesta {folio, gratis, total, pares: 1|2, promo: '2x1_apertura'|null, folio2: folio del 2.º par|null}.
-- Si el 2x1 ya terminó, NO registra nada y el error empieza con PROMO_2X1_TERMINO: la página quita el 2.º par y
-- vuelve a enviar con el mismo id (sin subir otra vez los archivos).
-- Con un código de cortesía que sí se usa: 1 par gratis, sin hermano; el 2.º par que pidió queda en datos.segundo_par_descartado.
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
  v_folio  text;
  v_codigo text;
  v_prev   record;
  v_ya     boolean := false;
  v_p2     text := nullif(p_datos->'segundo_par'->>'producto', '');
  v_act    jsonb;
begin
  -- Reintento del mismo pedido: devuelve lo ya registrado.
  select gratis, pagado, estado, pedido_principal into v_prev from pedidos where id = p_id for update;
  if found then
    -- El primer envío llegó sin código y el cliente lo agregó al reintentar. Con un cobro en camino no se toca.
    -- Un 2x1 deja de serlo: queda 1 par gratis y su 2.º par (el -2) se cancela. Al 2.º par nunca se le aplica un código.
    if p_cupon is not null and v_prev.pedido_principal is null and not v_prev.gratis and not v_prev.pagado and v_prev.estado <> 'cancelado' and not exists
       (select 1 from pagos where pedido = p_id and estado not in ('vencido', 'cancelado', 'fallido', 'devuelto')) then
      v_codigo := usar_cupon(p_cupon, p_id);
      if v_codigo is not null then
        update pedidos set gratis = true, cupon = v_codigo, total_mxn = 0, producto2 = null, promo = null,
               precio_mxn = case when producto2 is not null then coalesce(precio_de(producto), precio_mxn) else precio_mxn end,
               datos = case when producto2 is not null and datos ? 'segundo_par'
                            then (datos - 'segundo_par') || jsonb_build_object('segundo_par_descartado', datos->'segundo_par')
                            else datos end
         where id = p_id;
        update pedidos set estado = 'cancelado' where pedido_principal = p_id and estado <> 'cancelado';
      end if;
    end if;
  else
    v_precio := precio_de(p_producto);
    if v_precio is null then raise exception 'Producto no válido'; end if;
    if p_datos is null or coalesce(p_datos->>'nombre', '') = '' then raise exception 'Faltan datos'; end if;
    if pg_column_size(p_datos) > 200000 then raise exception 'Datos demasiado grandes'; end if;
    if v_p2 is not null and (p_producto not in ('clasica', 'deportiva') or v_p2 not in ('clasica', 'deportiva')) then
      raise exception 'El 2x1 es solo para Plantilla Clásica y Plantilla Deportiva';
    end if;

    -- Folio OS-AAMMDD-XXXXX con los primeros 5 caracteres del id; si ya existe ese folio
    -- (dos pedidos el mismo día con el mismo inicio), se alarga hasta que sea único.
    -- Se registra primero como 1 par; abajo se vuelve 2x1 si toca.
    for n in 5..32 loop
      v_folio := 'OS-' || to_char(now() at time zone 'America/Mexico_City', 'YYMMDD') || '-' ||
                 upper(substr(replace(p_id::text, '-', ''), 1, n));
      begin
        insert into pedidos (id, folio, producto, precio_mxn, total_mxn, nombre, correo, whatsapp, datos, archivos)
        values (p_id, v_folio, p_producto, v_precio, v_precio,
                p_datos->>'nombre', p_datos->>'correo', p_datos->>'whatsapp',
                p_datos || jsonb_build_object('producto', p_producto), coalesce(p_archivos, '{}'::jsonb));
        exit;
      exception when unique_violation then
        -- Mismo pedido enviado dos veces a la vez: devuelve lo registrado.
        if exists (select 1 from pedidos where id = p_id) then v_ya := true; exit; end if;
        if n = 32 then raise; end if;
      end;
    end loop;

    if not v_ya then
      v_codigo := usar_cupon(p_cupon, p_id);
      if v_codigo is not null then
        -- Cortesía: 1 solo par.
        update pedidos set gratis = true, cupon = v_codigo, total_mxn = 0,
               datos = case when v_p2 is not null
                            then (datos - 'segundo_par') || jsonb_build_object('segundo_par_descartado', p_datos->'segundo_par')
                            else datos end
         where id = p_id;
      elsif v_p2 is not null then
        -- Se revisa con la hora de la base al registrar (después de subir los archivos). Al fallar, no queda nada registrado.
        if not promo_2x1_vigente() then
          raise exception 'PROMO_2X1_TERMINO: el 2x1 de apertura ya terminó. No se registró el pedido: envíalo otra vez con 1 par.';
        end if;
        v_precio := greatest(v_precio, precio_de(v_p2));
        update pedidos set producto2 = v_p2, promo = '2x1_apertura', precio_mxn = v_precio, total_mxn = v_precio where id = p_id;
        -- Para el 2.º par vale lo que contestó sobre ese par; si no mandó nada, lo del primero (pares iguales).
        v_act := coalesce(case when jsonb_typeof(p_datos->'segundo_par'->'actividad') = 'object' then p_datos->'segundo_par'->'actividad' end,
                          p_datos->'actividad');
        insert into pedidos (id, folio, producto, producto2, promo, pedido_principal, precio_mxn, total_mxn, gratis,
                             pagado, pagado_en, estado, de_prueba, nombre, correo, whatsapp, datos, archivos)
        select md5(p.id::text || '-par2')::uuid, p.folio || '-2', v_p2, null, '2x1_apertura', p.id, 0, 0, false,
               p.pagado, p.pagado_en, p.estado, p.de_prueba, p.nombre, p.correo, p.whatsapp,
               (p_datos - 'segundo_par')
                 || jsonb_build_object('producto', v_p2,
                                       'producto_nombre', case v_p2 when 'clasica' then 'Plantilla Clásica' else 'Plantilla Deportiva' end,
                                       'par', 2, 'pedido_principal_folio', p.folio, 'promo', '2x1_apertura')
                 || case when v_act is not null then jsonb_build_object('actividad', v_act) else '{}'::jsonb end
                 -- precio de lista del producto de ESTE par (el que mandó la página es el del 1.º).
                 || case when p_datos ? 'precio_lista' then jsonb_build_object('precio_lista', precio_de(v_p2)) else '{}'::jsonb end,
               p.archivos
          from pedidos p where p.id = p_id;
      end if;
    end if;
  end if;

  return (select jsonb_build_object('folio', p.folio, 'gratis', p.gratis, 'total', p.total_mxn,
                                    'pares', case when p.producto2 is not null then 2 else 1 end,
                                    'promo', case when p.producto2 is not null then p.promo end,
                                    'folio2', h.folio)
            from pedidos p left join pedidos h on h.pedido_principal = p.id and p.producto2 is not null
           where p.id = p_id);
end;
$$;

-- ---------- 5) El 2.º par sigue al principal ----------
-- Cuando el principal se paga, se despaga (devolución) o cambia su forma de pago, el -2 queda igual.
-- Cuando el principal se cancela o deja de ser 2x1, el -2 se cancela. Si el principal se reactiva (sale de cancelado y
-- sigue siendo 2x1), el -2 cancelado vuelve a 'nuevo' para que el worker rehaga su ficha (no se sabe en qué iba).
-- Cuando el principal pasa a en_produccion, enviado o entregado, el -2 lo sigue si su diseño ya terminó (stl_listo,
-- disenado o más adelante) y nunca hacia atrás: los pares se fabrican y se envían juntos. Si su diseño no ha
-- terminado, el principal salió solo y el -2 sigue su camino. Cualquier otro estado del -2 (ficha, diseño, STL…) lo
-- lleva su propio flujo y no se toca. En el -2 no hace nada (no se repite).
create or replace function public.pedido_hermano_al_dia()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update pedidos h
     set pagado = new.pagado, pagado_en = new.pagado_en, pago_metodo = new.pago_metodo, pago_referencia = new.pago_referencia,
         de_prueba = new.de_prueba,
         estado = case
           when (new.estado = 'cancelado' and old.estado is distinct from 'cancelado')
                or (old.producto2 is not null and new.producto2 is null) then 'cancelado'
           when old.estado = 'cancelado' and new.estado <> 'cancelado' and new.producto2 is not null and h.estado = 'cancelado'
                then 'nuevo'
           when new.estado is distinct from old.estado and new.producto2 is not null
                and new.estado in ('en_produccion', 'enviado', 'entregado')
                and h.estado in ('stl_listo', 'disenado', 'en_produccion', 'enviado')
                and array_position(array['en_produccion', 'enviado', 'entregado'], new.estado)
                    > coalesce(array_position(array['en_produccion', 'enviado', 'entregado'], h.estado), 0)
                then new.estado
           else h.estado end
   where h.pedido_principal = new.id;
  return null;
end; $$;
drop trigger if exists pedidos_hermano_al_dia on public.pedidos;
create trigger pedidos_hermano_al_dia after update on public.pedidos
  for each row when (new.pedido_principal is null and (old.promo is not null or new.promo is not null) and (
       (old.pagado, old.pagado_en, old.pago_metodo, old.pago_referencia, old.de_prueba)
         is distinct from (new.pagado, new.pagado_en, new.pago_metodo, new.pago_referencia, new.de_prueba)
    or (new.estado = 'cancelado' and old.estado is distinct from 'cancelado')
    or (old.estado = 'cancelado' and new.estado <> 'cancelado')
    or (new.estado in ('en_produccion', 'enviado', 'entregado') and new.estado is distinct from old.estado)
    or (old.producto2 is not null and new.producto2 is null)))
  execute function public.pedido_hermano_al_dia();

-- ---------- 5b) Marcar un pago a mano (la misma de la v6) con el folio del principal o del -2 ----------
-- El -2 no se cobra: si escriben su folio (por ejemplo, porque el cliente lo puso de referencia en su transferencia),
-- el pago se aplica a su principal, que es el que se cobra, y el disparador lo copia al -2. Contesta el folio al que se aplicó.
create or replace function public.marcar_pagado(p_pedido text, p_metodo text default null, p_referencia text default null)
returns text language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_folio text;
begin
  select coalesce(p.pedido_principal, p.id) into v_id from pedidos p
   where p.folio = upper(trim(p_pedido)) or p.id::text = lower(trim(p_pedido))
   limit 1;
  if v_id is null then raise exception 'No existe el pedido %', p_pedido; end if;
  -- Si pasa a otra forma de pago y no escribes la referencia, se borra la anterior (igual que en la v6).
  update pedidos set pagado = true, pagado_en = now(), pago_metodo = coalesce(p_metodo, pago_metodo),
         pago_referencia = coalesce(p_referencia,
           case when p_metodo is null or position(lower(p_metodo) in lower(pago_metodo)) > 0 then pago_referencia end)
   where id = v_id
  returning folio into v_folio;
  return v_folio;
end; $$;

-- ---------- 6) Cobro: lo que ve el cliente (la misma de la v6, con los pares) ----------
-- El 2.º par nunca se cobra: su total es 0, así que sale como 'gratis' y pago_abrir no abre cobro para él.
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
  return jsonb_build_object('folio', v_p.folio, 'producto', v_p.producto, 'producto2', v_p.producto2, 'promo', v_p.promo,
    'pedido_principal_folio', (select x.folio from pedidos x where x.id = v_p.pedido_principal),
    'total', v_p.total_mxn, 'pendiente', v_pend, 'ultimos', v_ultimos,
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

-- ---------- 7) Paneles (mismas columnas que en la v5 y la v6) ----------
-- panel_pedidos: en la columna producto, el principal dice cuál es su -2 y el -2 de quién es.
create or replace view public.panel_pedidos as
select p.folio, p.creado, p.datos->>'nombre' as nombre,
       case when p.pedido_principal is not null
              then p.producto || ' · 2.º par de ' || coalesce((select x.folio from pedidos x where x.id = p.pedido_principal), '?')
            when p.producto2 is not null
              then p.producto || ' · 2x1: el 2.º par (' || p.producto2 || ') es ' || coalesce((select x.folio from pedidos x where x.pedido_principal = p.id), '?')
            else p.producto end as producto,
       p.total_mxn, p.gratis, p.pagado, p.pagado_en,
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

-- panel_pagos: igual que en la v6, sin los -2 (no se cobran: van incluidos en el principal). En un 2x1, la columna
-- producto dice los dos pares (por ejemplo «clasica + deportiva (2x1)»): el total es el del par más caro.
create or replace view public.panel_pagos with (security_invoker = true) as
select p.folio, p.creado, p.nombre, p.whatsapp,
       case when p.producto2 is not null then p.producto || ' + ' || p.producto2 || ' (2x1)' else p.producto end as producto,
       p.total_mxn,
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
where p.pedido_principal is null
order by p.creado desc;

-- ---------- 8) Tablero del panel (el mismo de la v9, con los pares) ----------
-- Todo lo de pedidos (nuevos, pagados, ventas, ticket promedio, cortesías, cancelados, desde WhatsApp, por etapa,
-- por día y últimos pedidos) cuenta SOLO pedidos principales: un 2x1 es 1 pedido y su -2 no se cuenta aparte.
-- Claves nuevas:
--   pedidos.pedidos_2x1   → pedidos del periodo que son 2x1 (también los cancelados, igual que «nuevos»).
--   pedidos.pares         → pares que salen de los pedidos del periodo, sin los cancelados: 1 por pedido, más 1 por
--                           cada 2.º par del 2x1 que no está cancelado.
--   por_producto[].pares  → lo mismo, de ese producto (cuenta el 1.º y el 2.º par según qué producto es cada uno).
--   ultimos_pedidos[].producto2 y .promo → el 2.º par y la promoción del pedido (null si es de 1 par).
-- En por_producto, pedidos, pagados y ventas_mxn cuentan en el producto que se cobra: en un 2x1, el par más caro
-- (con los precios de hoy; si cuestan lo mismo, el 1.er par). Así Clásica + Deportiva suma a la Deportiva, que es su precio.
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
    -- Pedidos principales creados en el periodo, con su etapa de hoy.
    -- cobro: el producto que se cobra (en un 2x1, el par más caro).
    ped as (
      select p.id, p.folio, p.creado, p.producto, p.producto2, p.promo, p.total_mxn, p.pagado, p.gratis, p.estado,
             case when p.producto2 is not null and coalesce(precio_de(p.producto2), 0) > coalesce(precio_de(p.producto), 0)
                  then p.producto2 else p.producto end as cobro,
             right(regexp_replace(coalesce(p.whatsapp, ''), '[^0-9]', '', 'g'), 10) as diez,
             etapa_pedido(p.estado, p.pagado, p.gratis, d.estado) as etapa
        from pedidos p
        left join lateral (select x.estado from disenos x where x.pedido = p.id order by x.version desc limit 1) d on true
       where not p.de_prueba and p.pedido_principal is null and p.creado >= v_ini and p.creado <= v_fin
    ),
    -- Pedidos principales pagados en el periodo (cuenta la fecha del pago, no la del pedido). Sin cortesías ni cancelados.
    pag as (
      select case when producto2 is not null and coalesce(precio_de(producto2), 0) > coalesce(precio_de(producto), 0)
                  then producto2 else producto end as cobro,
             total_mxn from pedidos
       where not de_prueba and pedido_principal is null and pagado and not gratis and estado <> 'cancelado'
         and pagado_en >= v_ini and pagado_en <= v_fin
    ),
    -- Un renglón por cada par que hay que fabricar de los pedidos del periodo (sin cancelados).
    par as (
      select ped.producto from ped where ped.estado <> 'cancelado'
      union all
      select h.producto from ped join pedidos h on h.pedido_principal = ped.id where h.estado <> 'cancelado'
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
        'pedidos_2x1', (select count(*) from ped where promo is not null),
        'pares',       (select count(*) from par),
        'por_producto', (select jsonb_agg(jsonb_build_object(
                                  'producto',   t.producto,
                                  'pedidos',    (select count(*) from ped where ped.cobro = t.producto),
                                  'pagados',    (select count(*) from pag where pag.cobro = t.producto),
                                  'ventas_mxn', (select coalesce(sum(total_mxn), 0) from pag where pag.cobro = t.producto),
                                  'pares',      (select count(*) from par where par.producto = t.producto))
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
                                   'producto2', producto2,
                                   'promo',     promo,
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

-- ---------- 9) "¿Cómo va mi pedido?" con los pares (para el WhatsApp) ----------
-- La de la v4 (pedidos_por_whatsapp) se queda igual. Esta devuelve un arreglo jsonb con SOLO los pedidos principales
-- (los 5 más recientes del número que escribe), cada uno con lo mismo que la vieja
-- (folio, producto, fecha, total_mxn, pagado, etapa) y además producto2, promo, gratis y
-- segundo: {folio, producto, etapa} del 2.º par si el pedido es 2x1 (null si no).
-- Busca SOLO con el número desde el que escriben. No devuelve nombre, dirección ni datos de salud.
create or replace function public.pedidos_por_whatsapp_v2(p_telefono text)
returns jsonb language sql stable security definer set search_path = public as $$
  with t as (
    select regexp_replace(coalesce(p_telefono, ''), '[^0-9]', '', 'g') as d
  ), n as (
    -- México: +52 o +521 y 10 dígitos. La página guarda solo los 10 dígitos.
    select case when d ~ '^521?[0-9]{10}$' then right(d, 10) end as diez from t
  ), ps as (
    select p.id, p.folio, p.producto, p.producto2, p.promo, p.gratis, p.creado, p.total_mxn, p.pagado, p.estado,
           (select x.estado from disenos x where x.pedido = p.id order by x.version desc limit 1) as diseno
      from n
      join pedidos p on right(regexp_replace(coalesce(p.whatsapp, ''), '[^0-9]', '', 'g'), 10) = n.diez
     where n.diez is not null and p.pedido_principal is null
     order by p.creado desc
     limit 5
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'folio', ps.folio, 'producto', ps.producto, 'fecha', (ps.creado at time zone 'America/Mexico_City')::date,
           'total_mxn', ps.total_mxn, 'pagado', (ps.pagado or ps.gratis), 'etapa', etapa_pedido(ps.estado, ps.pagado, ps.gratis, ps.diseno),
           'producto2', ps.producto2, 'promo', ps.promo, 'gratis', ps.gratis,
           'segundo', (select jsonb_build_object('folio', h.folio, 'producto', h.producto,
                                                 'etapa', etapa_pedido(h.estado, h.pagado, h.gratis,
                                                   (select x.estado from disenos x where x.pedido = h.id order by x.version desc limit 1)))
                         from pedidos h where h.pedido_principal = ps.id and ps.producto2 is not null))
         order by ps.creado desc), '[]'::jsonb)
    from ps;
$$;

-- ---------- 10) Permisos ----------
-- Supabase da permiso a anon y authenticated sobre cada función nueva: aquí se quitan.
-- La página (anon) solo puede crear su pedido y leer los datos públicos; todo lo demás es del servidor (clave secreta).
revoke all on function public.promo_2x1_vigente(timestamptz) from public, anon, authenticated;
revoke all on function public.pedido_hermano_al_dia() from public, anon, authenticated;
revoke all on function public.precio_de(text) from public, anon, authenticated;
revoke all on function public.pago_ver(uuid, boolean) from public, anon, authenticated;
revoke all on function public.wa_tablero(integer) from public, anon, authenticated;
revoke all on function public.pedidos_por_whatsapp_v2(text) from public, anon, authenticated;
revoke all on function public.marcar_pagado(text, text, text) from public, anon, authenticated;
revoke all on function public.ajustes_publicos() from public;
revoke all on function public.crear_pedido(uuid, text, jsonb, jsonb, text) from public;
grant execute on function public.promo_2x1_vigente(timestamptz) to service_role;
grant execute on function public.precio_de(text) to service_role;
grant execute on function public.pago_ver(uuid, boolean) to service_role;
grant execute on function public.wa_tablero(integer) to service_role;
grant execute on function public.pedidos_por_whatsapp_v2(text) to service_role;
grant execute on function public.marcar_pagado(text, text, text) to service_role;
grant execute on function public.ajustes_publicos() to anon, authenticated, service_role;
grant execute on function public.crear_pedido(uuid, text, jsonb, jsonb, text) to anon, authenticated, service_role;
revoke all on public.panel_pedidos, public.panel_pagos from public, anon, authenticated;
grant select on public.panel_pedidos, public.panel_pagos to service_role;

-- Avisa a la API de Supabase que hay columnas y funciones nuevas.
notify pgrst, 'reload schema';

-- Cómo quedó:
select (select valor from public.ajustes where clave = 'promo_2x1_hasta') as promo_2x1_hasta,
       public.promo_2x1_vigente() as vale_ahora,
       (select count(*) from public.pedidos where producto2 is not null) as pedidos_2x1,
       (select count(*) from public.pedidos where pedido_principal is not null) as segundos_pares;
