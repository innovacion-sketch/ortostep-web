// Prueba los SQL de ORTOSTEP en PGlite (Postgres en WASM), simulando lo mínimo de Supabase.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Uso:  cd supabase/pruebas && npm install && npm test
const RAIZ = fileURLToPath(new URL('../', import.meta.url));
const db = new PGlite();
let fallos = 0, pasos = 0;
async function q(sql, params) { return (await db.query(sql, params)).rows; }
async function ok(nombre, fn) {
  try { await fn(); pasos++; console.log('✓', nombre); }
  catch (e) { fallos++; console.log('✗', nombre, '→', e.message); }
}
async function falla(nombre, fn, patron) {
  try { await fn(); fallos++; console.log('✗', nombre, '→ debía fallar y no falló'); }
  catch (e) {
    if (patron && !new RegExp(patron, 'i').test(e.message)) { fallos++; console.log('✗', nombre, '→ error inesperado:', e.message); }
    else { pasos++; console.log('✓', nombre, '(falla como debe:', e.message.slice(0, 70) + ')'); }
  }
}
function esperar(c, msg) { if (!c) throw new Error(msg); }

// --- Simulación mínima de Supabase: roles y esquema storage ---
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text);
  alter table storage.objects enable row level security;
`);

await ok('schema.sql (base) se ejecuta', async () => { await db.exec(fs.readFileSync(RAIZ + 'schema.sql', 'utf8')); });
await ok('schema_v3_integracion.sql se ejecuta', async () => { await db.exec(fs.readFileSync(RAIZ + 'schema_v3_integracion.sql', 'utf8')); });
await ok('schema_v3_integracion.sql se puede volver a ejecutar', async () => { await db.exec(fs.readFileSync(RAIZ + 'schema_v3_integracion.sql', 'utf8')); });

// --- Datos de prueba ---
const datos = (nombre) => JSON.stringify({ nombre, correo: 'x@y.mx', whatsapp: '5512345678' });
const ids = { a: '11111111-0000-0000-0000-00000000000a', b: '11111111-0000-0000-0000-00000000000b', c: '11111111-0000-0000-0000-00000000000c' };
await db.exec(`insert into cupones (codigo, nota) values ('ORTO-PRUEBA', 'test')`);
let folioA;
await ok('crear_pedido crea un pedido normal (sin pagar)', async () => {
  const r = await q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb, null) as r`, [ids.a, datos('ANA PRUEBA')]);
  folioA = r[0].r.folio; esperar(folioA && r[0].r.gratis === false, JSON.stringify(r[0].r));
});
await ok('crear_pedido con código válido queda gratis', async () => {
  const r = await q(`select crear_pedido($1, 'deportiva', $2::jsonb, '{}'::jsonb, 'ORTO-PRUEBA') as r`, [ids.b, datos('BETO GRATIS')]);
  esperar(r[0].r.gratis === true && r[0].r.total === 0, JSON.stringify(r[0].r));
});
await ok('crear_pedido de un pedido que luego se cancela', async () => {
  await q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb, null)`, [ids.c, datos('CARLA CANCELA')]);
  await q(`update pedidos set pagado = true, estado = 'cancelado' where id = $1`, [ids.c]);
});
for (const id of Object.values(ids)) {
  await db.query(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha, archivos)
                  values ($1, 1, 'ficha_lista', false, '[]', '{}', $2::jsonb)`, [id, JSON.stringify({ para_diseno: id + '/v1/para_diseno.json', medidas: id + '/v1/medidas.json' })]);
}

// --- Candado de pago ---
let tomadas;
await ok('tomar_para_diseno NO entrega el pedido sin pagar ni el cancelado; sí el gratis', async () => {
  tomadas = await q(`select * from tomar_para_diseno(10)`);
  const p = tomadas.map(t => t.pedido);
  esperar(p.length === 1 && p[0] === ids.b, 'entregó: ' + JSON.stringify(p));
});
await ok('marcar_pagado por folio devuelve el folio y deja pagado = true', async () => {
  const r = await q(`select marcar_pagado($1, 'transferencia', 'REF-1') as f`, [folioA.toLowerCase()]);
  esperar(r[0].f === folioA, 'devolvió ' + r[0].f);
  const p = await q(`select pagado, pago_metodo, pago_referencia, pagado_en is not null as fecha from pedidos where id = $1`, [ids.a]);
  esperar(p[0].pagado && p[0].pago_metodo === 'transferencia' && p[0].fecha, JSON.stringify(p[0]));
});
await falla('marcar_pagado de un pedido inexistente falla', () => q(`select marcar_pagado('OS-NO-EXISTE')`), 'No existe');
await ok('ya pagado: tomar_para_diseno lo entrega con rutas y versión', async () => {
  tomadas = await q(`select * from tomar_para_diseno(10)`);
  esperar(tomadas.length === 1 && tomadas[0].pedido === ids.a && tomadas[0].version === 1 && tomadas[0].para_diseno.endsWith('para_diseno.json'), JSON.stringify(tomadas));
});
await ok('no lo vuelve a entregar mientras está en cola', async () => { esperar((await q(`select * from tomar_para_diseno(10)`)).length === 0, 'lo entregó otra vez'); });
await ok('si no se confirmó el caso en 15 min, lo vuelve a entregar', async () => {
  await q(`update disenos set tomado_en = now() - interval '20 minutes' where pedido = $1`, [ids.a]);
  esperar((await q(`select * from tomar_para_diseno(10)`)).length === 1, 'no lo reentregó');
});
await ok('confirmar_caso_diseno guarda el caso; ya no se reentrega', async () => {
  await q(`select confirmar_caso_diseno($1, 1, 'S20261129 ' || $2)`, [ids.a, folioA]);
  await q(`update disenos set tomado_en = now() - interval '20 minutes' where pedido = $1`, [ids.a]);
  esperar((await q(`select * from tomar_para_diseno(10)`)).length === 0, 'lo reentregó con caso confirmado');
});
await falla('registrar_stl sin "R" falla', () => q(`select registrar_stl($1, 1, '{"L":"a.stl"}'::jsonb)`, [ids.a]), 'L.*R');
await ok('registrar_stl deja stl_validado y el pedido en stl_listo', async () => {
  await q(`select registrar_stl($1, 1, '{"L":"x_L.stl","R":"x_R.stl"}'::jsonb, null, 'Diseñadora')`, [ids.a]);
  const d = await q(`select d.estado, d.stl, d.validado_por, d.estado_pedido_previo, p.estado as pe from disenos d join pedidos p on p.id = d.pedido where d.pedido = $1`, [ids.a]);
  esperar(d[0].estado === 'stl_validado' && d[0].pe === 'stl_listo' && d[0].stl.R === 'x_R.stl' && d[0].estado_pedido_previo === 'nuevo', JSON.stringify(d[0]));
});
await ok('retirar_stl devuelve el diseño a la cola y el pedido a su estado anterior', async () => {
  await q(`select retirar_stl($1, 1, 'reabierto')`, [ids.a]);
  const d = await q(`select d.estado, d.stl, p.estado as pe from disenos d join pedidos p on p.id = d.pedido where d.pedido = $1`, [ids.a]);
  esperar(d[0].estado === 'en_cola_diseno' && d[0].stl === null && d[0].pe === 'nuevo', JSON.stringify(d[0]));
});
await falla('retirar_stl sin STL validados falla', () => q(`select retirar_stl($1, 1, 'x')`, [ids.a]), 'no tiene STL');
await ok('registrar_stl no cambia el estado de un pedido ya enviado', async () => {
  await q(`update pedidos set estado = 'enviado' where id = $1`, [ids.a]);
  await q(`select registrar_stl($1, 1, '{"L":"y_L.stl","R":"y_R.stl"}'::jsonb)`, [ids.a]);
  const p = await q(`select estado from pedidos where id = $1`, [ids.a]);
  esperar(p[0].estado === 'enviado', p[0].estado);
});
await ok('marcar_diseno_rechazado y liberar_ficha', async () => {
  await q(`select marcar_diseno_rechazado($1, 1, 'falta la talla')`, [ids.b]);
  let d = await q(`select estado, notas from disenos where pedido = $1`, [ids.b]);
  esperar(d[0].estado === 'rechazado' && d[0].notas === 'falta la talla', JSON.stringify(d[0]));
  await q(`select liberar_ficha($1, 1, 'Ortesista')`, [ids.b]);
  d = await q(`select estado, requiere_revision, aprobado_por from disenos where pedido = $1`, [ids.b]);
  esperar(d[0].estado === 'ficha_lista' && !d[0].requiere_revision && d[0].aprobado_por === 'Ortesista', JSON.stringify(d[0]));
});
await ok('panel_pedidos muestra la situación de cada pedido', async () => {
  const r = await q(`select folio, nombre, pagado, gratis, situacion from panel_pedidos`);
  const s = Object.fromEntries(r.map(x => [x.nombre, x.situacion]));
  esperar(s['ANA PRUEBA'] === 'STL listos' && s['BETO GRATIS'].startsWith('listo') && s['CARLA CANCELA'], JSON.stringify(s));
  // Un pedido nuevo sin pagar debe decir «esperando pago».
  const id = '11111111-0000-0000-0000-00000000000d';
  await q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb, null)`, [id, datos('DANI SIN PAGO')]);
  await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ($1, 1, 'ficha_lista', false, '[]', '{}')`, [id]);
  const r2 = await q(`select situacion from panel_pedidos where nombre = 'DANI SIN PAGO'`);
  esperar(r2[0].situacion === 'esperando pago', r2[0].situacion);
});

// --- Permisos ---
await falla('la página (anon) no puede leer disenos', async () => { await db.exec('set role anon'); try { await q('select * from disenos'); } finally { await db.exec('reset role'); } }, 'permission denied');
await falla('la página (anon) no puede leer panel_pedidos', async () => { await db.exec('set role anon'); try { await q('select * from panel_pedidos'); } finally { await db.exec('reset role'); } }, 'permission denied');
await falla('la página (anon) no puede llamar tomar_para_diseno', async () => { await db.exec('set role anon'); try { await q('select * from tomar_para_diseno(1)'); } finally { await db.exec('reset role'); } }, 'permission denied');
await falla('la página (anon) no puede marcar pagado', async () => { await db.exec('set role anon'); try { await q(`select marcar_pagado('x')`); } finally { await db.exec('reset role'); } }, 'permission denied');
await ok('la página (anon) sí puede crear pedidos', async () => {
  await db.exec('set role anon');
  try { await q(`select crear_pedido('11111111-0000-0000-0000-00000000000e', 'clasica', $1::jsonb, '{}'::jsonb, null)`, [datos('EVA ANON')]); }
  finally { await db.exec('reset role'); }
});
await ok('el servidor (service_role) lee pedidos, disenos y el panel, y llama las funciones', async () => {
  await db.exec('set role service_role');
  try {
    await q('select count(*) from pedidos'); await q('select count(*) from disenos'); await q('select count(*) from panel_pedidos');
    await q('select * from tomar_para_diseno(1)'); await q(`select marcar_pagado($1)`, [folioA]);
    await q(`insert into disenos (pedido, version, estado, ficha) values ($1, 2, 'ficha_lista', '{}')`, [ids.a]);
  } finally { await db.exec('reset role'); }
});

// ==========================================================
// v4: WhatsApp y datos editables
// ==========================================================
const V4 = fs.readFileSync(RAIZ + 'schema_v4_whatsapp.sql', 'utf8');
const como = async (rol, fn) => { await db.exec('set role ' + rol); try { return await fn(); } finally { await db.exec('reset role'); } };
await ok('schema_v4_whatsapp.sql se ejecuta', async () => { await db.exec(V4); });
await ok('volver a ejecutar la v4 no pisa lo que el dueño editó', async () => {
  await q(`update ajustes set valor = '3 a 4 días hábiles' where clave = 'tiempo_diseno'`);
  await q(`update bot_respuestas set respuesta = 'Texto mío' where clave = 'envio'`);
  await q(`delete from bot_respuestas where clave = 'materiales'`);
  await db.exec(V4);
  const a = await q(`select valor from ajustes where clave = 'tiempo_diseno'`), b = await q(`select respuesta from bot_respuestas where clave = 'envio'`);
  esperar(a[0].valor === '3 a 4 días hábiles' && b[0].respuesta === 'Texto mío', JSON.stringify([a, b]));
});
await ok('la página (anon) lee solo los datos públicos', async () => {
  const r = (await como('anon', () => q(`select ajustes_publicos() as a`)))[0].a;
  esperar(r.tiempo_diseno === '3 a 4 días hábiles' && r.precio_clasica === '1798' && !('metodos_pago' in r) && !('horas_reactivar_bot' in r), JSON.stringify(r));
});
for (const t of ['ajustes', 'bot_respuestas', 'wa_conversaciones', 'wa_mensajes', 'wa_bandeja'])
  await falla('la página (anon) no puede leer ' + t, () => como('anon', () => q('select * from ' + t)), 'permission denied');
for (const f of [`pedidos_por_whatsapp('+5215512345678')`, `wa_sin_atender()`, `wa_registrar_entrante('+5215512345678','x','SM','texto','hola')`, `wa_pasar_a_persona('+5215512345678','x')`, `precio_de('clasica')`])
  await falla('la página (anon) no puede llamar ' + f.split('(')[0], () => como('anon', () => q('select ' + f)), 'permission denied');
await ok('cambiar un precio cambia lo que cobra un pedido nuevo, también tras volver a ejecutar schema.sql', async () => {
  await q(`update ajustes set valor = '1850' where clave = 'precio_clasica'`);
  const crea = async (id) => (await como('anon', () => q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb, null) as r`, [id, datos('FER PRECIO')])))[0].r.total;
  esperar(await crea('22222222-0000-0000-0000-000000000001') === 1850, 'no usó el precio editado');
  await db.exec(fs.readFileSync(RAIZ + 'schema.sql', 'utf8'));
  esperar(await crea('33333333-0000-0000-0000-000000000001') === 1850, 'schema.sql regresó el precio fijo');
  await db.exec(V4);
});
await falla('un precio mal escrito no se puede guardar', () => q(`update ajustes set valor = '$1,798' where clave = 'precio_clasica'`), 'ajustes_precio_valido');
await falla('un producto que no existe no crea pedido', () => q(`select crear_pedido('22222222-0000-0000-0000-000000000009', 'bota', $1::jsonb, '{}'::jsonb, null)`, [datos('X Y')]), 'Producto no v');

const TEL = '+5215512345678';
const entra = async (sid, texto, tel = TEL) => (await como('service_role', () => q(`select wa_registrar_entrante($1, 'Ana', $2, 'texto', $3) as r`, [tel, sid, texto])))[0].r;
await ok('un mensaje que entra se guarda y lo atiende el asistente', async () => {
  const r = await entra('SM1', 'hola'); esperar(r.nuevo === true && r.modo === 'bot', JSON.stringify(r));
});
await ok('el mismo mensaje repetido por Twilio no entra dos veces', async () => {
  const r = await entra('SM1', 'hola'); esperar(r.nuevo === false, JSON.stringify(r));
  esperar((await q(`select count(*)::int n from wa_mensajes`))[0].n === 1, 'se duplicó');
});
await ok('wa_sin_atender encuentra el mensaje que quedó a medias', async () => {
  esperar((await q(`select * from wa_sin_atender(60, 60)`)).length === 0, 'acaba de llegar: todavía no');
  await q(`update wa_mensajes set creado = now() - interval '5 minutes'`);
  esperar((await q(`select * from wa_sin_atender(60, 60)`)).length === 1, 'no lo encontró');
});
await ok('al pasar a una persona, el asistente se calla y queda pendiente', async () => {
  await como('service_role', () => q(`select wa_pasar_a_persona($1, 'pide factura')`, [TEL]));
  esperar((await q(`select * from wa_sin_atender(60, 60)`)).length === 0, 'el asistente lo volvería a contestar');
  const r = await entra('SM2', '¿siguen ahí?'); esperar(r.modo === 'humano', JSON.stringify(r));
  const b = (await como('service_role', () => q(`select * from wa_bandeja`)))[0];
  esperar(b.pendiente && b.motivo === 'pide factura' && b.ventana_abierta && b.ultimo_texto === '¿siguen ahí?', JSON.stringify(b));
});
await ok('si nadie contesta en 12 horas, el asistente retoma y sigue pendiente', async () => {
  await q(`update wa_conversaciones set humano_desde = now() - interval '13 hours'`);
  const r = await entra('SM3', 'hola?'); esperar(r.modo === 'bot', JSON.stringify(r));
  esperar((await q(`select pendiente from wa_conversaciones`))[0].pendiente === true, 'perdió el pendiente');
});
await ok('con horas_reactivar_bot en 0, el asistente no retoma solo', async () => {
  await q(`update ajustes set valor = '0' where clave = 'horas_reactivar_bot'`);
  await q(`update wa_conversaciones set modo = 'humano', humano_desde = now() - interval '90 hours'`);
  esperar((await entra('SM4', 'hola?')).modo === 'humano', 'retomó');
  await q(`update ajustes set valor = '12' where clave = 'horas_reactivar_bot'`);
});
await ok('pedidos_por_whatsapp solo da los pedidos del número que escribe, sin datos personales', async () => {
  const r = await como('service_role', () => q(`select * from pedidos_por_whatsapp($1)`, [TEL]));
  esperar(r.length === 5 && Object.keys(r[0]).sort().join() === 'etapa,fecha,folio,pagado,producto,total_mxn', JSON.stringify(r[0]));
  esperar((await q(`select * from pedidos_por_whatsapp('+525512345678')`)).length === 5, 'sin el 1 no los encontró');
  for (const t of ['+5215500000000', '+15512345678', '+345512345678', '', '5512345678'])
    esperar((await q(`select * from pedidos_por_whatsapp($1)`, [t])).length === 0, 'mostró pedidos a ' + t);
});
await ok('cada etapa del pedido se traduce para el cliente', async () => {
  const id = '44444444-0000-0000-0000-000000000001', tel = '+5213300000001';
  await q(`select crear_pedido($1, 'sandalia', $2::jsonb, '{}'::jsonb, null)`, [id, JSON.stringify({ nombre: 'GABI ETAPAS', whatsapp: '3300000001' })]);
  const etapa = async () => (await q(`select etapa from pedidos_por_whatsapp($1)`, [tel]))[0].etapa;
  const vistas = [await etapa()];
  await q(`insert into disenos (pedido, version, estado, ficha) values ($1, 1, 'requiere_revision', '{}')`, [id]); vistas.push(await etapa());
  await q(`update disenos set estado = 'ficha_lista' where pedido = $1`, [id]); vistas.push(await etapa());
  await q(`update pedidos set pagado = true where id = $1`, [id]); vistas.push(await etapa());
  await q(`update disenos set estado = 'en_cola_diseno' where pedido = $1`, [id]); vistas.push(await etapa());
  await q(`update disenos set estado = 'stl_validado' where pedido = $1`, [id]); vistas.push(await etapa());
  for (const e of ['en_produccion', 'enviado', 'entregado', 'cancelado']) { await q(`update pedidos set estado = $2 where id = $1`, [id, e]); vistas.push(await etapa()); }
  esperar(vistas.join() === 'esperando_pago,revision,esperando_pago,por_entrar_a_diseno,en_diseno,diseno_terminado,en_fabricacion,enviado,entregado,cancelado', vistas.join());
});
await ok('el servidor puede editar datos y respuestas, agregar una y borrar un chat completo', async () => {
  await como('service_role', async () => {
    await q(`update ajustes set valor = 'Transferencia' where clave = 'metodos_pago'`);
    const n = await q(`insert into bot_respuestas (tema, pregunta, respuesta) values ('General', '¿Hacen mayoreo?', 'Escríbenos.') returning clave`);
    esperar(/^r_/.test(n[0].clave), JSON.stringify(n));
    await q(`delete from wa_conversaciones where telefono = $1`, [TEL]);
  });
  esperar((await q(`select count(*)::int n from wa_mensajes where telefono = $1`, [TEL]))[0].n === 0, 'quedaron mensajes');
});

// ==========================================================
// v5: diseño automático (interruptor)
// ==========================================================
const V5 = fs.readFileSync(RAIZ + 'schema_v5_diseno_automatico.sql', 'utf8');
const SIN_TALLA = [{ codigo: 'sin_talla', bloquea: true }], VIDEO = [{ codigo: 'video_marcha', bloquea: true }];
let n5 = 0;
const pedido5 = async (nombre, estado, banderas = []) => {
  const id = `55555555-0000-0000-0000-0000000000${String(++n5).padStart(2, '0')}`;
  await q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb, null)`, [id, datos(nombre)]);
  await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha, archivos) values ($1, 1, $2, $3, $4::jsonb, '{}', $5::jsonb)`,
    [id, estado, estado === 'requiere_revision', JSON.stringify(banderas), JSON.stringify({ para_diseno: id + '/v1/para_diseno.json' })]);
  await q(`update pedidos set estado = $2 where id = $1`, [id, estado]);
  return id;
};
const toma5 = async () => (await como('service_role', () => q(`select * from tomar_para_diseno(50)`))).map((t) => t.pedido);
const situacion = async (nombre) => (await como('service_role', () => q(`select situacion from panel_pedidos where nombre = $1`, [nombre])))[0].situacion;
await toma5();   // deja la cola vacía: lo que ya estaba listo
const vieja = await pedido5('VICKY VIEJA', 'requiere_revision', VIDEO);          // se detuvo antes de encender el interruptor
await q(`update disenos set creado = now() - interval '2 days' where pedido = $1`, [vieja]);
const espera = await pedido5('WENDY ESPERA', 'ficha_lista');                     // ya estaba lista, esperando pago
await ok('antes de la v5, sin pago no se diseña', async () => { esperar(!(await toma5()).includes(espera), 'la entregó'); });
await ok('schema_v5_diseno_automatico.sql se ejecuta dos veces', async () => { await db.exec(V5); await db.exec(V5); });
const sinPago = await pedido5('XIMENA SIN PAGO', 'ficha_lista'), conVideo = await pedido5('YAGO VIDEO MALO', 'requiere_revision', VIDEO);
const sinTalla = await pedido5('ZOE SIN TALLA', 'requiere_revision', [...VIDEO, ...SIN_TALLA]), cancelado = await pedido5('CANCELADA', 'ficha_lista');
await q(`update pedidos set estado = 'cancelado' where id = $1`, [cancelado]);
const rechazada = await pedido5('RECHAZADA', 'rechazado');
await ok('el panel dice qué sigue con cada uno', async () => {
  const v = []; for (const x of ['WENDY ESPERA', 'XIMENA SIN PAGO', 'YAGO VIDEO MALO', 'ZOE SIN TALLA', 'VICKY VIEJA']) v.push(await situacion(x));
  esperar(v[0].startsWith('listo') && v[0].endsWith('SIN PAGAR') && v[1] === v[0] && v[2] === v[0] && v[3] === 'detenido: falta la talla' && v[4] === 'detenido: revisar banderas', JSON.stringify(v));
});
await ok('encendido: pasan el que esperaba pago, el nuevo sin pagar y el del video malo; nadie más', async () => {
  const t = (await toma5()).filter((x) => x.startsWith('5555'));   // (también pasa uno sin pagar de las pruebas de arriba)
  esperar(t.sort().join() === [espera, sinPago, conVideo].sort().join(), JSON.stringify(t));
  const d = (await q(`select d.estado, d.aprobado_por, d.banderas, p.estado pe, p.pagado from disenos d join pedidos p on p.id = d.pedido where p.id = $1`, [conVideo]))[0];
  esperar(d.estado === 'en_cola_diseno' && /Autom/.test(d.aprobado_por) && d.banderas.length === 1 && d.pe === 'ficha_lista' && !d.pagado, JSON.stringify(d));
  esperar((await q(`select aprobado_por a from disenos where pedido = $1`, [sinPago]))[0].a === null, 'marcó como aprobado uno que no tenía banderas');
  for (const [id, e] of [[sinTalla, 'requiere_revision'], [vieja, 'requiere_revision'], [cancelado, 'ficha_lista'], [rechazada, 'rechazado']])
    esperar((await q(`select estado e from disenos where pedido = $1`, [id]))[0].e === e, id + ' cambió');
});
await ok('no los vuelve a entregar, y el panel avisa que van sin pagar', async () => {
  esperar((await toma5()).length === 0, 'los repitió');
  esperar((await situacion('XIMENA SIN PAGO')) === 'en diseño (cola de las diseñadoras) · SIN PAGAR', await situacion('XIMENA SIN PAGO'));
  await como('service_role', () => q(`select confirmar_caso_diseno($1, 1, 'S1')`, [sinPago]));
  await como('service_role', () => q(`select registrar_stl($1, 1, '{"L":"a_L.stl","R":"a_R.stl"}'::jsonb)`, [sinPago]));
  esperar((await situacion('XIMENA SIN PAGO')) === 'STL listos · SIN PAGAR', await situacion('XIMENA SIN PAGO'));
  await q(`update pedidos set pagado = true where id = $1`, [sinPago]);
  esperar((await situacion('XIMENA SIN PAGO')) === 'STL listos', await situacion('XIMENA SIN PAGO'));
});
await ok('v5: con caso confirmado no se reentrega; sin confirmar, a los 15 minutos sí', async () => {
  await como('service_role', () => q(`select confirmar_caso_diseno($1, 1, 'S2')`, [espera]));
  await q(`update disenos set tomado_en = now() - interval '20 minutes' where pedido in ($1, $2)`, [espera, conVideo]);
  esperar((await toma5()).join() === conVideo, 'reentrega');
});
await ok('encenderlo dos veces no detiene a los que esperan; cancelado y ficha fallida se ven en el panel', async () => {
  const desde = async () => +(await q('select diseno_automatico_desde() d'))[0].d, antes = await desde();
  const pon = async (v) => { await new Promise((r) => setTimeout(r, 20)); await q(`update ajustes set valor = $1 where clave = 'diseno_automatico'`, [v]); };
  await pon('si'); esperar(await desde() === antes, 'cambió la fecha');
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [conVideo]);
  esperar((await situacion('YAGO VIDEO MALO')) === 'cancelado', await situacion('YAGO VIDEO MALO'));
  const f = '55555555-0000-0000-0000-0000000000f1'; await q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb, null)`, [f, datos('FALLIDA')]);
  esperar((await situacion('FALLIDA')) === 'esperando ficha', 'nuevo');
  await q(`update pedidos set estado = 'error_ficha' where id = $1`, [f]); esperar(/^FALLÓ la ficha/.test(await situacion('FALLIDA')), await situacion('FALLIDA'));
});
await ok('apagado: vuelve a pedir el pago y a detener las banderas', async () => {
  await q(`update ajustes set valor = 'no' where clave = 'diseno_automatico'`);
  const a = await pedido5('ALAN APAGADO', 'ficha_lista'), b = await pedido5('BRUNO APAGADO', 'requiere_revision', VIDEO);
  esperar((await toma5()).length === 0, 'entregó algo');
  esperar((await situacion('ALAN APAGADO')) === 'esperando pago' && (await situacion('BRUNO APAGADO')) === 'detenido: revisar banderas', 'panel');
  await q(`update pedidos set pagado = true where id = $1`, [a]);
  esperar((await toma5()).join() === a, 'el pagado no pasó');
  await db.exec(V5);
  esperar((await q(`select valor v from ajustes where clave = 'diseno_automatico'`))[0].v === 'no', 'volver a ejecutar el archivo lo encendió');
});
await falla('el interruptor solo admite si o no', () => q(`update ajustes set valor = 'quizá' where clave = 'diseno_automatico'`), 'diseno_automatico_valido');
await falla('la página (anon) no puede tomar pedidos para diseño', () => como('anon', () => q('select * from tomar_para_diseno(1)')), 'permission denied');
await falla('la página (anon) no puede ver el interruptor', () => como('anon', () => q('select diseno_automatico_desde()')), 'permission denied');
await ok('el interruptor no sale en los datos públicos', async () => {
  esperar(!('diseno_automatico' in (await como('anon', () => q(`select ajustes_publicos() as a`)))[0].a), 'salió');
});

// --- v6: pagos en línea ---
const V6 = fs.readFileSync(RAIZ + 'schema_v6_pagos.sql', 'utf8');
await ok('schema_v6_pagos.sql se ejecuta dos veces', async () => { await db.exec(V6); await db.exec(V6); });
await q(`update ajustes set valor = '1798' where clave = 'precio_clasica'`);   // otra prueba lo cambió
let n6 = 0;
const pedido6 = async (nombre) => {
  const id = `66666666-0000-0000-0000-0000000000${String(++n6).padStart(2, '0')}`;
  return { id, folio: (await q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb, null) r`, [id, datos(nombre)]))[0].r.folio };
};
const srv = async (sql, p) => (await como('service_role', () => q(sql, p)))[0].r;
const ver = (id, prueba = false) => srv('select pago_ver($1, $2) r', [id, prueba]);
const abrir = (id, prov = 'mercadopago', prueba = false) => srv('select pago_abrir($1, $2, $3) r', [id, prov, prueba]);
const liga = (intento, orden, vence = '3 days') => srv(`select pago_guardar_liga($1, $2, 'https://www.mercadopago.com.mx/x', now() + $3::interval) r`, [intento, orden, vence]);
const aplicar = (orden, estado, folio, total = 1798, pagado = 1798, moneda = 'MXN') =>
  srv('select pago_aplicar($1, $2, $3, $4, $5, $6, $7) r', [orden, estado, folio, moneda, total, pagado, 'visa']);
const pago6 = async (orden) => (await q('select * from pagos where orden = $1', [orden]))[0];
const ped6 = async (id) => (await q('select * from pedidos where id = $1', [id]))[0];
const panel6 = async (folio) => (await como('service_role', () => q('select * from panel_pagos where folio = $1', [folio])))[0];
const cobrado = async (nombre, orden, prov) => { const p = await pedido6(nombre), a = await abrir(p.id, prov); await liga(a.intento, orden); return { ...p, ...a, orden }; };

await ok('abrir un cobro usa el total del pedido y reutiliza la misma liga', async () => {
  const p = await pedido6('AIDA'), a = await abrir(p.id);
  esperar(a.situacion === 'abierto' && a.total === 1798 && a.folio === p.folio && !a.liga, JSON.stringify(a));
  esperar((await abrir(p.id)).intento === a.intento, 'un segundo clic antes de guardar abrió otro');
  esperar(await liga(a.intento, 'ORD-A1') === true, 'no guardó');
  const b = await abrir(p.id); esperar(b.liga && b.orden === 'ORD-A1' && b.intento === a.intento, JSON.stringify(b));
  esperar((await abrir(p.id, 'paypal')).intento !== a.intento, 'PayPal compartió el intento');
  await q(`update pagos set vence = now() - interval '1 minute' where orden = 'ORD-A1'`);
  esperar((await abrir(p.id)).intento !== a.intento && (await pago6('ORD-A1')).estado === 'vencido', 'reutilizó una liga vencida');
});
await ok('si cambia el precio del pedido, la liga vieja ya no se usa', async () => {
  const c = await cobrado('BRISA', 'ORD-B1'); await q('update pedidos set total_mxn = 1500 where id = $1', [c.id]);
  const n = await abrir(c.id); esperar(n.total === 1500 && n.intento !== c.intento, JSON.stringify(n));
});
await ok('pago completo: marca el pedido, y el aviso repetido no hace nada', async () => {
  const c = await cobrado('CIRO', 'ORD-C1');
  esperar((await aplicar('ORD-C1', 'pagado', c.folio)).resultado === 'pagado', 'no aplicó');
  const p = await ped6(c.id); esperar(p.pagado && p.pago_referencia === 'ORD-C1' && p.pago_metodo === 'mercadopago · visa', JSON.stringify(p));
  esperar((await aplicar('ORD-C1', 'pagado', c.folio)).resultado === 'ya_aplicado', 'lo aplicó dos veces');
  for (const e of ['pendiente', 'vencido', 'cancelado', 'fallido', 'creado']) esperar((await aplicar('ORD-C1', e, c.folio)).resultado === 'ignorado', 'retrocedió con ' + e);
  esperar((await ped6(c.id)).pagado && (await ver(c.id)).situacion === 'pagado' && (await abrir(c.id)).situacion === 'pagado', 'se puede volver a cobrar');
});
await ok('monto, moneda o folio que no cuadran: a revisar, sin marcar pagado', async () => {
  const casos = [['ORD-D1', (f) => [f, 1798, 1]], ['ORD-D2', (f) => [f, 1, 1]], ['ORD-D3', (f) => [f, 1798, 1798, 'USD']], ['ORD-D4', () => ['OS-OTRO', 1798, 1798]], ['ORD-D5', (f) => [f, null, null, null]]];
  for (const [o, args] of casos) {
    const c = await cobrado('DORA', o), r = await aplicar(o, 'pagado', ...args(c.folio));
    esperar(r.resultado === 'revisar' && r.aviso && !(await ped6(c.id)).pagado, o + JSON.stringify(r));
    esperar(/^REVISAR: .*no coincide/.test((await panel6(c.folio)).pago), 'panel');
    esperar((await ver(c.id)).situacion === 'en_revision' && (await abrir(c.id, 'paypal')).situacion === 'en_revision', 'le pide pagar otra vez');
  }
});
await ok('pagó dos veces (Mercado Pago y PayPal): el segundo queda como duplicado y se avisa', async () => {
  const c = await cobrado('ELSA', 'ORD-E1'), b = await abrir(c.id, 'paypal'); await liga(b.intento, 'PP-E1');
  await aplicar('ORD-E1', 'pagado', c.folio);
  esperar((await aplicar('PP-E1', 'pagado', c.folio)).resultado === 'duplicado', 'no lo detectó');
  esperar((await panel6(c.folio)).pago === 'REVISAR: paypal PP-E1: pagó dos veces. Devuelve este cobro, no el otro', (await panel6(c.folio)).pago);
  esperar((await aplicar('PP-E1', 'pagado', c.folio)).resultado === 'ya_aplicado', 'repetido');
  await aplicar('PP-E1', 'devuelto', c.folio);
  esperar((await ped6(c.id)).pagado && (await panel6(c.folio)).pago === 'pagado (mercadopago · visa)', 'devolver el duplicado quitó el pago bueno');
});
await ok('devolución completa y disputa: el pedido queda sin pagar; la parcial no', async () => {
  for (const [o, e] of [['ORD-F1', 'devuelto'], ['ORD-F2', 'contracargo']]) {
    const c = await cobrado('FITO', o); await aplicar(o, 'pagado', c.folio);
    esperar((await aplicar(o, e, c.folio)).resultado === e && !(await ped6(c.id)).pagado, e);
    esperar((await panel6(c.folio)).pago.startsWith('REVISAR'), 'panel ' + e);
    esperar((await aplicar(o, 'pagado', c.folio)).resultado === 'ignorado' && !(await ped6(c.id)).pagado, 'un aviso viejo lo revivió');
  }
  const c = await cobrado('FLOR', 'ORD-F3'); await aplicar('ORD-F3', 'pagado', c.folio); await aplicar('ORD-F3', 'devuelto_parcial', c.folio);
  esperar((await ped6(c.id)).pagado, 'la parcial quitó el pago');
});
await ok('OXXO: queda en proceso, deja pagar de otra forma, y al acreditarse se marca', async () => {
  const c = await cobrado('GILDA', 'ORD-G1'); await aplicar('ORD-G1', 'pendiente', c.folio);
  const v = await ver(c.id); esperar(v.situacion === 'pendiente' && v.pendiente.liga, JSON.stringify(v));
  esperar((await panel6(c.folio)).pago.startsWith('en proceso'), 'panel');
  const otro = await abrir(c.id); esperar(otro.situacion === 'abierto' && otro.intento !== c.intento, JSON.stringify(otro));
  esperar((await aplicar('ORD-G1', 'pagado', c.folio)).resultado === 'pagado', 'no se marcó');
});
await ok('un intento que falló puede terminar en pago; uno cancelado se cobra solo a revisión', async () => {
  const c = await cobrado('HUGO', 'ORD-H1'); await aplicar('ORD-H1', 'fallido', c.folio);
  esperar((await ver(c.id)).ultimos.mercadopago === 'fallido' && (await aplicar('ORD-H1', 'pagado', c.folio)).resultado === 'pagado', 'fallido → pagado');
  const x = await cobrado('IRMA', 'ORD-I1'); await q(`update pedidos set estado = 'cancelado' where id = $1`, [x.id]);
  esperar((await abrir(x.id)).situacion === 'cancelado' && (await aplicar('ORD-I1', 'pagado', x.folio)).resultado === 'revisar', 'cobró un cancelado');
});
await ok('modo de prueba: solo pedidos que el dueño marcó, no los que dicen «prueba» en el nombre', async () => {
  const c = await pedido6('Mariana Prueba López'), t = await pedido6('JUAN');
  await q('update pedidos set de_prueba = true where id = $1', [t.id]);
  esperar((await abrir(c.id, 'mercadopago', true)).situacion === 'solo_pruebas' && (await ver(c.id, true)).situacion === 'solo_pruebas', 'aceptó a un cliente');
  const a = await abrir(t.id, 'mercadopago', true); esperar(a.situacion === 'abierto', JSON.stringify(a));
  await liga(a.intento, 'ORDTST-J1'); await aplicar('ORDTST-J1', 'pagado', t.folio);
  esperar((await ped6(t.id)).pago_metodo === 'PRUEBA mercadopago · visa', 'no dice que es prueba');
  const r = await pedido6('RITA'); await q('update pedidos set de_prueba = true where id = $1', [r.id]);
  await liga((await abrir(r.id, 'mercadopago', true)).intento, 'ORDTST-J2'); await aplicar('ORDTST-J2', 'pendiente', r.folio);
  esperar((await ver(r.id, true)).situacion === 'pendiente' && (await ver(r.id)).situacion === 'por_pagar', 'en modo real cuenta la ficha de prueba');
});
await ok('cambió el precio y pagó la liga anterior: a revisión; al corregir el total, se acepta', async () => {
  const c = await cobrado('NORA', 'ORD-N1'); await q('update pedidos set total_mxn = 2858 where id = $1', [c.id]);
  const n = await abrir(c.id); esperar(n.reemplazadas.length === 1 && n.reemplazadas[0].orden === 'ORD-N1', JSON.stringify(n));
  const r = await aplicar('ORD-N1', 'pagado', c.folio);
  esperar(r.resultado === 'revisar' && /pagó \$1798 y el pedido ahora cuesta \$2858/.test(r.aviso) && !(await ped6(c.id)).pagado, JSON.stringify(r));
  await q('update pedidos set total_mxn = 1798 where id = $1', [c.id]);
  esperar((await aplicar('ORD-N1', 'pagado', c.folio)).resultado === 'pagado' && (await panel6(c.folio)).pago.startsWith('pagado'), 'no se corrigió');
});
await ok('marcado a mano: no aconseja devolver el único pago, y se cierra al confirmarlo', async () => {
  const c = await cobrado('OLGA', 'ORD-O1'); await q(`select marcar_pagado($1, 'mercadopago')`, [c.folio]);
  const r = await aplicar('ORD-O1', 'pagado', c.folio);
  esperar(r.resultado === 'revisar' && /a mano/.test(r.aviso) && (await ver(c.id)).situacion === 'pagado', JSON.stringify(r));
  esperar(/^REVISAR: .*a mano/.test((await panel6(c.folio)).pago), 'sin referencia, el panel no avisa: ' + (await panel6(c.folio)).pago);
  await q(`select marcar_pagado($1, 'mercadopago', 'ORD-O1')`, [c.folio]);
  esperar((await panel6(c.folio)).pago.startsWith('pagado') && (await aplicar('ORD-O1', 'pagado', c.folio)).estado === 'pagado', 'no se cerró');
  await aplicar('ORD-O1', 'devuelto', c.folio); esperar(!(await ped6(c.id)).pagado, 'lo devolvió y sigue pagado');
  const x = await cobrado('PEPE', 'ORD-P1'); await q(`update pedidos set estado = 'cancelado' where id = $1`, [x.id]); await aplicar('ORD-P1', 'pagado', x.folio);
  await q(`update pedidos set estado = 'ficha_lista' where id = $1`, [x.id]); esperar((await ver(x.id)).situacion === 'en_revision', 'reactivado: le pide pagar');
  esperar((await aplicar('ORD-P1', 'pagado', x.folio)).resultado === 'pagado', 'reactivado: no se aceptó');
});
await ok('pagó en línea y además marcaron su transferencia: avisa, y devolver la tarjeta no borra la transferencia', async () => {
  const c = await cobrado('WALTER', 'ORD-W1'); await aplicar('ORD-W1', 'pagado', c.folio);
  await q(`select marcar_pagado($1, 'mercadopago')`, [c.folio]); esperar((await panel6(c.folio)).pago === 'pagado (mercadopago)' && (await ped6(c.id)).pago_referencia === 'ORD-W1', 'misma forma de pago: falsa alarma');
  for (const ref of [null, 'SPEI-1']) {
    await q(`select marcar_pagado($1, 'transferencia', $2)`, [c.folio, ref]);
    esperar(/^REVISAR: mercadopago ORD-W1: se cobró en línea y además/.test((await panel6(c.folio)).pago), (await panel6(c.folio)).pago);
  }
  await q(`select marcar_pagado($1, 'Transferencia')`, [c.folio]); esperar((await ped6(c.id)).pago_referencia === 'SPEI-1', 'perdió la referencia');
  await aplicar('ORD-W1', 'devuelto', c.folio);
  esperar((await ped6(c.id)).pagado && (await ver(c.id)).situacion === 'pagado' && (await panel6(c.folio)).pago === 'pagado (Transferencia)', (await panel6(c.folio)).pago);
});
await ok('cancelado: el panel recuerda el dinero sin devolver y la disputa abierta; el cliente no lee solo «cancelado»', async () => {
  const cancela = (id) => q(`update pedidos set estado = 'cancelado' where id = $1`, [id]), dice = async (f) => (await panel6(f)).pago;
  const a = await cobrado('XENIA', 'ORD-X1'); await aplicar('ORD-X1', 'pagado', a.folio); await cancela(a.id);
  esperar(/^REVISAR: mercadopago ORD-X1: el pedido está cancelado y este cobro no se ha devuelto/.test(await dice(a.folio)), await dice(a.folio));
  await aplicar('ORD-X1', 'contracargo', a.folio); esperar(/disputó/.test(await dice(a.folio)), await dice(a.folio));
  await srv('select pago_aplicar($1, $2, p_detalle := $3) r', ['ORD-X1', 'contracargo', 'settled']); esperar((await dice(a.folio)) === 'cancelado', await dice(a.folio));
  const b = await cobrado('YURI', 'ORD-Y1'); await cancela(b.id); esperar((await ver(b.id)).situacion === 'cancelado', 'sin pagar');
  await aplicar('ORD-Y1', 'pagado', b.folio); esperar((await ver(b.id)).situacion === 'en_revision', 'no le dice que recibimos su dinero');
  await aplicar('ORD-Y1', 'devuelto', b.folio); esperar((await ver(b.id)).situacion === 'cancelado' && (await dice(b.folio)) === 'cancelado', await dice(b.folio));
  const p = await cobrado('ZULMA', 'PP-Z1', 'paypal'); await aplicar('PP-Z1', 'pagado', p.folio); await aplicar('PP-Z1', 'contracargo', p.folio);
  esperar(/^REVISAR/.test(await dice(p.folio)), 'disputa de PayPal'); await cancela(p.id); esperar((await dice(p.folio)) === 'cancelado', 'se quedó atorado');
});
await ok('disputa perdida de un pedido ya entregado: no se queda en REVISAR', async () => {
  const c = await cobrado('ABEL', 'ORD-AB'); await aplicar('ORD-AB', 'pagado', c.folio); await q(`update pedidos set estado = 'entregado' where id = $1`, [c.id]);
  await aplicar('ORD-AB', 'contracargo', c.folio); esperar(/disputó/.test((await panel6(c.folio)).pago), 'no avisó');
  await srv('select pago_aplicar($1, $2, p_detalle := $3) r', ['ORD-AB', 'contracargo', 'settled']); esperar((await panel6(c.folio)).pago === 'sin pagar', (await panel6(c.folio)).pago);
});
await ok('cobro doble con el precio cambiado: no le pide pagar otra vez; una ficha viva se ve aunque abra PayPal', async () => {
  const c = await cobrado('BETO', 'ORD-BE'), b = await abrir(c.id, 'paypal'); await liga(b.intento, 'PP-BE');
  await aplicar('ORD-BE', 'pagado', c.folio); await aplicar('PP-BE', 'pagado', c.folio); await q('update pedidos set total_mxn = 1998 where id = $1', [c.id]);
  await aplicar('ORD-BE', 'devuelto', c.folio); esperar((await ver(c.id)).situacion === 'en_revision', (await ver(c.id)).situacion);
  const o = await cobrado('CIRA', 'ORD-CI'); await aplicar('ORD-CI', 'pendiente', o.folio); await liga((await abrir(o.id, 'paypal')).intento, 'PP-CI');
  esperar(/^en proceso/.test((await panel6(o.folio)).pago), (await panel6(o.folio)).pago);
});
await ok('pagó dos veces y se devolvió el primero: el segundo pasa a ser el bueno', async () => {
  const c = await cobrado('QUICO', 'ORD-Q1'), b = await abrir(c.id, 'paypal'); await liga(b.intento, 'PP-Q1');
  await aplicar('ORD-Q1', 'pagado', c.folio); await aplicar('PP-Q1', 'pagado', c.folio); await aplicar('ORD-Q1', 'devuelto', c.folio);
  const p = await ped6(c.id); esperar(p.pagado && p.pago_referencia === 'PP-Q1' && (await panel6(c.folio)).pago === 'pagado (paypal · visa)', JSON.stringify(await panel6(c.folio)));
  esperar((await aplicar('ORD-Q1', 'pagado', c.folio)).resultado === 'ignorado' && (await aplicar('PP-Q1', 'pagado', c.folio)).resultado === 'ya_aplicado', 'repetidos');
});
await ok('la primera noticia ya trae una devolución parcial: cuenta como pagado', async () => {
  const c = await cobrado('RAUL', 'ORD-R1');
  esperar((await aplicar('ORD-R1', 'devuelto_parcial', c.folio)).resultado === 'devuelto_parcial' && (await ped6(c.id)).pagado, 'quedó sin pagar');
  esperar((await abrir(c.id)).situacion === 'pagado', 'se puede pagar otra vez');
  const b = await cobrado('SARA', 'ORD-S1'); await q('update pedidos set total_mxn = 1500 where id = $1', [b.id]); await aplicar('ORD-S1', 'pagado', b.folio);
  esperar((await aplicar('ORD-S1', 'devuelto_parcial', b.folio)).estado === 'revisar', 'borró la alerta');
});
await ok('le regalaron el pedido y pagó de todos modos: el panel avisa', async () => {
  const c = await cobrado('TITO', 'ORD-T1'); await q('update pedidos set gratis = true, total_mxn = 0 where id = $1', [c.id]);
  await aplicar('ORD-T1', 'pagado', c.folio); esperar(/^REVISAR: .*gratis. Devuelve/.test((await panel6(c.folio)).pago), (await panel6(c.folio)).pago);
  await aplicar('ORD-T1', 'devuelto', c.folio); esperar((await panel6(c.folio)).pago === 'gratis', 'no se quitó');
});
await ok('la disputa dice cómo terminó y se cierra al marcar el pedido pagado', async () => {
  const c = await cobrado('UMA', 'ORD-U1'); await aplicar('ORD-U1', 'pagado', c.folio); await aplicar('ORD-U1', 'contracargo', c.folio);
  await srv('select pago_aplicar($1, $2, p_detalle := $3) r', ['ORD-U1', 'contracargo', 'reimbursed']);
  esperar(/la disputa terminó \(reimbursed\)/.test((await panel6(c.folio)).pago), (await panel6(c.folio)).pago);
  await q('select marcar_pagado($1)', [c.folio]); esperar((await panel6(c.folio)).pago.startsWith('pagado'), 'no se cerró');
});
await ok('una avalancha de ligas sin usar no atrasa el repaso de un cliente', async () => {
  const c = await cobrado('VERO', 'ORD-V1'); await q(`update pagos set creado = now() - interval '6 minutes' where orden = 'ORD-V1'`);
  const basura = await pedido6('BASURA');
  await q(`insert into pagos (pedido, proveedor, prueba, monto_mxn, orden, estado, creado) select $1, 'paypal', false, 1, 'BASURA-' || g, 'vencido', now() - interval '9 hours' from generate_series(1, 600) g`, [basura.id]);
  await q(`update pagos set estado = 'pendiente' where orden like 'BASURA-5%'`);
  esperar((await como('service_role', () => q('select orden from pagos_por_revisar(false, 20)'))).length === 20, 'no llenó');
  for (let i = 0; i < 8; i++) if ((await como('service_role', () => q('select orden from pagos_por_revisar(false, 20)'))).some((x) => x.orden === 'ORD-V1')) return;
  throw new Error('no salió en 9 vueltas');
});
await ok('gratis, inexistente y demasiados intentos', async () => {
  esperar((await ver(ids.b)).situacion === 'gratis' && (await abrir(ids.b)).situacion === 'gratis', 'gratis');
  esperar((await ver('99999999-0000-0000-0000-000000000000')).situacion === 'no_existe', 'inexistente');
  const p = await pedido6('KIKO');
  for (let i = 0; i < 20; i++) await srv('select pago_descartar($1, $2) r', [(await abrir(p.id)).intento, 'prueba']);
  esperar((await abrir(p.id)).situacion === 'demasiados', 'sin tope');
});
await ok('el repaso toma los abiertos viejos una sola vez', async () => {
  const c = await cobrado('LUIS', 'ORD-L1'); await q(`update pagos set creado = now() - interval '10 minutes' where orden = 'ORD-L1'`);
  const toma = async () => (await como('service_role', () => q('select orden from pagos_por_revisar(false, 50)'))).map((x) => x.orden);
  esperar((await toma()).includes('ORD-L1'), 'no lo tomó'); esperar(!(await toma()).includes('ORD-L1'), 'lo repitió');
});
await ok('el panel arma la liga cuando hay dirección, y no la muestra si ya pagó', async () => {
  const p = await pedido6('MIMI'); esperar((await panel6(p.folio)).liga_de_pago === null, 'sin dirección');
  await q(`update ajustes set valor = 'https://pagos.ejemplo.mx/' where clave = 'pagos_url'`);
  esperar((await panel6(p.folio)).liga_de_pago === 'https://pagos.ejemplo.mx/pagar/' + p.id, JSON.stringify(await panel6(p.folio)));
  await q('update pedidos set pagado = true where id = $1', [p.id]); esperar((await panel6(p.folio)).liga_de_pago === null, 'pagado');
  await db.exec(V6); esperar((await q(`select valor v from ajustes where clave = 'pagos_url'`))[0].v, 'volver a ejecutar borró la dirección');
});
for (const [que, sql] of [['ver pagos', 'select * from pagos'], ['ver el panel de pagos', 'select * from panel_pagos'],
  ['marcar un pago', `select pago_aplicar('ORD-A1', 'pagado')`], ['abrir un cobro', `select pago_abrir('${ids.a}', 'paypal', true)`], ['ver un pedido', `select pago_ver('${ids.a}', true)`]])
  await falla(`la página (anon) no puede ${que}`, () => como('anon', () => q(sql)), 'permission denied');

// --- v7: códigos de cortesía ---
const V7 = fs.readFileSync(RAIZ + 'schema_v7_cortesia.sql', 'utf8');
const sirve = async (c) => (await como('anon', () => q('select validar_cupon($1) v', [c])))[0].v;
const cortesia = async (palabra = null, usos = 1, dias = null) => (await q(`select crear_cortesia($1, $2, $3, 'prueba') r`, [palabra, usos, dias]))[0].r;
const con = async (codigo, id = crypto.randomUUID()) => (await como('anon', () => q(`select crear_pedido($1, 'bostoniana', $2::jsonb, '{}'::jsonb, $3) r`, [id, datos('CORTESIA'), codigo])))[0].r;
const cupon = async (c) => (await q('select * from cupones where codigo = $1', [c]))[0];
await q(`insert into cupones (codigo, nota) values ('VIEJO-SIN-USAR', 'x'), ('Corazón-22', 'x')`);
await ok('schema_v7_cortesia.sql se ejecuta dos veces y respeta los códigos que ya había', async () => {
  await db.exec(V7); await db.exec(V7);
  esperar(!(await sirve('ORTO-PRUEBA')), 'revivió uno usado'); esperar(await sirve('VIEJO-SIN-USAR') && await sirve('corazón-22') && await sirve('CORAZON-22'), 'perdió uno sin usar');
  esperar((await con('viejo-sin-usar')).gratis && !(await sirve('VIEJO-SIN-USAR')), 'ya no es de un solo uso');
  esperar(!/un solo uso/.test((await q(`select respuesta r from bot_respuestas where clave = 'codigo_promocion'`))[0].r), 'el WhatsApp dice otra cosa');
});
await ok('v7: un código sirve justo las veces que se pidió, y el pedido queda en $0', async () => {
  esperar((await cortesia('Pie Contentó 472', 2)) === 'PIECONTENTO472: sirve para 2 pedidos, sin fecha de vencimiento', 'texto');
  const a = await con(' pie contento 472. '), p = (await q('select gratis, total_mxn, cupon from pedidos where folio = $1', [a.folio]))[0];
  esperar(a.gratis && a.total === 0 && p.gratis && p.total_mxn === 0 && p.cupon === 'PIECONTENTO472', JSON.stringify([a, p]));
  esperar(await sirve('*piecontento472*'), 'se gastó antes'); esperar((await con('PIE\u200bCONTENTÓ472')).gratis, 'segundo uso');
  const c = await con('PIECONTENTO472'); esperar(!c.gratis && c.total === 2858 && !(await sirve('PIECONTENTO472')), 'tercer uso: ' + JSON.stringify(c));
});
await ok('v7: reintentar no gasta otro uso; el código agregado al reintentar sí se aplica, salvo que haya un cobro en camino', async () => {
  await cortesia('PASOFIRME815', 3); const id = crypto.randomUUID(); await con('PASOFIRME815', id); esperar((await con('PASOFIRME815', id)).gratis, 'reintento');
  esperar((await cupon('PASOFIRME815')).usos === 1, 'gastó dos');
  const sin = crypto.randomUUID(), f = (await con(null, sin)).folio, r = await con('PASOFIRME815', sin); esperar(r.gratis && r.total === 0 && r.folio === f && (await cupon('PASOFIRME815')).usos === 2, JSON.stringify(r));
  const c = await cobrado('CORTE', 'ORD-CORTE'); esperar(!(await con('PASOFIRME815', c.id)).gratis && (await cupon('PASOFIRME815')).usos === 2, 'con una liga abierta');
  const k = crypto.randomUUID(); await con(null, k); await q(`update pedidos set pagado = true where id = $1`, [k]); esperar(!(await con('PASOFIRME815', k)).gratis, 'ya pagado');
});
await ok('v7: vence al terminar el día en México; apagado no sirve; inventar uno sí', async () => {
  esperar(/^LUNAAZUL907: sirve para 5 pedidos, hasta el \d\d\/\d\d\/\d{4}$/.test(await cortesia('LUNAAZUL907', 5, 3)), 'texto');
  esperar((await q(`select to_char(vence at time zone 'America/Mexico_City', 'HH24:MI') h, (vence at time zone 'America/Mexico_City')::date - (now() at time zone 'America/Mexico_City')::date d from cupones where codigo = 'LUNAAZUL907'`))
    .every((x) => x.h === '00:00' && x.d === 4), 'hora'); esperar(await sirve('LUNAAZUL907'), 'vigente');
  await q(`update cupones set vence = now() - interval '1 minute' where codigo = 'LUNAAZUL907'`); esperar(!(await sirve('LUNAAZUL907')) && !(await con('LUNAAZUL907')).gratis, 'vencido');
  await cortesia('SOLVERDE604', 5); esperar((await q(`select apagar_cortesia('Sol Verde 604') r`))[0].r === 'SOLVERDE604: apagado' && !(await sirve('SOLVERDE604')) && !(await con('SOLVERDE604')).gratis, 'apagado');
  const r = await cortesia(); esperar(/^ORTO[0-9A-F]{8}: sirve para 1 pedido, sin/.test(r) && await sirve(r.split(':')[0]), r);
  for (const x of [null, '', '  ', '...', 'NOEXISTE']) esperar(!(await sirve(x)) && !(await con(x)).gratis, 'aceptó ' + x);
});
await ok('v7: una sola palabra, sin números, la redimen muchas personas', async () => {
  esperar((await cortesia('Unicornio', 100)) === 'UNICORNIO: sirve para 100 pedidos, sin fecha de vencimiento', 'texto');
  for (const x of ['unicornio', 'Unicornio ', 'UNICORNIO', 'uni cornio', 'Únicornio.']) { const r = await con(x); esperar(r.gratis && r.total === 0, x); }
  esperar((await cupon('UNICORNIO')).usos === 5 && await sirve('unicornio'), 'usos');
});
await ok('v7: editar la tabla a mano da lo que se espera, y sobrevive a ejecutar otra vez la v4', async () => {
  await q(`insert into cupones (codigo) values ('a mano 22')`); esperar(await sirve('A MANO 22') && (await con('amano22')).gratis && !(await sirve('AMANO22')), 'agregado a mano');
  await q(`update cupones set usos_max = 3 where codigo = 'AMANO22'`); esperar(await sirve('AMANO22') && (await cupon('AMANO22')).usos === 1, 'más usos');
  await q(`update cupones set usado = true where codigo = 'AMANO22'`); esperar(!(await sirve('AMANO22')), 'marcado como agotado');
  await q(`update cupones set usado = false where codigo = 'AMANO22'`); esperar(await sirve('AMANO22') && (await cupon('AMANO22')).usos === 0, 'reactivado');
  await db.exec(fs.readFileSync(RAIZ + 'schema_v4_whatsapp.sql', 'utf8')); esperar((await con('AMANO22')).gratis && (await con('AMANO22')).gratis, 'con la v4 encima');
  await db.exec(V7); const c = await cupon('AMANO22'); esperar(c.usos === 2 && !c.usado && (await con('AMANO22')).gratis && !(await sirve('AMANO22')), JSON.stringify(c));
});
for (const [x, por] of [['PIE', '4 a 40'], ['123456789', '4 a 40'], ['cortesía 2026', 'adivinar'], ['ortostep-gratis', 'adivinar'], ['2026CORTESIAS', 'adivinar'], ['TUPALABRA', 'adivinar'], ['PASOFIRME815', 'ya existe']])
  await falla(`v7: no deja crear «${x}»`, () => cortesia(x), por);
await falla('v7: no deja cero usos', () => cortesia('OTRAPALABRA', 0), '1 a 1000'); await falla('v7: no deja cero días', () => cortesia('OTRAPALABRA', 1, 0), '1 a 3650');
await falla('v7: apagar uno que no existe avisa', () => q(`select apagar_cortesia('NOEXISTE')`), 'No existe el código');
for (const [que, sql] of [['ver los códigos', 'select * from cupones'], ['crear códigos', `select crear_cortesia('HACKEADO123', 100)`], ['gastar códigos', `select usar_cupon('PASOFIRME815', null)`], ['apagar códigos', `select apagar_cortesia('PASOFIRME815')`]])
  await falla(`v7: la página (anon) no puede ${que}`, () => como('anon', () => q(sql)), 'permission denied');

// --- v8: respuestas de WhatsApp que hablan de comodidad ---
const V8 = fs.readFileSync(RAIZ + 'schema_v8_textos.sql', 'utf8');
await ok('schema_v8_textos.sql cambia las respuestas originales, dos veces sin daño, y respeta lo editado', async () => {
  const antes = (await q('select count(*)::int n from bot_respuestas'))[0].n;
  await q(`update bot_respuestas set respuesta = 'Mi texto: lo ve un ortesista.' where clave = 'garantia'`); await q(`update bot_respuestas set respuesta = 'Marcas dónde te duele.' where clave = 'que_capturas'`);
  const r1 = (await db.exec(V8)).at(-1).rows[0], r2 = (await db.exec(V8)).at(-1).rows[0];
  for (const r of [r1, r2]) esperar(Number(r.respuestas) === antes && Number(r.por_revisar) === 2 && r.cuales.split(', ').sort().join() === 'garantia,que_capturas', JSON.stringify(r));
  const t = Object.fromEntries((await q('select clave, pregunta, respuesta from bot_respuestas')).map((x) => [x.clave, x.pregunta + ' ' + x.respuesta]));
  esperar(t.garantia.endsWith('Mi texto: lo ve un ortesista.'), 'pisó lo editado'); esperar(/Consulta antes a tu médico/.test(t.diabetes) && !/pie diab/i.test(t.diabetes) && /No las uses si tienes heridas/.test(t.diabetes) && /No las uses si tienes heridas/.test(t.no_medico), 'diabetes');
  esperar(/datos\? Tus fotos, tus videos y lo que nos cuentas de tus pies solo los usamos para diseñar,/.test(t.privacidad), t.privacidad);
  esperar(/a tu medida, para tu comodidad/.test(t.que_es) && /envío|enviamos gratis/.test(t.que_es) && /límite|número limitado de usos/.test(t.codigo_promocion) && /enviar tu pedido/.test(t.codigo_promocion), t.que_es + t.codigo_promocion);
});

console.log(`\n${pasos} correctas, ${fallos} con fallo`);
process.exit(fallos ? 1 : 0);
