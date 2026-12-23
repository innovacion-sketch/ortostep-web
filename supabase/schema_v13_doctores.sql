-- ============================================================
-- ORTOSTEP — v13: página para doctores (ortostep.com.mx/doctores/)
-- Ejecuta este archivo completo en Supabase → SQL Editor → New query (+) → Run,
-- después de schema.sql, v3, v4, v5, v6, v7, v8, v9, v10, v11 y v12. Si falta la v12, no hace nada y lo dice.
-- Se puede ejecutar varias veces sin dañar nada: no borra doctores ni pedidos, ni cambia los precios que ya pusiste.
--
-- Cómo funciona (decidido por el dueño el 2026-12-23):
--   1) El doctor se registra en la página con su cédula. No ve precios ni puede pedir.
--   2) El dueño lo aprueba en el panel (pestaña Doctores) y le manda por WhatsApp su liga para crear su contraseña.
--   3) El doctor sube la receta de su cliente, elige a dónde se manda (su consultorio o la casa del cliente) y paga
--      en línea a precio de doctor. A su cliente le cobra lo que él quiera: ORTOSTEP nunca le dice al cliente el precio.
--   4) Una persona revisa la receta en el panel y la acepta, o la regresa con una nota para que la corrija.
--      Mientras no esté pagada Y aceptada, el pedido no entra a diseño (estado 'esperando_receta').
--   5) El diseño automático NO aplica la receta (solo usa talla, horma y densidad): la aplica la diseñadora. Por eso, con
--      el diseño terminado, alguien confirma en el panel que ya lleva la receta. Sin eso no se puede fabricar ni enviar.
--
-- Precio de doctor: empieza VACÍO. Sin precio, los doctores se pueden registrar pero no pueden hacer pedidos.
--   Se pone en el panel (pestaña Doctores). El 2x1 de apertura y los códigos no aplican a estos pedidos.
--
-- Ver a los doctores:         select creado, estado, nombre, cedula, correo, whatsapp from public.doctores order by creado desc;
-- Ver sus pedidos:            select folio, creado, estado, pagado, total_mxn, receta_estado from public.pedidos where canal = 'doctor' order by creado desc;
-- Marcar un pago por fuera (transferencia): select marcar_pagado('OS-…', 'transferencia', 'referencia');
-- Hacer una prueba sin dinero: en la fila del pedido, de_prueba = true.
--
-- Qué crea o cambia:
--   · Tablas doctores y doctor_sesiones (nadie las lee desde la página: solo las funciones de abajo).
--   · pedidos: doctor, receta_estado, receta_nota, receta_en y receta_aplicada_en; canal acepta también 'doctor'.
--     En estos pedidos, nombre/correo/whatsapp son los del DOCTOR (los avisos y el asistente le hablan a él) y
--     datos.nombre es el de su cliente (el que usa el diseño).
--   · ajustes: doctor_precio_clasica y doctor_precio_deportiva. No son públicos: la página no los da sin sesión.
--   · El almacén «expedientes» acepta también PDF.
-- ============================================================

-- ---------- 0) ¿Ya está la v12? ----------
do $$ begin
  if to_regprocedure('public.amazon_salud()') is null
     or not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name = 'canal') then
    raise exception 'Primero ejecuta schema_v12_amazon.sql (y antes, en orden, las anteriores). No se cambió nada.';
  end if;
end $$;

-- Para guardar las contraseñas cifradas (bcrypt). En Supabase ya viene en el esquema extensions.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- ---------- 1) Tablas y columnas ----------
create table if not exists public.doctores (
  id              uuid primary key default gen_random_uuid(),
  creado          timestamptz not null default now(),
  estado          text not null default 'pendiente' check (estado in ('pendiente', 'aprobado', 'rechazado', 'suspendido')),
  nombre          text not null,
  cedula          text not null check (cedula ~ '^[0-9]{5,8}$'),
  especialidad    text,
  consultorio     text,
  correo          text not null unique check (correo = lower(correo)),
  whatsapp        text not null check (whatsapp ~ '^[0-9]{10}$'),
  direccion       jsonb not null default '{}'::jsonb,      -- la del consultorio
  acepto_en       timestamptz not null default now(),      -- cuándo aceptó el aviso de privacidad y los términos
  decidido_en     timestamptz,
  nota            text,                                     -- solo para el equipo
  clave_hash      text,                                     -- contraseña cifrada; vacía hasta que la crea
  acceso_hash     text unique,                              -- la liga para crear su contraseña (un solo uso)
  acceso_vence    timestamptz,
  intentos        integer not null default 0,
  bloqueado_hasta timestamptz,
  ultimo_acceso   timestamptz
);
create table if not exists public.doctor_sesiones (
  token_hash  text primary key,
  doctor      uuid not null references public.doctores(id) on delete cascade,
  creado      timestamptz not null default now(),
  vence       timestamptz not null
);
create index if not exists doctor_sesiones_doctor on public.doctor_sesiones (doctor);
alter table public.doctores        enable row level security;
alter table public.doctor_sesiones enable row level security;

alter table public.pedidos add column if not exists doctor             uuid references public.doctores(id) on delete restrict;
alter table public.pedidos add column if not exists receta_estado      text;
alter table public.pedidos add column if not exists receta_nota        text;          -- lo que se le pide corregir al doctor
alter table public.pedidos add column if not exists receta_en          timestamptz;   -- cuándo se aceptó o se regresó
alter table public.pedidos add column if not exists receta_aplicada_en timestamptz;   -- cuándo se confirmó que el diseño la lleva
create index if not exists pedidos_por_doctor on public.pedidos (doctor, creado desc) where doctor is not null;

do $$ begin
  -- El canal acepta 'doctor' (la v12 solo dejaba 'pagina' y 'amazon', y si la restricción ya existe no la toca).
  if not exists (select 1 from pg_constraint where conname = 'pedidos_canal_valido' and pg_get_constraintdef(oid) like '%doctor%') then
    alter table public.pedidos drop constraint if exists pedidos_canal_valido;
    alter table public.pedidos add constraint pedidos_canal_valido check (canal in ('pagina', 'amazon', 'doctor'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_doctor_coherente') then
    alter table public.pedidos add constraint pedidos_doctor_coherente
      check ((canal = 'doctor') = (doctor is not null) and (canal = 'doctor') = (receta_estado is not null)
             and (canal <> 'doctor' or (producto2 is null and pedido_principal is null)));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_receta_estado_valido') then
    alter table public.pedidos add constraint pedidos_receta_estado_valido check (receta_estado in ('por_revisar', 'devuelta', 'aceptada'));
  end if;
end $$;

-- El precio de doctor. Vacío: todavía no hay precio y nadie puede pedir. No se pisa si ya lo pusiste.
insert into public.ajustes (clave, valor, descripcion, publico, orden) values
  ('doctor_precio_clasica',   '', 'Lo que paga un doctor por un par de Plantilla Clásica. Solo números. Vacío: los doctores no pueden pedirla.', false, 90),
  ('doctor_precio_deportiva', '', 'Lo que paga un doctor por un par de Plantilla Deportiva. Solo números. Vacío: los doctores no pueden pedirla.', false, 91)
on conflict (clave) do nothing;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'ajustes_doctor_precio_valido') then
    alter table public.ajustes add constraint ajustes_doctor_precio_valido
      check (clave not like 'doctor\_precio\_%' or valor = '' or valor ~ '^[1-9][0-9]{2,5}$');
  end if;
end $$;

-- Lo que contesta el asistente del WhatsApp si alguien pregunta. Se puede cambiar o apagar en el panel, pestaña Asistente.
insert into public.bot_respuestas (clave, tema, pregunta, respuesta, orden) values
  ('doctores', 'Cómo funciona', '¿Venden a doctores? ¿Tienen precio para doctores?',
   'Sí. En ortostep.com.mx/doctores te registras con tu cédula profesional; el equipo revisa tus datos y te manda tu acceso por WhatsApp. Con tu cuenta ves los precios para doctores, subes la receta de tu cliente y pagas en línea. Si ya te registraste y esperas tu acceso, o si olvidaste tu contraseña, te paso con una persona del equipo.', 19)
on conflict (clave) do nothing;

-- Las recetas también llegan en PDF.
update storage.buckets set allowed_mime_types = array['video/*', 'image/*', 'application/pdf'] where id = 'expedientes';

-- ---------- 2) Ayudantes (nadie los llama de fuera) ----------
-- La huella de un código secreto: en la base nunca queda el código, solo su huella.
create or replace function public.doctor_huella(p_token text)
returns text language sql immutable set search_path = public as $$
  select encode(sha256(convert_to(coalesce(p_token, ''), 'UTF8')), 'hex');
$$;
-- 64 letras y números al azar.
create or replace function public.doctor_secreto()
returns text language sql volatile set search_path = public as $$
  select replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
$$;

create or replace function public.doctor_precio(p_producto text)
returns integer language sql stable security definer set search_path = public as $$
  select nullif(valor, '')::integer from ajustes where p_producto in ('clasica', 'deportiva') and clave = 'doctor_precio_' || p_producto;
$$;

-- Los 10 números de un celular de México (con o sin 52 / 521), o null.
create or replace function public.doctor_telefono(p text)
returns text language sql immutable set search_path = public as $$
  select case when d ~ '^(521?)?[1-9][0-9]{9}$' then right(d, 10) end from (select regexp_replace(coalesce(p, ''), '[^0-9]', '', 'g') as d) x;
$$;

-- Una dirección completa, sin datos de más. Error claro si falta algo.
create or replace function public.doctor_direccion(p jsonb)
returns jsonb language plpgsql immutable set search_path = public as $$
declare v jsonb; k text;
begin
  v := jsonb_build_object('calle', aviso_limpio(p->>'calle', 150), 'colonia', aviso_limpio(p->>'colonia', 100),
         'cp', aviso_limpio(p->>'cp', 10), 'ciudad', aviso_limpio(p->>'ciudad', 100), 'estado', aviso_limpio(p->>'estado', 60),
         'referencias', aviso_limpio(p->>'referencias', 250));
  foreach k in array array['calle', 'colonia', 'cp', 'ciudad', 'estado'] loop
    if v->>k is null then
      raise exception 'Falta %s en la dirección.', case k when 'calle' then 'la calle y número' when 'colonia' then 'la colonia'
        when 'cp' then 'el código postal' when 'ciudad' then 'la ciudad' else 'el estado' end;
    end if;
  end loop;
  if v->>'cp' !~ '^[0-9]{5}$' then raise exception 'El código postal debe tener 5 números.'; end if;
  return v;
end; $$;

-- Un número dentro de un rango, o null si viene vacío.
create or replace function public.doctor_numero(p text, p_min numeric, p_max numeric, p_que text)
returns numeric language plpgsql immutable set search_path = public as $$
declare v text := nullif(btrim(coalesce(p, '')), '');
begin
  if v is null then return null; end if;
  if v !~ '^[0-9]{1,3}(\.[0-9]{1,2})?$' or v::numeric < p_min or v::numeric > p_max then
    raise exception '%: escribe un número entre % y %.', p_que, p_min, p_max;
  end if;
  return v::numeric;
end; $$;

-- La receta de un pie: solo lo que ORTOSTEP sabe fabricar.
create or replace function public.doctor_receta_pie(p jsonb)
returns jsonb language plpgsql immutable set search_path = public as $$
declare v_cuna text := case when p->>'cuna' in ('interna', 'externa') then p->>'cuna' end;
begin
  return jsonb_strip_nulls(jsonb_build_object(
    'arco', case when p->>'arco' in ('bajo', 'medio', 'alto') then p->>'arco' end,
    'cuna', v_cuna,
    'cuna_largo', case when v_cuna is not null then case when p->>'cuna_largo' = 'corrida' then 'corrida' else 'talon' end end,
    'cuna_mm', case when v_cuna is not null then doctor_numero(p->>'cuna_mm', 1, 12, 'Altura de la cuña en mm') end,
    'barra', case when p->>'barra' = 'true' then true end,
    'descarga', case when p->>'descarga' in ('antepie', 'talon') then p->>'descarga' end,
    'herradura', case when p->>'herradura' = 'true' then true end,
    'alza_mm', doctor_numero(p->>'alza_mm', 1, 20, 'Alza del talón en mm')));
end; $$;

create or replace function public.doctor_receta_pie_texto(p jsonb)
returns text language sql immutable set search_path = public as $$
  select coalesce(nullif(concat_ws(', ',
    'arco ' || (p->>'arco'),
    'cuña ' || (p->>'cuna') || case p->>'cuna_largo' when 'corrida' then ' corrida' else ' de talón' end || coalesce(' de ' || (p->>'cuna_mm') || ' mm', ''),
    case when p ? 'barra' then 'barra metatarsal' end,
    'descarga en ' || case p->>'descarga' when 'antepie' then 'antepié' when 'talon' then 'talón' end,
    case when p ? 'herradura' then 'herradura' end,
    'alza de talón de ' || (p->>'alza_mm') || ' mm'), ''), 'sin ajustes');
$$;

-- La receta completa en palabras: lo que lee quien la revisa y la diseñadora.
create or replace function public.doctor_receta_texto(r jsonb)
returns text language sql immutable set search_path = public as $$
  select concat_ws(' ',
    case when r->'derecho' = '{}'::jsonb and r->'izquierdo' = '{}'::jsonb then 'No marcó ajustes: lee sus indicaciones y los archivos que subió.'
         when r->'derecho' = r->'izquierdo' then 'Los dos pies: ' || doctor_receta_pie_texto(r->'derecho') || '.'
         else 'Pie derecho: ' || doctor_receta_pie_texto(r->'derecho') || '. Pie izquierdo: ' || doctor_receta_pie_texto(r->'izquierdo') || '.' end,
    'Densidad: ' || (r->>'densidad') || '.',
    'Indicaciones: ' || (r->>'indicaciones'));
$$;

-- El doctor de una sesión abierta. Si venció (o lo suspendieron), el error empieza con SESION_VENCIDA.
create or replace function public.doctor_de(p_token text)
returns public.doctores language plpgsql stable security definer set search_path = public as $$
declare v doctores%rowtype;
begin
  select d.* into v from doctor_sesiones s join doctores d on d.id = s.doctor
   where s.token_hash = doctor_huella(p_token) and s.vence > now() and d.estado = 'aprobado';
  if not found then raise exception 'SESION_VENCIDA: entra otra vez para continuar.'; end if;
  return v;
end; $$;

create or replace function public.doctor_abrir_sesion(p_doctor uuid, p_recordar boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_token text := doctor_secreto(); v_vence timestamptz := now() + case when p_recordar then interval '30 days' else interval '12 hours' end;
begin
  delete from doctor_sesiones where vence < now();
  insert into doctor_sesiones (token_hash, doctor, vence) values (doctor_huella(v_token), p_doctor, v_vence);
  update doctores set intentos = 0, bloqueado_hasta = null, ultimo_acceso = now() where id = p_doctor;
  return jsonb_build_object('ok', true, 'token', v_token, 'vence', v_vence);
end; $$;

-- ---------- 3) Para la página: registrarse y entrar ----------
-- Siempre contesta lo mismo, exista o no ese correo: no sirve para averiguar quién está registrado.
-- Si todavía no tiene cuenta (por aprobar o rechazado) y se registra otra vez, quedan sus datos nuevos, vuelve a «por
-- aprobar» y en «nota» queda lo que decía antes, para que el dueño lo vea. Una cuenta ya aprobada no cambia desde aquí.
create or replace function public.doctor_registrar(p_datos jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_nombre text := aviso_limpio(p_datos->>'nombre', 120);
  v_cedula text := regexp_replace(coalesce(p_datos->>'cedula', ''), '[^0-9]', '', 'g');
  v_correo text := lower(btrim(coalesce(p_datos->>'correo', '')));
  v_tel    text := doctor_telefono(p_datos->>'whatsapp');
  v_esp    text := aviso_limpio(p_datos->>'especialidad', 80);
  v_cons   text := aviso_limpio(p_datos->>'consultorio', 120);
  v_dir    jsonb;
  v        doctores%rowtype;
begin
  if v_nombre is null or length(v_nombre) < 5 then raise exception 'Escribe tu nombre completo.'; end if;
  if v_cedula !~ '^[0-9]{5,8}$' then raise exception 'Escribe tu cédula profesional: solo números (7 u 8, o menos si es antigua).'; end if;
  if length(v_correo) > 120 or v_correo !~ '^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>".]{2,}$' then raise exception 'Escribe un correo válido.'; end if;
  if v_tel is null then raise exception 'Escribe tu WhatsApp a 10 números.'; end if;
  if p_datos->>'acepto' is distinct from 'true' then raise exception 'Falta aceptar el aviso de privacidad y los términos.'; end if;
  v_dir := doctor_direccion(p_datos->'direccion');
  if (select count(*) from doctores where creado > now() - interval '1 day') >= 60 then
    raise exception 'Hoy recibimos muchas solicitudes. Intenta mañana o escríbenos por WhatsApp.';
  end if;
  select * into v from doctores where correo = v_correo for update;
  if not found then
    insert into doctores (nombre, cedula, especialidad, consultorio, correo, whatsapp, direccion)
    values (v_nombre, v_cedula, v_esp, v_cons, v_correo, v_tel, v_dir)
    on conflict (correo) do nothing;
  elsif v.estado in ('pendiente', 'rechazado') and v.clave_hash is null and length(coalesce(v.nota, '')) < 1500
        and (v.estado = 'rechazado' or (v.nombre, v.cedula, v.whatsapp, v.especialidad, v.consultorio, v.direccion)
                                       is distinct from (v_nombre, v_cedula, v_tel, v_esp, v_cons, v_dir)) then
    update doctores set nombre = v_nombre, cedula = v_cedula, especialidad = v_esp, consultorio = v_cons, whatsapp = v_tel, direccion = v_dir,
           acepto_en = now(), estado = 'pendiente', decidido_en = null,
           nota = concat_ws(E'\n', v.nota, 'El ' || to_char(now() at time zone 'America/Mexico_City', 'DD/MM/YYYY') || ' se registró otra vez'
             || case v.estado when 'rechazado' then ', después de que lo rechazaste' else '' end
             || coalesce('. Antes escribió: ' || nullif(concat_ws(', ', case when v.nombre <> v_nombre then v.nombre end,
                  case when v.cedula <> v_cedula then 'cédula ' || v.cedula end, case when v.whatsapp <> v_tel then 'WhatsApp ' || v.whatsapp end), ''), '') || '.')
     where id = v.id;
  end if;
  return jsonb_build_object('ok', true);
end; $$;

-- Crear (o cambiar) la contraseña con la liga que le mandó el equipo. La liga sirve una sola vez.
create or replace function public.doctor_activar(p_liga text, p_clave text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v_id uuid;
begin
  if length(coalesce(p_clave, '')) < 10 then raise exception 'La contraseña debe tener al menos 10 letras o números.'; end if;
  if octet_length(p_clave) > 72 then raise exception 'La contraseña es demasiado larga.'; end if;
  select id into v_id from doctores
   where acceso_hash = doctor_huella(p_liga) and acceso_vence > now() and estado = 'aprobado' for update;
  if v_id is null then raise exception 'Esta liga ya se usó o venció. Escríbenos por WhatsApp y te mandamos otra.'; end if;
  update doctores set clave_hash = crypt(p_clave, gen_salt('bf', 10)), acceso_hash = null, acceso_vence = null where id = v_id;
  delete from doctor_sesiones where doctor = v_id;
  return doctor_abrir_sesion(v_id, false);
end; $$;

-- {ok: true, token, vence} o {ok: false}. No usa errores: así el intento fallido sí queda contado.
-- Contesta lo mismo, y tarda lo mismo, si el correo no existe, si no está aprobado, si la contraseña está mal o si hay
-- que esperar (15 minutos después de 8 intentos malos): no sirve para averiguar quién está registrado.
create or replace function public.doctor_entrar(p_correo text, p_clave text, p_recordar boolean default false)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare v doctores%rowtype; v_clave text := left(coalesce(p_clave, ''), 200); v_puede boolean; v_cifrada text;
begin
  select * into v from doctores where correo = lower(btrim(coalesce(p_correo, ''))) for update;
  v_puede := found and v.clave_hash is not null and v.estado = 'aprobado' and coalesce(v.bloqueado_hasta <= now(), true);
  v_cifrada := crypt(v_clave, coalesce(v.clave_hash, gen_salt('bf', 10)));   -- siempre se calcula: es lo que tarda
  if v_puede and octet_length(v_clave) <= 72 and v_cifrada = v.clave_hash then
    return doctor_abrir_sesion(v.id, coalesce(p_recordar, false));
  end if;
  if v_puede then
    update doctores set intentos = case when v.intentos + 1 >= 8 then 0 else v.intentos + 1 end,
           bloqueado_hasta = case when v.intentos + 1 >= 8 then now() + interval '15 minutes' end where id = v.id;
  end if;
  return jsonb_build_object('ok', false);
end; $$;

create or replace function public.doctor_salir(p_token text)
returns boolean language sql security definer set search_path = public as $$
  with x as (delete from doctor_sesiones where token_hash = doctor_huella(p_token) returning 1) select exists (select 1 from x);
$$;

-- ---------- 4) Para la página: su cuenta y sus pedidos ----------
-- ¿Hay un cobro con dinero de por medio, o una liga de pago que todavía sirve? Entonces el doctor no lo cancela solo:
-- podría pagar un pedido ya cancelado. La de Mercado Pago cobra hasta 6 días después (PLAZO, en pagos/…/proveedores.py),
-- también si antes le rechazaron una tarjeta o si aquí ya se dio por vencida.
create or replace function public.doctor_pago_abierto(p_pedido uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from pagos c where c.pedido = p_pedido
                  and (c.estado in ('pendiente', 'pagado', 'revisar', 'duplicado')
                       or (c.estado = 'creado' and coalesce(c.vence, c.creado + interval '15 minutes') > now())
                       or (c.proveedor = 'mercadopago' and c.orden is not null and c.estado in ('creado', 'fallido', 'vencido')
                           and coalesce(c.vence + interval '73 hours', c.creado + interval '6 days') > now())));   -- vence: 71 horas después de abrirla
$$;

-- Cambia cada vez que el doctor guarda algo del pedido o la diseñadora cambia los archivos. El panel la regresa al decidir:
-- así nadie acepta una receta, ni confirma un diseño, distinto del que leyó.
create or replace function public.doctor_version(p public.pedidos)
returns text language sql stable security definer set search_path = public as $$
  select md5(p.datos::text || p.archivos::text || coalesce((select max(extract(epoch from d.validado_en))::text from disenos d where d.pedido = p.id), ''));
$$;
-- La que lleva la página del doctor: además cambia si le pedimos corregir algo. Así, desde una pantalla vieja no borra lo
-- que ya corrigió en otra, ni se va sin leer la nota.
create or replace function public.doctor_version_leida(p public.pedidos)
returns text language sql stable security definer set search_path = public as $$
  select doctor_version(p) || '.' || md5(coalesce(case when p.receta_estado = 'devuelta' then p.receta_nota end, ''));
$$;

-- Un pedido como lo ve el doctor. etapa: por_pagar, corregir_receta, revisando_receta, en_diseno, en_fabricacion,
-- enviado, entregado o cancelado.
create or replace function public.doctor_pedido(p public.pedidos)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', p.id, 'folio', p.folio, 'creado', p.creado, 'producto', p.producto, 'total', p.total_mxn, 'pagado', p.pagado or p.gratis,
    'cliente', p.datos->'cliente', 'talla', p.datos->'medidas'->>'talla_mx', 'uso', p.datos->'actividad'->>'uso', 'calzado', p.datos->'actividad'->>'calzado',
    'receta', p.datos->'receta', 'receta_texto', p.datos->'receta'->>'texto',
    'archivos', (select coalesce(jsonb_agg(jsonb_build_object('clave', a.key, 'pdf', a.value like '%.pdf') order by a.key), '[]'::jsonb) from jsonb_each_text(p.archivos) a),
    'entrega', p.datos->'entrega', 'version', doctor_version_leida(p), 'receta_estado', p.receta_estado, 'nota', case when p.receta_estado = 'devuelta' then p.receta_nota end,
    'se_puede_corregir', p.estado = 'esperando_receta' and p.receta_estado in ('por_revisar', 'devuelta'),
    'se_puede_cancelar', p.estado = 'esperando_receta' and not p.pagado and not p.gratis and not doctor_pago_abierto(p.id),
    'liga_pago', case when not (p.pagado or p.gratis) and p.estado <> 'cancelado' then
        (select nullif(rtrim(valor, '/'), '') || '/pagar/' || p.id from ajustes where clave = 'pagos_url') end,
    'etapa', case
        when p.estado in ('cancelado', 'entregado', 'enviado') then p.estado
        when p.receta_estado = 'devuelta' then 'corregir_receta'
        when not (p.pagado or p.gratis) then 'por_pagar'
        when p.receta_estado = 'por_revisar' then 'revisando_receta'
        when p.estado = 'en_produccion' or (p.estado = 'stl_listo' and p.receta_aplicada_en is not null) then 'en_fabricacion'
        else 'en_diseno' end,
    'paqueteria', case when p.estado in ('enviado', 'entregado') then p.paqueteria end,
    'guia', case when p.estado in ('enviado', 'entregado') then p.guia end,
    'liga_rastreo', case when p.estado in ('enviado', 'entregado') and p.rastreo_token is not null then 'https://ortostep.com.mx/rastreo/' || p.rastreo_token end);
$$;

create or replace function public.doctor_inicio(p_token text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v doctores%rowtype := doctor_de(p_token);
begin
  return jsonb_build_object(
    'doctor', jsonb_build_object('nombre', v.nombre, 'correo', v.correo, 'whatsapp', v.whatsapp, 'consultorio', v.consultorio, 'direccion', v.direccion),
    'precios', jsonb_build_object('clasica', doctor_precio('clasica'), 'deportiva', doctor_precio('deportiva')),
    'publico', jsonb_build_object('clasica', precio_de('clasica'), 'deportiva', precio_de('deportiva')),
    'pedidos', (select coalesce(jsonb_agg(doctor_pedido(p) order by p.creado desc), '[]'::jsonb)
                  from (select * from pedidos where doctor = v.id order by creado desc limit 200) p));
end; $$;

-- Lo que manda la página, revisado y acomodado como lo leen el diseño y logística. p_datos:
--   {cliente: {nombre, edad, sexo, peso_kg, estatura_cm}, talla, uso, calzado, permiso: true,
--    total (el precio que vio el doctor; solo cuenta al registrar un pedido nuevo),
--    pantalla (código al azar de cada vez que se abre el formulario: dice si lo último guardado salió de ahí mismo),
--    receta: {derecho: {arco, cuna, cuna_largo, cuna_mm, barra, descarga, herradura, alza_mm}, izquierdo: {…}, densidad, indicaciones},
--    envio: {a: 'consultorio' | 'cliente', recibe, telefono, direccion: {calle, colonia, cp, ciudad, estado, referencias}}}
create or replace function public.doctor_armar_datos(p_doctor public.doctores, p_producto text, p_datos jsonb, p_archivos jsonb)
returns jsonb language plpgsql stable set search_path = public as $$
declare
  c        jsonb := p_datos->'cliente';
  e        jsonb := p_datos->'envio';
  v_nombre text := aviso_limpio(c->>'nombre', 120);
  v_talla  text := btrim(coalesce(p_datos->>'talla', ''));
  v_receta jsonb;
  v_ind    text := nullif(btrim(regexp_replace(left(coalesce(p_datos->'receta'->>'indicaciones', ''), 2000), '[\x01-\x09\x0b-\x1f]', ' ', 'g')), '');
  v_dens   text := case when p_datos->'receta'->>'densidad' in ('suave', 'intermedia', 'firme') then p_datos->'receta'->>'densidad' end;
  v_casa   boolean := e->>'a' = 'cliente';
  v_recibe text;
  v_tel    text;
  v_edad   numeric;
  v_peso   numeric;
begin
  if pg_column_size(p_datos) > 50000 then raise exception 'Los datos son demasiado grandes.'; end if;
  if v_nombre is null or length(v_nombre) < 5 then raise exception 'Escribe el nombre completo de tu cliente.'; end if;
  v_edad := doctor_numero(c->>'edad', 3, 110, 'Edad de tu cliente');
  v_peso := doctor_numero(c->>'peso_kg', 12, 250, 'Peso de tu cliente en kg');
  if v_edad is null then raise exception 'Escribe la edad de tu cliente.'; end if;
  if v_peso is null then raise exception 'Escribe el peso de tu cliente.'; end if;
  if v_talla !~ '^(1[5-9]|2[0-9]|3[0-4])(\.5)?$' then raise exception 'Elige la talla de calzado de tu cliente.'; end if;
  if p_datos->>'permiso' is distinct from 'true' then raise exception 'Falta confirmar que tu cliente te dio permiso de compartir sus datos.'; end if;

  v_receta := jsonb_strip_nulls(jsonb_build_object('densidad', v_dens, 'indicaciones', v_ind))
    || jsonb_build_object('derecho', doctor_receta_pie(p_datos->'receta'->'derecho'), 'izquierdo', doctor_receta_pie(p_datos->'receta'->'izquierdo'));
  if v_receta->'derecho' = '{}'::jsonb and v_receta->'izquierdo' = '{}'::jsonb and length(coalesce(v_ind, '')) < 10
     and not exists (select 1 from jsonb_object_keys(coalesce(p_archivos, '{}'::jsonb)) k where k like 'receta-%') then
    raise exception 'Falta la receta: sube una foto o un PDF, o escribe qué necesita tu cliente.';
  end if;
  v_receta := v_receta || jsonb_build_object('texto', doctor_receta_texto(v_receta));

  v_recibe := aviso_limpio(e->>'recibe', 120);
  v_tel := doctor_telefono(e->>'telefono');
  if not v_casa then v_recibe := coalesce(v_recibe, p_doctor.nombre); v_tel := coalesce(v_tel, p_doctor.whatsapp); end if;
  if v_recibe is null then raise exception 'Escribe quién recibe el paquete.'; end if;
  if v_tel is null then raise exception 'Escribe a 10 números el teléfono de quien recibe el paquete.'; end if;

  return jsonb_build_object(
    'origen', 'doctores', 'producto', p_producto,
    'producto_nombre', case p_producto when 'clasica' then 'Plantilla Clásica' else 'Plantilla Deportiva' end,
    'nombre', v_nombre, 'edad', v_edad, 'sexo', case when c->>'sexo' in ('Mujer', 'Hombre') then c->>'sexo' end,
    'peso_kg', v_peso, 'estatura_cm', doctor_numero(c->>'estatura_cm', 60, 230, 'Estatura de tu cliente en cm'),
    'cliente', jsonb_build_object('nombre', v_nombre, 'edad', v_edad, 'sexo', case when c->>'sexo' in ('Mujer', 'Hombre') then c->>'sexo' end,
                                  'peso_kg', v_peso, 'estatura_cm', doctor_numero(c->>'estatura_cm', 60, 230, 'Estatura de tu cliente en cm')),
    'medidas', jsonb_build_object('talla_mx', v_talla),
    'actividad', jsonb_build_object('uso', aviso_limpio(p_datos->>'uso', 60), 'calzado', aviso_limpio(p_datos->>'calzado', 80)),
    'dolor', 'sin dolor', 'salud', '[]'::jsonb,
    -- La diseñadora ve esta nota en su pantalla (hasta 500 letras; completa, en el panel).
    'salud_nota', 'RECETA DE DOCTOR. ' || (v_receta->>'texto'),
    'receta', v_receta,
    'doctor', jsonb_build_object('nombre', p_doctor.nombre, 'cedula', p_doctor.cedula),
    'entrega', doctor_direccion(e->'direccion') || jsonb_build_object('para', case when v_casa then 'cliente' else 'consultorio' end,
                                                                     'recibe', v_recibe, 'telefono', v_tel),
    'pantalla', case when p_datos->>'pantalla' ~ '^[0-9a-f]{8,32}$' then p_datos->>'pantalla' end,
    'consentimiento', jsonb_build_object('aceptado', true, 'por', 'El doctor confirma que su cliente le dio permiso', 'fecha', now()));
end; $$;

-- Las fotos y PDF que subió: {«receta-xxxx» o «pie-xxxx»: 'doctores/<id del pedido>/archivo'}. Deben existir en el almacén.
create or replace function public.doctor_archivos(p_id uuid, p_archivos jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare k text; r text;
begin
  if p_archivos is null or p_archivos = 'null'::jsonb then return '{}'::jsonb; end if;
  if jsonb_typeof(p_archivos) <> 'object' then raise exception 'Los archivos no llegaron bien. Intenta de nuevo.'; end if;
  if (select count(*) from jsonb_object_keys(p_archivos)) > 10 then raise exception 'Puedes subir hasta 10 archivos por pedido.'; end if;
  for k, r in select * from jsonb_each_text(p_archivos) loop
    if k !~ '^(receta|pie)-[a-z0-9]{1,16}$' or r is null
       or r !~ ('^doctores/' || p_id || '/[a-z0-9-]{1,40}\.(jpg|jpeg|png|webp|heic|heif|pdf)$') then
      raise exception 'Uno de los archivos no es una foto ni un PDF. Quítalo y sube otro.';
    end if;
    if not exists (select 1 from storage.objects o where o.bucket_id = 'expedientes' and o.name = r) then
      raise exception 'Un archivo no terminó de subir. Revisa tu internet e intenta de nuevo.';
    end if;
  end loop;
  return p_archivos;
end; $$;

-- Cómo queda la lista de archivos de un pedido que ya existe. p_archivos es la lista COMPLETA: los que ya estaban se
-- nombran por su clave (su ruta no cambia), los nuevos traen su ruta y los que no vienen se quitan. Null: queda igual.
create or replace function public.doctor_archivos_de(p public.pedidos, p_archivos jsonb)
returns jsonb language sql stable security definer set search_path = public as $$
  select doctor_archivos(p.id, case
    when p_archivos is null or p_archivos = 'null'::jsonb then p.archivos
    when jsonb_typeof(p_archivos) <> 'object' then p_archivos
    else (select coalesce(jsonb_object_agg(a.key, coalesce(p.archivos->a.key, a.value)), '{}'::jsonb) from jsonb_each(p_archivos) a) end);
$$;

-- ¿Dicen lo mismo? Sin contar la hora del permiso ni de qué pantalla salió.
create or replace function public.doctor_mismos_datos(a jsonb, b jsonb)
returns boolean language sql immutable set search_path = public as $$
  select a - array['consentimiento', 'pantalla'] = b - array['consentimiento', 'pantalla'];
$$;

-- Devuelve el pedido, o {falta: 'precio', precio} sin registrar nada si el precio ya no es el que vio en la pantalla.
create or replace function public.doctor_crear_pedido(p_token text, p_id uuid, p_producto text, p_datos jsonb, p_archivos jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v        doctores%rowtype := doctor_de(p_token);
  v_p      pedidos%rowtype;
  v_precio integer := doctor_precio(p_producto);
  v_datos  jsonb;
  v_arch   jsonb;
begin
  if p_id is null then raise exception 'No se pudo registrar el pedido. Empieza de nuevo.'; end if;
  select * into v_p from pedidos where id = p_id for update;
  if found then
    -- Ya se había registrado, pero al doctor no le llegó la respuesta (se cortó el internet) y volvió a enviar.
    -- Si mandó lo mismo, se devuelve. Si antes de reenviar cambió algo, se guarda lo último: nunca se queda callado con lo viejo.
    -- Pero si después lo corrigió en otra pantalla, esta ya es la vieja: no pisa nada y lo dice.
    if v_p.doctor is distinct from v.id then raise exception 'No se pudo registrar el pedido. Empieza de nuevo.'; end if;
    if v_p.producto is distinct from p_producto then
      raise exception 'Este pedido ya se había registrado como % (%). Si querías otra plantilla, cancélalo en «Tus pedidos» y haz uno nuevo.',
        v_p.datos->>'producto_nombre', v_p.folio;
    end if;
    v_arch := doctor_archivos_de(v_p, p_archivos);
    v_datos := doctor_armar_datos(v, p_producto, p_datos, v_arch);
    if v_arch = v_p.archivos and doctor_mismos_datos(v_datos, v_p.datos) then return doctor_pedido(v_p); end if;
    if v_p.estado <> 'esperando_receta' or v_p.receta_estado <> 'por_revisar' then
      raise exception 'Este pedido ya se había registrado (%) y ya no se puede cambiar aquí. Ábrelo en «Tus pedidos» o escríbenos por WhatsApp.', v_p.folio;
    end if;
    if v_datos->>'pantalla' is null or v_datos->>'pantalla' is distinct from v_p.datos->>'pantalla' then
      raise exception 'Este pedido ya se había registrado (%) y después lo cambiaste desde otra pantalla. Para no borrar esos cambios, ábrelo en «Tus pedidos».', v_p.folio;
    end if;
    update pedidos set datos = v_datos, archivos = v_arch, receta_estado = 'por_revisar', receta_nota = null, receta_en = null
     where id = p_id returning * into v_p;
  else
    if v_precio is null then raise exception 'Todavía no hay precio de doctor para este producto. Escríbenos por WhatsApp.'; end if;
    if p_datos->>'total' is distinct from v_precio::text then return jsonb_build_object('falta', 'precio', 'precio', v_precio); end if;
    if (select count(*) from pedidos where doctor = v.id and creado > now() - interval '1 day') >= 50 then
      raise exception 'Llegaste al máximo de 50 pedidos en un día. Escríbenos por WhatsApp.';
    end if;
    v_arch := doctor_archivos(p_id, p_archivos);
    v_datos := doctor_armar_datos(v, p_producto, p_datos, v_arch);
    for n in 5..32 loop
      begin
        insert into pedidos (id, folio, producto, precio_mxn, total_mxn, nombre, correo, whatsapp, datos, archivos, canal, doctor, estado, receta_estado)
        values (p_id, 'OS-' || to_char(now() at time zone 'America/Mexico_City', 'YYMMDD') || '-' || upper(substr(replace(p_id::text, '-', ''), 1, n)),
                p_producto, v_precio, v_precio, v.nombre, v.correo, v.whatsapp, v_datos, v_arch, 'doctor', v.id, 'esperando_receta', 'por_revisar')
        returning * into v_p;
        exit;
      exception when unique_violation then
        if exists (select 1 from pedidos where id = p_id) then   -- dos envíos a la vez: el otro ya lo registró
          raise exception 'Este pedido se está registrando. Espera un momento y toca el botón otra vez.';
        end if;
        if n = 32 then raise; end if;
      end;
    end loop;
  end if;
  -- La dirección de su consultorio queda para el siguiente pedido.
  if v_datos->'entrega'->>'para' = 'consultorio' then
    update doctores set direccion = (v_datos->'entrega') - 'para' - 'recibe' - 'telefono' where id = v.id;
  end if;
  return doctor_pedido(v_p);
end; $$;

-- Corregir la receta o los datos mientras nadie la haya aceptado. El producto y el precio no cambian.
-- p_archivos: la lista completa de archivos (ver doctor_archivos_de). p_version: la «version» del pedido que tenía en la
-- pantalla. Si ya cambió desde otra, no lo pisa y lo dice. Si mientras tanto le pedimos corregir algo, devuelve
-- {falta: 'leer_nota', pedido} sin guardar: la página le enseña la nota y vuelve a guardar con la versión nueva.
create or replace function public.doctor_corregir_pedido(p_token text, p_id uuid, p_datos jsonb, p_archivos jsonb, p_version text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v        doctores%rowtype := doctor_de(p_token);
  v_p      pedidos%rowtype;
  v_arch   jsonb;
  v_datos  jsonb;
  v_misma  boolean;
  v_igual  boolean := false;
  c_otra   constant text := 'Este pedido se cambió desde otra pantalla. Para no borrar esos cambios, vuelve a «Tus pedidos» y ábrelo otra vez.';
begin
  select * into v_p from pedidos where id = p_id and doctor = v.id for update;
  if not found then raise exception 'No encontramos ese pedido.'; end if;
  if v_p.estado = 'cancelado' then raise exception 'Este pedido está cancelado.'; end if;
  -- ¿Cuenta con un archivo que ya no está? Entonces se quitó en otra pantalla, y lo que manda no es lo que hay guardado.
  if not (jsonb_typeof(p_archivos) = 'object' and exists (select 1 from jsonb_each(p_archivos) a where a.value = 'null'::jsonb and not v_p.archivos ? a.key)) then
    v_arch := doctor_archivos_de(v_p, p_archivos);
    v_datos := doctor_armar_datos(v, v_p.producto, p_datos, v_arch);
    v_igual := v_arch = v_p.archivos and doctor_mismos_datos(v_datos, v_p.datos);
  end if;
  if v_p.estado <> 'esperando_receta' or v_p.receta_estado = 'aceptada' then
    if v_igual then return doctor_pedido(v_p); end if;   -- sí se había guardado; solo no le llegó la respuesta
    raise exception '% y no se puede cambiar aquí. Escríbenos por WhatsApp.',
      case when v_p.estado = 'esperando_receta' then 'Ya aceptamos la receta de este pedido' else 'Este pedido ya entró a diseño' end;
  end if;
  if v_datos is null then raise exception '%', c_otra; end if;
  if p_version is distinct from doctor_version_leida(v_p) then
    -- Ya se había guardado esto mismo, pero no le llegó la respuesta y volvió a tocar el botón.
    if v_igual and v_p.receta_estado = 'por_revisar' then return doctor_pedido(v_p); end if;
    -- La misma pantalla: nadie más guardó desde que la abrió, o lo último guardado salió de ella (y no le llegó la respuesta).
    v_misma := split_part(coalesce(p_version, ''), '.', 1) = doctor_version(v_p) or coalesce(v_datos->>'pantalla' = v_p.datos->>'pantalla', false);
    if not v_misma and not v_igual then raise exception '%', c_otra; end if;
    if v_p.receta_estado = 'devuelta' then return jsonb_build_object('falta', 'leer_nota', 'pedido', doctor_pedido(v_p)); end if;
  end if;
  update pedidos set datos = v_datos, archivos = v_arch, receta_estado = 'por_revisar', receta_nota = null, receta_en = null
   where id = p_id returning * into v_p;
  return doctor_pedido(v_p);
end; $$;

create or replace function public.doctor_cancelar_pedido(p_token text, p_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v doctores%rowtype := doctor_de(p_token); v_p pedidos%rowtype;
begin
  select * into v_p from pedidos where id = p_id and doctor = v.id for update;
  if not found then raise exception 'No encontramos ese pedido.'; end if;
  if v_p.estado = 'cancelado' then return doctor_pedido(v_p); end if;
  if not (doctor_pedido(v_p)->>'se_puede_cancelar')::boolean then
    raise exception 'Este pedido ya tiene un pago hecho o abierto, o ya entró a diseño. Para cancelarlo, escríbenos por WhatsApp.';
  end if;
  update pedidos set estado = 'cancelado' where id = p_id returning * into v_p;
  return doctor_pedido(v_p);
end; $$;

-- ---------- 5) El pedido avanza solo cuando toca ----------
-- · Pagado y con la receta aceptada → 'nuevo': entra a diseño (lo toma el programa de fichas). Si le falta algo de eso,
--   aunque alguien lo ponga en 'nuevo' (por ejemplo, para reactivar uno cancelado), se queda en 'esperando_receta'.
-- · Con la receta por revisar o regresada, el pedido siempre está en 'esperando_receta': si alguien libera o termina un diseño
--   anterior (hecho con la receta vieja), el doctor todavía puede corregirla y, al aceptarla, se diseña otra vez.
-- · Un diseño recién terminado (o vuelto a hacer) todavía no tiene confirmado que lleve la receta.
-- · Sin esa confirmación no pasa a fabricación, ni logística lo revisa ni lo envía.
-- · La misma guía no sirve para dos envíos del mismo doctor que van a lugares distintos (la v11 solo compara el WhatsApp
--   del pedido, que aquí es el del doctor en todos). Ver doctor_mismo_lugar.
-- Un texto sin mayúsculas, acentos, espacios ni signos, para comparar direcciones.
create or replace function public.doctor_plano(p text)
returns text language sql immutable set search_path = public as $$
  select regexp_replace(translate(lower(coalesce(p, '')), 'áéíóúüñÁÉÍÓÚÜÑ', 'aeiouunaeiouun'), '[^a-z0-9]', '', 'g');
$$;
-- ¿Dos envíos del mismo doctor van al mismo lugar? Mismo código postal y además: los dos a su consultorio, o la misma calle
-- y colonia, o los recibe la misma persona en el mismo teléfono y el mismo número de calle (Av. Juárez 120 / Avenida Juárez 120).
create or replace function public.doctor_mismo_lugar(a jsonb, b jsonb)
returns boolean language sql immutable set search_path = public as $$
  select coalesce(a->>'cp' = b->>'cp', false)
     and (coalesce(a->>'para' = 'consultorio' and b->>'para' = 'consultorio', false)
          or (doctor_plano(a->>'calle') = doctor_plano(b->>'calle') and doctor_plano(a->>'colonia') = doctor_plano(b->>'colonia'))
          or (coalesce(a->>'telefono' = b->>'telefono', false) and doctor_plano(a->>'recibe') = doctor_plano(b->>'recibe')
              and substring(a->>'calle' from '[0-9]+') is not distinct from substring(b->>'calle' from '[0-9]+')));
$$;
create or replace function public.pedido_doctor_al_dia()
returns trigger language plpgsql set search_path = public as $$
declare v_otro text;
begin
  if new.cupon is not null and old.cupon is null then
    raise exception 'Los códigos no aplican a los pedidos de doctores.';
  end if;
  if new.receta_estado <> 'aceptada' and new.estado not in ('cancelado', 'enviado', 'entregado') then
    new.estado := 'esperando_receta';
  elsif new.estado in ('nuevo', 'esperando_receta') then
    new.estado := case when new.pagado or new.gratis then 'nuevo' else 'esperando_receta' end;
  end if;
  if new.guia is not null and new.guia is distinct from old.guia then
    select o.folio into v_otro from pedidos o
     where o.doctor = new.doctor and o.id <> new.id and not o.de_prueba and upper(o.guia) = upper(new.guia)
       and not doctor_mismo_lugar(o.datos->'entrega', new.datos->'entrega')
     order by o.creado desc limit 1;
    if v_otro is not null then
      raise exception 'Esa guía ya está en el pedido % (va a otra dirección): revisa que copiaste la guía correcta', v_otro;
    end if;
  end if;
  if new.estado = 'stl_listo' and old.estado is distinct from 'stl_listo' then
    new.receta_aplicada_en := null;
    new.envio_revisado_en := null;
  end if;
  if new.receta_aplicada_en is null and new.estado <> 'cancelado'
     and ((new.envio_revisado_en is not null and old.envio_revisado_en is null)
          or (new.estado in ('en_produccion', 'enviado') and old.estado is distinct from new.estado)) then
    raise exception 'El pedido % es de un doctor: antes confirma en el panel, pestaña Doctores, que el diseño ya lleva la receta.', new.folio;
  end if;
  return new;
end; $$;
drop trigger if exists pedidos_doctor_al_dia on public.pedidos;
create trigger pedidos_doctor_al_dia before update on public.pedidos
  for each row when (new.canal = 'doctor') execute function public.pedido_doctor_al_dia();
-- Si la diseñadora cambia los archivos de un diseño ya terminado, hay que volver a confirmar que llevan la receta.
create or replace function public.diseno_doctor_al_dia()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update pedidos set receta_aplicada_en = null, envio_revisado_en = null
   where id = new.pedido and canal = 'doctor' and receta_aplicada_en is not null and estado not in ('enviado', 'entregado', 'cancelado');
  return new;
end; $$;
drop trigger if exists disenos_doctor_al_dia on public.disenos;
create trigger disenos_doctor_al_dia after update on public.disenos
  for each row when (new.stl is distinct from old.stl or new.validado_en is distinct from old.validado_en) execute function public.diseno_doctor_al_dia();

-- ---------- 6) Para el panel (solo el servidor) ----------
-- Lo que el dueño leyó de un doctor antes de aprobarlo: si se registra otra vez mientras tanto, cambia.
create or replace function public.doctor_ficha_version(d public.doctores)
returns text language sql immutable set search_path = public as $$
  select md5(concat_ws('|', d.nombre, d.cedula, d.correo, d.whatsapp, d.especialidad, d.consultorio, d.direccion::text));
$$;

create or replace function public.doctores_panel()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'precios', jsonb_build_object('clasica', doctor_precio('clasica'), 'deportiva', doctor_precio('deportiva')),
    'publico', jsonb_build_object('clasica', precio_de('clasica'), 'deportiva', precio_de('deportiva')),
    'pagos_listos', coalesce((select valor <> '' from ajustes where clave = 'pagos_url'), false),
    'doctores', (select coalesce(jsonb_agg(jsonb_build_object(
          'id', d.id, 'creado', d.creado, 'estado', d.estado, 'nombre', d.nombre, 'cedula', d.cedula, 'especialidad', d.especialidad,
          'consultorio', d.consultorio, 'correo', d.correo, 'whatsapp', d.whatsapp, 'direccion', d.direccion, 'nota', d.nota, 'version', doctor_ficha_version(d),
          'tiene_clave', d.clave_hash is not null, 'ultimo_acceso', d.ultimo_acceso,
          'pedidos', (select count(*) from pedidos p where p.doctor = d.id and p.estado <> 'cancelado' and not p.de_prueba),
          'comprado', (select coalesce(sum(p.total_mxn), 0) from pedidos p where p.doctor = d.id and p.pagado and p.estado <> 'cancelado' and not p.de_prueba))
          order by d.creado desc), '[]'::jsonb) from doctores d),
    -- paso: por_revisar, devuelta, falta_pago (receta aceptada sin pagar), diseno_detenido (lo rechazó la diseñadora o falló la
    -- ficha: estado 'error_ficha'; lo que escribió la diseñadora va en diseno_nota), falta_aplicar (diseño listo, falta confirmar la receta) o en_curso.
    'pedidos', (select coalesce(jsonb_agg(jsonb_build_object(
          'id', p.id, 'folio', p.folio, 'creado', p.creado, 'producto', p.producto, 'total', p.total_mxn, 'pagado', p.pagado or p.gratis,
          'de_prueba', p.de_prueba, 'estado', p.estado, 'doctor', p.nombre, 'whatsapp', p.whatsapp, 'cliente', p.datos->'cliente',
          'talla', p.datos->'medidas'->>'talla_mx', 'uso', p.datos->'actividad'->>'uso', 'calzado', p.datos->'actividad'->>'calzado',
          'receta', p.datos->'receta', 'entrega', p.datos->'entrega', 'nota', p.receta_nota, 'receta_en', p.receta_en,
          'archivos', (select coalesce(jsonb_agg(jsonb_build_object('clave', a.key, 'pdf', a.value like '%.pdf') order by a.key), '[]'::jsonb) from jsonb_each_text(p.archivos) a),
          'aplicada_en', p.receta_aplicada_en, 'version', doctor_version(p),
          'diseno_nota', case when p.estado = 'requiere_revision' then
              (select nullif(btrim(d.notas), '') from disenos d where d.pedido = p.id order by d.version desc limit 1) end,
          'paso', case when p.receta_estado in ('por_revisar', 'devuelta') then p.receta_estado
                       when p.estado = 'esperando_receta' then 'falta_pago'
                       when p.estado in ('requiere_revision', 'error_ficha') then 'diseno_detenido'
                       when p.estado in ('stl_listo', 'en_produccion') and p.receta_aplicada_en is null then 'falta_aplicar'
                       else 'en_curso' end)
          order by (p.pagado or p.gratis) desc, p.creado), '[]'::jsonb)
        from pedidos p where p.canal = 'doctor' and p.estado not in ('cancelado', 'entregado')));
$$;

-- p_accion: 'aprobar', 'rechazar', 'suspender', 'liga' (otra liga de contraseña para uno ya aprobado) o 'whatsapp' (lo
-- escribió mal: el número correcto va en p_nota y se cambia también en sus pedidos sin entregar).
-- p_version: para 'aprobar', la «version» del doctor que se leyó (la da doctores_panel). Si ya cambió, no lo aprueba y lo dice.
-- Con 'aprobar' y 'liga' devuelve además «liga»: vale 7 días y una sola vez. Es la única vez que se ve. Con 'whatsapp', la
-- liga que ya se había mandado al número equivocado deja de servir; si el doctor la necesitaba, devuelve otra.
create or replace function public.doctor_decidir(p_id uuid, p_accion text, p_nota text default null, p_version text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v doctores%rowtype; v_secreto text;
begin
  select * into v from doctores where id = p_id for update;
  if not found then raise exception 'No existe ese doctor.'; end if;
  if p_accion in ('aprobar', 'liga') then
    if p_accion = 'liga' and v.estado <> 'aprobado' then raise exception 'Primero aprueba a este doctor.'; end if;
    if p_accion = 'aprobar' and v.estado = 'aprobado' then raise exception 'Este doctor ya está aprobado. Si necesita otra liga, toca «Hacer otra liga».'; end if;
    if p_accion = 'aprobar' and p_version is distinct from doctor_ficha_version(v) then
      raise exception 'Los datos de este doctor cambiaron mientras los revisabas. Vuelve a leerlos antes de aprobarlo.';
    end if;
    v_secreto := doctor_secreto();
    update doctores set estado = 'aprobado', decidido_en = case when v.estado = 'aprobado' then decidido_en else now() end,
           acceso_hash = doctor_huella(v_secreto), acceso_vence = now() + interval '7 days', intentos = 0, bloqueado_hasta = null
     where id = p_id returning * into v;
  elsif p_accion in ('rechazar', 'suspender') then
    update doctores set estado = case p_accion when 'rechazar' then 'rechazado' else 'suspendido' end, decidido_en = now(),
           nota = coalesce(nullif(btrim(left(coalesce(p_nota, ''), 500)), ''), nota), acceso_hash = null, acceso_vence = null
     where id = p_id returning * into v;
    delete from doctor_sesiones where doctor = p_id;
  elsif p_accion = 'whatsapp' then
    if doctor_telefono(p_nota) is null then raise exception 'Escribe el WhatsApp a 10 números.'; end if;
    if doctor_telefono(p_nota) = v.whatsapp then
      raise exception 'Ese ya es el WhatsApp de este doctor.%', case when v.estado = 'aprobado' and (v.clave_hash is null or v.acceso_vence > now())
        then ' Si todavía no le mandas su acceso, toca «' || case when v.clave_hash is null then 'Hacer otra liga' else 'Olvidó su contraseña' end || '»: la liga anterior puede ya no servir.' else '' end;
    end if;
    if v.estado = 'aprobado' and (v.clave_hash is null or v.acceso_vence > now()) then v_secreto := doctor_secreto(); end if;
    update doctores set whatsapp = doctor_telefono(p_nota), acceso_hash = case when v_secreto is not null then doctor_huella(v_secreto) end,
           acceso_vence = case when v_secreto is not null then now() + interval '7 days' end
     where id = p_id returning * into v;
    update pedidos set whatsapp = v.whatsapp where doctor = p_id and estado not in ('entregado', 'cancelado');
  else
    raise exception 'Acción no válida.';
  end if;
  return jsonb_build_object('id', v.id, 'estado', v.estado, 'nombre', v.nombre, 'whatsapp', v.whatsapp,
                            'liga', 'https://ortostep.com.mx/doctores/#liga=' || v_secreto);
end; $$;

-- p_accion: 'aceptar', 'devolver' (con la nota de qué corregir; también si el diseño está detenido), 'reintentar' (falló el
-- programa de fichas: vuelve a la fila de diseño) o 'aplicada' (el diseño terminado ya lleva la receta).
-- p_version: la «version» del pedido que se revisó (la da doctores_panel). Si ya cambió, no hace nada y lo dice.
create or replace function public.doctor_receta(p_pedido uuid, p_accion text, p_nota text default null, p_version text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v pedidos%rowtype; v_nota text := nullif(btrim(left(coalesce(p_nota, ''), 600)), '');
begin
  select * into v from pedidos where id = p_pedido and canal = 'doctor' for update;
  if not found then raise exception 'No existe ese pedido.'; end if;
  if v.estado = 'cancelado' then raise exception 'El pedido % está cancelado.', v.folio; end if;
  if p_version is distinct from doctor_version(v) then
    raise exception 'El pedido % cambió mientras lo revisabas. Vuelve a leerlo antes de decidir.', v.folio;
  end if;
  if p_accion in ('aceptar', 'devolver') then
    if v.estado <> 'esperando_receta' and not (p_accion = 'devolver' and v.estado in ('requiere_revision', 'error_ficha')) then
      raise exception 'El pedido % ya entró a diseño.', v.folio;
    end if;
    if p_accion = 'devolver' and v_nota is null then raise exception 'Escribe qué debe corregir el doctor.'; end if;
    if p_accion = 'aceptar' and v.receta_estado = 'devuelta' then raise exception 'Falta que el doctor corrija la receta del pedido %.', v.folio; end if;
    update pedidos set estado = 'esperando_receta', receta_estado = case p_accion when 'aceptar' then 'aceptada' else 'devuelta' end,
           receta_nota = case p_accion when 'devolver' then v_nota end, receta_en = now()
     where id = p_pedido returning * into v;
  elsif p_accion = 'reintentar' then
    if v.estado <> 'error_ficha' then raise exception 'El pedido % no necesita otro intento.', v.folio; end if;
    update pedidos set estado = 'nuevo' where id = p_pedido returning * into v;
  elsif p_accion = 'aplicada' then
    if v.estado not in ('stl_listo', 'en_produccion') then raise exception 'El diseño del pedido % todavía no está terminado.', v.folio; end if;
    update pedidos set receta_aplicada_en = now() where id = p_pedido returning * into v;
  else
    raise exception 'Acción no válida.';
  end if;
  return jsonb_build_object('folio', v.folio, 'estado', v.estado, 'receta_estado', v.receta_estado, 'pagado', v.pagado or v.gratis);
end; $$;

-- Dónde está un archivo de un pedido de doctor (para mostrarlo en el panel), o null.
create or replace function public.doctor_archivo(p_pedido uuid, p_clave text)
returns text language sql stable security definer set search_path = public as $$
  select archivos->>p_clave from pedidos where id = p_pedido and canal = 'doctor';
$$;

-- «¿Cómo va mi pedido?»: lo mismo que pedidos_por_whatsapp_v4 (v12) y además, en los pedidos de doctor que todavía no
-- entran a diseño, receta_estado ('por_revisar', 'devuelta' o 'aceptada').
create or replace function public.pedidos_por_whatsapp_v5(p_telefono text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x.e || jsonb_build_object('receta_estado', case when p.estado = 'esperando_receta' then p.receta_estado end) order by x.n), '[]'::jsonb)
    from jsonb_array_elements(pedidos_por_whatsapp_v4(p_telefono)) with ordinality as x(e, n)
    left join pedidos p on p.folio = x.e->>'folio';
$$;

-- ---------- 7) Permisos ----------
revoke all on public.doctores, public.doctor_sesiones from public, anon, authenticated;
grant select on public.doctores to service_role;
do $$
declare f text;
begin
  foreach f in array array['doctor_huella(text)', 'doctor_secreto()', 'doctor_precio(text)', 'doctor_telefono(text)', 'doctor_direccion(jsonb)',
    'doctor_numero(text, numeric, numeric, text)', 'doctor_receta_pie(jsonb)', 'doctor_receta_pie_texto(jsonb)', 'doctor_receta_texto(jsonb)',
    'doctor_de(text)', 'doctor_abrir_sesion(uuid, boolean)', 'doctor_pedido(public.pedidos)', 'doctor_archivos(uuid, jsonb)',
    'doctor_archivos_de(public.pedidos, jsonb)', 'doctor_pago_abierto(uuid)', 'doctor_version(public.pedidos)',
    'doctor_version_leida(public.pedidos)', 'doctor_ficha_version(public.doctores)', 'doctor_mismos_datos(jsonb, jsonb)',
    'doctor_armar_datos(public.doctores, text, jsonb, jsonb)', 'pedido_doctor_al_dia()', 'diseno_doctor_al_dia()'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
  end loop;
  -- (doctor_plano y doctor_mismo_lugar los usa el disparador de pedidos con los permisos de quien cambia el pedido.)
  foreach f in array array['doctor_plano(text)', 'doctor_mismo_lugar(jsonb, jsonb)', 'doctores_panel()', 'doctor_decidir(uuid, text, text, text)', 'doctor_receta(uuid, text, text, text)', 'doctor_archivo(uuid, text)',
    'pedidos_por_whatsapp_v5(text)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
  -- Lo que usa la página. Cada una revisa la sesión del doctor (menos registrarse, entrar y crear su contraseña).
  foreach f in array array['doctor_registrar(jsonb)', 'doctor_activar(text, text)', 'doctor_entrar(text, text, boolean)', 'doctor_salir(text)',
    'doctor_inicio(text)', 'doctor_crear_pedido(text, uuid, text, jsonb, jsonb)', 'doctor_corregir_pedido(text, uuid, jsonb, jsonb, text)',
    'doctor_cancelar_pedido(text, uuid)'] loop
    execute 'revoke all on function public.' || f || ' from public';
    execute 'grant execute on function public.' || f || ' to anon, authenticated, service_role';
  end loop;
end $$;

notify pgrst, 'reload schema';

-- Cómo quedó:
select (select count(*) from public.doctores) as doctores,
       (select count(*) from public.doctores where estado = 'pendiente') as por_aprobar,
       (select count(*) from public.pedidos where canal = 'doctor') as pedidos_de_doctores,
       (select coalesce(nullif(valor, ''), 'sin precio') from public.ajustes where clave = 'doctor_precio_clasica') as precio_clasica,
       (select coalesce(nullif(valor, ''), 'sin precio') from public.ajustes where clave = 'doctor_precio_deportiva') as precio_deportiva;
