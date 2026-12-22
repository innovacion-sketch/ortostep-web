-- ============================================================
-- ORTOSTEP — v11: logística (revisar, guía, enviado, entregado) y avisos automáticos por WhatsApp
-- Ejecuta este archivo completo en Supabase → SQL Editor → New query (+) → Run,
-- después de schema.sql, v3, v4, v5, v6, v7, v8, v9 y v10.
-- Se puede ejecutar varias veces sin dañar nada: NO pisa los ajustes que hayas editado ni borra avisos ni guías.
-- La v9 y la v10 reponen wa_tablero (el Resumen del panel) sin el cambio de aquí: si vuelves a ejecutar cualquiera
-- de los anteriores (y después la v10, como dice su cabecera), ejecuta también esta al final para dejar todo al día.
-- Si vuelves a ejecutar esta, después ejecuta otra vez la v12 (pedidos de Amazon): esta repone los avisos y la ficha
-- de logística sin lo de Amazon.
--
-- Qué crea:
--   · ajustes (pestaña Datos del panel): avisos_whatsapp (interruptor), plantilla_pedido_enviado y
--     plantilla_pedido_entregado (los HX… de Twilio) y dominios_rastreo (páginas de paquetería que se aceptan como
--     liga de rastreo).
--   · pedidos: columnas de envío: quién revisó los datos y cuándo (envio_revisado_*), nota, paquetería, guía,
--     liga de rastreo de la paquetería (rastreo_url), liga propia del cliente (rastreo_token → https://ortostep.com.mx/rastreo/…),
--     fecha y quién lo marcó enviado (enviado_en, enviado_por) y entregado (entregado_en, entregado_por).
--   · avisos: la cola de mensajes automáticos de WhatsApp al cliente: «tu pedido va en camino» (con su guía) y
--     «tu pedido se entregó» (con el video de usos y cuidados). El servicio del WhatsApp la revisa cada minuto y los
--     manda con las plantillas de Twilio. Solo el servidor (clave secreta) la puede leer.
--   · Para la página de logística (la usa el servicio del WhatsApp, nunca la página de venta):
--       logistica_pedidos, logistica_revisar, logistica_enviado, logistica_entregado.
--   · Para mandar los avisos: tomar_avisos, aviso_resultado, aviso_por_sid.
--   · rastreo_destino (a dónde lleva la liga https://ortostep.com.mx/rastreo/… que recibe el cliente) y
--     pedidos_por_whatsapp_v3 («¿cómo va mi pedido?» con paquetería y guía). La v2 de la v10 no cambia.
--   · wa_tablero (el Resumen del panel), igual que el de la v10, pero «personas nuevas» y «desde WhatsApp» cuentan
--     solo a quien escribió: los chats que abre un aviso automático no cuentan hasta que el cliente contesta.
--
-- Flujo: diseño terminado (stl_listo) → «Datos revisados» → paquetería y guía → enviado (aviso «va en camino»,
--        5 minutos después) → entregado (aviso de gracias, 30 minutos después). Los avisos solo salen de 9:00 a 20:00,
--        hora del centro de México: si toca de noche (o se encienden de noche, o el servicio estuvo caído), salen a
--        partir de las 9:00.
-- «Marcar enviado» solo sirve una vez: para cambiar la guía de un pedido en camino está «Corregir guía». Una guía no
-- se puede repetir en el pedido de otro cliente. Al cliente le llegan como máximo 2 avisos «va en camino» (el primero
-- y una corrección); si la guía se corrige otra vez, hay que avisarle por el chat.
-- La liga de rastreo de la paquetería solo se acepta si es de una página de paquetería de la lista dominios_rastreo
-- (pestaña Datos). Así nadie puede mandar al cliente a otra página desde la liga de ORTOSTEP.
-- Si cambias a mano en Supabase el estado de un pedido a 'enviado' (con guía) o 'entregado', también se crea su aviso.
-- Si lo regresas (por ejemplo, de enviado a en_produccion), sus avisos que aún no salen se cancelan.
-- Si le corriges el WhatsApp a un pedido, sus avisos que esperan salen al número nuevo, y los que no salieron por el
-- número (de los últimos 3 días) se vuelven a mandar.
-- Los pedidos de prueba (de_prueba) nunca generan avisos. El 2.º par de un 2x1 (-2) tampoco: el aviso del pedido
-- principal dice los dos folios («OS-… y OS-…-2 (2 pares)»). Si a un pedido ya enviado le quitas de_prueba, no se le
-- manda aviso (para no mandar avisos viejos): avísale por el chat.
--
-- Avisos automáticos: APAGADOS hasta que tú los enciendas (panel del WhatsApp, pestaña Datos, o aquí).
-- Mientras estén apagados, los avisos esperan en la cola, y los que cumplen 3 días sin salir se descartan (quedan como
-- «caducado»): al encenderlo no le llegan avisos viejos al cliente.
--   Encender (después de pegar en Datos los HX… de las plantillas aprobadas en Twilio):
--     update public.ajustes set valor = 'si' where clave = 'avisos_whatsapp';
--   Apagar:
--     update public.ajustes set valor = 'no' where clave = 'avisos_whatsapp';
--   Apagar solo uno de los dos avisos: deja vacía su plantilla (plantilla_pedido_enviado o plantilla_pedido_entregado).
-- Ver la cola:
--   select a.id, p.folio, a.tipo, a.estado, a.enviar_desde, a.intentos, a.error
--     from public.avisos a join public.pedidos p on p.id = a.pedido order by a.id desc;
-- Ver los pedidos en camino:
--   select folio, nombre, paqueteria, guia, enviado_en, enviado_por from public.pedidos where estado = 'enviado' order by enviado_en;
-- ============================================================

-- ---------- 1) Columnas nuevas en pedidos ----------
alter table public.pedidos add column if not exists envio_revisado_en  timestamptz;   -- «Datos revisados» antes de hacer la guía
alter table public.pedidos add column if not exists envio_revisado_por text;
alter table public.pedidos add column if not exists envio_nota         text;
alter table public.pedidos add column if not exists paqueteria         text;
alter table public.pedidos add column if not exists guia               text;
alter table public.pedidos add column if not exists rastreo_url        text;          -- liga de rastreo de la paquetería (opcional)
alter table public.pedidos add column if not exists rastreo_token      text;          -- https://ortostep.com.mx/rastreo/<token>
alter table public.pedidos add column if not exists enviado_en         timestamptz;
alter table public.pedidos add column if not exists enviado_por        text;
alter table public.pedidos add column if not exists entregado_en       timestamptz;
alter table public.pedidos add column if not exists entregado_por      text;
create unique index if not exists pedidos_rastreo_token on public.pedidos (rastreo_token) where rastreo_token is not null;

do $$ begin
  -- La liga a la que se manda al cliente: solo https (nunca javascript: ni http).
  if not exists (select 1 from pg_constraint where conname = 'pedidos_rastreo_url_https') then
    alter table public.pedidos add constraint pedidos_rastreo_url_https
      check (rastreo_url is null or (length(rastreo_url) <= 500 and rastreo_url ~ '^https://[^/\s<>"]+[^\s<>"]*$'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'pedidos_rastreo_token_valido') then
    alter table public.pedidos add constraint pedidos_rastreo_token_valido
      check (rastreo_token is null or rastreo_token ~ '^[0-9a-f]{16,64}$');
  end if;
  -- El interruptor: si o no.
  if not exists (select 1 from pg_constraint where conname = 'ajustes_avisos_whatsapp_valido') then
    alter table public.ajustes add constraint ajustes_avisos_whatsapp_valido
      check (clave <> 'avisos_whatsapp' or valor in ('si', 'no'));
  end if;
  -- Las plantillas: vacío o el Content SID de Twilio (HX y 32 letras o números en minúscula).
  if not exists (select 1 from pg_constraint where conname = 'ajustes_plantilla_valida') then
    alter table public.ajustes add constraint ajustes_plantilla_valida
      check (clave not like 'plantilla\_%' or valor = '' or valor ~ '^HX[0-9a-f]{32}$');
  end if;
  -- Las páginas de paquetería: dominios en minúsculas (dhl.com, fedex.com…) separados por comas; vacío: ninguna.
  if not exists (select 1 from pg_constraint where conname = 'ajustes_dominios_rastreo_valido') then
    alter table public.ajustes add constraint ajustes_dominios_rastreo_valido
      check (clave <> 'dominios_rastreo' or valor ~ '^[ ,]*([a-z0-9-]+(\.[a-z0-9-]+)+[ ,]*)*$');
  end if;
end $$;

-- ---------- 2) Ajustes (los editas en el panel del WhatsApp, pestaña Datos) ----------
insert into public.ajustes (clave, valor, descripcion, publico, orden) values
  ('avisos_whatsapp', 'no', 'Escribe si o no. Con si, el WhatsApp le avisa solo al cliente cuando su pedido sale (con su paquetería y su guía) y cuando se entrega (con el video de usos y cuidados), de 9:00 a 20:00. Con no, no se manda nada y los avisos esperan (después de 3 días se descartan). Antes de encenderlo, pega abajo las plantillas aprobadas en Twilio.', false, 70),
  ('plantilla_pedido_enviado', '', 'Content SID de la plantilla ortostep_pedido_enviado de Twilio («tu pedido va en camino»). Empieza con HX. Vacío: ese aviso no se manda.', false, 71),
  ('plantilla_pedido_entregado', '', 'Content SID de la plantilla ortostep_pedido_entregado de Twilio («tu pedido se entregó», con el video). Empieza con HX. Vacío: ese aviso no se manda.', false, 72),
  ('dominios_rastreo', 'dhl.com, dhl.com.mx, fedex.com, estafeta.com, ups.com, paquetexpress.com.mx, redpack.com.mx, 99minutos.com, enviosinternacionales.com',
   'Páginas de paquetería que se aceptan como liga de rastreo en la página de logística, separadas por comas (también valen sus subdominios, como www.dhl.com). Si usan otra paquetería, agrega aquí su página (solo el dominio, por ejemplo paqueteria.com.mx). Una liga de otra página no se acepta: el cliente ve la paquetería y el número de guía.', false, 73)
on conflict (clave) do nothing;

-- ---------- 3) La cola de avisos ----------
-- clave: para no repetir el mismo aviso. En pedido_enviado es la guía (si la corrigen, es otro aviso); en pedido_entregado, '1'.
-- variables: las {{1}}, {{2}}… de la plantilla de Twilio, ya limpias (sin saltos de línea ni espacios de más).
-- Estados: pendiente → enviando (lo tomó el servicio) → enviado | fallido.  cancelado: el pedido cambió antes de que
-- saliera.  caducado: esperó más de 3 días (avisos apagados o sin plantilla).
create table if not exists public.avisos (
  id            bigserial primary key,
  pedido        uuid not null references public.pedidos(id) on delete cascade,
  tipo          text not null check (tipo in ('pedido_enviado', 'pedido_entregado', 'reporte_diseno')),
  clave         text not null,
  telefono      text check (telefono ~ '^\+[0-9]{8,15}$'),
  variables     jsonb not null default '{}'::jsonb,
  estado        text not null default 'pendiente'
                check (estado in ('pendiente', 'enviando', 'enviado', 'fallido', 'cancelado', 'caducado')),
  enviar_desde  timestamptz not null default now(),
  intentos      integer not null default 0,
  twilio_sid    text,
  error         text,
  creado        timestamptz not null default now(),
  tomado_en     timestamptz,
  enviado_en    timestamptz,
  unique (pedido, tipo, clave)
);
alter table public.avisos enable row level security;
create index if not exists avisos_por_mandar on public.avisos (enviar_desde) where estado in ('pendiente', 'enviando');
create index if not exists avisos_del_pedido on public.avisos (pedido, tipo, id desc);
create unique index if not exists avisos_sid on public.avisos (twilio_sid) where twilio_sid is not null;

-- ---------- 4) Ayudantes (solo los usan las funciones de aquí) ----------
-- Un texto para una variable de plantilla: sin saltos de línea, tabuladores ni espacios repetidos (regla de WhatsApp),
-- sin caracteres invisibles y de p_max letras como máximo. null si queda vacío.
create or replace function public.aviso_limpio(p_texto text, p_max integer default 60)
returns text language sql immutable set search_path = public as $$
  select nullif(btrim(left(btrim(regexp_replace(
           regexp_replace(coalesce(p_texto, ''), '[\u200b-\u200d\u2060\ufeff]', '', 'g'),
           '[[:cntrl:]\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+', ' ', 'g')), greatest(coalesce(p_max, 60), 1))), '');
$$;

-- «Hola {{1}}»: el primer nombre, con mayúscula inicial. Se salta abreviaturas y títulos («Ma. Guadalupe» → Guadalupe,
-- «J. Carmen» → Carmen, «Dr. Juan» → Juan): palabras que terminan en punto, de 1 o 2 letras, o sr, sra, lic, ing…
-- Si solo hay de esas, la primera. Sin nombre: 'cliente'. (La página de logística hace lo mismo: primerNombre en logistica.js.)
create or replace function public.aviso_primer_nombre(p_nombre text)
returns text language sql immutable set search_path = public as $$
  with w as (
    select t.n, t.w as original, regexp_replace(t.w, '^[^[:alpha:]]+|[^[:alpha:]]+$', '', 'g') as limpia
      from regexp_split_to_table(coalesce(aviso_limpio(p_nombre, 200), ''), ' ') with ordinality as t(w, n)
     where t.w ~ '[[:alpha:]]'
  )
  select coalesce(
    (select left(initcap(w.limpia), 30) from w
      where w.original !~ '\.$' and length(regexp_replace(w.limpia, '[^[:alpha:]]', '', 'g')) >= 3
        and lower(w.limpia) not in ('sra', 'srta', 'lic', 'ing', 'mtro', 'mtra', 'prof', 'profa', 'arq')
      order by w.n limit 1),
    (select left(initcap(w.limpia), 30) from w order by w.n limit 1),
    'cliente');
$$;

-- El número para Twilio. México (10 dígitos, como lo guarda la página): +521 y los 10 dígitos (también si viene
-- como +52 o +521 y 10 dígitos: así es como llegan los mensajes de México y no se abre otro chat).
-- Si ya viene con otra lada internacional ('+…'), tal cual (solo dígitos). null si no es un número válido.
create or replace function public.aviso_telefono(p_whatsapp text)
returns text language sql immutable set search_path = public as $$
  select case
           when d ~ '^521?[0-9]{10}$' then '+521' || right(d, 10)
           when btrim(coalesce(p_whatsapp, '')) like '+%' then case when d ~ '^[0-9]{8,15}$' then '+' || d end
           when d ~ '^[0-9]{10}$' then '+521' || d
         end
    from (select regexp_replace(coalesce(p_whatsapp, ''), '[^0-9]', '', 'g') as d) x;
$$;

-- Horario de día: de 9:00 a 20:00, hora del centro de México. Si p_cuando cae fuera, las 9:00 del día que sigue.
create or replace function public.aviso_horario(p_cuando timestamptz)
returns timestamptz language plpgsql stable set search_path = public as $$
declare v_local timestamp := p_cuando at time zone 'America/Mexico_City';
begin
  if v_local::time < time '09:00' then
    return (v_local::date + time '09:00') at time zone 'America/Mexico_City';
  elsif v_local::time > time '20:00' then
    return ((v_local::date + 1) + time '09:00') at time zone 'America/Mexico_City';
  end if;
  return p_cuando;
end; $$;

-- ¿Es horario de día (de 9:00 a 20:00 del centro de México)? tomar_avisos no manda nada fuera de ese horario.
create or replace function public.aviso_de_dia(p_cuando timestamptz)
returns boolean language sql stable set search_path = public as $$
  select aviso_horario(p_cuando) = p_cuando;
$$;

-- ¿La liga de rastreo es de una página de paquetería de la lista dominios_rastreo (pestaña Datos)? Solo https, sin
-- usuario ni puerto («https://dhl.com@otra.com» no vale) y con el dominio exacto o un subdominio (www.dhl.com).
create or replace function public.rastreo_liga_permitida(p_url text)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((
    select exists (select 1 from regexp_split_to_table(coalesce(s.valor, ''), '[ ,]+') as d(dominio)
                    where d.dominio ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'
                      and (h.host = d.dominio or right(h.host, length(d.dominio) + 1) = '.' || d.dominio))
      from (select lower(substring(p_url from '^https://([^/?#]*)')) as host) h
      left join ajustes s on s.clave = 'dominios_rastreo'
     where length(p_url) <= 500 and p_url ~ '^https://[^/?#\s<>"]+([/?#][^\s<>"]*)?$'
       and h.host ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'), false);
$$;

-- «tu pedido {{2}}»: el folio; en un 2x1 cuyo 2.º par sale con él, «OS-… y OS-…-2 (2 pares)».
-- (El -2 sale con el principal si su diseño ya terminó: la misma regla del disparador de la v10.)
create or replace function public.aviso_folios(p_pedido uuid)
returns text language sql stable security definer set search_path = public as $$
  select case when h.folio is not null then p.folio || ' y ' || h.folio || ' (2 pares)' else p.folio end
    from pedidos p
    left join pedidos h on h.pedido_principal = p.id and p.producto2 is not null
                       and h.estado in ('stl_listo', 'disenado', 'en_produccion', 'enviado', 'entregado')
   where p.id = p_pedido;
$$;

-- ---------- 5) Fechas y liga de rastreo al día (también si cambias el pedido a mano) ----------
-- Al poner una guía, el pedido recibe su liga propia (rastreo_token) si no la tenía.
-- enviado_en y entregado_en se llenan al pasar a 'enviado' o 'entregado'; si el pedido se regresa, se borran.
create or replace function public.pedido_envio_al_dia()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if nullif(btrim(coalesce(new.guia, '')), '') is not null and new.rastreo_token is null then
    new.rastreo_token := replace(gen_random_uuid()::text, '-', '');
  end if;
  if new.estado is distinct from old.estado then
    if new.estado = 'enviado' then
      new.enviado_en := coalesce(new.enviado_en, now());
      new.entregado_en := null;
    elsif new.estado = 'entregado' then
      new.entregado_en := coalesce(new.entregado_en, now());
    else
      new.enviado_en := null;
      new.entregado_en := null;
    end if;
  end if;
  return new;
end; $$;
drop trigger if exists pedidos_envio_al_dia on public.pedidos;
create trigger pedidos_envio_al_dia before update on public.pedidos
  for each row when (old.estado is distinct from new.estado or (new.guia is not null and new.rastreo_token is null))
  execute function public.pedido_envio_al_dia();

-- ---------- 6) Los avisos nacen y se cancelan solos con el estado del pedido ----------
-- Solo pedidos principales (el -2 va dentro del aviso del principal) y nunca los de prueba.
--   · pasa a 'enviado' con guía (o le corrigen la guía o la paquetería) → aviso pedido_enviado, clave = la guía,
--     5 minutos después (en horario de día). Uno pendiente con otra guía se cancela: la guía se corrigió antes de salir.
--   · pasa a 'entregado' → aviso pedido_entregado, 30 minutos después (en horario de día). El de «va en camino» que
--     aún no salía se cancela.
--   · sale de enviado o entregado (se regresa, se cancela o se marca de prueba) → sus avisos pendientes se cancelan.
--   · le corrigen el WhatsApp → sus avisos pendientes van al número nuevo, y los que fallaron (de los últimos 3 días,
--     si el pedido sigue en ese paso) vuelven a la cola con el número nuevo.
-- Un aviso cancelado o caducado vuelve a la cola si el pedido vuelve a ese mismo paso (por ejemplo, regresan la guía
-- de antes). Uno que ya se mandó no se repite. Si ya salieron 2 avisos «va en camino» con otras guías, el de una
-- guía nueva nace cancelado (para no llenarle el WhatsApp al cliente): se le avisa por el chat.
create or replace function public.pedido_avisos_al_dia()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_tel    text;
  v_vars   jsonb;
  v_desde  timestamptz;
  v_estado text;
  v_error  text;
begin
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
drop trigger if exists pedidos_avisos_envio on public.pedidos;
create trigger pedidos_avisos_envio after update on public.pedidos
  for each row when (new.pedido_principal is null and (
       old.estado is distinct from new.estado or old.guia is distinct from new.guia
    or old.paqueteria is distinct from new.paqueteria or old.rastreo_token is distinct from new.rastreo_token
    or old.de_prueba is distinct from new.de_prueba or old.whatsapp is distinct from new.whatsapp))
  execute function public.pedido_avisos_al_dia();

-- ---------- 7) Página de logística ----------
-- Errores: todos los que lanzan estas funciones son mensajes para la persona de logística (en español sencillo).

-- El pedido principal de un folio (con espacios o en minúsculas también). Error claro si no existe o si es un -2.
create or replace function public.logistica_principal(p_folio text)
returns uuid language plpgsql stable security definer set search_path = public as $$
declare
  v_folio text := upper(btrim(coalesce(p_folio, '')));
  v_id uuid;
  v_principal uuid;
begin
  if v_folio = '' then
    raise exception 'Falta el folio del pedido';
  end if;
  select id, pedido_principal into v_id, v_principal from pedidos where folio = v_folio;
  if v_id is null then
    raise exception 'No existe el pedido %', v_folio;
  end if;
  if v_principal is not null then
    raise exception 'El folio % es el 2.º par de un 2x1: usa el folio del pedido principal (%)',
      v_folio, (select folio from pedidos where id = v_principal);
  end if;
  return v_id;
end; $$;

-- Quién hace el paso: obligatorio, hasta 60 letras.
create or replace function public.logistica_quien(p_quien text)
returns text language plpgsql immutable set search_path = public as $$
declare v text := aviso_limpio(p_quien, 1000);
begin
  if v is null then
    raise exception 'Escribe tu nombre (quién hace este paso)';
  end if;
  if length(v) > 60 then
    raise exception 'Tu nombre puede tener hasta 60 letras';
  end if;
  return v;
end; $$;

-- Lo que debe cumplir cualquier pedido para revisarlo o enviarlo: no cancelado y pagado (o cortesía).
create or replace function public.logistica_exigir_activo(p_id uuid)
returns void language plpgsql stable security definer set search_path = public as $$
declare v pedidos%rowtype;
begin
  select * into v from pedidos where id = p_id;
  if v.estado = 'cancelado' then
    raise exception 'El pedido % está cancelado', v.folio;
  end if;
  if not (v.pagado or v.gratis) then
    raise exception 'El pedido % no está pagado. Se envía cuando el pago esté confirmado', v.folio;
  end if;
end; $$;

-- En un 2x1, el 2.º par (-2) también tiene que tener su diseño terminado: los dos pares salen juntos.
create or replace function public.logistica_exigir_pares(p_id uuid)
returns void language plpgsql stable security definer set search_path = public as $$
declare v pedidos%rowtype; v_h pedidos%rowtype;
begin
  select * into v from pedidos where id = p_id;
  if v.producto2 is null then
    return;
  end if;
  select * into v_h from pedidos where pedido_principal = p_id;
  if not found then
    raise exception 'No se encontró el 2.º par del pedido %', v.folio;
  end if;
  if v_h.estado = 'cancelado' then
    raise exception 'El 2.º par (folio %) está cancelado. Si el cliente lleva 1 solo par, quítale el 2.º par al pedido %; si no, reactívalo', v_h.folio, v.folio;
  end if;
  if v_h.estado not in ('stl_listo', 'en_produccion', 'enviado', 'entregado') then
    raise exception 'Falta terminar el diseño del 2.º par (folio %)', v_h.folio;
  end if;
end; $$;

-- Todo lo que la página de logística muestra de un pedido. seccion: en qué pestaña va (null: en ninguna).
-- Solo lo que logística necesita: nombre, WhatsApp, dirección de entrega, productos, talla y color (sin mediciones ni archivos).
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

-- La lista de la página de logística, por pestañas. Solo pedidos principales, pagados o de cortesía, sin cancelados;
-- sin los de prueba, salvo que se pidan. Entregados: los de los últimos 30 días.
--   en_diseno         → todavía se diseña (alguno de sus pares). Solo para que se vea qué viene.
--   por_revisar       → diseño terminado; falta «Datos revisados».
--   listos_para_guia  → revisados; falta la guía.
--   en_camino         → enviados.
--   entregados        → entregados.
-- avisos: si los mensajes automáticos están encendidos y qué plantillas faltan (sin mostrar los HX).
create or replace function public.logistica_pedidos(p_incluir_pruebas boolean default false)
returns jsonb language sql stable security definer set search_path = public as $$
  with f as (
    select logistica_ficha(p.id) as j, p.folio, p.creado, p.enviado_en, coalesce(p.entregado_en, p.enviado_en, p.creado) as cuando
      from pedidos p
     where p.pedido_principal is null and p.estado <> 'cancelado' and (p.pagado or p.gratis)
       and (coalesce(p_incluir_pruebas, false) or not p.de_prueba)
       and (p.estado <> 'entregado' or coalesce(p.entregado_en, p.enviado_en, p.creado) > now() - interval '30 days')
  )
  select jsonb_build_object(
    'generado', now(),
    'avisos', jsonb_build_object(
      'encendidos', coalesce((select valor = 'si' from ajustes where clave = 'avisos_whatsapp'), false),
      'plantilla_pedido_enviado', coalesce((select valor <> '' from ajustes where clave = 'plantilla_pedido_enviado'), false),
      'plantilla_pedido_entregado', coalesce((select valor <> '' from ajustes where clave = 'plantilla_pedido_entregado'), false)),
    'en_diseno',        coalesce((select jsonb_agg(j order by creado, folio) from f where j->>'seccion' = 'en_diseno'), '[]'::jsonb),
    'por_revisar',      coalesce((select jsonb_agg(j order by creado, folio) from f where j->>'seccion' = 'por_revisar'), '[]'::jsonb),
    'listos_para_guia', coalesce((select jsonb_agg(j order by creado, folio) from f where j->>'seccion' = 'listos_para_guia'), '[]'::jsonb),
    'en_camino',        coalesce((select jsonb_agg(j order by enviado_en nulls first, creado, folio) from f where j->>'seccion' = 'en_camino'), '[]'::jsonb),
    'entregados',       coalesce((select jsonb_agg(j order by cuando desc, folio) from f where j->>'seccion' = 'entregados'), '[]'::jsonb));
$$;

-- «Datos revisados»: nombre, dirección, teléfono, productos y pares están bien; ya se puede hacer la guía.
-- Se puede repetir (queda quién revisó la última vez y su nota). Devuelve el pedido como logistica_ficha.
create or replace function public.logistica_revisar(p_folio text, p_quien text, p_nota text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id    uuid := logistica_principal(p_folio);
  v_quien text := logistica_quien(p_quien);
  v_p     pedidos%rowtype;
begin
  select * into v_p from pedidos where id = v_id for update;
  perform logistica_exigir_activo(v_id);
  if v_p.estado = 'enviado' then
    raise exception 'El pedido % ya se envió', v_p.folio;
  elsif v_p.estado = 'entregado' then
    raise exception 'El pedido % ya se entregó', v_p.folio;
  elsif v_p.estado not in ('stl_listo', 'en_produccion') then
    raise exception 'Falta terminar el diseño del pedido %', v_p.folio;
  end if;
  perform logistica_exigir_pares(v_id);
  update pedidos set envio_revisado_en = now(), envio_revisado_por = v_quien,
         envio_nota = nullif(btrim(left(coalesce(p_nota, ''), 500)), '')
   where id = v_id;
  return logistica_ficha(v_id);
end; $$;

-- Marcar enviado con su paquetería y su guía (p_corregir = false), o corregirlas en un pedido que ya está en camino
-- (p_corregir = true: se conserva la fecha de envío).
--   «Marcar enviado» en un pedido que ya está enviado: con la misma guía no cambia nada (por ejemplo, se repitió por
--   un corte de red); con otra guía es un error que dice quién lo marcó y con qué guía (dos personas compraron dos guías).
--   p_guia: de 4 a 40 letras sin acento, números y guiones (los espacios se quitan). No puede estar ya en el pedido de
--           otro cliente (otro WhatsApp); sí en otro pedido del mismo cliente (van en el mismo paquete).
--   p_paqueteria: de 2 a 40 letras, números, espacios, & o guiones (sin puntos ni diagonales: no puede ser una liga).
--   p_rastreo_url: opcional; si viene, https:// de una página de la lista dominios_rastreo.
-- Devuelve el pedido como logistica_ficha.
-- (Antes no tenía p_corregir: se borra la versión de 5 datos para que no queden dos.)
drop function if exists public.logistica_enviado(text, text, text, text, text);
create or replace function public.logistica_enviado(p_folio text, p_paqueteria text, p_guia text,
                                                    p_rastreo_url text default null, p_quien text default null,
                                                    p_corregir boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id    uuid := logistica_principal(p_folio);
  v_quien text := logistica_quien(p_quien);
  v_p     pedidos%rowtype;
  v_paq   text := aviso_limpio(p_paqueteria, 1000);
  v_guia  text := regexp_replace(coalesce(p_guia, ''), '[\s\u00a0\u200b-\u200d\u2060\ufeff]', '', 'g');
  v_url   text := nullif(btrim(coalesce(p_rastreo_url, '')), '');
  v_otro  text;
begin
  select * into v_p from pedidos where id = v_id for update;
  perform logistica_exigir_activo(v_id);
  if v_p.estado = 'entregado' then
    raise exception 'El pedido % ya se entregó: ya no se puede cambiar la guía', v_p.folio;
  end if;
  if coalesce(p_corregir, false) then
    if v_p.estado <> 'enviado' then
      raise exception 'El pedido % ya no está en camino: actualiza la lista', v_p.folio;
    end if;
  elsif v_p.estado = 'enviado' then
    if upper(v_guia) = upper(coalesce(v_p.guia, '')) then
      return logistica_ficha(v_id);
    end if;
    raise exception 'El pedido % ya lo marcó enviado % el % con la guía % (%). Si hay que cambiarla, usa «Corregir guía» en «En camino»',
      v_p.folio, coalesce(v_p.enviado_por, 'alguien'),
      coalesce(to_char(v_p.enviado_en at time zone 'America/Mexico_City', 'DD/MM/YYYY "a las" HH24:MI'), 'día sin anotar'),
      coalesce(v_p.guia, 'sin guía'), coalesce(v_p.paqueteria, 'sin paquetería');
  else
    if v_p.estado not in ('stl_listo', 'en_produccion') then
      raise exception 'Falta terminar el diseño del pedido %', v_p.folio;
    end if;
    if v_p.envio_revisado_en is null then
      raise exception 'Primero revisa los datos del pedido % (botón «Datos revisados»)', v_p.folio;
    end if;
    perform logistica_exigir_pares(v_id);
  end if;
  if v_paq is null or length(v_paq) < 2 or length(v_paq) > 40 or v_paq !~ '[[:alpha:]]' then
    raise exception 'Escribe la paquetería (de 2 a 40 letras)';
  end if;
  if v_paq !~ '^[[:alpha:][:digit:] &-]+$' then
    raise exception 'La paquetería solo lleva letras, números, espacios, & o guiones (sin puntos, diagonales ni ligas)';
  end if;
  if v_guia !~ '^[A-Za-z0-9][A-Za-z0-9-]{2,38}[A-Za-z0-9]$' then
    raise exception 'El número de guía debe tener de 4 a 40 caracteres: solo letras sin acento, números y guiones (sin puntos ni diagonales)';
  end if;
  if v_url is not null and (length(v_url) > 500 or v_url !~ '^https://[^/\s<>"]+[^\s<>"]*$') then
    raise exception 'La liga de rastreo debe empezar con https:// (o déjala vacía)';
  end if;
  if v_url is not null and not rastreo_liga_permitida(v_url) then
    raise exception 'La liga de rastreo debe ser de la página de la paquetería (%). Si no la tienes, déjala vacía: el cliente verá la paquetería y el número de guía',
      coalesce(nullif(btrim(regexp_replace((select valor from ajustes where clave = 'dominios_rastreo'), '[ ,]+', ', ', 'g'), ', '), ''),
               'no hay ninguna en la lista dominios_rastreo');
  end if;
  -- La misma guía en el pedido de otro cliente: casi siempre es la guía del pedido anterior que seguía copiada.
  select o.folio into v_otro from pedidos o
   where o.id <> v_id and o.pedido_principal is null and not o.de_prueba and upper(o.guia) = upper(v_guia)
     and right(regexp_replace(coalesce(o.whatsapp, ''), '[^0-9]', '', 'g'), 10)
         is distinct from right(regexp_replace(coalesce(v_p.whatsapp, ''), '[^0-9]', '', 'g'), 10)
   order by o.creado desc limit 1;
  if v_otro is not null then
    raise exception 'Esa guía ya está en el pedido % (de otro cliente): revisa que copiaste la guía correcta', v_otro;
  end if;
  update pedidos set paqueteria = v_paq, guia = v_guia, rastreo_url = v_url,
         rastreo_token = coalesce(rastreo_token, replace(gen_random_uuid()::text, '-', '')),
         enviado_en = case when estado = 'enviado' then coalesce(enviado_en, now()) else now() end,
         enviado_por = v_quien, estado = 'enviado'
   where id = v_id;
  return logistica_ficha(v_id);
end; $$;

-- Marcar entregado (solo si está enviado). Si ya estaba entregado, no cambia nada y lo devuelve igual.
create or replace function public.logistica_entregado(p_folio text, p_quien text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_id    uuid := logistica_principal(p_folio);
  v_quien text := logistica_quien(p_quien);
  v_p     pedidos%rowtype;
begin
  select * into v_p from pedidos where id = v_id for update;
  if v_p.estado = 'entregado' then
    return logistica_ficha(v_id);
  end if;
  perform logistica_exigir_activo(v_id);
  if v_p.estado <> 'enviado' then
    raise exception 'El pedido % todavía no está marcado como enviado', v_p.folio;
  end if;
  update pedidos set estado = 'entregado', entregado_en = now(), entregado_por = v_quien where id = v_id;
  return logistica_ficha(v_id);
end; $$;

-- ---------- 8) Mandar los avisos (los usa el servicio del WhatsApp cada minuto) ----------
-- Toma hasta p_limite avisos que ya toca mandar y los marca 'enviando'. Antes:
--   · los pendientes de hace más de 3 días pasan a 'caducado' (no se mandan avisos viejos al encender);
--   · con el interruptor apagado no toma nada;
--   · fuera del horario de día (de 9:00 a 20:00 del centro de México) no toma nada: lo que ya tocaba sale a las 9:00;
--   · solo toma los tipos que tienen su plantilla (Content SID) en ajustes;
--   · retoma los 'enviando' de hace más de 15 minutos (el servicio se cayó a media entrega), hasta 3 intentos;
--   · si el pedido ya no está en ese paso (por ejemplo, se regresó de enviado) o ahora es de prueba, lo cancela.
create or replace function public.tomar_avisos(p_limite integer default 10)
returns table (id bigint, tipo text, telefono text, variables jsonb, content_sid text, nombre text, folio text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  r record;
  v_motivo text;
begin
  update avisos a set estado = 'caducado',
         error = 'No se mandó en 3 días (los avisos automáticos estaban apagados o faltaba la plantilla)'
   where a.estado = 'pendiente' and a.creado < now() - interval '3 days';
  update avisos a set estado = 'fallido', error = 'No se supo si llegó: el servicio no confirmó el envío'
   where a.estado = 'enviando' and a.creado < now() - interval '3 days'
     and coalesce(a.tomado_en, a.creado) < now() - interval '15 minutes';   -- uno recién tomado aún puede salir bien
  if coalesce((select s.valor from ajustes s where s.clave = 'avisos_whatsapp'), 'no') <> 'si' then
    return;
  end if;
  if not aviso_de_dia(now()) then
    return;
  end if;
  for r in
    select a.id as aid, a.tipo as atipo, a.telefono as atel, a.variables as avars, a.estado as aestado, a.intentos as aintentos,
           a.clave as aclave, s.valor as asid, coalesce(p.nombre, p.datos->>'nombre') as pnombre, p.folio as pfolio,
           p.estado as pestado, p.guia as pguia, p.de_prueba as pprueba
      from avisos a
      join ajustes s on s.clave = 'plantilla_' || a.tipo and s.valor <> ''
      join pedidos p on p.id = a.pedido
     where (a.estado = 'pendiente' and a.enviar_desde <= now())
        or (a.estado = 'enviando' and coalesce(a.tomado_en, a.creado) < now() - interval '15 minutes')
     order by a.enviar_desde, a.id
     limit greatest(1, least(coalesce(p_limite, 10), 50))
     for update of a skip locked
  loop
    v_motivo := case
      when r.pprueba then 'El pedido es de prueba'
      when r.atipo = 'pedido_enviado' and (r.pestado <> 'enviado' or r.pguia is distinct from r.aclave)
        then 'El pedido ya no está enviado con esa guía'
      when r.atipo = 'pedido_entregado' and r.pestado <> 'entregado' then 'El pedido ya no está entregado'
    end;
    if v_motivo is not null then
      update avisos set estado = 'cancelado', error = v_motivo where avisos.id = r.aid;
      continue;
    end if;
    if r.aestado = 'enviando' and r.aintentos >= 3 then
      update avisos set estado = 'fallido', error = 'Se intentó 3 veces y no se supo si llegó' where avisos.id = r.aid;
      continue;
    end if;
    if r.atel is null then
      update avisos set estado = 'fallido', error = 'El pedido no tiene un número de WhatsApp válido' where avisos.id = r.aid;
      continue;
    end if;
    update avisos set estado = 'enviando', tomado_en = now(), intentos = intentos + 1 where avisos.id = r.aid;
    id := r.aid; tipo := r.atipo; telefono := r.atel; variables := r.avars; content_sid := r.asid;
    nombre := r.pnombre; folio := r.pfolio;
    return next;
  end loop;
end; $$;

-- Lo que contestó Twilio al mandar un aviso que estaba 'enviando'.
--   p_ok = true  → 'enviado' (con su twilio_sid).
--   p_ok = false → vuelve a 'pendiente' 10 minutos después (en horario de día), hasta 3 intentos; después, 'fallido'.
--                  Con p_definitivo = true (un error que no se arregla reintentando, por ejemplo un número que no
--                  tiene WhatsApp), 'fallido' de una vez.
-- Devuelve {id, estado, intentos, cambio}. Si el aviso ya no estaba 'enviando', no cambia nada (cambio = false).
create or replace function public.aviso_resultado(p_id bigint, p_ok boolean, p_twilio_sid text default null,
                                                  p_error text default null, p_definitivo boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v avisos%rowtype;
begin
  select * into v from avisos where id = p_id for update;
  if not found then
    raise exception 'No existe el aviso %', p_id;
  end if;
  if v.estado <> 'enviando' then
    return jsonb_build_object('id', v.id, 'estado', v.estado, 'intentos', v.intentos, 'cambio', false);
  end if;
  if coalesce(p_ok, false) then
    update avisos set estado = 'enviado', enviado_en = now(), twilio_sid = nullif(btrim(coalesce(p_twilio_sid, '')), ''), error = null
     where id = p_id returning * into v;
  elsif v.intentos < 3 and not coalesce(p_definitivo, false) then
    update avisos set estado = 'pendiente', enviar_desde = aviso_horario(now() + interval '10 minutes'),
           error = left(coalesce(nullif(btrim(p_error), ''), 'Twilio no aceptó el mensaje'), 500)
     where id = p_id returning * into v;
  else
    update avisos set estado = 'fallido', error = left(coalesce(nullif(btrim(p_error), ''), 'Twilio no aceptó el mensaje'), 500)
     where id = p_id returning * into v;
  end if;
  return jsonb_build_object('id', v.id, 'estado', v.estado, 'intentos', v.intentos, 'cambio', true);
end; $$;

-- El aviso de Twilio sobre la entrega de un mensaje (status callback). Si es un aviso ya 'enviado' y Twilio dice
-- failed o undelivered, pasa a 'fallido' con el error. Devuelve {id, pedido, folio, tipo, telefono, estado, cambio},
-- o null si ese SID no es de un aviso.
create or replace function public.aviso_por_sid(p_twilio_sid text, p_estado text, p_error text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v avisos%rowtype; v_cambio boolean := false;
begin
  select * into v from avisos where twilio_sid = nullif(btrim(coalesce(p_twilio_sid, '')), '') for update;
  if not found then
    return null;
  end if;
  if lower(btrim(coalesce(p_estado, ''))) in ('failed', 'undelivered') and v.estado = 'enviado' then
    update avisos set estado = 'fallido',
           error = left(coalesce(nullif(btrim(p_error), ''), 'WhatsApp no lo entregó (' || lower(btrim(p_estado)) || ')'), 500)
     where id = v.id returning * into v;
    v_cambio := true;
  end if;
  return jsonb_build_object('id', v.id, 'pedido', v.pedido, 'folio', (select folio from pedidos where id = v.pedido),
                            'tipo', v.tipo, 'telefono', v.telefono, 'estado', v.estado, 'cambio', v_cambio);
end; $$;

-- ---------- 9) La liga https://ortostep.com.mx/rastreo/<token> ----------
-- {folio, folio2, paqueteria, guia, rastreo_url, estado} del pedido con ese token, o null si no existe.
-- folio2: el -2 si es un 2x1 (null si no). Si el pedido ya salió, solo si el -2 salió con él (igual que el aviso).
-- Paquetería, guía y liga solo si el pedido está enviado o entregado; la liga, solo si es de una página de la lista
-- dominios_rastreo. Sin datos personales (ni nombre, ni teléfono, ni dirección).
create or replace function public.rastreo_destino(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
           'folio', p.folio, 'folio2', h.folio, 'estado', p.estado,
           'paqueteria', case when p.estado in ('enviado', 'entregado') then p.paqueteria end,
           'guia', case when p.estado in ('enviado', 'entregado') then p.guia end,
           'rastreo_url', case when p.estado in ('enviado', 'entregado') and rastreo_liga_permitida(p.rastreo_url) then p.rastreo_url end)
    from pedidos p
    left join pedidos h on h.pedido_principal = p.id and p.producto2 is not null and h.estado <> 'cancelado'
                       and (p.estado not in ('enviado', 'entregado') or h.estado in ('enviado', 'entregado'))
   where lower(btrim(coalesce(p_token, ''))) ~ '^[0-9a-f]{16,64}$'
     and p.rastreo_token = lower(btrim(p_token)) and p.pedido_principal is null;
$$;

-- ---------- 10) "¿Cómo va mi pedido?" con la guía (para el WhatsApp) ----------
-- Igual que pedidos_por_whatsapp_v2 (v10) y además, solo si el pedido está enviado o entregado:
--   paqueteria, guia, rastreo_url (la liga de la paquetería, si la capturaron y es de la lista dominios_rastreo),
--   liga_rastreo (la liga propia https://ortostep.com.mx/rastreo/<token>: la que se le comparte al cliente),
--   enviado_en y entregado_en (la fecha, AAAA-MM-DD, hora del centro de México).
-- Busca SOLO con el número desde el que escriben. No devuelve nombre, dirección, mediciones ni archivos.
create or replace function public.pedidos_por_whatsapp_v3(p_telefono text)
returns jsonb language sql stable security definer set search_path = public as $$
  with t as (
    select regexp_replace(coalesce(p_telefono, ''), '[^0-9]', '', 'g') as d
  ), n as (
    -- México: +52 o +521 y 10 dígitos. La página guarda solo los 10 dígitos.
    select case when d ~ '^521?[0-9]{10}$' then right(d, 10) end as diez from t
  ), ps as (
    select p.id, p.folio, p.producto, p.producto2, p.promo, p.gratis, p.creado, p.total_mxn, p.pagado, p.estado,
           p.paqueteria, p.guia, p.rastreo_url, p.rastreo_token, p.enviado_en, p.entregado_en,
           p.estado in ('enviado', 'entregado') as salio,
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
                         from pedidos h where h.pedido_principal = ps.id and ps.producto2 is not null),
           'paqueteria', case when ps.salio then ps.paqueteria end,
           'guia', case when ps.salio then ps.guia end,
           'rastreo_url', case when ps.salio and rastreo_liga_permitida(ps.rastreo_url) then ps.rastreo_url end,
           'liga_rastreo', case when ps.salio and ps.rastreo_token is not null then 'https://ortostep.com.mx/rastreo/' || ps.rastreo_token end,
           'enviado_en', case when ps.salio then (ps.enviado_en at time zone 'America/Mexico_City')::date end,
           'entregado_en', case when ps.estado = 'entregado' then (ps.entregado_en at time zone 'America/Mexico_City')::date end)
         order by ps.creado desc), '[]'::jsonb)
    from ps;
$$;

-- ---------- 10b) Resumen del panel (wa_tablero): solo cuenta a quien escribió ----------
-- Es el mismo de la v10 (con los pares), con dos cambios: los chats que abre un aviso automático (el cliente no ha
-- escrito) no cuentan como «personas nuevas» hasta que el cliente escribe, ni hacen que su siguiente pedido cuente
-- como «desde WhatsApp». Si vuelves a ejecutar la v9 o la v10, ejecuta otra vez esta al final.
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
        -- Escribieron por primera vez en el periodo. Un chat que abrió un aviso automático cuenta hasta que el cliente
        -- escribe (v11); antes contaba cualquier chat creado en el periodo.
        'personas_nuevas', (select count(*) from wa_conversaciones c
                             where exists (select 1 from msj where msj.telefono = c.telefono and msj.autor = 'cliente')
                               and not exists (select 1 from wa_mensajes m
                                                where m.telefono = c.telefono and m.autor = 'cliente' and m.creado < v_ini)),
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
        -- Escribió al WhatsApp antes de hacer su pedido (mismos últimos 10 dígitos). Cuenta lo que escribió el cliente,
        -- no cuándo se abrió el chat: un aviso automático abre el chat sin que el cliente haya escrito (v11).
        'desde_whatsapp', (select count(*) from ped
                            where length(ped.diez) = 10 and exists (
                              select 1 from wa_conversaciones c
                               where right(regexp_replace(c.telefono, '[^0-9]', '', 'g'), 10) = ped.diez
                                 and exists (select 1 from wa_mensajes m
                                              where m.telefono = c.telefono and m.autor = 'cliente' and m.creado < ped.creado))),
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

-- ---------- 11) Permisos ----------
-- Supabase da permiso a anon y authenticated sobre cada tabla y función nueva: aquí se quitan.
-- Todo esto es solo del servidor (clave secreta). La página no puede leer la cola ni llamar ninguna de estas funciones.
revoke all on public.avisos from public, anon, authenticated;
grant select, insert, update, delete on public.avisos to service_role;
do $$
declare s text := pg_get_serial_sequence('public.avisos', 'id');
begin
  execute 'revoke all on sequence ' || s || ' from public, anon, authenticated';
  execute 'grant usage, select on sequence ' || s || ' to service_role';
end $$;

do $$
declare f text;
begin
  -- Ayudantes y disparadores: nadie los llama de fuera.
  foreach f in array array['aviso_limpio(text, integer)', 'aviso_primer_nombre(text)', 'aviso_telefono(text)', 'aviso_horario(timestamptz)',
    'aviso_de_dia(timestamptz)', 'rastreo_liga_permitida(text)',
    'aviso_folios(uuid)', 'pedido_envio_al_dia()', 'pedido_avisos_al_dia()', 'logistica_principal(text)', 'logistica_quien(text)',
    'logistica_exigir_activo(uuid)', 'logistica_exigir_pares(uuid)', 'logistica_ficha(uuid)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
  end loop;
  -- Lo que usa el servicio del WhatsApp (clave secreta).
  foreach f in array array['logistica_pedidos(boolean)', 'logistica_revisar(text, text, text)',
    'logistica_enviado(text, text, text, text, text, boolean)', 'logistica_entregado(text, text)', 'tomar_avisos(integer)',
    'aviso_resultado(bigint, boolean, text, text, boolean)', 'aviso_por_sid(text, text, text)', 'rastreo_destino(text)',
    'pedidos_por_whatsapp_v3(text)', 'wa_tablero(integer)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
end $$;

-- Avisa a la API de Supabase que hay columnas, tablas y funciones nuevas.
notify pgrst, 'reload schema';

-- Cómo quedó:
select (select valor from public.ajustes where clave = 'avisos_whatsapp') as avisos_whatsapp,
       (select valor <> '' from public.ajustes where clave = 'plantilla_pedido_enviado') as plantilla_enviado_lista,
       (select valor <> '' from public.ajustes where clave = 'plantilla_pedido_entregado') as plantilla_entregado_lista,
       (select count(*) from public.avisos where estado = 'pendiente') as avisos_pendientes,
       (select count(*) from public.pedidos where pedido_principal is null and estado = 'enviado') as pedidos_en_camino;
