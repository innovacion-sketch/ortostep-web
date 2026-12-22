-- ==========================================================
-- ORTOSTEP — v4: WhatsApp y datos editables
-- Ejecuta este archivo completo en: Supabase → SQL Editor → New query (+) → Run
-- Es seguro ejecutarlo más de una vez: NO pisa lo que ya hayas editado. Después ejecuta otra vez la v7 (repone crear_pedido),
-- la v9, la v10 (2x1 de apertura: esta repone ajustes_publicos y precio_de sin el 2x1), la v11 (logística y avisos) y la v12 (pedidos de Amazon).
-- Requiere haber ejecutado antes schema.sql y schema_v3_integracion.sql.
--
-- Qué crea:
--   ajustes            → tiempos, precios y otros datos del negocio que TÚ editas.
--                        Los usan la página, el registro de pedidos y el WhatsApp.
--   bot_respuestas     → las preguntas frecuentes del WhatsApp, que TÚ editas.
--   wa_conversaciones,
--   wa_mensajes        → historial del WhatsApp y quién atiende cada chat.
-- ==========================================================

-- ---------- 1) Datos del negocio ----------
create table if not exists public.ajustes (
  clave        text primary key,
  valor        text not null default '',
  descripcion  text not null default '',
  publico      boolean not null default false,   -- true: la página web también lo usa
  orden        integer not null default 100,
  actualizado  timestamptz not null default now(),
  -- Un precio mal escrito rompería los pedidos: solo números, sin "$" ni comas.
  constraint ajustes_precio_valido check (clave not like 'precio\_%' or valor ~ '^[1-9][0-9]{1,5}$'),
  constraint ajustes_horas_validas check (clave <> 'horas_reactivar_bot' or valor ~ '^[0-9]{1,3}$')
);
alter table public.ajustes enable row level security;

insert into public.ajustes (clave, valor, descripcion, publico, orden) values
  ('tiempo_diseno',       '5 a 7 días hábiles', 'Cuánto tarda el diseño y la fabricación, desde que el pago está confirmado.', true, 10),
  ('tiempo_envio',        '2 a 5 días hábiles', 'Cuánto tarda el envío, después de fabricar.', true, 11),
  ('precio_clasica',      '1798', 'Precio de la Plantilla Clásica, el par. Solo números.', true, 20),
  ('precio_deportiva',    '1998', 'Precio de la Plantilla Deportiva, el par. Solo números.', true, 21),
  ('precio_sandalia',     '2798', 'Precio de la Sandalia, el par. Solo números.', true, 22),
  ('precio_bostoniana',   '2858', 'Precio de la Bostoniana, el par. Solo números.', true, 23),
  ('enlace_pagina',       'https://one-ortostep.dq9h1w.easypanel.host/', 'Liga de la página que el WhatsApp comparte para hacer el pedido.', false, 30),
  ('correo',              'hola@ortostep.com.mx', 'Correo de contacto.', false, 31),
  ('metodos_pago',        '', 'Formas de pago que aceptas (por ejemplo: transferencia o tarjeta con liga de pago). Vacío: el WhatsApp pasa la pregunta a una persona. No escribas aquí números de cuenta.', false, 40),
  ('facturacion',         '', 'Si das factura y si los precios incluyen IVA. Vacío: el WhatsApp pasa la pregunta a una persona.', false, 41),
  ('devoluciones',        '', 'Si devuelves dinero, en qué casos y en qué plazo. Vacío: el WhatsApp pasa la pregunta a una persona.', false, 42),
  ('horario_asesores',    '', 'Horario en que una persona contesta el WhatsApp (por ejemplo: lunes a viernes de 9:00 a 18:00). Vacío: no promete horario.', false, 50),
  ('horas_reactivar_bot', '12', 'Si nadie del equipo contesta en estas horas y el cliente vuelve a escribir, el asistente retoma el chat (sigue marcado como pendiente). 0: nunca retoma solo.', false, 51)
on conflict (clave) do nothing;

-- ---------- 2) Preguntas frecuentes del WhatsApp ----------
-- En la respuesta puedes usar {clave} para insertar un dato de "ajustes": {tiempo_envio}, {precio_clasica}…
-- Así cambias el dato una sola vez.
create table if not exists public.bot_respuestas (
  clave        text primary key default ('r_' || substr(md5(random()::text || clock_timestamp()::text), 1, 10)),
  tema         text not null default 'General',
  pregunta     text not null check (length(trim(pregunta)) > 0),
  respuesta    text not null check (length(trim(respuesta)) > 0 and length(respuesta) <= 3000),
  activa       boolean not null default true,
  orden        integer not null default 100,
  actualizado  timestamptz not null default now()
);
alter table public.bot_respuestas enable row level security;

insert into public.bot_respuestas (clave, tema, pregunta, respuesta, orden) values
  ('que_es', 'Cómo funciona', '¿Qué es ORTOSTEP y cómo funciona?',
   'Hacemos plantillas y calzado con plantilla personalizada, impresos en 3D, sin salir de casa. 1) Te escaneas los pies con tu celular y una hoja blanca; la página te guía. 2) Un ortesista revisa tu expediente completo y diseña tu corrección. 3) Las imprimimos y te las enviamos gratis a tu domicilio en México.', 10),
  ('como_pedir', 'Cómo funciona', '¿Cómo hago mi pedido?',
   'Desde tu celular, en {enlace_pagina}: eliges tu producto, sigues los pasos del escaneo, contestas el cuestionario y envías tu expediente. Al terminar recibes un folio. El pedido se hace en la página, no por WhatsApp.', 11),
  ('que_necesito', 'Cómo funciona', '¿Qué necesito para escanearme? ¿Necesito un celular especial?',
   'Cualquier celular con cámara y un navegador actualizado (Chrome o Safari), sin instalar nada. Una hoja blanca tamaño carta o A4 y, de preferencia, alguien que te ayude a grabar.', 12),
  ('que_capturas', 'Cómo funciona', '¿Qué fotos y videos piden?',
   'Una foto para medir cada pie sobre la hoja blanca, un video de cada pie, siete fotos guiadas de tus pies y tu calzado, videos de cómo caminas y, si puedes, una sentadilla sencilla. También marcas dónde te duele y contestas un cuestionario de salud.', 13),
  ('captura_mal', 'Cómo funciona', '¿Qué pasa si mi escaneo, una foto o un video sale mal?',
   'La página revisa cada captura en cuanto la subes y te dice qué corregir si conviene repetirla. Después el ortesista revisa todo tu expediente; si algo no sirve, te pedimos repetirlo sin costo.', 14),
  ('productos', 'Productos y precios', '¿Qué productos tienen y cuánto cuestan?',
   'Precios por par, en pesos mexicanos, con envío gratis a todo México: Plantilla Clásica ${precio_clasica} (calzado de diario y de trabajo); Plantilla Deportiva ${precio_deportiva} (correr y entrenar); Sandalia ${precio_sandalia} (dos correas con hebillas); Bostoniana ${precio_bostoniana} (cerrada, una correa con hebilla).', 20),
  ('cual_elegir', 'Productos y precios', '¿Cuál me conviene, la Clásica o la Deportiva?',
   'La Clásica es para tu día a día y tu calzado de diario o de trabajo. La Deportiva es para correr y entrenar, con la amortiguación que pide tu actividad, y va en tenis. Las dos se diseñan desde tu escaneo y las revisa un ortesista.', 21),
  ('calzado', 'Productos y precios', '¿Cómo son la Sandalia y la Bostoniana? ¿Qué colores hay?',
   'Las dos llevan tu plantilla personalizada impresa en 3D, microfibra beige donde pisas y suela negra. La Sandalia tiene dos correas ajustables con hebilla; la Bostoniana es cerrada, con una correa y hebilla. Hay 6 colores: café, negro, rojo, verde, azul y beige. El color se elige al comprar.', 22),
  ('materiales', 'Productos y precios', '¿De qué material son?',
   'Se imprimen en 3D en TPU flexible, con recubrimiento de microfibra que deja respirar tu pie.', 23),
  ('tiempos', 'Entrega', '¿Cuánto tarda en llegar?',
   'Cuando tu expediente está completo y tu pago confirmado, el diseño y la fabricación tardan {tiempo_diseno}. El envío a tu domicilio tarda {tiempo_envio} más. Son tiempos aproximados.', 30),
  ('envio', 'Entrega', '¿Cuánto cuesta el envío? ¿A dónde envían?',
   'El envío es gratis a todo México. Cuando sale tu pedido te compartimos la guía de rastreo por WhatsApp.', 31),
  ('pago', 'Pago', '¿Cómo pago?',
   'Primero envías tu expediente en la página y recibes tu folio. Avísanos por este WhatsApp y una persona del equipo te manda las opciones de pago. El diseño empieza cuando el pago está confirmado.', 40),
  ('codigo_promocion', 'Pago', '¿Cómo uso un código de promoción?',
   'Lo escribes en la página, en el último paso, antes de enviar tu expediente. Cada código es personal y de un solo uso.', 41),
  ('garantia', 'Garantía', '¿Tienen garantía? ¿Y si no me quedan bien?',
   'Sí. Tienes 30 días naturales desde que recibes tu pedido. Si te molestan o no ajustan, el ortesista revisa tu caso y las ajustamos o reimprimimos según las condiciones de la garantía. Para usarla, mándanos por aquí tu folio, fotos del producto y qué sientes. No cubre desgaste normal, mal uso, calor directo ni modificaciones de terceros.', 50),
  ('cancelar', 'Garantía', '¿Puedo cancelar mi pedido?',
   'Sí, sin costo, antes de que tu diseño entre a fabricación. Una persona del equipo hace la cancelación.', 51),
  ('seguimiento', 'Garantía', '¿Me dan seguimiento después?',
   'Sí. Te escribimos a los 7 y a los 30 días para saber cómo te sientes. Tu diseño queda guardado para ajustes y reimpresiones.', 52),
  ('diabetes', 'Salud', '¿Atienden pie diabético?',
   'Sí. Si marcas diabetes en tu cuestionario, el ortesista usa materiales más suaves, reparte mejor las presiones en las zonas de riesgo y te da un seguimiento más cercano. Importante: si tienes heridas abiertas, úlceras, cambios de color o pérdida importante de sensibilidad, primero consulta a tu médico; en esos casos una valoración presencial es indispensable.', 60),
  ('no_medico', 'Salud', '¿Sirven para mi padecimiento o mi dolor? ¿Sustituyen al médico?',
   'Son productos de confort y soporte, diseñados con tu expediente; no sustituyen la consulta, el diagnóstico ni el tratamiento médico. En la página marcas dónde te duele y cuentas tu historial para que el ortesista lo tome en cuenta. Con dolor intenso, heridas o pérdida de sensibilidad, primero consulta a tu médico.', 61),
  ('privacidad', 'Privacidad', '¿Qué hacen con mis fotos y mis datos de salud?',
   'Solo los usamos para diseñar, fabricar y dar seguimiento a tus plantillas. Se guardan en un sistema privado y no se comparten con fines comerciales. El aviso de privacidad está en {enlace_pagina}aviso-privacidad.html', 70)
on conflict (clave) do nothing;

-- Fecha de la última edición, para saber cuándo cambiaste cada dato.
create or replace function public.tocar_actualizado() returns trigger
language plpgsql set search_path = public as $$
begin new.actualizado := now(); return new; end; $$;
drop trigger if exists ajustes_actualizado on public.ajustes;
create trigger ajustes_actualizado before update on public.ajustes
  for each row execute function public.tocar_actualizado();
drop trigger if exists bot_respuestas_actualizado on public.bot_respuestas;
create trigger bot_respuestas_actualizado before update on public.bot_respuestas
  for each row execute function public.tocar_actualizado();

-- ---------- 3) Los datos públicos, para la página ----------
create or replace function public.ajustes_publicos()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(clave, valor), '{}'::jsonb) from ajustes where publico;
$$;

-- ---------- 4) El precio del pedido sale de "ajustes" ----------
-- (Mismas funciones que en schema.sql; aquí se actualizan las que ya tenías.)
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
    when 'clasica'    then 1798
    when 'deportiva'  then 1998
    when 'sandalia'   then 2798
    when 'bostoniana' then 2858
  end);
end;
$$;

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

-- ---------- 5) Conversaciones de WhatsApp ----------
create table if not exists public.wa_conversaciones (
  telefono          text primary key check (telefono ~ '^\+[0-9]{8,15}$'),
  nombre            text not null default '',       -- el que la persona puso en su WhatsApp
  modo              text not null default 'bot' check (modo in ('bot', 'humano')),
  pendiente         boolean not null default false,  -- alguien del equipo debe contestar
  motivo            text not null default '',
  humano_desde      timestamptz,                     -- última vez que el equipo tomó o contestó el chat
  historial_desde   timestamptz,                     -- el asistente no mira lo anterior a esta fecha
  ultimo_entrante   timestamptz,                     -- abre la ventana de 24 h de WhatsApp
  ultimo_mensaje    timestamptz not null default now(),
  creado            timestamptz not null default now()
);
alter table public.wa_conversaciones enable row level security;
create index if not exists wa_conversaciones_orden on public.wa_conversaciones (pendiente desc, ultimo_mensaje desc);

create table if not exists public.wa_mensajes (
  id            bigint generated always as identity primary key,
  telefono      text not null references public.wa_conversaciones(telefono) on delete cascade,
  autor         text not null check (autor in ('cliente', 'bot', 'asesor', 'sistema')),
  tipo          text not null default 'texto',
  texto         text not null default '',
  media_url     text,
  media_tipo    text,
  twilio_sid    text,
  atendido      boolean not null default true,       -- solo importa en los del cliente: ya se procesó
  envio         text,                                -- estado que reporta Twilio: sent, delivered, read, failed…
  envio_error   text,
  creado        timestamptz not null default now()
);
alter table public.wa_mensajes enable row level security;
-- Twilio reintenta: el mismo mensaje no puede entrar dos veces.
create unique index if not exists wa_mensajes_sid on public.wa_mensajes (twilio_sid) where twilio_sid is not null;
create index if not exists wa_mensajes_chat on public.wa_mensajes (telefono, id desc);
create index if not exists wa_mensajes_sin_atender on public.wa_mensajes (creado) where not atendido;

-- Guarda un mensaje que entra y dice qué hacer con él. Todo en una sola operación.
--   nuevo  → false si Twilio ya lo había mandado (no hay que contestar otra vez)
--   modo   → 'bot' o 'humano': quién atiende el chat en este momento
create or replace function public.wa_registrar_entrante(
  p_telefono text, p_nombre text, p_sid text, p_tipo text, p_texto text,
  p_media_url text default null, p_media_tipo text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id     bigint;
  v_c      wa_conversaciones%rowtype;
  v_horas  integer;
begin
  insert into wa_conversaciones (telefono, nombre) values (p_telefono, left(coalesce(p_nombre, ''), 80))
  on conflict (telefono) do nothing;
  select * into v_c from wa_conversaciones where telefono = p_telefono for update;

  insert into wa_mensajes (telefono, autor, tipo, texto, media_url, media_tipo, twilio_sid, atendido)
  values (p_telefono, 'cliente', coalesce(nullif(p_tipo, ''), 'texto'), left(coalesce(p_texto, ''), 4000),
          p_media_url, p_media_tipo, nullif(p_sid, ''), false)
  on conflict (twilio_sid) where twilio_sid is not null do nothing
  returning id into v_id;
  if v_id is null then
    return jsonb_build_object('nuevo', false, 'modo', v_c.modo);
  end if;

  -- Si nadie del equipo ha contestado en X horas, el asistente retoma; el chat sigue marcado como pendiente.
  if v_c.modo = 'humano' then
    select valor::integer into v_horas from ajustes where clave = 'horas_reactivar_bot';
    if coalesce(v_horas, 12) > 0 and v_c.humano_desde < now() - make_interval(hours => coalesce(v_horas, 12)) then
      v_c.modo := 'bot';
    else
      v_c.pendiente := true;
      update wa_mensajes set atendido = true where id = v_id;   -- lo contesta una persona
    end if;
  end if;

  update wa_conversaciones set
    nombre = case when coalesce(p_nombre, '') <> '' then left(p_nombre, 80) else nombre end,
    modo = v_c.modo, pendiente = v_c.pendiente, ultimo_entrante = now(), ultimo_mensaje = now()
  where telefono = p_telefono;
  return jsonb_build_object('nuevo', true, 'id', v_id, 'modo', v_c.modo);
end;
$$;

-- Pasa el chat a una persona: el asistente se calla y el chat queda en rojo en el panel.
create or replace function public.wa_pasar_a_persona(p_telefono text, p_motivo text)
returns void language sql security definer set search_path = public as $$
  update wa_conversaciones
     set modo = 'humano', pendiente = true, motivo = left(coalesce(p_motivo, ''), 500), humano_desde = now()
   where telefono = p_telefono;
$$;

-- Chats con mensajes sin contestar (por ejemplo, si el servicio se reinició a media respuesta).
create or replace function public.wa_sin_atender(p_segundos integer default 60, p_minutos integer default 60)
returns table (telefono text)
language sql stable security definer set search_path = public as $$
  select distinct m.telefono
    from wa_mensajes m join wa_conversaciones c on c.telefono = m.telefono
   where not m.atendido and m.autor = 'cliente' and c.modo = 'bot'
     and m.creado < now() - make_interval(secs => p_segundos)
     and m.creado > now() - make_interval(mins => p_minutos);
$$;

-- Lista del panel: cada chat con su último mensaje.
drop view if exists public.wa_bandeja;
create view public.wa_bandeja with (security_invoker = on) as
select c.telefono, c.nombre, c.modo, c.pendiente, c.motivo, c.ultimo_mensaje, c.ultimo_entrante, c.creado,
       coalesce(c.ultimo_entrante > now() - interval '24 hours', false) as ventana_abierta,
       left(m.texto, 120) as ultimo_texto, m.autor as ultimo_autor
from wa_conversaciones c
left join lateral (select texto, autor from wa_mensajes x where x.telefono = c.telefono order by x.id desc limit 1) m on true;

-- ---------- 6) "¿Cómo va mi pedido?" ----------
-- Busca SOLO con el número desde el que escriben: nadie puede ver el pedido de otra persona.
-- No devuelve nombre, dirección ni datos de salud.
create or replace function public.pedidos_por_whatsapp(p_telefono text)
returns table (folio text, producto text, fecha date, total_mxn integer, pagado boolean, etapa text)
language sql stable security definer set search_path = public as $$
  with t as (
    select regexp_replace(coalesce(p_telefono, ''), '[^0-9]', '', 'g') as d
  ), n as (
    -- México: +52 o +521 y 10 dígitos. La página guarda solo los 10 dígitos.
    select case when d ~ '^521?[0-9]{10}$' then right(d, 10) end as diez from t
  )
  select p.folio, p.producto, (p.creado at time zone 'America/Mexico_City')::date, p.total_mxn, (p.pagado or p.gratis),
         case
           when p.estado = 'cancelado'  then 'cancelado'
           when p.estado = 'entregado'  then 'entregado'
           when p.estado = 'enviado'    then 'enviado'
           when p.estado = 'en_produccion' then 'en_fabricacion'
           when d.estado = 'stl_validado' then 'diseno_terminado'
           when d.estado = 'en_cola_diseno' then 'en_diseno'
           when d.estado in ('requiere_revision', 'rechazado') then 'revision'
           when not (p.pagado or p.gratis) then 'esperando_pago'
           else 'por_entrar_a_diseno'
         end
    from n
    join pedidos p on right(regexp_replace(coalesce(p.whatsapp, ''), '[^0-9]', '', 'g'), 10) = n.diez
    left join lateral (select x.estado from disenos x where x.pedido = p.id order by x.version desc limit 1) d on true
   where n.diez is not null
   order by p.creado desc
   limit 5;
$$;

-- ---------- 7) Permisos ----------
-- La página (anon) solo puede pedir los datos públicos. Todo lo demás es del servidor (clave secreta).
revoke all on public.ajustes, public.bot_respuestas, public.wa_conversaciones, public.wa_mensajes, public.wa_bandeja
  from public, anon, authenticated;
grant usage on schema public to service_role;
grant select, insert, update, delete on public.ajustes, public.bot_respuestas, public.wa_conversaciones, public.wa_mensajes to service_role;
grant select on public.wa_bandeja to service_role;
grant usage, select on all sequences in schema public to service_role;

revoke all on function public.precio_de(text) from public, anon, authenticated;
revoke all on function public.ajustes_publicos() from public;
revoke all on function public.tocar_actualizado() from public, anon, authenticated;
revoke all on function public.crear_pedido(uuid, text, jsonb, jsonb, text) from public;
revoke all on function public.wa_registrar_entrante(text, text, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.wa_pasar_a_persona(text, text) from public, anon, authenticated;
revoke all on function public.wa_sin_atender(integer, integer) from public, anon, authenticated;
revoke all on function public.pedidos_por_whatsapp(text) from public, anon, authenticated;
grant execute on function public.ajustes_publicos() to anon, authenticated, service_role;
grant execute on function public.crear_pedido(uuid, text, jsonb, jsonb, text) to anon, authenticated;
grant execute on function public.precio_de(text) to service_role;
grant execute on function public.wa_registrar_entrante(text, text, text, text, text, text, text) to service_role;
grant execute on function public.wa_pasar_a_persona(text, text) to service_role;
grant execute on function public.wa_sin_atender(integer, integer) to service_role;
grant execute on function public.pedidos_por_whatsapp(text) to service_role;

-- Avisa a la API de Supabase que hay tablas y funciones nuevas.
notify pgrst, 'reload schema';

-- Para ver y cambiar tus datos:
--   Table Editor → ajustes          (tiempos, precios, formas de pago…)
--   Table Editor → bot_respuestas   (preguntas frecuentes)
-- o desde el panel del WhatsApp, pestañas "Datos" y "Respuestas".
