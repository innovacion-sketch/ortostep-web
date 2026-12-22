-- ============================================================
-- ORTOSTEP — v12: pedidos de Amazon México (un código de un solo uso por cada pedido de Amazon)
-- Ejecuta este archivo completo en Supabase → SQL Editor → New query (+) → Run,
-- después de schema.sql, v3, v4, v5, v6, v7, v8, v9, v10 y v11. Si falta la v11, no hace nada y lo dice.
-- Se puede ejecutar varias veces sin dañar nada: no borra ni cambia códigos, pedidos ni avisos (solo cancela los
-- avisos de WhatsApp de un pedido de Amazon que no hayan salido, que nunca deben salir) ni el tope de códigos
-- por día si ya lo cambiaste.
-- Si vuelves a ejecutar la v11 (o la v10, que pide ejecutar la v11 al final), ejecuta otra vez esta al final:
-- la v11 repone los avisos y la ficha de logística sin lo de Amazon. Aun así, los pedidos de Amazon no reciben
-- WhatsApp (lo cuida un disparador de la tabla avisos que la v11 no quita, y el servicio lo revisa antes de mandar),
-- pero la página de logística no los marca como de Amazon. /salud del servicio de WhatsApp dice
-- "pedidos_de_amazon": "ok" cuando todo está al día; si dice otra cosa, ejecuta otra vez esta.
--
-- Cómo funciona (decidido por el dueño):
--   1) El comprador compra en Amazon y paga ahí.
--   2) El equipo ve el pedido en Seller Central.
--   3) El equipo crea el código de ese pedido de Amazon (uno por pedido, para la plantilla que compró):
--        select amazon_crear_codigo('702-1234567-1234567', 'clasica', 'Tu nombre');      → o 'deportiva'
--      El número se puede escribir con espacios o sin guiones. Si ese pedido ya tenía código, devuelve EL MISMO
--      (no crea otro); si ya se usó, dice con qué folio.
--   4) El equipo le manda al comprador, por los mensajes de Amazon (comprador-vendedor), la liga
--        https://ortostep.com.mx/?codigo=EL-CÓDIGO
--      Es «el código de tu pedido», necesario para completar su pedido. En ese mensaje: sin teléfono, sin correo,
--      sin WhatsApp y sin promociones (reglas de Amazon). Nunca le digas «cupón».
--   5) El comprador hace su escaneo en la página con ese código: el pedido queda en $0 (ya pagó en Amazon), de 1 par
--      (nunca 2x1), con canal = 'amazon' y su número de pedido de Amazon, y pasa solo a diseño como cualquier pedido.
--      El código solo sirve para la plantilla que compró: con otra, la página dice cuál debe elegir.
--   6) Logística lo envía con Easy Ship (en Seller Central programa la recolección e imprime la etiqueta de Amazon) y
--      revisa en Amazon que quede como enviado. En la página de logística sale como cualquier pedido, con canal y su
--      número de pedido de Amazon.
--      Los pedidos de Amazon NUNCA mandan avisos automáticos por WhatsApp («va en camino», «se entregó»): Amazon le
--      avisa al comprador. Si el comprador escribe por su cuenta al WhatsApp, el asistente le contesta normal.
--
-- Los códigos de Amazon no vencen: el comprador ya pagó, y uno que venciera lo dejaría sin su plantilla. Son de un
-- solo uso, difíciles de adivinar (AMZ y 10 letras o números) y solo sirven para su plantilla.
-- Cada código es un pedido gratis: por eso hay un tope de códigos nuevos cada 24 horas (20 de entrada). Lo cambias
-- en el panel del WhatsApp, pestaña Datos («Tope de códigos de Amazon por día»); con 0 no se crea ninguno. Revisa
-- cada semana que cada código de la lista sea de un pedido real en Seller Central.
-- Lo que sigue lo hace el dueño aquí, en el SQL Editor (la página de logística le pide al equipo que se lo avise):
-- Si Amazon cancela o reembolsa un pedido cuyo código no se ha usado, apágalo:
--   select apagar_cortesia('EL-CÓDIGO');
-- Si te equivocaste de plantilla y el código todavía no se usa, cámbiala (y vuelve a mandarle la liga si hace falta):
--   update public.cupones set producto = 'deportiva' where amazon_pedido = '702-1234567-1234567' and not usado;
-- Si el pedido que usó el código se canceló y el comprador tiene que hacer su escaneo otra vez, reactívalo. Solo se
-- reactiva si el pedido que lo usó ya está cancelado (así no se regala un segundo par):
--   update public.cupones c set usado = false from public.pedidos p
--    where c.amazon_pedido = '702-1234567-1234567' and p.id = c.pedido and p.estado = 'cancelado';
--   Si dice «UPDATE 0», ese pedido no está cancelado: revísalo antes (select folio, estado from public.pedidos
--   where amazon_pedido = '702-1234567-1234567';) y, si de verdad no sirve, cancélalo primero:
--   update public.pedidos set estado = 'cancelado' where folio = 'OS-…';
-- Ver los códigos de Amazon:
--   select codigo, producto, amazon_pedido, creado, creado_por, usado, activo from public.cupones
--    where amazon_pedido is not null order by creado desc;
-- Ver los pedidos de Amazon:
--   select folio, creado, amazon_pedido, producto, estado, guia from public.pedidos where canal = 'amazon' order by creado desc;
--
-- Qué crea o cambia:
--   · cupones: producto (null = sirve para cualquier plantilla, como hasta hoy), amazon_pedido (único), creado y creado_por.
--   · pedidos: canal ('pagina' o 'amazon') y amazon_pedido.
--   · Para la página (anon): validar_cupon_v2 (si el código sirve, para qué plantilla y si es de Amazon; nunca el número
--     de pedido de Amazon). validar_cupon (la de la v7) sigue igual, para las páginas viejas.
--   · Para el servidor (clave secreta): amazon_crear_codigo y amazon_codigos (la pestaña Amazon de logística),
--     amazon_avisos_descartar (el servicio no manda avisos de pedidos de Amazon), amazon_salud (/salud),
--     pedidos_por_whatsapp_v4 (el asistente sabe si un pedido es de Amazon) y wa_tablero_amazon (el Resumen del panel
--     cuenta aparte los pedidos de Amazon, no como cortesías).
--   · ajustes: amazon_codigos_por_dia (el tope de códigos nuevos cada 24 horas).
--   · Al registrar el pedido (crear_pedido), un código con plantilla solo sirve para esa plantilla; si es de Amazon,
--     el pedido queda con canal 'amazon' y su número. Lo hace un disparador en pedidos, así que sigue funcionando
--     aunque se vuelva a ejecutar la v7 o la v10.
--   · Avisos automáticos (los de la v11): nunca para pedidos de Amazon. Lo cuidan el bloque [v12] de
--     pedido_avisos_al_dia y, aunque se vuelva a ejecutar la v11, el disparador avisos_sin_amazon.
--   · logistica_ficha (la de la v11) devuelve además canal y amazon_pedido. Su «pago» sigue diciendo 'cortesia'
--     para no confundir a una página de logística vieja: para saber si es de Amazon, mira canal.
-- ============================================================

-- ---------- 0) ¿Ya está la v11? ----------
do $$ begin
  if to_regclass('public.avisos') is null or to_regprocedure('public.logistica_quien(text)') is null
     or to_regprocedure('public.codigo_limpio(text)') is null then
    raise exception 'Primero ejecuta schema_v11_logistica_avisos.sql (y antes, en orden, las anteriores). No se cambió nada.';
  end if;
end $$;

-- ---------- 1) Columnas nuevas ----------
-- Los códigos que ya existían quedan igual: sin plantilla (sirven para cualquiera) y sin pedido de Amazon.
alter table public.cupones add column if not exists producto      text;
alter table public.cupones add column if not exists amazon_pedido text;
alter table public.cupones add column if not exists creado        timestamptz;   -- los de antes quedan vacíos
alter table public.cupones alter column creado set default now();
alter table public.cupones add column if not exists creado_por    text;
-- Los pedidos que ya existían quedan como 'pagina'.
alter table public.pedidos add column if not exists canal         text not null default 'pagina';
alter table public.pedidos add column if not exists amazon_pedido text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'cupones_producto_valido') then
    alter table public.cupones add constraint cupones_producto_valido check (producto in ('clasica', 'deportiva'));
  end if;
  -- Número de pedido de Amazon: 3, 7 y 7 números con guiones (702-1234567-1234567).
  if not exists (select 1 from pg_constraint where conname = 'cupones_amazon_pedido_valido') then
    alter table public.cupones add constraint cupones_amazon_pedido_valido check (amazon_pedido ~ '^[0-9]{3}-[0-9]{7}-[0-9]{7}$');
  end if;
  -- Un código de Amazon siempre dice qué plantilla se compró.
  if not exists (select 1 from pg_constraint where conname = 'cupones_amazon_con_producto') then
    alter table public.cupones add constraint cupones_amazon_con_producto check (amazon_pedido is null or producto is not null);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_canal_valido') then
    alter table public.pedidos add constraint pedidos_canal_valido check (canal in ('pagina', 'amazon'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_amazon_pedido_valido') then
    alter table public.pedidos add constraint pedidos_amazon_pedido_valido check (amazon_pedido ~ '^[0-9]{3}-[0-9]{7}-[0-9]{7}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_amazon_coherente') then
    alter table public.pedidos add constraint pedidos_amazon_coherente check (amazon_pedido is null or canal = 'amazon');
  end if;
end $$;
-- Un solo código por pedido de Amazon.
create unique index if not exists cupones_un_codigo_por_amazon on public.cupones (amazon_pedido) where amazon_pedido is not null;
create index if not exists pedidos_por_amazon on public.pedidos (amazon_pedido) where amazon_pedido is not null;

-- El tope de códigos nuevos cada 24 horas (panel del WhatsApp, pestaña Datos). No se pisa si ya lo cambiaste.
insert into public.ajustes (clave, valor, descripcion, publico, orden) values
  ('amazon_codigos_por_dia', '20', 'Cuántos códigos de pedidos de Amazon se pueden crear en 24 horas desde la página de logística. Cada código es un pedido gratis en la página, así que el tope evita que se creen de más por error. Si de verdad hay más pedidos en Seller Central, súbelo. Con 0 no se crea ninguno. Solo números, por ejemplo 20.', false, 80)
on conflict (clave) do nothing;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'ajustes_amazon_tope_valido') then
    alter table public.ajustes add constraint ajustes_amazon_tope_valido check (clave <> 'amazon_codigos_por_dia' or valor ~ '^[0-9]{1,4}$');
  end if;
end $$;

-- ---------- 2) Ayudantes (solo los usan las funciones de aquí) ----------
-- El número de pedido de Amazon como 702-1234567-1234567, venga como venga (espacios, sin guiones, con «#»).
-- null si no tiene exactamente 17 números.
create or replace function public.amazon_numero(p text)
returns text language sql immutable set search_path = public as $$
  select case when d ~ '^[0-9]{17}$' then substr(d, 1, 3) || '-' || substr(d, 4, 7) || '-' || substr(d, 11, 7) end
    from (select regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') as d) x;
$$;

-- 'clasica' o 'deportiva' (también «Clásica», «Plantilla Deportiva»…). null si es otra cosa.
create or replace function public.amazon_producto(p text)
returns text language sql immutable set search_path = public as $$
  select case regexp_replace(translate(lower(btrim(coalesce(p, ''))), 'áéíóú', 'aeiou'), '^plantilla\s+', '')
           when 'clasica' then 'clasica' when 'deportiva' then 'deportiva' end;
$$;

-- Un código nuevo: AMZ y 10 letras o números al azar, sin los que se confunden (0, O, 1, I, L). Unos 49 bits de azar:
-- imposible de adivinar probando en la página.
create or replace function public.amazon_codigo_nuevo()
returns text language plpgsql volatile set search_path = public as $$
declare
  v_letras constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_b bytea := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
  v text := 'AMZ';
  i integer;
begin
  -- Los bytes 6 y 8 de un uuid llevan su versión: no son al azar.
  foreach i in array array[0, 1, 2, 3, 4, 5, 7, 9, 10, 11] loop
    v := v || substr(v_letras, 1 + get_byte(v_b, i) % length(v_letras), 1);
  end loop;
  return v;
end; $$;

-- ---------- 3) La plantilla del código y el canal del pedido, al registrar el pedido ----------
-- Cuando un pedido recibe un código (crear_pedido, o a mano):
--   · si el código es de una plantilla y el pedido es de otra, no se registra y el error empieza con
--     CODIGO_OTRO_PRODUCTO: (la página lo reconoce y le dice al cliente cuál elegir);
--   · si el código es de un pedido de Amazon, el pedido queda con canal 'amazon' y ese número.
-- Al fallar, no queda nada: ni el pedido (si era nuevo) ni el uso del código.
create or replace function public.pedido_cupon_al_dia()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_producto text;
  v_amazon   text;
  v_nombre   text;
begin
  if new.cupon is null or (tg_op = 'UPDATE' and new.cupon is not distinct from old.cupon) then
    return new;
  end if;
  select c.producto, c.amazon_pedido into v_producto, v_amazon from cupones c where c.codigo = new.cupon;
  if v_producto is not null and new.producto is distinct from v_producto then
    v_nombre := case v_producto when 'clasica' then 'Plantilla Clásica' when 'deportiva' then 'Plantilla Deportiva' else v_producto end;
    raise exception 'CODIGO_OTRO_PRODUCTO: el código de tu pedido es para %. Elige % y envía tu pedido otra vez.', v_nombre, v_nombre;
  end if;
  if v_amazon is not null then
    new.canal := 'amazon';
    new.amazon_pedido := v_amazon;
  end if;
  return new;
end; $$;
drop trigger if exists pedidos_cupon_al_dia on public.pedidos;
create trigger pedidos_cupon_al_dia before insert or update of cupon on public.pedidos
  for each row execute function public.pedido_cupon_al_dia();

-- ---------- 4) Para la página: ¿sirve el código? ----------
-- {valido, producto, amazon}. producto: la plantilla para la que sirve ('clasica' o 'deportiva'), o null si sirve
-- para cualquiera. amazon: si es el código de un pedido de Amazon. Un código que no existe, ya se usó, está apagado
-- o venció da {valido: false, producto: null, amazon: false}: no dice nada más. Nunca da el número de Amazon.
-- No gasta el código (lo gasta crear_pedido).
create or replace function public.validar_cupon_v2(p_codigo text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(
    (select jsonb_build_object('valido', true, 'producto', c.producto, 'amazon', c.amazon_pedido is not null)
       from cupones c
      where c.codigo = codigo_limpio(p_codigo) and c.activo and not c.usado and (c.vence is null or c.vence > now())),
    jsonb_build_object('valido', false, 'producto', null, 'amazon', false));
$$;

-- ---------- 5) Para el servidor: crear el código de un pedido de Amazon ----------
-- amazon_crear_codigo('702-1234567-1234567', 'clasica', 'Lupita') →
--   {codigo, producto, amazon_pedido, nuevo, usado, folio, liga}
--   nuevo: true si se acaba de crear; false si ese pedido de Amazon ya tenía código (se devuelve el mismo).
--   usado: true si ya se usó; folio: el pedido de la página que lo usó (null si no se ha usado).
--   liga: https://ortostep.com.mx/?codigo=… para mandarle al comprador (null si ya se usó).
-- Errores (mensajes para el equipo): número de Amazon que no tiene 17 números o que es de puros números iguales,
-- plantilla que no es clasica ni deportiva, sin nombre de quién lo crea, ya se llegó al tope de códigos nuevos en
-- 24 horas (ajuste amazon_codigos_por_dia), el pedido de Amazon ya tiene código para la OTRA plantilla, o su código
-- está apagado o vencido (sin usar). Lo que hay que corregir en la base se lo piden al dueño.
create or replace function public.amazon_crear_codigo(p_amazon_pedido text, p_producto text, p_quien text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_num    text := amazon_numero(p_amazon_pedido);
  v_prod   text := amazon_producto(p_producto);
  v_quien  text;
  v_c      cupones%rowtype;
  v_nuevo  boolean := false;
  v_nombre text;
  v_tope   integer;
  v_hechos integer;
begin
  if coalesce(p_amazon_pedido, '') !~ '[^[:space:]]' then
    raise exception 'Escribe el número de pedido de Amazon (por ejemplo 702-1234567-1234567)';
  end if;
  if v_num is null then
    raise exception 'El número de pedido de Amazon tiene 17 números, como 702-1234567-1234567. Revisa «%»',
      left(regexp_replace(p_amazon_pedido, '^[[:space:]]+|[[:space:]]+$', '', 'g'), 40);
  end if;
  -- 000-0000000-0000000, 111-1111111-1111111…: no es de un pedido real.
  if replace(v_num, '-', '') ~ '^(.)\1*$' then
    raise exception 'El número de pedido de Amazon % no es de un pedido real. Cópialo del pedido en Seller Central.', v_num;
  end if;
  if v_prod is null then
    raise exception 'La plantilla debe ser clasica (Plantilla Clásica) o deportiva (Plantilla Deportiva)';
  end if;
  v_quien := logistica_quien(p_quien);

  -- ¿Ese pedido de Amazon ya tiene código? Si no, se crea. Si dos personas lo crean a la vez, gana una y la otra
  -- recibe el mismo código. Si el código al azar ya existiera (casi imposible), se inventa otro.
  for i in 1..5 loop
    select * into v_c from cupones where amazon_pedido = v_num for update;
    exit when found;
    -- Uno nuevo: solo si no se llegó al tope de las últimas 24 horas (volver a pedir uno que ya existe no cuenta).
    if v_tope is null then
      select case when s.valor ~ '^[0-9]{1,4}$' then s.valor::integer end into v_tope
        from ajustes s where s.clave = 'amazon_codigos_por_dia';
      v_tope := coalesce(v_tope, 20);
      if v_tope = 0 then
        raise exception 'Crear códigos de Amazon está apagado: el tope por día está en 0. Si hay pedidos nuevos en Seller Central, pídele al dueño que lo suba en el panel del WhatsApp (pestaña Datos: «Tope de códigos de Amazon por día»).';
      end if;
      select count(*) into v_hechos from cupones where amazon_pedido is not null and creado > now() - interval '24 hours';
      if v_hechos >= v_tope then
        raise exception 'Ya se crearon % códigos de Amazon en las últimas 24 horas y el tope es %. Revisa en Seller Central que cada uno sea de un pedido real. Si de verdad hay más pedidos, pídele al dueño que suba el tope en el panel del WhatsApp (pestaña Datos: «Tope de códigos de Amazon por día»).',
          v_hechos, v_tope;
      end if;
    end if;
    insert into cupones (codigo, usos_max, vence, nota, producto, amazon_pedido, creado, creado_por)
    values (amazon_codigo_nuevo(), 1, null, 'amazon ' || v_num || ' · ' || v_quien, v_prod, v_num, now(), v_quien)
    on conflict do nothing
    returning * into v_c;
    if found then
      v_nuevo := true;
      exit;
    end if;
  end loop;
  if v_c.codigo is null then
    raise exception 'No se pudo crear el código. Inténtalo otra vez';
  end if;

  if v_c.producto is distinct from v_prod then
    v_nombre := case v_c.producto when 'clasica' then 'Plantilla Clásica' when 'deportiva' then 'Plantilla Deportiva' else coalesce(v_c.producto, 'cualquier plantilla') end;
    raise exception 'El pedido de Amazon % ya tiene su código para %. Revisa en Amazon qué plantilla compró. Si de verdad compró la otra y el código no se ha usado, avísale al dueño para que la cambie, y no le mandes el mensaje al comprador todavía.',
      v_num, v_nombre;
  end if;
  if not v_c.usado and (not v_c.activo or v_c.vence <= now()) then
    raise exception 'El código del pedido de Amazon % está apagado o venció (por ejemplo, porque Amazon canceló el pedido). No le mandes nada al comprador. Si de verdad hay que dárselo otra vez, avísale al dueño para que lo encienda.',
      v_num;
  end if;

  return jsonb_build_object(
    'codigo', v_c.codigo, 'producto', v_c.producto, 'amazon_pedido', v_c.amazon_pedido,
    'nuevo', v_nuevo, 'usado', v_c.usado,
    'folio', case when v_c.usado then (select p.folio from pedidos p where p.id = v_c.pedido) end,
    'liga', case when not v_c.usado then 'https://ortostep.com.mx/?codigo=' || v_c.codigo end);
end; $$;

-- ---------- 6) Para el servidor: la lista de códigos de Amazon ----------
-- amazon_codigos(90) → los códigos de Amazon creados en los últimos p_dias días (de 1 a 3650; 90 si no se dice) y,
-- aunque sean más viejos, los que siguen sin usar. Del más nuevo al más viejo. Cada uno:
--   {codigo, producto, amazon_pedido, creado, quien, activo, usado, usado_en, folio, estado_pedido, liga}
--   quien: quién lo creó.  folio y estado_pedido: el pedido de la página que lo usó (null si no se ha usado).
--   liga: la del comprador, solo si todavía sirve (activo, sin usar y sin vencer).
create or replace function public.amazon_codigos(p_dias integer default 90)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_dias integer := coalesce(p_dias, 90);
begin
  if v_dias < 1 or v_dias > 3650 then
    raise exception 'Periodo no válido: de 1 a 3650 días';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'codigo', c.codigo, 'producto', c.producto, 'amazon_pedido', c.amazon_pedido,
             'creado', c.creado, 'quien', c.creado_por, 'activo', c.activo, 'usado', c.usado,
             'usado_en', case when c.usado then c.usado_en end,
             'folio', p.folio, 'estado_pedido', p.estado,
             'liga', case when c.activo and not c.usado and (c.vence is null or c.vence > now())
                          then 'https://ortostep.com.mx/?codigo=' || c.codigo end)
           order by c.creado desc nulls last, c.codigo)
      from cupones c
      left join pedidos p on p.id = c.pedido and c.usado
     where c.amazon_pedido is not null
       and (c.creado > now() - make_interval(days => v_dias) or (c.activo and not c.usado))), '[]'::jsonb);
end; $$;

-- ---------- 7) Avisos automáticos: nunca para pedidos de Amazon ----------
-- Tres cosas lo cuidan:
--   a) pedido_avisos_al_dia (la de la v11 con el bloque [v12]): no crea avisos para un pedido de Amazon.
--   b) El disparador avisos_sin_amazon, en la tabla avisos: un aviso de un pedido de Amazon nunca queda por mandar
--      (pendiente o enviando) ni como fallido, aunque se vuelva a ejecutar la v11 (que repone la función de a) sin
--      el bloque [v12] y no toca los disparadores de avisos).
--   c) amazon_avisos_descartar: el servicio del WhatsApp la llama con los avisos que le dio tomar_avisos, antes de
--      mandarlos, y no manda los de pedidos de Amazon.
-- La misma función de la v11; lo único nuevo es el bloque marcado [v12] del principio.
create or replace function public.pedido_avisos_al_dia()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_tel    text;
  v_vars   jsonb;
  v_desde  timestamptz;
  v_estado text;
  v_error  text;
begin
  -- [v12] Los pedidos de Amazon no llevan avisos por WhatsApp: Amazon le avisa al comprador (y sus reglas no dejan
  -- escribirle por fuera). Si quedó alguno sin salir (por ejemplo, el pedido se pasó a mano a Amazon), se cancela.
  if new.canal = 'amazon' then
    update avisos set estado = 'cancelado', error = 'Pedido de Amazon: Amazon le avisa al comprador'
     where pedido = new.id and estado in ('pendiente', 'enviando', 'fallido');
    return null;
  end if;
  -- [/v12]
  update avisos set estado = 'cancelado',
         error = case when new.de_prueba then 'El pedido se marcó como de prueba'
                      when tipo = 'pedido_enviado' and new.estado = 'enviado' then 'Se corrigió la guía antes de mandar el aviso'
                      else 'El pedido pasó a «' || new.estado || '» antes de mandar el aviso' end
   where pedido = new.id and estado = 'pendiente'
     and (new.de_prueba
          or (tipo = 'pedido_enviado' and (new.estado <> 'enviado' or clave is distinct from new.guia))
          or (tipo = 'pedido_entregado' and new.estado <> 'entregado'));
  if new.de_prueba then
    return null;
  end if;

  v_tel := aviso_telefono(new.whatsapp);

  -- Le corrigieron el WhatsApp.
  if new.whatsapp is distinct from old.whatsapp then
    update avisos set telefono = v_tel where pedido = new.id and estado = 'pendiente';
    if v_tel is not null then
      update avisos set estado = 'pendiente', telefono = v_tel, error = null, intentos = 0, tomado_en = null, twilio_sid = null,
             enviado_en = null, creado = now(), enviar_desde = aviso_horario(now() + interval '5 minutes')
       where pedido = new.id and estado = 'fallido' and telefono is distinct from v_tel
         and creado > now() - interval '3 days'
         and ((tipo = 'pedido_enviado' and new.estado = 'enviado' and clave = new.guia)
              or (tipo = 'pedido_entregado' and new.estado = 'entregado'));
    end if;
  end if;

  if new.estado = 'enviado' and nullif(btrim(coalesce(new.guia, '')), '') is not null and new.rastreo_token is not null
     and (old.estado is distinct from 'enviado' or old.guia is distinct from new.guia
          or old.paqueteria is distinct from new.paqueteria or old.rastreo_token is distinct from new.rastreo_token) then
    v_vars := jsonb_build_object('1', aviso_primer_nombre(coalesce(new.nombre, new.datos->>'nombre')),
                                 '2', aviso_limpio(aviso_folios(new.id), 120),
                                 '3', coalesce(aviso_limpio(new.paqueteria, 40), 'la paquetería'),
                                 '4', aviso_limpio(new.guia, 60),
                                 '5', new.rastreo_token);
    v_desde := aviso_horario(now() + interval '5 minutes');
    v_estado := 'pendiente';
    v_error := null;
    if v_tel is null then
      v_estado := 'fallido';
      v_error := 'El pedido no tiene un número de WhatsApp válido';
    elsif (select count(*) from avisos x where x.pedido = new.id and x.tipo = 'pedido_enviado'
              and x.estado in ('enviado', 'enviando') and x.clave is distinct from new.guia) >= 2 then
      v_estado := 'cancelado';
      v_error := 'Ya le llegaron 2 avisos «va en camino» con otras guías: avísale de esta corrección por el chat';
    end if;
    insert into avisos as a (pedido, tipo, clave, telefono, variables, enviar_desde, estado, error)
    values (new.id, 'pedido_enviado', new.guia, v_tel, v_vars, v_desde, v_estado, v_error)
    on conflict (pedido, tipo, clave) do update
       set variables = excluded.variables, telefono = excluded.telefono,
           estado = case when a.estado = 'pendiente' then 'pendiente' else excluded.estado end,
           error = case when a.estado = 'pendiente' then a.error else excluded.error end,
           enviar_desde = case when a.estado = 'pendiente' then a.enviar_desde else excluded.enviar_desde end,
           creado = case when a.estado = 'pendiente' then a.creado else now() end,
           intentos = case when a.estado = 'pendiente' then a.intentos else 0 end,
           tomado_en = case when a.estado = 'pendiente' then a.tomado_en end,
           twilio_sid = case when a.estado = 'pendiente' then a.twilio_sid end,
           enviado_en = case when a.estado = 'pendiente' then a.enviado_en end
     where a.estado in ('pendiente', 'cancelado', 'caducado');
  end if;

  if new.estado = 'entregado' and old.estado is distinct from 'entregado' then
    v_vars := jsonb_build_object('1', aviso_primer_nombre(coalesce(new.nombre, new.datos->>'nombre')),
                                 '2', aviso_limpio(aviso_folios(new.id), 120));
    v_desde := aviso_horario(now() + interval '30 minutes');
    insert into avisos as a (pedido, tipo, clave, telefono, variables, enviar_desde, estado, error)
    values (new.id, 'pedido_entregado', '1', v_tel, v_vars, v_desde,
            case when v_tel is null then 'fallido' else 'pendiente' end,
            case when v_tel is null then 'El pedido no tiene un número de WhatsApp válido' end)
    on conflict (pedido, tipo, clave) do update
       set variables = excluded.variables, telefono = excluded.telefono, estado = excluded.estado, error = excluded.error,
           enviar_desde = excluded.enviar_desde, creado = now(), intentos = 0, tomado_en = null, twilio_sid = null, enviado_en = null
     where a.estado in ('cancelado', 'caducado');
  end if;
  return null;
end; $$;
-- El mismo disparador de la v11; además se revisa cuando cambia el canal (un pedido que se pasa a mano a Amazon).
drop trigger if exists pedidos_avisos_envio on public.pedidos;
create trigger pedidos_avisos_envio after update on public.pedidos
  for each row when (new.pedido_principal is null and (
       old.estado is distinct from new.estado or old.guia is distinct from new.guia
    or old.paqueteria is distinct from new.paqueteria or old.rastreo_token is distinct from new.rastreo_token
    or old.de_prueba is distinct from new.de_prueba or old.whatsapp is distinct from new.whatsapp
    or old.canal is distinct from new.canal))
  execute function public.pedido_avisos_al_dia();

-- b) En la tabla avisos: el aviso de un pedido de Amazon que se crea o cambia a pendiente, enviando o fallido queda
--    cancelado. La v11 no toca los disparadores de esta tabla, así que esto sigue aunque se vuelva a ejecutar.
--    (tomar_avisos lo marca «enviando» y lo entrega de todos modos: por eso el servicio usa amazon_avisos_descartar.)
create or replace function public.aviso_sin_amazon()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.estado in ('pendiente', 'enviando', 'fallido')
     and exists (select 1 from pedidos p where p.id = new.pedido and p.canal = 'amazon') then
    new.estado := 'cancelado';
    new.error := 'Pedido de Amazon: Amazon le avisa al comprador';
  end if;
  return new;
end; $$;
drop trigger if exists avisos_sin_amazon on public.avisos;
create trigger avisos_sin_amazon before insert or update on public.avisos
  for each row execute function public.aviso_sin_amazon();

-- c) Para el servicio del WhatsApp: de los avisos que le dio tomar_avisos (sus id), los que son de un pedido de Amazon.
--    Los cancela (si no habían salido) y los devuelve en un arreglo [id, …] para que el servicio no los mande.
create or replace function public.amazon_avisos_descartar(p_ids bigint[])
returns jsonb language plpgsql security definer set search_path = public as $$
declare v jsonb;
begin
  select coalesce(jsonb_agg(a.id order by a.id), '[]'::jsonb) into v
    from avisos a join pedidos p on p.id = a.pedido
   where a.id = any(coalesce(p_ids, '{}'::bigint[])) and p.canal = 'amazon';
  update avisos a set estado = 'cancelado', error = 'Pedido de Amazon: Amazon le avisa al comprador'
    from pedidos p
   where a.id = any(coalesce(p_ids, '{}'::bigint[])) and p.id = a.pedido and p.canal = 'amazon'
     and a.estado in ('pendiente', 'enviando', 'fallido');
  return v;
end; $$;

-- Si alguien volvió a ejecutar la v11 sin esta, pudo quedar un aviso sin salir para un pedido de Amazon: se cancela.
-- (Los que ya salieron, 'enviado', se quedan como están: es lo que pasó.)
update public.avisos a set estado = 'cancelado', error = 'Pedido de Amazon: Amazon le avisa al comprador'
  from public.pedidos p
 where p.id = a.pedido and p.canal = 'amazon' and a.estado in ('pendiente', 'enviando', 'fallido');

-- ---------- 8) Logística: la ficha dice si el pedido es de Amazon ----------
-- La misma función de la v11; lo único nuevo es el bloque marcado [v12]: canal ('pagina' o 'amazon') y
-- amazon_pedido (el número de pedido de Amazon, o null). logistica_pedidos, logistica_revisar, logistica_enviado y
-- logistica_entregado devuelven esta ficha, así que también lo traen.
create or replace function public.logistica_ficha(p_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_p pedidos%rowtype;
  v_h pedidos%rowtype;
  v_hay2 boolean := false;
  v_listo boolean;
  v_seccion text;
begin
  select * into v_p from pedidos where id = p_id;
  if not found then
    return null;
  end if;
  if v_p.producto2 is not null then
    select * into v_h from pedidos where pedido_principal = v_p.id;
    v_hay2 := found;
  end if;
  -- Diseño terminado: autorizado por la diseñadora (stl_listo) o ya en fabricación. En un 2x1, también el del -2.
  v_listo := v_p.estado in ('stl_listo', 'en_produccion')
             and (not v_hay2 or v_h.estado in ('stl_listo', 'en_produccion', 'enviado', 'entregado'));
  v_seccion := case
    when v_p.pedido_principal is not null or v_p.estado = 'cancelado' or not (v_p.pagado or v_p.gratis) then null
    when v_p.estado = 'entregado' then 'entregados'
    when v_p.estado = 'enviado' then 'en_camino'
    when v_listo and v_p.envio_revisado_en is null then 'por_revisar'
    when v_listo then 'listos_para_guia'
    else 'en_diseno' end;
  return jsonb_build_object(
      'id', v_p.id, 'folio', v_p.folio, 'seccion', v_seccion,
      'nombre', coalesce(v_p.nombre, v_p.datos->>'nombre'), 'whatsapp', v_p.whatsapp,
      'direccion', case when jsonb_typeof(v_p.datos->'entrega') = 'object' then v_p.datos->'entrega' end,
      'producto', v_p.producto,
      'producto_nombre', case v_p.producto when 'clasica' then 'Plantilla Clásica' when 'deportiva' then 'Plantilla Deportiva'
                                           when 'sandalia' then 'Sandalia' when 'bostoniana' then 'Bostoniana' else v_p.producto end,
      'producto2', v_p.producto2, 'promo', v_p.promo, 'pares', case when v_hay2 then 2 else 1 end,
      'segundo', case when v_hay2 then jsonb_build_object(
                   'folio', v_h.folio, 'producto', v_h.producto,
                   'producto_nombre', case v_h.producto when 'clasica' then 'Plantilla Clásica' when 'deportiva' then 'Plantilla Deportiva' else v_h.producto end,
                   'estado', v_h.estado,
                   'diseno_terminado', v_h.estado in ('stl_listo', 'en_produccion', 'enviado', 'entregado')) end,
      'talla', v_p.datos->'medidas'->>'talla_mx', 'color', v_p.datos->>'color',
      'pagado', v_p.pagado, 'gratis', v_p.gratis, 'total_mxn', v_p.total_mxn,
      'pago', case when v_p.gratis then 'cortesia' when v_p.pagado then 'pagado' else 'pendiente' end,
      'de_prueba', v_p.de_prueba, 'estado', v_p.estado,
      'diseno_terminado', v_p.estado in ('stl_listo', 'en_produccion', 'enviado', 'entregado'))
    -- [v12] De dónde viene el pedido: 'pagina' o 'amazon' (ya pagado en Amazon; se envía con Easy Ship y se confirma
    -- en Amazon), y su número de pedido de Amazon.
    || jsonb_build_object('canal', v_p.canal, 'amazon_pedido', v_p.amazon_pedido)
    -- [/v12]
    || jsonb_build_object(
      'creado', v_p.creado, 'pagado_en', v_p.pagado_en,
      'envio_revisado_en', v_p.envio_revisado_en, 'envio_revisado_por', v_p.envio_revisado_por, 'envio_nota', v_p.envio_nota,
      'paqueteria', v_p.paqueteria, 'guia', v_p.guia, 'rastreo_url', v_p.rastreo_url, 'rastreo_token', v_p.rastreo_token,
      'liga_rastreo', case when v_p.rastreo_token is not null then 'https://ortostep.com.mx/rastreo/' || v_p.rastreo_token end,
      'enviado_en', v_p.enviado_en, 'enviado_por', v_p.enviado_por,
      'entregado_en', v_p.entregado_en, 'entregado_por', v_p.entregado_por,
      -- El último aviso de cada tipo (en «va en camino», el de la guía de hoy) y cuántos «va en camino» ya salieron
      -- (con 2, una guía nueva ya no se le manda: pedido_avisos_al_dia).
      'avisos', jsonb_build_object(
        'va_en_camino_mandados', (select count(*) from avisos a where a.pedido = v_p.id and a.tipo = 'pedido_enviado'
                                     and a.estado in ('enviado', 'enviando')),
        'pedido_enviado', (select jsonb_build_object('id', a.id, 'estado', a.estado, 'guia', a.clave, 'enviar_desde', a.enviar_desde,
                                                     'enviado_en', a.enviado_en, 'intentos', a.intentos, 'error', a.error)
                             from avisos a where a.pedido = v_p.id and a.tipo = 'pedido_enviado'
                            order by (a.clave = v_p.guia) is true desc, a.creado desc, a.id desc limit 1),
        'pedido_entregado', (select jsonb_build_object('id', a.id, 'estado', a.estado, 'enviar_desde', a.enviar_desde,
                                                       'enviado_en', a.enviado_en, 'intentos', a.intentos, 'error', a.error)
                               from avisos a where a.pedido = v_p.id and a.tipo = 'pedido_entregado'
                              order by a.creado desc, a.id desc limit 1)));
end; $$;

-- ---------- 8b) Para el servicio del WhatsApp ----------
-- /salud: ¿está todo lo de esta versión? Si alguien volvió a ejecutar la v11 (o la v10, que pide la v11) después de
-- esta, la ficha de logística y los avisos quedan sin el bloque [v12]: {ok: false, …} y /salud pide ejecutar otra vez
-- esta. Esta función no la repone la v11, así que lo sigue diciendo.
create or replace function public.amazon_salud()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_avisos boolean := position('[v12]' in pg_get_functiondef('public.pedido_avisos_al_dia()'::regprocedure)) > 0;
  v_ficha  boolean := position('[v12]' in pg_get_functiondef('public.logistica_ficha(uuid)'::regprocedure)) > 0;
  v_disp   boolean;
begin
  select count(*) = 3 into v_disp from pg_trigger t
   where not t.tgisinternal and t.tgenabled <> 'D'
     and ((t.tgname = 'pedidos_cupon_al_dia' and t.tgrelid = 'public.pedidos'::regclass)
       or (t.tgname = 'avisos_sin_amazon' and t.tgrelid = 'public.avisos'::regclass)
       or (t.tgname = 'pedidos_avisos_envio' and t.tgrelid = 'public.pedidos'::regclass and pg_get_triggerdef(t.oid) ~* 'canal'));
  return jsonb_build_object('ok', v_avisos and v_ficha and v_disp, 'avisos', v_avisos, 'ficha', v_ficha, 'disparadores', v_disp);
end; $$;

-- «¿Cómo va mi pedido?»: lo mismo que pedidos_por_whatsapp_v3 (v11) y además canal ('pagina' o 'amazon') en cada
-- pedido, para que el asistente sepa que una compra de Amazon ya está pagada ahí. Usa la de la v11 tal cual, así que
-- volver a ejecutar la v11 no la descompone.
create or replace function public.pedidos_por_whatsapp_v4(p_telefono text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x.e || jsonb_build_object('canal', coalesce(p.canal, 'pagina')) order by x.n), '[]'::jsonb)
    from jsonb_array_elements(pedidos_por_whatsapp_v3(p_telefono)) with ordinality as x(e, n)
    left join pedidos p on p.folio = x.e->>'folio';
$$;

-- El Resumen del panel: lo mismo que wa_tablero (v11), pero los pedidos de Amazon (ya cobrados en Amazon) no cuentan
-- como cortesías: van en pedidos.amazon, y en los últimos pedidos su pago dice 'amazon'. Las ventas siguen siendo
-- solo las de la página. Usa la de la v11 tal cual.
create or replace function public.wa_tablero_amazon(p_dias integer)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v       jsonb := wa_tablero(p_dias);
  v_ini   timestamptz := ((v->>'desde')::date)::timestamp at time zone 'America/Mexico_City';
  v_amz   integer;
  v_gratis integer;
  v_folios text[];
begin
  select count(*), count(*) filter (where p.gratis), coalesce(array_agg(p.folio), '{}')
    into v_amz, v_gratis, v_folios
    from pedidos p
   where p.canal = 'amazon' and not p.de_prueba and p.pedido_principal is null and p.creado >= v_ini and p.creado <= now();
  v := jsonb_set(v, '{pedidos,cortesias}', to_jsonb(greatest(0, coalesce((v->'pedidos'->>'cortesias')::integer, 0) - v_gratis)));
  v := jsonb_set(v, '{pedidos,amazon}', to_jsonb(v_amz));
  return v || jsonb_build_object('ultimos_pedidos',
    (select coalesce(jsonb_agg(case when x.e->>'folio' = any(v_folios)
                                    then x.e || jsonb_build_object('pago', 'amazon') else x.e end order by x.n), '[]'::jsonb)
       from jsonb_array_elements(coalesce(v->'ultimos_pedidos', '[]'::jsonb)) with ordinality as x(e, n)));
end; $$;

-- ---------- 9) Permisos ----------
-- Supabase da permiso a anon y authenticated sobre cada función nueva: aquí se quitan.
-- La página (anon) solo puede preguntar validar_cupon_v2 (y lo de antes: validar_cupon y crear_pedido).
-- La tabla cupones es solo del servidor: ahora guarda números de pedido de Amazon.
revoke all on public.cupones from public, anon, authenticated;
grant select, insert, update, delete on public.cupones to service_role;
do $$
declare f text;
begin
  -- Ayudantes y disparadores: nadie los llama de fuera.
  foreach f in array array['amazon_numero(text)', 'amazon_producto(text)', 'amazon_codigo_nuevo()', 'pedido_cupon_al_dia()',
    'pedido_avisos_al_dia()', 'logistica_ficha(uuid)', 'aviso_sin_amazon()'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
  end loop;
  -- Lo que usa el servidor (clave secreta).
  foreach f in array array['amazon_crear_codigo(text, text, text)', 'amazon_codigos(integer)', 'amazon_avisos_descartar(bigint[])',
    'amazon_salud()', 'pedidos_por_whatsapp_v4(text)', 'wa_tablero_amazon(integer)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
end $$;
revoke all on function public.validar_cupon_v2(text) from public;
grant execute on function public.validar_cupon_v2(text) to anon, authenticated, service_role;

-- Avisa a la API de Supabase que hay columnas y funciones nuevas.
notify pgrst, 'reload schema';

-- Cómo quedó (sin mostrar ningún código):
select (select count(*) from public.cupones where amazon_pedido is not null) as codigos_amazon,
       (select count(*) from public.cupones where amazon_pedido is not null and activo and not usado) as codigos_amazon_sin_usar,
       (select count(*) from public.pedidos where canal = 'amazon') as pedidos_amazon;
