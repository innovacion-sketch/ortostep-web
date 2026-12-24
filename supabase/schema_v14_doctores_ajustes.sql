-- ============================================================
-- ORTOSTEP — v14: ajustes a la página para doctores
-- Ejecuta este archivo completo en Supabase → SQL Editor → New query (+) → Run, después de la v13.
-- Si falta la v13, no hace nada y lo dice.
-- Se puede ejecutar varias veces sin dañar nada: no borra ni cambia doctores, pedidos, pagos ni precios. Solo vuelve a
-- definir funciones de la v10, la v11, la v12 y la v13.
-- Por eso, si algún día vuelves a ejecutar una de las anteriores, ejecuta otra vez esta al final: la anterior las regresa
-- a como estaban.
--
-- Las páginas de antes siguen funcionando con esta base: en lo que leen se agregan datos, y lo único que se quita (el
-- total de los pedidos de doctor en logística) no se usaba.
--
-- Qué cambia:
--   · Doctores: los rechazados ya no cuentan para el tope de 60 registros por día. Si uno aprobado que todavía no crea su
--     contraseña (o uno rechazado que ya la tenía) se registra otra vez, sus datos no cambian, pero queda en su nota.
--     Aprobar de nuevo a uno suspendido o rechazado borra su contraseña vieja: crea otra con la liga nueva.
--   · Pedidos de doctor: dicen si su pago está en proceso o por revisar. El panel puede cancelarlos antes de que entren a
--     diseño, y ve si el doctor sigue aprobado y la guía. El error de una medida dice de qué pie es, y un teléfono
--     incompleto de quien recibe en el consultorio se avisa en vez de cambiarse por el del doctor.
--   · Logística: ve si falta confirmar que el diseño lleva la receta y en qué está la receta. Ya no recibe lo que pagó el
--     doctor. Dos pedidos a la misma casa pueden llevar la misma guía aunque el nombre y la calle estén escritos distinto.
--   · Asistente del WhatsApp: ve hasta 20 pedidos de quien escribe (antes 5) y, en los de doctor, la misma etapa que él ve
--     en su página.
--   · Página de pago: sabe de qué canal es el pedido.
--
-- Cancelar un pedido de doctor sin el panel (solo si todavía no entra a diseño):
--   update pedidos set estado = 'cancelado' where folio = 'OS-…' and canal = 'doctor' and estado = 'esperando_receta';
-- Si ya lo pagó, el dinero se devuelve aparte, en Mercado Pago o PayPal.
-- ============================================================

-- ---------- 0) ¿Ya está la v13? ----------
do $$ begin
  if to_regprocedure('public.doctores_panel()') is null
     or not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'pedidos' and column_name = 'receta_aplicada_en') then
    raise exception 'Primero ejecuta schema_v13_doctores.sql (y antes, en orden, las anteriores). No se cambió nada.';
  end if;
end $$;

-- ---------- 1) Registro y aprobación ----------
-- La misma de la v13, con dos cambios: los rechazados no cuentan para el tope diario (si alguien lo llena con registros
-- falsos, al rechazarlos se abre otra vez), y si se registra otra vez uno que ya no puede cambiar sus datos desde aquí
-- (aprobado sin contraseña, o rechazado que ya la tenía), queda en su nota con la fecha y el WhatsApp que escribió: casi
-- siempre es que su liga se fue a un número equivocado. La página le contesta lo mismo que a todos.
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
  if (select count(*) from doctores where estado <> 'rechazado' and creado > now() - interval '1 day') >= 60 then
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
  elsif ((v.estado = 'aprobado' and v.clave_hash is null) or (v.estado = 'rechazado' and v.clave_hash is not null))
        and length(coalesce(v.nota, '')) < 1500 and position('otra vez con el WhatsApp ' || v_tel in coalesce(v.nota, '')) = 0 then
    update doctores set nota = concat_ws(E'\n', v.nota, 'El ' || to_char(now() at time zone 'America/Mexico_City', 'DD/MM/YYYY')
             || ' se registró otra vez con el WhatsApp ' || v_tel || '.')
     where id = v.id;
  end if;
  return jsonb_build_object('ok', true);
end; $$;

-- p_accion: 'aprobar', 'rechazar', 'suspender', 'liga' (otra liga de contraseña para uno ya aprobado) o 'whatsapp' (lo
-- escribió mal: el número correcto va en p_nota y se cambia también en sus pedidos sin entregar).
-- La misma de la v13, con un cambio: 'aprobar' a uno suspendido o rechazado borra la contraseña que tenía (si lo
-- suspendiste porque alguien más la sabía, no vuelve a servir). 'liga' no la borra. A uno que ya está aprobado no se le
-- puede tocar 'aprobar' (dos pestañas, doble toque): contesta el error de siempre y su contraseña se queda.
-- Al hacerle otra liga, lo que dejó en su nota doctor_registrar («se registró otra vez con el WhatsApp…») queda como
-- atendido: el panel deja de contarlo en el número rojo hasta que se registre otra vez.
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
           clave_hash = case when p_accion = 'liga' then clave_hash end, nota = replace(nota, 'otra vez con el WhatsApp ', 'otra vez (ya le hiciste otra liga) con el WhatsApp '),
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
           acceso_vence = case when v_secreto is not null then now() + interval '7 days' end,
           nota = case when v_secreto is not null then replace(nota, 'otra vez con el WhatsApp ', 'otra vez (ya le hiciste otra liga) con el WhatsApp ') else nota end
     where id = p_id returning * into v;
    update pedidos set whatsapp = v.whatsapp where doctor = p_id and estado not in ('entregado', 'cancelado');
  else
    raise exception 'Acción no válida.';
  end if;
  return jsonb_build_object('id', v.id, 'estado', v.estado, 'nombre', v.nombre, 'whatsapp', v.whatsapp,
                            'liga', 'https://ortostep.com.mx/doctores/#liga=' || v_secreto);
end; $$;

-- ---------- 2) El pedido del doctor ----------
-- La misma de la v13; solo cambia «lee sus indicaciones o los archivos» (puede no haber archivos).
create or replace function public.doctor_receta_texto(r jsonb)
returns text language sql immutable set search_path = public as $$
  select concat_ws(' ',
    case when r->'derecho' = '{}'::jsonb and r->'izquierdo' = '{}'::jsonb then 'No marcó ajustes: lee sus indicaciones o los archivos que subió.'
         when r->'derecho' = r->'izquierdo' then 'Los dos pies: ' || doctor_receta_pie_texto(r->'derecho') || '.'
         else 'Pie derecho: ' || doctor_receta_pie_texto(r->'derecho') || '. Pie izquierdo: ' || doctor_receta_pie_texto(r->'izquierdo') || '.' end,
    'Densidad: ' || (r->>'densidad') || '.',
    'Indicaciones: ' || (r->>'indicaciones'));
$$;

-- Lo que manda la página, revisado y acomodado como lo leen el diseño y logística (qué trae p_datos: ver la v13).
-- La misma de la v13, con dos cambios: el error de una medida dice de qué pie es, y el teléfono de quien recibe en el
-- consultorio solo se cambia por el del doctor si viene vacío. Si está incompleto o trae extensión, se avisa.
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
  v_pie    text;
begin
  if pg_column_size(p_datos) > 50000 then raise exception 'Los datos son demasiado grandes.'; end if;
  if v_nombre is null or length(v_nombre) < 5 then raise exception 'Escribe el nombre completo de tu cliente.'; end if;
  v_edad := doctor_numero(c->>'edad', 3, 110, 'Edad de tu cliente');
  v_peso := doctor_numero(c->>'peso_kg', 12, 250, 'Peso de tu cliente en kg');
  if v_edad is null then raise exception 'Escribe la edad de tu cliente.'; end if;
  if v_peso is null then raise exception 'Escribe el peso de tu cliente.'; end if;
  if v_talla !~ '^(1[5-9]|2[0-9]|3[0-4])(\.5)?$' then raise exception 'Elige la talla de calzado de tu cliente.'; end if;
  if p_datos->>'permiso' is distinct from 'true' then raise exception 'Falta confirmar que tu cliente te dio permiso de compartir sus datos.'; end if;

  v_receta := jsonb_strip_nulls(jsonb_build_object('densidad', v_dens, 'indicaciones', v_ind));
  foreach v_pie in array array['derecho', 'izquierdo'] loop
    begin
      v_receta := v_receta || jsonb_build_object(v_pie, doctor_receta_pie(p_datos->'receta'->v_pie));
    exception when raise_exception then
      raise exception '%. %', case when p_datos->'receta'->'derecho' = p_datos->'receta'->'izquierdo' then 'Los dos pies' else 'Pie ' || v_pie end, sqlerrm;
    end;
  end loop;
  if v_receta->'derecho' = '{}'::jsonb and v_receta->'izquierdo' = '{}'::jsonb and length(coalesce(v_ind, '')) < 10
     and not exists (select 1 from jsonb_object_keys(coalesce(p_archivos, '{}'::jsonb)) k where k like 'receta-%') then
    raise exception 'Falta la receta: sube una foto o un PDF, o escribe qué necesita tu cliente.';
  end if;
  v_receta := v_receta || jsonb_build_object('texto', doctor_receta_texto(v_receta));

  v_recibe := aviso_limpio(e->>'recibe', 120);
  v_tel := doctor_telefono(e->>'telefono');
  if not v_casa then v_recibe := coalesce(v_recibe, p_doctor.nombre); end if;
  if not v_casa and aviso_limpio(e->>'telefono') is null then v_tel := p_doctor.whatsapp; end if;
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

-- En qué va el dinero de un pedido sin pagar: 'en_revision' (llegó un cobro que una persona tiene que revisar),
-- 'en_proceso' (por ejemplo, sacó su ficha de OXXO y todavía no se acredita) o null.
create or replace function public.doctor_pago(p_pedido uuid)
returns text language sql stable security definer set search_path = public as $$
  select case when bool_or(c.estado in ('revisar', 'duplicado')) then 'en_revision' when bool_or(c.estado = 'pendiente') then 'en_proceso' end
    from pagos c where c.pedido = p_pedido;
$$;

-- Un pedido como lo ve el doctor. etapa: por_pagar, corregir_receta, revisando_receta, en_diseno, en_fabricacion,
-- enviado, entregado o cancelado. La misma de la v13 y además «pago»: null si ya está pagado; si no, ver doctor_pago.
create or replace function public.doctor_pedido(p public.pedidos)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', p.id, 'folio', p.folio, 'creado', p.creado, 'producto', p.producto, 'total', p.total_mxn, 'pagado', p.pagado or p.gratis,
    'pago', case when not (p.pagado or p.gratis) then doctor_pago(p.id) end,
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

-- ---------- 3) Lo que ve y decide el dueño en el panel ----------
-- La misma de la v13 y además, en cada pedido: «pago» (ver doctor_pago), «doctor_estado» (el del doctor: 'aprobado',
-- 'suspendido'…) y, si ya se envió, «paqueteria» y «guia».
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
          'pago', case when not (p.pagado or p.gratis) then doctor_pago(p.id) end,
          'de_prueba', p.de_prueba, 'estado', p.estado, 'doctor', p.nombre, 'doctor_estado', dr.estado, 'whatsapp', p.whatsapp, 'cliente', p.datos->'cliente',
          'talla', p.datos->'medidas'->>'talla_mx', 'uso', p.datos->'actividad'->>'uso', 'calzado', p.datos->'actividad'->>'calzado',
          'receta', p.datos->'receta', 'entrega', p.datos->'entrega', 'nota', p.receta_nota, 'receta_en', p.receta_en,
          'archivos', (select coalesce(jsonb_agg(jsonb_build_object('clave', a.key, 'pdf', a.value like '%.pdf') order by a.key), '[]'::jsonb) from jsonb_each_text(p.archivos) a),
          'paqueteria', case when p.estado = 'enviado' then p.paqueteria end, 'guia', case when p.estado = 'enviado' then p.guia end,
          'aplicada_en', p.receta_aplicada_en, 'version', doctor_version(p),
          'diseno_nota', case when p.estado = 'requiere_revision' then
              (select nullif(btrim(d.notas), '') from disenos d where d.pedido = p.id order by d.version desc limit 1) end,
          'paso', case when p.receta_estado in ('por_revisar', 'devuelta') then p.receta_estado
                       when p.estado = 'esperando_receta' then 'falta_pago'
                       when p.estado in ('requiere_revision', 'error_ficha') then 'diseno_detenido'
                       when p.estado in ('stl_listo', 'en_produccion') and p.receta_aplicada_en is null then 'falta_aplicar'
                       else 'en_curso' end)
          order by (p.pagado or p.gratis) desc, p.creado), '[]'::jsonb)
        from pedidos p join doctores dr on dr.id = p.doctor where p.canal = 'doctor' and p.estado not in ('cancelado', 'entregado')));
$$;

-- p_accion: 'aceptar', 'devolver' (con la nota de qué corregir; también si el diseño está detenido), 'reintentar' (falló el
-- programa de fichas: vuelve a la fila de diseño), 'aplicada' (el diseño terminado ya lleva la receta) o 'cancelar' (v14).
-- 'cancelar' solo mientras el pedido no entra a diseño ('esperando_receta'), esté pagado o no: si ya lo pagó, «pagado» sale
-- en true y el dinero se devuelve aparte (si pagó en línea, panel_pagos lo recuerda con REVISAR hasta que se devuelva). La
-- página de pago no cobra un pedido cancelado; si alguien paga después una ficha de OXXO que ya tenía, ese cobro queda
-- «por revisar» y el pedido sigue cancelado.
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
  elsif p_accion = 'cancelar' then
    if v.estado <> 'esperando_receta' then raise exception 'El pedido % ya entró a diseño: aquí ya no se puede cancelar.', v.folio; end if;
    update pedidos set estado = 'cancelado' where id = p_pedido returning * into v;
  else
    raise exception 'Acción no válida.';
  end if;
  return jsonb_build_object('folio', v.folio, 'estado', v.estado, 'receta_estado', v.receta_estado, 'pagado', v.pagado or v.gratis);
end; $$;

-- ---------- 4) Logística ----------
-- ¿Dos envíos del mismo doctor van al mismo lugar? Mismo código postal y además: los dos a su consultorio, o la misma calle
-- y colonia, o los recibe la misma persona en el mismo teléfono y el mismo número de calle (Av. Juárez 120 / Avenida Juárez 120).
-- Lo nuevo (v14): con el mismo teléfono y los mismos números en la calle, basta que la calle o el nombre de quien recibe se
-- parezcan, es decir, que uno contenga al otro (Rosa Pérez, Av. Juárez 120 / Rosa Pérez López, Juárez 120). Se comparan todos
-- los números de la calle, no solo el primero: «5 de Mayo 120» y «5 de Mayo 33» son dos casas.
create or replace function public.doctor_mismo_lugar(a jsonb, b jsonb)
returns boolean language sql immutable set search_path = public as $$
  select coalesce(a->>'cp' = b->>'cp', false)
     and (coalesce(a->>'para' = 'consultorio' and b->>'para' = 'consultorio', false)
          or (doctor_plano(a->>'calle') = doctor_plano(b->>'calle') and doctor_plano(a->>'colonia') = doctor_plano(b->>'colonia'))
          or (coalesce(a->>'telefono' = b->>'telefono', false)
              and ((coalesce(nullif(btrim(regexp_replace(a->>'calle', '[^0-9]+', ' ', 'g')), '') = btrim(regexp_replace(b->>'calle', '[^0-9]+', ' ', 'g')), false)
                    and exists (select 1 from unnest(array['calle', 'recibe']) k
                                 where position(doctor_plano(a->>k) in doctor_plano(b->>k)) > 0 or position(doctor_plano(b->>k) in doctor_plano(a->>k)) > 0))
                   or (doctor_plano(a->>'recibe') = doctor_plano(b->>'recibe')
                       and substring(a->>'calle' from '[0-9]+') is not distinct from substring(b->>'calle' from '[0-9]+')))));
$$;

-- La misma de la v12 (con su bloque [v12], que revisa amazon_salud); lo único nuevo es el bloque marcado [v14], solo en
-- los pedidos de doctor.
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
    -- [v14] Pedido de doctor: no lleva lo que pagó. receta_estado: 'por_revisar', 'devuelta' o 'aceptada'. falta_receta: el
    -- diseño ya está terminado, pero en el panel nadie ha confirmado que lleva la receta (sin eso no se puede revisar ni enviar).
    || case when v_p.canal = 'doctor' then jsonb_build_object('total_mxn', null, 'receta_estado', v_p.receta_estado,
                                                              'falta_receta', v_listo and v_p.receta_aplicada_en is null)
            else '{}'::jsonb end
    -- [/v14]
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

-- ---------- 5) «¿Cómo va mi pedido?» (para el WhatsApp) ----------
-- La misma de la v11 (qué devuelve: ver ahí), con los 20 pedidos más recientes en lugar de 5: un doctor puede tener muchos
-- a la vez. La v4 y la v5 de esta función usan esta.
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
     limit 20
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

-- Lo mismo que pedidos_por_whatsapp_v4 (v12) y además, en los pedidos de doctor que todavía no entran a diseño,
-- receta_estado ('por_revisar', 'devuelta' o 'aceptada'). Como en la v13; lo nuevo es que en los de doctor la etapa es la
-- misma que él ve en su página (ver doctor_pedido), con los nombres que ya conoce el asistente. Por ejemplo, con el diseño
-- terminado pero sin confirmar que lleva la receta, sigue «en diseño».
create or replace function public.pedidos_por_whatsapp_v5(p_telefono text)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(x.e || jsonb_build_object('receta_estado', case when p.estado = 'esperando_receta' then p.receta_estado end)
         || case when p.canal = 'doctor' and p.estado not in ('cancelado', 'entregado', 'enviado') then jsonb_build_object('etapa', case
              when not (p.pagado or p.gratis) then 'esperando_pago'
              when p.estado = 'esperando_receta' then 'por_entrar_a_diseno'      -- el asistente lo cambia según receta_estado
              when p.estado = 'en_produccion' or (p.estado = 'stl_listo' and p.receta_aplicada_en is not null) then 'en_fabricacion'
              else 'en_diseno' end) else '{}'::jsonb end order by x.n), '[]'::jsonb)
    from jsonb_array_elements(pedidos_por_whatsapp_v4(p_telefono)) with ordinality as x(e, n)
    left join pedidos p on p.folio = x.e->>'folio';
$$;

-- ---------- 6) Página de pago ----------
-- La misma de la v10 y además «canal» ('pagina', 'amazon' o 'doctor').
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
  return jsonb_build_object('folio', v_p.folio, 'canal', v_p.canal, 'producto', v_p.producto, 'producto2', v_p.producto2, 'promo', v_p.promo,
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

-- ---------- 7) Permisos: los mismos de antes ----------
do $$
declare f text;
begin
  -- Ayudantes: nadie los llama de fuera.
  foreach f in array array['doctor_receta_texto(jsonb)', 'doctor_armar_datos(public.doctores, text, jsonb, jsonb)', 'doctor_pago(uuid)',
    'doctor_pedido(public.pedidos)', 'logistica_ficha(uuid)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
  end loop;
  -- Lo que usa el servidor (clave secreta).
  foreach f in array array['doctor_decidir(uuid, text, text, text)', 'doctores_panel()', 'doctor_receta(uuid, text, text, text)',
    'doctor_mismo_lugar(jsonb, jsonb)', 'pedidos_por_whatsapp_v3(text)', 'pedidos_por_whatsapp_v5(text)', 'pago_ver(uuid, boolean)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
    execute 'grant execute on function public.' || f || ' to service_role';
  end loop;
end $$;
-- Lo que usa la página.
revoke all on function public.doctor_registrar(jsonb) from public;
grant execute on function public.doctor_registrar(jsonb) to anon, authenticated, service_role;

notify pgrst, 'reload schema';

-- Cómo quedó (las dos primeras deben decir true):
select position('[v14]' in pg_get_functiondef('public.logistica_ficha(uuid)'::regprocedure)) > 0 as v14_lista,
       (public.amazon_salud()->>'ok')::boolean as lo_de_amazon_sigue_bien,
       (select count(*) from public.doctores) as doctores,
       (select count(*) from public.pedidos where canal = 'doctor') as pedidos_de_doctores;
