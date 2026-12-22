-- ============================================================
-- ORTOSTEP — v7: códigos de cortesía (palabras clave con límite de usos)
-- Ejecuta este archivo completo en Supabase → SQL Editor, después de schema.sql, v3, v4, v5 y v6.
-- Si vuelves a ejecutar schema.sql, la v3 o la v4, ejecuta otra vez esta: reponen funciones viejas.
-- Si vuelves a ejecutar esta, después ejecuta otra vez la v10 (2x1 de apertura): esta repone crear_pedido sin el 2x1,
-- la v11 (logística y avisos) y al final la v12 (pedidos de Amazon).
-- Se puede ejecutar varias veces sin dañar nada. Los códigos que ya tenías siguen igual: un solo uso, sin vencimiento.
--
-- El cliente escribe el código en el último paso de la página: su pedido queda en $0, no se le pide pagar y pasa a diseño.
--
-- Crear (los códigos NO se guardan en este archivo: el repositorio es público). Cambia TUPALABRA por la tuya:
--   select crear_cortesia('TUPALABRA', 100, null, 'general');       → la misma palabra para todos: 100 pedidos, sin vencimiento
--   select crear_cortesia('TUPALABRA', 10, 30, 'para quién es');    → 10 pedidos durante 30 días
--   select crear_cortesia(null, 1, null, 'para quién es');          → inventa un código de un solo uso, difícil de adivinar
-- OJO: una palabra sola la puede usar cualquiera que la oiga o la adivine, y cada uso regala un pedido. Lo que la frena es
-- usos_max. Revisa de vez en cuando quién la usó y, si se corrió la voz, apágala y crea otra.
-- Apagar uno:
--   select apagar_cortesia('EL CÓDIGO');
-- Darle más usos: en Table Editor → cupones, sube usos_max.
-- Ver quién los usó:
--   select folio, creado, nombre, producto, cupon from pedidos where gratis order by creado desc;
-- ============================================================

alter table public.cupones add column if not exists usos_max integer not null default 1 check (usos_max between 1 and 1000);
alter table public.cupones add column if not exists usos     integer not null default 0 check (usos >= 0);
alter table public.cupones add column if not exists vence    timestamptz;

-- Como lo escriba el cliente: minúsculas, espacios, acentos, puntos del teclado o asteriscos de WhatsApp no importan.
create or replace function public.codigo_limpio(p text)
returns text language sql immutable set search_path = public as $$
  select nullif(regexp_replace(translate(upper(coalesce(p, '')), 'áéíóúüñÁÉÍÓÚÜ', 'AEIOUUÑAEIOUU'), '[^A-Z0-9Ñ-]', '', 'g'), '');
$$;

-- «usado» quiere decir agotado y se calcula solo, también si editas la tabla a mano en Table Editor.
create or replace function public.cupon_al_dia()
returns trigger language plpgsql set search_path = public as $$
begin
  new.codigo := codigo_limpio(new.codigo);
  if tg_op = 'INSERT' then
    if new.usado then new.usos := greatest(new.usos, new.usos_max); end if;
  elsif new.usos = old.usos and new.usado is distinct from old.usado then
    new.usos := case when not new.usado then 0                                                  -- lo reactivaste
                     when new.pedido is distinct from old.pedido then old.usos + 1              -- lo gastó el crear_pedido de la v4
                     else greatest(old.usos, new.usos_max) end;                                 -- lo marcaste como agotado
  end if;
  new.usado := new.usos >= new.usos_max;
  return new;
end; $$;
drop trigger if exists cupon_al_dia on public.cupones;
-- Los que se gastaron antes de esta versión. Va sin el disparador, que los contaría como agotados a mano.
update public.cupones set usos = usos_max where usado and usos = 0;
create trigger cupon_al_dia before insert or update on public.cupones for each row execute function public.cupon_al_dia();
-- Los que se guardaron con minúsculas o acentos, para que coincidan con lo que escribe el cliente.
update public.cupones c set codigo = codigo_limpio(c.codigo)
 where c.codigo <> codigo_limpio(c.codigo) and not exists (select 1 from public.cupones x where x.codigo = codigo_limpio(c.codigo));

-- ¿Sirve todavía? No lo gasta.
create or replace function public.validar_cupon(p_codigo text)
returns boolean language sql security definer set search_path = public as $$
  select exists (select 1 from cupones where codigo = codigo_limpio(p_codigo)
                  and activo and not usado and (vence is null or vence > now()));
$$;

-- Gasta un uso y devuelve el código, o null si ya no sirve. Dos pedidos a la vez con el último uso: solo uno lo obtiene.
create or replace function public.usar_cupon(p_codigo text, p_pedido uuid)
returns text language plpgsql security definer set search_path = public as $$
declare v_codigo text;
begin
  update cupones set usos = usos + 1, usado_en = now(), pedido = p_pedido
   where codigo = codigo_limpio(p_codigo) and activo and not usado and (vence is null or vence > now())
  returning codigo into v_codigo;
  return v_codigo;
end; $$;

create or replace function public.crear_cortesia(p_palabra text default null, p_usos integer default 1, p_dias integer default null, p_nota text default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_codigo text := codigo_limpio(p_palabra);
  v_letras text := regexp_replace(coalesce(v_codigo, ''), '[0-9-]', '', 'g');
  v_hasta date := (now() at time zone 'America/Mexico_City')::date + p_dias;      -- vence al terminar ese día en México
begin
  if p_usos is null or p_usos not between 1 and 1000 then raise exception 'Los usos van de 1 a 1000'; end if;
  if p_dias not between 1 and 3650 then raise exception 'Los días van de 1 a 3650'; end if;
  if v_codigo is null then
    v_codigo := 'ORTO' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
  else
    if length(v_letras) < 4 or length(v_codigo) > 40 then raise exception 'Usa una palabra de 4 a 40 letras; puede llevar números'; end if;
    -- Las que cualquiera probaría primero en la página.
    if v_letras ~ '^(MI|UN|TU)?(CORTESIAS?|GRATIS|REGALOS?|ORTOSTEP|PROMO|PROMOCION(ES)?|CODIGOS?|CUPON(ES)?|DESCUENTOS?|PLANTILLAS?|BIENVENID[OA]S?|NAVIDAD|PALABRA|CLAVE|PRUEBA)+$' then
      raise exception 'Esa palabra es fácil de adivinar. Usa otra';
    end if;
  end if;
  insert into cupones (codigo, usos_max, vence, nota) values (v_codigo, p_usos, (v_hasta + 1)::timestamp at time zone 'America/Mexico_City', p_nota)
  on conflict (codigo) do nothing;
  if not found then raise exception 'Ese código ya existe. Usa otra palabra'; end if;
  return v_codigo || ': sirve para ' || p_usos || case when p_usos = 1 then ' pedido' else ' pedidos' end
    || coalesce(', hasta el ' || to_char(v_hasta, 'DD/MM/YYYY'), ', sin fecha de vencimiento');
end; $$;

create or replace function public.apagar_cortesia(p_codigo text)
returns text language plpgsql security definer set search_path = public as $$
declare v_codigo text;
begin
  update cupones set activo = false where codigo = codigo_limpio(p_codigo) returning codigo into v_codigo;
  if not found then raise exception 'No existe el código %', p_codigo; end if;
  return v_codigo || ': apagado';
end; $$;

-- Igual que en la v4; solo cambia cómo se gasta el código y que también se puede aplicar al reintentar.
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
  v_codigo text;
  v_prev   record;
begin
  -- Reintento del mismo pedido: devuelve lo ya registrado.
  select folio, gratis, total_mxn, pagado, estado into v_prev from pedidos where id = p_id for update;
  if found then
    -- El primer envío llegó sin código y el cliente lo agregó al reintentar. Con un cobro en camino no se toca.
    if p_cupon is not null and not v_prev.gratis and not v_prev.pagado and v_prev.estado <> 'cancelado' and not exists
       (select 1 from pagos where pedido = p_id and estado not in ('vencido', 'cancelado', 'fallido', 'devuelto')) then
      v_codigo := usar_cupon(p_cupon, p_id);
      if v_codigo is not null then
        update pedidos set gratis = true, cupon = v_codigo, total_mxn = 0 where id = p_id;
        return jsonb_build_object('folio', v_prev.folio, 'gratis', true, 'total', 0);
      end if;
    end if;
    return jsonb_build_object('folio', v_prev.folio, 'gratis', v_prev.gratis, 'total', v_prev.total_mxn);
  end if;

  v_precio := precio_de(p_producto);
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

  v_codigo := usar_cupon(p_cupon, p_id);
  if v_codigo is not null then
    v_gratis := true;
    update pedidos set gratis = true, cupon = v_codigo, total_mxn = 0 where id = p_id;
  end if;

  return jsonb_build_object('folio', v_folio, 'gratis', v_gratis, 'total', case when v_gratis then 0 else v_precio end);
end;
$$;

-- La página (anon) solo puede preguntar si un código sirve y crear su pedido.
revoke all on function public.codigo_limpio(text), public.cupon_al_dia(), public.usar_cupon(text, uuid),
  public.crear_cortesia(text, integer, integer, text), public.apagar_cortesia(text) from public, anon, authenticated;
grant execute on function public.codigo_limpio(text), public.usar_cupon(text, uuid), public.crear_cortesia(text, integer, integer, text),
  public.apagar_cortesia(text) to service_role;
revoke all on function public.validar_cupon(text), public.crear_pedido(uuid, text, jsonb, jsonb, text) from public;
grant execute on function public.validar_cupon(text), public.crear_pedido(uuid, text, jsonb, jsonb, text) to anon, authenticated, service_role;

-- Lo que contesta el WhatsApp, si no lo has cambiado.
update public.bot_respuestas set respuesta = replace(respuesta, 'Cada código es personal y de un solo uso.',
  'Cada código tiene un número limitado de usos y puede tener fecha de vencimiento.') where clave = 'codigo_promocion';

-- Resumen al ejecutar, sin mostrar los códigos.
select count(*) filter (where activo and not usado and (vence is null or vence > now())) as codigos_que_sirven,
       count(*) filter (where usado) as agotados, count(*) filter (where not activo) as apagados from public.cupones;
