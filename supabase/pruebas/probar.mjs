// Prueba los SQL de ORTOSTEP en PGlite (Postgres en WASM), simulando lo mínimo de Supabase.
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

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

// --- v9: tablero del panel y respuestas rápidas ---
const V9 = fs.readFileSync(RAIZ + 'schema_v9_tablero.sql', 'utf8');
// Supabase da permisos a anon y authenticated sobre todo lo que se crea: la v9 tiene que quitarlos.
await db.exec(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`);
const rapida = async (atajo) => (await q('select * from wa_respuestas_rapidas where atajo = $1', [atajo]))[0];
await ok('schema_v9_tablero.sql se ejecuta dos veces y respeta las respuestas rápidas editadas', async () => {
  await db.exec(V9);
  const r = await q('select atajo, texto from wa_respuestas_rapidas order by orden, atajo');
  esperar(r.map((x) => x.atajo).join() === 'saludo,pedido,precios,gracias', JSON.stringify(r));
  esperar(r[0].texto === '¡Hola! Gracias por escribir a ORTOSTEP. ¿En qué te ayudo?' && r[1].texto.includes('en {enlace_pagina}: eliges'), JSON.stringify(r));
  esperar(r[2].texto === 'Precios por par, con envío gratis a todo México: Plantilla Clásica ${precio_clasica}, Plantilla Deportiva ${precio_deportiva} y Bostoniana ${precio_bostoniana}.', r[2].texto);
  const antes = await rapida('saludo'); await new Promise((f) => setTimeout(f, 20));
  await q(`update wa_respuestas_rapidas set texto = 'Hola, aquí el equipo de ORTOSTEP.' where atajo = 'saludo'`);
  await q(`insert into wa_respuestas_rapidas (atajo, texto, orden) values ('horario', 'Te contestamos de 9 a 18 h.', 50)`);
  esperar((await rapida('saludo')).actualizado > antes.actualizado, 'no anotó la fecha del cambio');
  await db.exec(V9);
  esperar((await rapida('saludo')).texto === 'Hola, aquí el equipo de ORTOSTEP.' && (await rapida('horario')) && (await q('select count(*)::int n from wa_respuestas_rapidas'))[0].n === 5, 'pisó lo editado');
});
for (const [que, atajo, texto, por] of [['mayúsculas en el atajo', 'Saludo', 'x', 'atajo_check'], ['espacios en el atajo', 'mi saludo', 'x', 'atajo_check'],
  ['acentos en el atajo', 'adiós', 'x', 'atajo_check'], ['un atajo que empieza con guion', '-hola', 'x', 'atajo_check'], ['un atajo de 31 letras', 'a'.repeat(31), 'x', 'atajo_check'],
  ['un texto vacío', 'vacio', '   ', 'texto_check'], ['un texto de 2001 letras', 'largo', 'x'.repeat(2001), 'texto_check'], ['un atajo repetido', 'gracias', 'Otra vez', 'duplicate key']])
  await falla(`v9: las respuestas rápidas no aceptan ${que}`, () => q('insert into wa_respuestas_rapidas (atajo, texto) values ($1, $2)', [atajo, texto]), por);
await ok('v9: un atajo de 30 letras con números, guion y guion bajo, y un texto de 2000, sí se guardan', async () => {
  const atajo = '0a_-' + 'b'.repeat(26);
  await q('insert into wa_respuestas_rapidas (atajo, texto) values ($1, $2)', [atajo, 'x'.repeat(2000)]);
  await q('delete from wa_respuestas_rapidas where atajo = $1', [atajo]);
});

await ok('v9: pasar a una persona hace lo mismo que antes y además anota el pase con su motivo', async () => {
  const E = '+5215511110005';
  await q(`insert into wa_conversaciones (telefono, nombre) values ($1, 'Eva')`, [E]);
  for (const m of ['pide factura', 'x'.repeat(600), null]) await como('service_role', () => q('select wa_pasar_a_persona($1, $2)', [E, m]));
  await como('service_role', () => q('select wa_pasar_a_persona($1, $2)', ['+5215500000000', 'no existe ese chat']));
  const ev = await q('select telefono, tipo, motivo from wa_eventos order by id');
  esperar(ev.length === 3 && ev.every((e) => e.telefono === E && e.tipo === 'pase_a_persona') && ev[0].motivo === 'pide factura' && ev[1].motivo.length === 500 && ev[2].motivo === '',
    JSON.stringify(ev.map((e) => [e.telefono, e.motivo.length])));
  const c = (await q('select modo, pendiente, motivo, humano_desde is not null h from wa_conversaciones where telefono = $1', [E]))[0];
  esperar(c.modo === 'humano' && c.pendiente && c.motivo === '' && c.h, JSON.stringify(c));
  await q('delete from wa_conversaciones where telefono = $1', [E]);
  esperar((await q('select count(*)::int n from wa_eventos'))[0].n === 0, 'borrar el chat dejó sus pases');
});
await ok('v9: si el servidor repite la llamada, el mismo pase se anota una sola vez', async () => {
  const E = '+5215511110005', pasar = (m) => como('service_role', () => q('select wa_pasar_a_persona($1, $2)', [E, m]));
  const eventos = async () => (await q('select motivo from wa_eventos where telefono = $1 order by id', [E])).map((e) => e.motivo);
  await q(`insert into wa_conversaciones (telefono, nombre) values ($1, 'Eva')`, [E]);
  await pasar('Pide hablar con alguien'); await pasar('Pide hablar con alguien'); await pasar('Pide hablar con alguien');
  let ev = await eventos();
  esperar(isDeepStrictEqual(ev, ['Pide hablar con alguien']), 'tres llamadas iguales seguidas: ' + JSON.stringify(ev));
  await pasar('tiene una queja');   // otro motivo sí es otro pase
  await q(`update wa_conversaciones set modo = 'bot', pendiente = false, motivo = '' where telefono = $1`, [E]);   // «devolver al asistente»
  await pasar('Pide hablar con alguien');
  ev = await eventos();
  esperar(isDeepStrictEqual(ev, ['Pide hablar con alguien', 'tiene una queja', 'Pide hablar con alguien']), 'después de devolverlo al asistente: ' + JSON.stringify(ev));
  await q('delete from wa_conversaciones where telefono = $1', [E]);
});
await falla('v9: wa_eventos solo guarda pases a una persona', () => q(`insert into wa_eventos (telefono, tipo) values ('+5215511110005', 'otro')`), 'tipo_check');
await ok('v9: etapa_pedido sigue la misma regla que «¿cómo va mi pedido?»', async () => {
  const casos = [[['nuevo', false, false, null], 'esperando_pago'], [['nuevo', true, false, null], 'por_entrar_a_diseno'], [['ficha_lista', false, true, 'ficha_lista'], 'por_entrar_a_diseno'],
    [['ficha_lista', false, false, 'en_cola_diseno'], 'en_diseno'], [['nuevo', false, false, 'requiere_revision'], 'revision'], [['nuevo', true, false, 'rechazado'], 'revision'],
    [['stl_listo', true, false, 'stl_validado'], 'diseno_terminado'], [['en_produccion', true, false, 'stl_validado'], 'en_fabricacion'], [['enviado', true, false, null], 'enviado'],
    [['entregado', false, true, 'stl_validado'], 'entregado'], [['cancelado', true, false, 'stl_validado'], 'cancelado']];
  for (const [args, etapa] of casos) esperar((await q('select etapa_pedido($1, $2, $3, $4) e', args))[0].e === etapa, JSON.stringify(args) + ' → ' + etapa);
  const r = await q(`select w.etapa a, etapa_pedido(p.estado, p.pagado, p.gratis, (select estado from disenos d where d.pedido = p.id order by version desc limit 1)) b
                       from pedidos p, lateral pedidos_por_whatsapp('+52' || right(regexp_replace(p.whatsapp, '[^0-9]', '', 'g'), 10)) w where w.folio = p.folio`);
  esperar(r.length >= 5 && r.every((x) => x.a === x.b), JSON.stringify(r.filter((x) => x.a !== x.b)));
});

// Tablero con datos sembrados a mano. T(d, 'hh:mm') = hace d días a esa hora, en hora del centro de México.
const MX = `'America/Mexico_City'`;
const T = (d, h) => `((((now() at time zone ${MX})::date - ${d}) + time '${h}') at time zone ${MX})`;
const HOY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Mexico_City' }).format(new Date());
const dia = (d) => { const x = new Date(HOY + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() - d); return x.toISOString().slice(0, 10); };
const tablero = async (n) => (await como('service_role', () => q('select wa_tablero($1) t', [n])))[0].t;
const igual = (real, esperado, que) => esperar(isDeepStrictEqual(real, esperado), `${que}: ${JSON.stringify(real)}`);
// Estas pruebas del tablero se repiten con la v10, que agrega claves: pares (en pedidos y en cada producto), pedidos_2x1,
// y producto2 y promo en los últimos pedidos. Con conV10 se esperan también esas claves; lo demás debe quedar igual.
let conV10 = false;
const prod = (...v) => ['clasica', 'deportiva', 'sandalia', 'bostoniana'].map((producto, i) =>
  ({ producto, pedidos: v[i][0], pagados: v[i][1], ventas_mxn: v[i][2], ...(conV10 ? { pares: v[i][3] } : {}) }));
const pedidosV9 = (o, pares) => conV10 ? { ...o, pedidos_2x1: 0, pares } : o;
const ultimoV9 = (o) => conV10 ? { ...o, producto2: null, promo: null } : o;
const etapas = (...v) => ['esperando_pago', 'por_entrar_a_diseno', 'en_diseno', 'revision', 'diseno_terminado', 'en_fabricacion', 'enviado', 'entregado', 'cancelado']
  .map((etapa, i) => ({ etapa, pedidos: v[i] }));
const horas = (o) => Array.from({ length: 24 }, (_, h) => o[h] || 0);
const wa = (personas, personas_nuevas, recibidos, del_asistente, del_equipo, no_entregados, pases, solo_asistente, respuesta_equipo_min, pases_sin_respuesta) =>
  ({ personas, personas_nuevas, recibidos, del_asistente, del_equipo, no_entregados, pases, solo_asistente, esperando_ahora: 2, respuesta_equipo_min, pases_sin_respuesta });
const folio9 = (n) => 'OS-V9-' + String(n).padStart(2, '0');
const [A, B, C, D, F] = ['+5215511110001', '+5215511110002', '+5215511110003', '+5215511110004', '+5215511110006'];
const sembrarV9 = async () => {
  await q('delete from wa_conversaciones');         // sin chats de antes (se borran también sus mensajes y pases)
  await q('update pedidos set de_prueba = true');   // los pedidos de las pruebas de arriba quedan «de prueba»: ninguno debe contar
  for (const [tel, d, h, pendiente] of [[A, 40, '10:00', false], [B, 6, '00:00', false], [C, 0, '00:00', true], [D, 7, '23:59:59', true], [F, 60, '09:00', false]])
    await q(`insert into wa_conversaciones (telefono, pendiente, creado) values ($1, $2, ${T(d, h)})`, [tel, pendiente]);
  const mensajes = [
    [A, 'cliente', 40, '10:00'], [A, 'bot', 40, '10:01', 'delivered'], [A, 'asesor', 40, '10:38', 'delivered'], [A, 'cliente', 1, '23:59:59'], [A, 'bot', 0, '00:00', 'failed'],
    [B, 'cliente', 6, '00:00'], [B, 'bot', 6, '00:01', 'sent'], [B, 'cliente', 6, '09:30'], [B, 'asesor', 6, '10:00', 'undelivered'], [B, 'asesor', 6, '10:20', 'delivered'],
    [C, 'cliente', 0, '00:00'], [C, 'sistema', 0, '00:00'],
    [D, 'cliente', 7, '23:59:59'], [D, 'cliente', 2, '12:00'], [D, 'asesor', 2, '12:30:10'], [D, 'asesor', 1, '08:40', 'read']];
  for (const [tel, autor, d, h, envio = null] of mensajes)
    await q(`insert into wa_mensajes (telefono, autor, texto, envio, creado) values ($1, $2, 'x', $3, ${T(d, h)})`, [tel, autor, envio]);
  // Contestados: A a los 33 min, B a los 10 y en el mismo instante, D a los 20 min 10 s y a las 20 h. Sin contestar: C y los 8 de F.
  const pases = [[A, 40, '10:05', 'pide factura'], [B, 6, '09:50', 'pide factura'], [B, 6, '10:20', 'tiene una queja'], [D, 2, '12:10', '  '], [C, 0, '00:00', 'tiene una queja'], [D, 2, '12:40', ' pide factura\n'],
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => [F, 60, '10:00', 'zona ' + n])];
  for (const [tel, d, h, motivo] of pases)
    await q(`insert into wa_eventos (telefono, tipo, motivo, creado) values ($1, 'pase_a_persona', $2, ${T(d, h)})`, [tel, motivo]);
  const P = (n, producto, total, creado, whatsapp, o = {}) => ({ n, producto, total, creado, whatsapp, gratis: false, pagado: null, estado: 'nuevo', prueba: false, disenos: [], ...o });
  const pedidos = [
    P(1, 'clasica', 1798, [0, '00:00'], '5511110001', { pagado: [0, '00:00'] }),                                         // A escribió antes
    P(2, 'deportiva', 1998, [1, '23:59:59'], '5511110003', { pagado: [0, '00:00'], disenos: [[1, 'en_cola_diseno']] }),     // C escribió después
    P(3, 'bostoniana', 0, [3, '15:00'], '5511110004', { gratis: true, disenos: [[2, 'stl_validado'], [1, 'en_cola_diseno']] }),
    P(4, 'clasica', 1798, [6, '00:00'], '5512345678', { pagado: [5, '10:00'], estado: 'cancelado' }),
    P(5, 'sandalia', 2798, [7, '23:59:59'], '5511110002', { pagado: [6, '08:00'], estado: 'en_produccion' }),
    P(6, 'clasica', 1798, [20, '12:00'], '1234', { estado: 'cancelado' }),
    P(7, 'deportiva', 1998, [45, '12:00'], '5511110001', { pagado: [44, '12:00'], estado: 'entregado' }),
    P(8, 'clasica', 1798, [2, '10:00'], '+52 1 (55) 1111-0004', { disenos: [[1, 'requiere_revision']] }),
    P(9, 'clasica', 1798, [0, '00:00'], '5511110001', { pagado: [0, '00:00'], prueba: true }),
    P(10, 'bostoniana', 2858, [60, '09:00'], '5511110006', { estado: 'enviado' }),                                      // mismo instante que su chat: no es «antes»
    P(11, 'deportiva', 0, [1, '12:00'], null, { gratis: true, pagado: [1, '12:00'] }),
    P(12, 'clasica', 1500, [400, '12:00'], null, { pagado: [3, '12:00'] }),
    P(13, 'sandalia', 2798, [4, '08:00'], '5511110003', { disenos: [[1, 'ficha_lista']] })];
  for (const p of pedidos) {
    const id = '99999999-0000-0000-0000-0000000009' + String(p.n).padStart(2, '0');
    await q(`insert into pedidos (id, folio, creado, producto, precio_mxn, total_mxn, gratis, pagado, pagado_en, estado, whatsapp, de_prueba, datos, archivos)
             values ($1, $2, ${T(...p.creado)}, $3, $4, $4, $5, $6, ${p.pagado ? T(...p.pagado) : 'null'}, $7, $8, $9, '{}', '{}')`,
      [id, folio9(p.n), p.producto, p.total, p.gratis, !!p.pagado, p.estado, p.whatsapp, p.prueba]);
    for (const [version, estado] of p.disenos) await q(`insert into disenos (pedido, version, estado, ficha) values ($1, $2, $3, '{}')`, [id, version, estado]);
  }
};
await ok('v9: se siembran chats, mensajes, pases y pedidos en distintos días y horas', sembrarV9);
// v: 'v9' o 'v10' (con la v10 se esperan también sus claves nuevas). pares: los pedidos sin cancelar de cada producto.
async function tableroV9(v) {
await ok(`${v}: tablero de hoy: cuenta desde la medianoche del centro de México, sin el pedido de prueba`, async () => {
  igual(await tablero(1), {
    dias: 1, desde: HOY, hasta: HOY,
    whatsapp: wa(1, 1, 1, 1, 0, 1, 1, 0, null, 1),
    pedidos: pedidosV9({ nuevos: 1, pagados: 2, ventas_mxn: 3796, ticket_promedio_mxn: 1898, cortesias: 0, cancelados: 0, desde_whatsapp: 1,
               por_producto: prod([1, 1, 1798, 1], [0, 1, 1998, 0], [0, 0, 0, 0], [0, 0, 0, 0]), por_etapa: etapas(0, 1, 0, 0, 0, 0, 0, 0, 0) }, 1),
    por_dia: [{ dia: HOY, recibidos: 1, respondidos: 1, pedidos: 1 }],
    por_hora: horas({ 0: 1 }),
    motivos: [{ motivo: 'tiene una queja', veces: 1 }],
    ultimos_pedidos: [ultimoV9({ folio: 'OS-V9-01', fecha: HOY, producto: 'clasica', total_mxn: 1798, pago: 'pagado', etapa: 'por_entrar_a_diseno' })],
  }, 'hoy');
});
await ok(`${v}: lo de las 23:59:59 cuenta para ayer y lo de las 00:00 para hoy`, async () => {
  const t = await tablero(2);
  esperar(t.desde === dia(1) && t.whatsapp.recibidos === 2 && t.whatsapp.solo_asistente === 1 && t.pedidos.nuevos === 3, JSON.stringify(t));
  igual(t.por_dia, [{ dia: dia(1), recibidos: 1, respondidos: 1, pedidos: 2 }, { dia: HOY, recibidos: 1, respondidos: 1, pedidos: 1 }], 'por día');
  igual(t.por_hora, horas({ 0: 1, 23: 1 }), 'por hora');
});
await ok(`${v}: tablero de 7 días: mensajes, pases, mediana de respuesta (con decimales), ventas, etapas y últimos pedidos`, async () => {
  igual(await tablero(7), {
    dias: 7, desde: dia(6), hasta: HOY,
    whatsapp: wa(4, 2, 5, 2, 4, 2, 5, 1, 15.1, 1),
    pedidos: pedidosV9({ nuevos: 7, pagados: 4, ventas_mxn: 8094, ticket_promedio_mxn: 2024, cortesias: 2, cancelados: 1, desde_whatsapp: 3,
               por_producto: prod([3, 2, 3298, 2], [2, 1, 1998, 2], [1, 1, 2798, 1], [1, 0, 0, 1]), por_etapa: etapas(1, 2, 1, 1, 1, 0, 0, 0, 1) }, 6),
    por_dia: [[6, 2, 3, 1], [5, 0, 0, 0], [4, 0, 0, 1], [3, 0, 0, 1], [2, 1, 1, 1], [1, 1, 1, 2], [0, 1, 1, 1]]
      .map(([d, recibidos, respondidos, pedidos]) => ({ dia: dia(d), recibidos, respondidos, pedidos })),
    por_hora: horas({ 0: 2, 9: 1, 12: 1, 23: 1 }),
    motivos: [{ motivo: 'pide factura', veces: 2 }, { motivo: 'tiene una queja', veces: 2 }, { motivo: 'Sin motivo', veces: 1 }],
    ultimos_pedidos: [[1, 0, 'clasica', 1798, 'pagado', 'por_entrar_a_diseno'], [2, 1, 'deportiva', 1998, 'pagado', 'en_diseno'],
      [11, 1, 'deportiva', 0, 'cortesia', 'por_entrar_a_diseno'], [8, 2, 'clasica', 1798, 'pendiente', 'revision'], [3, 3, 'bostoniana', 0, 'cortesia', 'diseno_terminado'],
      [13, 4, 'sandalia', 2798, 'pendiente', 'esperando_pago'], [4, 6, 'clasica', 1798, 'pagado', 'cancelado']]
      .map(([n, d, producto, total_mxn, pago, etapa]) => ultimoV9({ folio: folio9(n), fecha: dia(d), producto, total_mxn, pago, etapa })),
  }, '7 días');
});
await ok(`${v}: tablero de 30 días: el borde de la semana y los cancelados`, async () => {
  const t = await tablero(30);
  igual(t.whatsapp, wa(4, 3, 6, 2, 4, 2, 5, 1, 15.1, 1), 'whatsapp');
  igual(t.pedidos, pedidosV9({ nuevos: 9, pagados: 4, ventas_mxn: 8094, ticket_promedio_mxn: 2024, cortesias: 2, cancelados: 2, desde_whatsapp: 3,
    por_producto: prod([4, 2, 3298, 2], [2, 1, 1998, 2], [2, 1, 2798, 2], [1, 0, 0, 1]), por_etapa: etapas(1, 2, 1, 1, 1, 1, 0, 0, 2) }, 7), 'pedidos');
  esperar(t.desde === dia(29) && t.por_dia.length === 30 && t.por_dia[0].dia === dia(29) && t.por_dia[29].dia === HOY, 'días');
  igual(t.por_dia[22], { dia: dia(7), recibidos: 1, respondidos: 0, pedidos: 1 }, 'hace 7 días');
  igual(t.por_dia[9], { dia: dia(20), recibidos: 0, respondidos: 0, pedidos: 1 }, 'hace 20 días');
  igual(t.por_hora, horas({ 0: 2, 9: 1, 12: 1, 23: 2 }), 'por hora');
});
await ok(`${v}: tablero de 90 días: mediana impar, solo 8 motivos, y no cuenta a quien escribió después de su pedido`, async () => {
  const t = await tablero(90);
  igual(t.whatsapp, wa(4, 5, 7, 3, 5, 2, 14, 0, 20.2, 9), 'whatsapp');
  igual(t.pedidos, pedidosV9({ nuevos: 11, pagados: 5, ventas_mxn: 10092, ticket_promedio_mxn: 2018, cortesias: 2, cancelados: 2, desde_whatsapp: 3,
    por_producto: prod([4, 2, 3298, 2], [3, 2, 3996, 3], [2, 1, 2798, 2], [2, 0, 0, 2]), por_etapa: etapas(1, 2, 1, 1, 1, 1, 1, 1, 2) }, 9), 'pedidos');
  igual(t.motivos, [['pide factura', 3], ['tiene una queja', 2], ['Sin motivo', 1], ...[1, 2, 3, 4, 5].map((n) => ['zona ' + n, 1])].map(([motivo, veces]) => ({ motivo, veces })), 'motivos');
  igual(t.por_hora, horas({ 0: 2, 9: 1, 10: 1, 12: 1, 23: 2 }), 'por hora');
  const suma = (k) => t.por_dia.reduce((s, x) => s + x[k], 0);
  esperar(t.por_dia.length === 90 && suma('recibidos') === 7 && suma('respondidos') === 8 && suma('pedidos') === 11, 'sumas por día');
  const u = t.ultimos_pedidos, seis = u.find((x) => x.folio === 'OS-V9-06');
  esperar(u.length === 11 && u.at(-1).folio === 'OS-V9-10' && u.at(-1).pago === 'pendiente' && u.at(-1).etapa === 'enviado' && seis.pago === 'cancelado' && seis.fecha === dia(20), JSON.stringify(u));
});
await ok(`${v}: tablero de 366 días: un elemento por día; lo pagado cuenta por la fecha del pago, no la del pedido`, async () => {
  const t = await tablero(366);
  esperar(t.dias === 366 && t.desde === dia(365) && t.hasta === HOY && t.por_dia.length === 366 && t.por_dia[0].dia === dia(365) && t.por_dia[365].dia === HOY, 'días');
  esperar(t.pedidos.nuevos === 11 && t.pedidos.pagados === 5 && t.pedidos.ventas_mxn === 10092, JSON.stringify(t.pedidos));
});
for (const n of [0, 367, 400, -1, null])
  await falla(`${v}: el tablero no acepta un periodo de ${n} días`, () => tablero(n), 'Periodo no v');
await ok(`${v}: últimos pedidos: como máximo 15, del más nuevo al más viejo`, async () => {
  for (let i = 14; i <= 18; i++)
    await q(`insert into pedidos (id, folio, creado, producto, precio_mxn, total_mxn, datos, archivos)
             values ($1, $2, ${T(5, '12:00')} + make_interval(mins => $3), 'clasica', 1798, 1798, '{}', '{}')`, ['99999999-0000-0000-0000-0000000009' + i, folio9(i), i]);
  const u = (await tablero(90)).ultimos_pedidos.map((x) => x.folio);
  esperar(u.join() === [1, 2, 11, 8, 3, 13, 18, 17, 16, 15, 14, 4, 5, 6, 7].map(folio9).join(), u.join());
});
await ok(`${v}: sin chats ni pedidos, el tablero da ceros (no vacíos)`, async () => {
  await q('delete from wa_conversaciones'); await q('update pedidos set de_prueba = true');
  igual(await tablero(30), {
    dias: 30, desde: dia(29), hasta: HOY,
    whatsapp: { ...wa(0, 0, 0, 0, 0, 0, 0, 0, null, 0), esperando_ahora: 0 },
    pedidos: pedidosV9({ nuevos: 0, pagados: 0, ventas_mxn: 0, ticket_promedio_mxn: null, cortesias: 0, cancelados: 0, desde_whatsapp: 0,
               por_producto: prod([0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]), por_etapa: etapas(0, 0, 0, 0, 0, 0, 0, 0, 0) }, 0),
    por_dia: Array.from({ length: 30 }, (_, i) => ({ dia: dia(29 - i), recibidos: 0, respondidos: 0, pedidos: 0 })),
    por_hora: horas({}), motivos: [], ultimos_pedidos: [],
  }, 'vacío');
});
}
await tableroV9('v9');

// Permisos de la v9
await ok('v9: las tablas nuevas tienen RLS activado', async () => {
  const r = await q(`select relname, relrowsecurity from pg_class where relname in ('wa_eventos', 'wa_respuestas_rapidas') and relkind = 'r'`);
  esperar(r.length === 2 && r.every((x) => x.relrowsecurity), JSON.stringify(r));
});
for (const rol of ['anon', 'authenticated'])
  for (const [que, sql] of [['ver el tablero', 'select wa_tablero(30)'], ['leer los pases', 'select * from wa_eventos'], ['leer las respuestas rápidas', 'select * from wa_respuestas_rapidas'],
    ['agregar respuestas rápidas', `insert into wa_respuestas_rapidas (atajo, texto) values ('hack', 'x')`], ['usar el contador de pases', `select nextval('public.wa_eventos_id_seq')`],
    ['usar etapa_pedido', `select etapa_pedido('nuevo', true, false, null)`], ['pasar un chat a una persona', `select wa_pasar_a_persona('+5215511110001', 'x')`]])
    await falla(`v9: ${rol === 'anon' ? 'la página (anon)' : 'un usuario con sesión (authenticated)'} no puede ${que}`, () => como(rol, () => q(sql)), 'permission denied');
await ok('v9: el servidor (service_role) ve el tablero, los pases y cambia las respuestas rápidas', async () => {
  await como('service_role', async () => {
    await q('select wa_tablero(7)'); await q('select * from wa_eventos');
    const n = await q(`insert into wa_respuestas_rapidas (atajo, texto) values ('envio', 'Envío gratis.') returning id`);
    await q(`update wa_respuestas_rapidas set texto = 'Envío gratis a todo México.' where id = $1`, [n[0].id]);
    esperar((await q('select texto from wa_respuestas_rapidas where id = $1', [n[0].id]))[0].texto === 'Envío gratis a todo México.', 'no cambió');
    await q('delete from wa_respuestas_rapidas where id = $1', [n[0].id]);
  });
});

// ==========================================================
// v10: 2x1 de apertura («pedido hermano»)
// ==========================================================
const V10 = fs.readFileSync(RAIZ + 'schema_v10_2x1_apertura.sql', 'utf8');
const columnasDe = async (vista) => (await q(`select column_name || ':' || data_type c from information_schema.columns
  where table_schema = 'public' and table_name = $1 order by ordinal_position`, [vista])).map((x) => x.c).join();
const colsAntes = { panel_pedidos: await columnasDe('panel_pedidos'), panel_pagos: await columnasDe('panel_pagos') };
const ponHasta = (v) => q(`update ajustes set valor = $1 where clave = 'promo_2x1_hasta'`, [v]);
const MANANA = dia(-1), AYER = dia(1);
let n10 = 0;
// Cada id empieza distinto: así cada folio sale con sus 5 caracteres (OS-AAMMDD-XXXXX), como en la página.
const nuevoId = () => { const n = String(++n10).padStart(5, '0'); return `${n}a10-0000-4000-8000-${n.padStart(12, '0')}`; };
// El id del 2.º par, calculado aquí por separado: md5(id del principal || '-par2') con forma de uuid.
const idHermano = (id) => createHash('md5').update(id + '-par2').digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
// Lo que manda la página (app.js buildDatos), en corto. El 2.º par va en segundo_par.
const datos10 = (nombre, extra = {}) => ({ nombre, correo: 'x@y.mx', whatsapp: '5510101010', producto: 'clasica', producto_nombre: 'Plantilla Clásica', precio_lista: 1598,
  medidas: { talla_mx: '26' }, actividad: { uso: 'Trabajo', horas_de_pie: '8', ancho: 'Normal' }, ...extra });
const par2 = (producto, actividad) => ({ segundo_par: { producto, producto_nombre: { clasica: 'Plantilla Clásica', deportiva: 'Plantilla Deportiva' }[producto] || producto,
  ...(actividad ? { actividad } : {}) } });
const pide = async (id, producto, d, codigo = null, archivos = {}) =>
  (await como('anon', () => q(`select crear_pedido($1, $2, $3::jsonb, $4::jsonb, $5) r`, [id, producto, JSON.stringify(d), JSON.stringify(archivos), codigo])))[0].r;
const fila = async (id) => (await q('select * from pedidos where id = $1', [id]))[0];
const hermanos = (id) => q('select * from pedidos where pedido_principal = $1', [id]);
const errorDe = async (fn) => { try { await fn(); } catch (e) { return e.message; } return ''; };
const vale = async (t) => (await q('select promo_2x1_vigente($1::timestamptz) v', [t]))[0].v;
const publicos = async (rol = 'anon') => (await como(rol, () => q('select ajustes_publicos() a')))[0].a;

await ok('schema_v10_2x1_apertura.sql se ejecuta dos veces', async () => {
  await db.exec(V10);
  const r = (await db.exec(V10)).at(-1).rows[0];
  esperar(r.promo_2x1_hasta === '2026-12-31' && typeof r.vale_ahora === 'boolean' && Number(r.pedidos_2x1) === 0 && Number(r.segundos_pares) === 0, JSON.stringify(r));
  const a = (await q(`select publico, descripcion from ajustes where clave = 'promo_2x1_hasta'`))[0];
  esperar(a.publico && /AAAA-MM-DD/.test(a.descripcion), JSON.stringify(a));
});
await ok('v10: volver a ejecutarla no pisa el último día que editó el dueño', async () => {
  await ponHasta('2027-01-15'); await db.exec(V10);
  esperar((await q(`select valor from ajustes where clave = 'promo_2x1_hasta'`))[0].valor === '2027-01-15', 'lo pisó');
});
// Las pruebas no dependen de la fecha real: el 2x1 vale hasta mañana. Precios fijos para estas pruebas.
await ponHasta(MANANA);
await q(`update ajustes set valor = '1598' where clave = 'precio_clasica'`);
await q(`update ajustes set valor = '1798' where clave = 'precio_deportiva'`);

await ok('v10: Clásica + Deportiva: se cobra solo el par más caro y el 2.º par es otro pedido (-2) de $0', async () => {
  const id = nuevoId(), arch = { video_pie: id + '/pie.webm', foto: id + '/foto.jpg' };
  const d = datos10('MIXTO UNO', par2('deportiva', { uso: 'Deporte', deporte: 'Correr', frecuencia: '3 veces' }));
  const r = await pide(id, 'clasica', d, null, arch);
  igual(r, { folio: r.folio, gratis: false, total: 1798, pares: 2, promo: '2x1_apertura', folio2: r.folio + '-2' }, 'respuesta');
  const p = await fila(id);
  esperar(p.producto === 'clasica' && p.producto2 === 'deportiva' && p.promo === '2x1_apertura' && p.precio_mxn === 1798 && p.total_mxn === 1798
    && !p.gratis && p.pedido_principal === null && p.folio === r.folio && /^OS-\d{6}-[0-9A-F]{5}$/.test(p.folio), JSON.stringify(p));
  igual(p.datos, d, 'datos del principal'); igual(p.archivos, arch, 'archivos del principal');
  const h = await hermanos(id);
  esperar(h.length === 1, 'hermanos: ' + h.length);
  const x = h[0];
  esperar(x.id === idHermano(id) && x.folio === r.folio + '-2' && x.producto === 'deportiva' && x.producto2 === null && x.promo === '2x1_apertura'
    && x.pedido_principal === id, JSON.stringify(x));
  esperar(x.precio_mxn === 0 && x.total_mxn === 0 && !x.gratis && !x.pagado && x.pagado_en === null && x.estado === p.estado && x.estado === 'nuevo'
    && x.nombre === 'MIXTO UNO' && x.correo === p.correo && x.whatsapp === p.whatsapp && !x.de_prueba && x.cupon === null, JSON.stringify(x));
  igual(x.archivos, arch, 'archivos del 2.º par');
  const { segundo_par, ...resto } = d;
  igual(x.datos, { ...resto, producto: 'deportiva', producto_nombre: 'Plantilla Deportiva', precio_lista: 1798, par: 2,
    actividad: { uso: 'Deporte', deporte: 'Correr', frecuencia: '3 veces' }, pedido_principal_folio: r.folio, promo: '2x1_apertura' }, 'datos del 2.º par');
});
await ok('v10: Deportiva + Clásica: no se reacomodan; el 2.º par sin preguntas propias usa las del primero', async () => {
  const id = nuevoId(), d = datos10('MIXTO DOS', { producto: 'sandalia', ...par2('clasica') });   // datos.producto lo pone el servidor
  const r = await pide(id, 'deportiva', d);
  esperar(r.total === 1798 && r.pares === 2 && r.folio2 === r.folio + '-2', JSON.stringify(r));
  const p = await fila(id), x = (await hermanos(id))[0];
  esperar(p.producto === 'deportiva' && p.producto2 === 'clasica' && p.datos.producto === 'deportiva' && x.producto === 'clasica' && x.datos.producto === 'clasica'
    && x.datos.producto_nombre === 'Plantilla Clásica' && x.datos.precio_lista === 1598, JSON.stringify([p.datos.producto, x.datos]));
  igual(x.datos.actividad, d.actividad, 'actividad del 2.º par');
});
await ok('v10: pares iguales: Clásica + Clásica cobra una Clásica y Deportiva + Deportiva una Deportiva; cada par lleva su folio', async () => {
  for (const [p1, total] of [['clasica', 1598], ['deportiva', 1798]]) {
    const id = nuevoId(), r = await pide(id, p1, datos10('IGUALES ' + p1, par2(p1)));
    igual(r, { folio: r.folio, gratis: false, total, pares: 2, promo: '2x1_apertura', folio2: r.folio + '-2' }, p1);
    const p = await fila(id), x = (await hermanos(id))[0];
    esperar(p.producto === p1 && p.producto2 === p1 && p.total_mxn === total && x.producto === p1 && x.total_mxn === 0 && x.folio === p.folio + '-2', JSON.stringify([p, x]));
  }
});
await ok('v10: el precio sale de los ajustes vigentes: si cambian, se cobra el par más caro con los precios nuevos', async () => {
  const total = async (a, b) => (await pide(nuevoId(), a, datos10('PRECIO', par2(b)))).total;
  await q(`update ajustes set valor = '2100' where clave = 'precio_deportiva'`);
  esperar(await total('clasica', 'deportiva') === 2100 && await total('deportiva', 'clasica') === 2100 && await total('clasica', 'clasica') === 1598, 'deportiva más cara');
  await q(`update ajustes set valor = '2200' where clave = 'precio_clasica'`);
  esperar(await total('clasica', 'deportiva') === 2200 && await total('deportiva', 'clasica') === 2200 && await total('deportiva', 'deportiva') === 2100, 'clásica más cara');
  await q(`update ajustes set valor = '1598' where clave = 'precio_clasica'`); await q(`update ajustes set valor = '1798' where clave = 'precio_deportiva'`);
});
await ok('v10: precio_de usa los precios de respaldo nuevos si falta el ajuste', async () => {
  await q(`delete from ajustes where clave like 'precio\\_%'`);
  const r = (await q(`select precio_de('clasica') c, precio_de('deportiva') d, precio_de('sandalia') s, precio_de('bostoniana') b, precio_de('bota') x`))[0];
  igual(r, { c: 1598, d: 1798, s: 2498, b: 2858, x: null }, 'respaldo');
  await db.exec(V4);   // vuelve a crear los precios que faltan
  await q(`update ajustes set valor = '1598' where clave = 'precio_clasica'`); await q(`update ajustes set valor = '1798' where clave = 'precio_deportiva'`);
  await db.exec(V7); await db.exec(V9); await db.exec(V10);   // como dice la cabecera de la v4
});
await ok('v10: reintentar con el mismo id devuelve lo registrado y no crea otro 2.º par', async () => {
  const id = nuevoId(), d = datos10('REINTENTO', par2('deportiva'));
  const r = await pide(id, 'clasica', d), cuantos = async () => (await q('select count(*)::int n from pedidos'))[0].n, antes = await cuantos();
  for (const [p1, dd] of [['clasica', d], ['clasica', datos10('REINTENTO')], ['deportiva', datos10('OTRO', par2('clasica'))]]) igual(await pide(id, p1, dd), r, 'reintento');
  esperar(await cuantos() === antes && (await hermanos(id)).length === 1 && (await fila(id)).producto === 'clasica', 'duplicó o cambió');
});
await ok('v10: sin 2.º par (como la página de hoy) todo sigue igual: 1 par y su precio', async () => {
  for (const extra of [{}, { segundo_par: null }, { segundo_par: { producto: '' } }, { segundo_par: {} }, { segundo_par: 'deportiva' }, { segundo_par: ['deportiva'] }]) {
    const id = nuevoId(), r = await pide(id, 'deportiva', datos10('UN PAR', extra));
    igual(r, { folio: r.folio, gratis: false, total: 1798, pares: 1, promo: null, folio2: null }, JSON.stringify(extra));
    const p = await fila(id);
    esperar(p.producto2 === null && p.promo === null && p.total_mxn === 1798 && p.precio_mxn === 1798 && !(await hermanos(id)).length, JSON.stringify(p));
  }
  const r = (await q(`select crear_pedido($1, 'clasica', $2::jsonb, '{}'::jsonb) r`, [nuevoId(), datos('CUATRO ARGUMENTOS')]))[0].r;   // como el WhatsApp en sus pruebas
  esperar(r.pares === 1 && r.total === 1598 && r.folio2 === null, JSON.stringify(r));
});
const rechazados = [];
for (const [p1, p2] of [['clasica', 'sandalia'], ['clasica', 'bostoniana'], ['deportiva', 'bota'], ['clasica', 'Clasica'], ['sandalia', 'clasica'], ['bostoniana', 'deportiva']]) {
  const id = nuevoId(); rechazados.push(id);
  await falla(`v10: no hay 2x1 con ${p1} + ${p2}`, () => pide(id, p1, datos10('NO 2X1', par2(p2))), 'solo para Plantilla Clásica y Plantilla Deportiva');
}
{ const id = nuevoId(); rechazados.push(id); await falla('v10: un producto que no existe no crea pedido, aunque traiga 2.º par', () => pide(id, 'bota', datos10('BOTA', par2('clasica'))), 'Producto no v'); }
await ok('v10: los rechazados no dejaron nada registrado', async () => {
  for (const id of rechazados) esperar(!(await fila(id)) && !(await fila(idHermano(id))), 'quedó ' + id);
});

// --- Vigencia ---
await ok('v10: vale hasta las 23:59:59 del último día, hora del centro de México (UTC-6), y nada después', async () => {
  await ponHasta('2026-12-31');
  for (const t of ['2026-12-31 23:59:59-06', '2026-12-31 23:59:59.999-06', '2026-12-01 00:00:00-06', '2027-01-01 05:59:59+00'])
    esperar(await vale(t) === true, 'no valía el ' + t);
  for (const t of ['2027-01-01 00:00:00-06', '2026-12-31 23:59:59-07', '2027-01-01 06:00:00+00', '2027-03-01 12:00:00-06'])
    esperar(await vale(t) === false, 'valía el ' + t);
  esperar((await q('select promo_2x1_vigente(null) v'))[0].v === false, 'sin momento');
  await ponHasta(MANANA);
  esperar((await q('select promo_2x1_vigente() v'))[0].v === true && (await publicos()).promo_2x1 === 'si', 'hasta mañana no vale hoy');
});
await ok('v10: con el último día en ayer: PROMO_2X1_TERMINO sin registrar nada; al reenviar sin el 2.º par queda de 1', async () => {
  await ponHasta(AYER);
  esperar(!(await q('select promo_2x1_vigente() v'))[0].v && (await publicos()).promo_2x1 === 'no', 'sigue valiendo');
  const id = nuevoId(), d = datos10('LLEGO TARDE', par2('clasica'));
  const msg = await errorDe(() => pide(id, 'deportiva', d));
  esperar(msg.startsWith('PROMO_2X1_TERMINO'), msg);
  esperar(!(await fila(id)) && !(await fila(idHermano(id))), 'registró algo');
  const { segundo_par, ...sin } = d;
  const r = await pide(id, 'deportiva', sin);
  igual(r, { folio: r.folio, gratis: false, total: 1798, pares: 1, promo: null, folio2: null }, 'reenvío');
  esperar(!(await hermanos(id)).length && (await fila(id)).producto2 === null, '2.º par');
  // Con un código que sí sirve no hace falta el 2x1: queda 1 par gratis, sin error. Con uno gastado, el aviso es el mismo.
  await cortesia('TARDEFELIZ515', 1);
  const g = nuevoId(), rg = await pide(g, 'clasica', datos10('TARDE GRATIS', par2('deportiva')), 'TARDEFELIZ515');
  esperar(rg.gratis && rg.total === 0 && rg.pares === 1 && !(await hermanos(g)).length, JSON.stringify(rg));
  esperar((await errorDe(() => pide(nuevoId(), 'clasica', datos10('TARDE', par2('deportiva')), 'TARDEFELIZ515'))).startsWith('PROMO_2X1_TERMINO'), 'código gastado');
  esperar((await cupon('TARDEFELIZ515')).usos === 1, 'gastó otro uso');
  await ponHasta(MANANA);
});
await ok('v10: vacío o sin el ajuste: no hay 2x1, y los pedidos de 1 par siguen entrando', async () => {
  for (const quita of [() => ponHasta(''), () => q(`delete from ajustes where clave = 'promo_2x1_hasta'`)]) {
    await quita();
    esperar(!(await vale('2026-12-01 00:00-06')) && (await publicos()).promo_2x1 === 'no', 'vale');
    esperar((await errorDe(() => pide(nuevoId(), 'clasica', datos10('APAGADO', par2('clasica'))))).startsWith('PROMO_2X1_TERMINO'), 'aceptó el 2x1');
    esperar((await pide(nuevoId(), 'clasica', datos10('APAGADO'))).pares === 1, '1 par');
  }
  await db.exec(V10);
  esperar((await q(`select valor from ajustes where clave = 'promo_2x1_hasta'`))[0].valor === '2026-12-31', 'no volvió a crear el ajuste');
  await ponHasta(MANANA);
});
for (const x of ['31/12/2026', '2026-13-01', '2026-12-32', '2026-00-10', '2026-02-30', '2026-04-31', '2026-12-31 ', ' 2026-12-31', '2026-1-5', '26-12-31', 'mañana', '1999-12-31'])
  await falla(`v10: el último día no acepta «${x}»`, () => ponHasta(x), 'ajustes_promo_2x1_valida');
await ok('v10: un 29 de febrero se guarda; si el año no es bisiesto cuenta como apagado y no tumba los pedidos', async () => {
  await ponHasta('2028-02-29'); esperar(await vale('2028-02-29 23:59:59-06') && !(await vale('2028-03-01 00:00:00-06')), 'bisiesto');
  await ponHasta('2026-02-29'); esperar(!(await vale('2026-01-01 00:00:00-06')) && (await publicos()).promo_2x1 === 'no', 'no bisiesto');
  esperar((await errorDe(() => pide(nuevoId(), 'clasica', datos10('FEB', par2('clasica'))))).startsWith('PROMO_2X1_TERMINO'), '2x1');
  esperar((await pide(nuevoId(), 'clasica', datos10('FEB'))).pares === 1, '1 par');
  await ponHasta(MANANA);
});
await ok('v10: la página (anon) lee promo_2x1 y el último día, y sigue sin ver los datos privados', async () => {
  for (const rol of ['anon', 'authenticated']) {
    const a = await publicos(rol);
    esperar(a.promo_2x1 === 'si' && a.promo_2x1_hasta === MANANA && a.precio_clasica === '1598' && a.tiempo_diseno, JSON.stringify(a));
    for (const k of ['metodos_pago', 'diseno_automatico', 'pagos_url', 'horas_reactivar_bot', 'enlace_pagina', 'facturacion']) esperar(!(k in a), 'salió ' + k);
  }
});

// --- Cortesía ---
await ok('v10: con código de cortesía no hay 2x1: 1 par gratis, sin -2, y el 2.º par que pidió queda anotado', async () => {
  await cortesia('PASOFELIZ918', 5);
  const id = nuevoId(), d = datos10('CORTESIA CON 2X1', par2('deportiva', { uso: 'Deporte' }));
  const r = await pide(id, 'clasica', d, 'paso feliz 918');
  igual(r, { folio: r.folio, gratis: true, total: 0, pares: 1, promo: null, folio2: null }, 'respuesta');
  const p = await fila(id);
  esperar(p.gratis && p.total_mxn === 0 && p.precio_mxn === 1598 && p.producto === 'clasica' && p.producto2 === null && p.promo === null && p.cupon === 'PASOFELIZ918', JSON.stringify(p));
  const { segundo_par, ...resto } = d;
  igual(p.datos, { ...resto, segundo_par_descartado: segundo_par }, 'datos');
  esperar(!(await hermanos(id)).length && !(await fila(idHermano(id))) && (await cupon('PASOFELIZ918')).usos === 1, 'usos o -2');
});
await ok('v10: un código que ya no sirve no quita el 2x1', async () => {
  await cortesia('UNSOLOPASO707', 1); await pide(nuevoId(), 'clasica', datos10('PRIMERO'), 'UNSOLOPASO707');
  const r = await pide(nuevoId(), 'clasica', datos10('SEGUNDO', par2('deportiva')), 'UNSOLOPASO707');
  esperar(!r.gratis && r.total === 1798 && r.pares === 2, JSON.stringify(r));
  esperar((await cupon('UNSOLOPASO707')).usos === 1, 'usos');
});
{
  const id = nuevoId(); await pide(id, 'clasica', datos10('REGLAS', par2('deportiva'))); const h = idHermano(id);
  for (const [que, sql, por] of [
    ['regalar un 2x1 sin quitarle el 2.º par', `update pedidos set gratis = true, total_mxn = 0 where id = '${id}'`, 'pedidos_cortesia_un_par'],
    ['un 2.º par de Sandalia', `update pedidos set producto2 = 'sandalia' where id = '${id}'`, 'pedidos_producto2_valido'],
    ['un 2.º par sin promoción', `update pedidos set promo = null where id = '${id}'`, 'pedidos_producto2_con_promo'],
    ['otra promoción', `update pedidos set promo = '3x2' where id = '${id}'`, 'pedidos_promo_valida'],
    ['cobrar el -2', `update pedidos set total_mxn = 100 where id = '${h}'`, 'pedidos_hermano_coherente'],
    ['que el -2 lleve otro par', `update pedidos set producto2 = 'clasica' where id = '${h}'`, 'pedidos_hermano_coherente'],
    ['un segundo -2 para el mismo pedido', `insert into pedidos (id, folio, producto, precio_mxn, total_mxn, promo, pedido_principal, datos, archivos)
       values (gen_random_uuid(), 'OS-OTRO-2', 'clasica', 0, 0, '2x1_apertura', '${id}', '{}', '{}')`, 'pedidos_un_hermano']])
    await falla(`v10: la tabla no deja ${que}`, () => q(sql), por);
}
await ok('v10: el código agregado al reintentar vuelve el 2x1 de 1 par gratis y cancela el -2', async () => {
  const id = nuevoId(), d = datos10('AGREGA CODIGO', par2('deportiva'));
  const a = await pide(id, 'clasica', d); esperar(a.pares === 2 && a.total === 1798, JSON.stringify(a));
  const usos = (await cupon('PASOFELIZ918')).usos;
  const r = await pide(id, 'clasica', d, 'PASOFELIZ918');
  igual(r, { folio: a.folio, gratis: true, total: 0, pares: 1, promo: null, folio2: null }, 'respuesta');
  const p = await fila(id), x = await fila(idHermano(id));
  esperar(p.gratis && p.total_mxn === 0 && p.precio_mxn === 1598 && p.producto === 'clasica' && p.producto2 === null && p.promo === null && p.cupon === 'PASOFELIZ918', JSON.stringify(p));
  const { segundo_par, ...resto } = d;
  igual(p.datos, { ...resto, segundo_par_descartado: segundo_par }, 'datos');
  esperar(x.estado === 'cancelado' && x.folio === a.folio + '-2' && x.total_mxn === 0 && !x.gratis, JSON.stringify(x));
  esperar((await cupon('PASOFELIZ918')).usos === usos + 1, 'usos');
  igual(await pide(id, 'clasica', d, 'PASOFELIZ918'), r, 'otro reintento'); esperar((await cupon('PASOFELIZ918')).usos === usos + 1, 'gastó otro uso');
});
await ok('v10: con un cobro en camino o ya pagado, el código al reintentar no toca el 2x1; al 2.º par nunca se le aplica', async () => {
  const usos = (await cupon('PASOFELIZ918')).usos;
  const a = nuevoId(), ra = await pide(a, 'clasica', datos10('CON COBRO', par2('deportiva')));
  const c = await abrir(a); await liga(c.intento, 'ORD-2X1-COBRO');
  igual(await pide(a, 'clasica', datos10('CON COBRO'), 'PASOFELIZ918'), ra, 'con cobro');
  const b = nuevoId(), rb = await pide(b, 'deportiva', datos10('PAGADO', par2('deportiva')));
  await q('update pedidos set pagado = true where id = $1', [b]);
  igual(await pide(b, 'deportiva', datos10('PAGADO'), 'PASOFELIZ918'), rb, 'pagado');
  const rh = await pide(idHermano(a), 'deportiva', datos10('EL -2'), 'PASOFELIZ918');
  igual(rh, { folio: ra.folio + '-2', gratis: false, total: 0, pares: 1, promo: null, folio2: null }, 'el -2');
  esperar((await cupon('PASOFELIZ918')).usos === usos && (await fila(idHermano(a))).estado === 'nuevo' && !(await fila(idHermano(a))).gratis, 'gastó un uso o lo tocó');
});

// --- El 2.º par sigue al principal ---
await ok('v10: pagar, despagar y cancelar el principal se refleja en el -2, sin pisar sus otros estados', async () => {
  const id = nuevoId(), a = await pide(id, 'clasica', datos10('SIGUE AL PRINCIPAL', par2('clasica'))), h = idHermano(id);
  await q(`select marcar_pagado($1, 'transferencia', 'SPEI-9')`, [a.folio]);
  let p = await fila(id), x = await fila(h);
  esperar(x.pagado && +x.pagado_en === +p.pagado_en && x.pago_metodo === 'transferencia' && x.pago_referencia === 'SPEI-9', JSON.stringify(x));
  await q(`update pedidos set estado = 'ficha_lista' where id = $1`, [h]);         // su propio flujo de diseño (sin terminar)
  await q(`update pedidos set estado = 'en_produccion' where id = $1`, [id]);
  esperar((await fila(h)).estado === 'ficha_lista', 'pisó el estado del -2');
  await q('update pedidos set pagado = false, pagado_en = null where id = $1', [id]);
  x = await fila(h); esperar(!x.pagado && x.pagado_en === null && x.estado === 'ficha_lista', JSON.stringify(x));
  await q('update pedidos set de_prueba = true where id = $1', [id]); esperar((await fila(h)).de_prueba, 'de prueba');
  await q('update pedidos set de_prueba = false where id = $1', [id]);
  await q(`update pedidos set pagado = true, estado = 'cancelado' where id = $1`, [h]);   // el -2 no manda sobre el principal
  p = await fila(id); esperar(!p.pagado && p.estado === 'en_produccion', 'el -2 cambió al principal');
  await q(`update pedidos set estado = 'nuevo' where id = $1`, [h]);
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]);
  x = await fila(h); esperar(x.estado === 'cancelado' && !x.pagado, JSON.stringify(x));
});
await ok('v10: quitarle a mano el 2.º par al principal cancela el -2', async () => {
  const id = nuevoId(); await pide(id, 'deportiva', datos10('QUITA A MANO', par2('clasica')));
  await q(`update pedidos set producto2 = null, promo = null, precio_mxn = precio_de(producto), total_mxn = precio_de(producto) where id = $1`, [id]);
  esperar((await fila(idHermano(id))).estado === 'cancelado' && (await fila(id)).total_mxn === 1798, 'no se canceló');
});
await ok('v10: reactivar un 2x1 cancelado regresa su -2 a «nuevo» (el worker rehace su ficha); con el 2.º par quitado, no', async () => {
  // El camino del aviso de la v6: el cliente paga un pedido cancelado, el dueño lo reactiva y confirma el pago.
  const id = nuevoId(), a = await pide(id, 'deportiva', datos10('REACTIVA', { whatsapp: '5577003344', ...par2('clasica') })), h = idHermano(id);
  const c = await abrir(id); await liga(c.intento, 'ORD-REACT-1');
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]);
  esperar((await fila(h)).estado === 'cancelado', 'no se canceló el -2');
  const ap = await aplicar('ORD-REACT-1', 'pagado', a.folio);
  esperar(ap.resultado === 'revisar' && /reactiva el pedido/.test(JSON.stringify(ap)), JSON.stringify(ap));
  await q(`update pedidos set estado = 'nuevo' where id = $1`, [id]);
  await q(`select marcar_pagado($1, 'mercadopago', 'ORD-REACT-1')`, [a.folio]);
  const p = await fila(id), x = await fila(h);
  esperar(p.estado === 'nuevo' && p.pagado && x.estado === 'nuevo' && x.pagado && x.pago_referencia === 'ORD-REACT-1', JSON.stringify(x));
  const v2 = (await como('service_role', () => q('select pedidos_por_whatsapp_v2($1) r', ['+5215577003344'])))[0].r;
  esperar(v2[0].folio === a.folio && v2[0].etapa === 'por_entrar_a_diseno' && v2[0].segundo.etapa === 'por_entrar_a_diseno', JSON.stringify(v2[0]));
  // Reactivarlo a otro estado también lo regresa; un -2 que ya no estaba cancelado no se toca.
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]);
  await q(`update pedidos set estado = 'ficha_lista' where id = $1`, [id]); esperar((await fila(h)).estado === 'nuevo', 'a ficha_lista');
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]); await q(`update pedidos set estado = 'ficha_lista' where id = $1`, [h]);
  await q(`update pedidos set estado = 'nuevo' where id = $1`, [id]); esperar((await fila(h)).estado === 'ficha_lista', 'pisó un -2 activo');
  // Si al principal le quitaron el 2.º par (1 solo par), reactivarlo no regresa el -2.
  const id2 = nuevoId(); await pide(id2, 'clasica', datos10('REACTIVA 1 PAR', par2('deportiva')));
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [id2]);
  await q(`update pedidos set producto2 = null, promo = null, precio_mxn = precio_de(producto), total_mxn = precio_de(producto) where id = $1`, [id2]);
  await q(`update pedidos set estado = 'nuevo' where id = $1`, [id2]);
  esperar((await fila(idHermano(id2))).estado === 'cancelado', 'regresó un -2 que ya no va');
});
await ok('v10: con su diseño terminado, el -2 va con el principal a fabricación, envío y entrega (nunca hacia atrás)', async () => {
  const tel = '5577005566', id = nuevoId(), a = await pide(id, 'clasica', datos10('LOGISTICA', { whatsapp: tel, ...par2('clasica') })), h = idHermano(id);
  await q('update pedidos set pagado = true, pagado_en = now() where id = $1', [id]);
  for (const e2 of ['stl_listo', 'disenado']) {
    await q(`update pedidos set estado = 'stl_listo' where id = $1`, [id]); await q(`update pedidos set estado = $2 where id = $1`, [h, e2]);
    await q(`update pedidos set estado = 'en_produccion' where id = $1`, [id]);
    esperar((await fila(h)).estado === 'en_produccion', `${e2} → ${(await fila(h)).estado}`);
  }
  await q(`update pedidos set estado = 'enviado' where id = $1`, [id]); esperar((await fila(h)).estado === 'enviado', 'enviado');
  const v2 = (await como('service_role', () => q('select pedidos_por_whatsapp_v2($1) r', ['+521' + tel])))[0].r;
  esperar(v2[0].folio === a.folio && v2[0].etapa === 'enviado' && v2[0].segundo.etapa === 'enviado', JSON.stringify(v2[0]));
  await q(`update pedidos set estado = 'entregado' where id = $1`, [id]); esperar((await fila(h)).estado === 'entregado', 'entregado');
  await q(`update pedidos set estado = 'enviado' where id = $1`, [id]); esperar((await fila(h)).estado === 'entregado', 'regresó el -2');
  // Directo de stl_listo a enviado (sin marcar la fabricación) también.
  const id3 = nuevoId(); await pide(id3, 'deportiva', datos10('LOGISTICA DIRECTA', par2('clasica')));
  await q(`update pedidos set estado = 'stl_listo' where id = $1`, [idHermano(id3)]);
  await q(`update pedidos set estado = 'enviado' where id = $1`, [id3]); esperar((await fila(idHermano(id3))).estado === 'enviado', 'directo a enviado');
});
await ok('v10: si el diseño del -2 no ha terminado (o está cancelado), el principal sale solo y el -2 sigue su camino', async () => {
  for (const e2 of ['nuevo', 'ficha_lista', 'requiere_revision', 'error_ficha', 'cancelado']) {
    const id = nuevoId(); await pide(id, 'clasica', datos10('SALE SOLO', par2('deportiva'))); const h = idHermano(id);
    await q(`update pedidos set estado = $2 where id = $1`, [h, e2]);
    for (const e of ['en_produccion', 'enviado', 'entregado']) {
      await q(`update pedidos set estado = $2 where id = $1`, [id, e]);
      esperar((await fila(h)).estado === e2, `${e2} con el principal en ${e}: ${(await fila(h)).estado}`);
    }
  }
  // Un pedido al que le quitaron el 2.º par no arrastra a su -2 (cancelado).
  const id = nuevoId(); await pide(id, 'clasica', datos10('SIN 2X1 YA', par2('clasica')));
  await q(`update pedidos set estado = 'stl_listo' where id = $1`, [idHermano(id)]);
  await q(`update pedidos set producto2 = null, promo = null where id = $1`, [id]);
  await q(`update pedidos set estado = 'enviado' where id = $1`, [id]); esperar((await fila(idHermano(id))).estado === 'cancelado', 'movió un -2 cancelado');
});
await ok('v10: marcar_pagado con el folio (o el id) del -2 paga el principal, que es el que se cobra', async () => {
  const id = nuevoId(), a = await pide(id, 'clasica', datos10('PAGA CON EL -2', par2('deportiva'))), h = idHermano(id);
  const f = (await q(`select marcar_pagado($1, 'transferencia', 'SPEI-1') r`, [' ' + a.folio2.toLowerCase() + ' ']))[0].r;
  esperar(f === a.folio, 'contestó ' + f);
  const p = await fila(id), x = await fila(h);
  esperar(p.pagado && p.pago_metodo === 'transferencia' && p.pago_referencia === 'SPEI-1' && x.pagado && x.pago_referencia === 'SPEI-1' && +x.pagado_en === +p.pagado_en,
    JSON.stringify([p.pagado, x.pagado]));
  const v = await ver(id), pp = await panel6(a.folio);
  esperar(v.situacion === 'pagado' && pp.pago === 'pagado (transferencia)' && pp.liga_de_pago === null, JSON.stringify([v.situacion, pp]));
  esperar((await abrir(id)).situacion === 'pagado' && !(await q('select 1 from pagos where pedido = $1', [id])).length, 'abrió otro cobro');
  const id2 = nuevoId(), b = await pide(id2, 'deportiva', datos10('PAGA CON ID -2', par2('deportiva')));
  esperar((await q('select marcar_pagado($1) r', [idHermano(id2).toUpperCase()]))[0].r === b.folio && (await fila(id2)).pagado && (await fila(idHermano(id2))).pagado, 'con el id');
  const uno = await pide(nuevoId(), 'clasica', datos10('PAGA UNO'));
  esperar((await q('select marcar_pagado($1) r', [uno.folio]))[0].r === uno.folio, 'pedido de 1 par');
});
await falla('v10: marcar_pagado de un folio que no existe sigue avisando', () => q(`select marcar_pagado('OS-NO-EXISTE-2')`), 'No existe el pedido');

// --- Cobro ---
await ok('v10: se cobra el principal por el par más caro; el -2 va incluido y nunca abre cobro', async () => {
  const id = nuevoId(), a = await pide(id, 'clasica', datos10('COBRO 2X1', par2('deportiva'))), h = idHermano(id);
  const v = await ver(id);
  esperar(v.total === 1798 && v.producto === 'clasica' && v.producto2 === 'deportiva' && v.promo === '2x1_apertura' && v.pedido_principal_folio === null
    && v.situacion === 'por_pagar' && v.folio === a.folio, JSON.stringify(v));
  const vh = await ver(h);
  esperar(vh.situacion === 'gratis' && vh.total === 0 && vh.producto === 'deportiva' && vh.producto2 === null && vh.promo === '2x1_apertura'
    && vh.pedido_principal_folio === a.folio, JSON.stringify(vh));
  for (const prov of ['mercadopago', 'paypal']) esperar((await abrir(h, prov)).situacion === 'gratis', 'abrió cobro del -2 con ' + prov);
  esperar(!(await q('select 1 from pagos where pedido = $1', [h])).length, 'quedó un cobro del -2');
  const c = await abrir(id); esperar(c.situacion === 'abierto' && c.total === 1798 && c.producto2 === 'deportiva', JSON.stringify(c));
  await liga(c.intento, 'ORD-2X1-A');
  esperar((await aplicar('ORD-2X1-A', 'pagado', a.folio, 1598, 1598)).resultado === 'revisar' && !(await fila(id)).pagado && !(await fila(h)).pagado, 'aceptó el precio de un par');
  const id2 = nuevoId(), b = await pide(id2, 'deportiva', datos10('COBRO 2X1 BIEN', par2('clasica'))), h2 = idHermano(id2);
  const c2 = await abrir(id2); await liga(c2.intento, 'ORD-2X1-B');
  esperar((await aplicar('ORD-2X1-B', 'pagado', b.folio)).resultado === 'pagado', 'no se pagó');
  const p = await fila(id2), x = await fila(h2);
  esperar(p.pagado && x.pagado && x.pago_metodo === 'mercadopago · visa' && x.pago_referencia === 'ORD-2X1-B' && +x.pagado_en === +p.pagado_en, JSON.stringify(x));
  esperar((await ver(h2)).situacion === 'gratis' && (await panel6(b.folio)).pago.startsWith('pagado') && !(await panel6(b.folio + '-2')), 'panel de pagos');
  await aplicar('ORD-2X1-B', 'devuelto', b.folio);
  esperar(!(await fila(id2)).pagado && !(await fila(h2)).pagado, 'la devolución no llegó al -2');
});
await ok('v10: los paneles conservan sus columnas; panel_pedidos dice cuál es el 2.º par y panel_pagos no muestra los -2', async () => {
  esperar(await columnasDe('panel_pedidos') === colsAntes.panel_pedidos && await columnasDe('panel_pagos') === colsAntes.panel_pagos, 'cambiaron las columnas');
  const id = nuevoId(), a = await pide(id, 'deportiva', datos10('PANEL 2X1', par2('clasica'))), uno = await pide(nuevoId(), 'clasica', datos10('PANEL UNO'));
  const pp = Object.fromEntries((await como('service_role', () => q('select folio, producto, total_mxn from panel_pedidos where folio in ($1, $2, $3)',
    [a.folio, a.folio + '-2', uno.folio]))).map((x) => [x.folio, x]));
  igual(pp, { [a.folio]: { folio: a.folio, producto: `deportiva · 2x1: el 2.º par (clasica) es ${a.folio}-2`, total_mxn: 1798 },
    [a.folio + '-2']: { folio: a.folio + '-2', producto: `clasica · 2.º par de ${a.folio}`, total_mxn: 0 }, [uno.folio]: { folio: uno.folio, producto: 'clasica', total_mxn: 1598 } }, 'panel_pedidos');
  esperar((await panel6(a.folio)).total_mxn === 1798 && !(await panel6(a.folio + '-2')) && (await panel6(uno.folio)), 'panel_pagos');
  // En panel_pagos el 2x1 dice sus dos pares: el total es el del par más caro, no un cobro de más.
  esperar((await panel6(a.folio)).producto === 'deportiva + clasica (2x1)' && (await panel6(uno.folio)).producto === 'clasica', (await panel6(a.folio)).producto);
});

// --- «¿Cómo va mi pedido?» con pares ---
await ok('v10: pedidos_por_whatsapp_v2 da solo los pedidos principales, cada uno con su 2.º par', async () => {
  const tel = '5577001122', d = (n, extra = {}) => datos10(n, { whatsapp: tel, ...extra });
  const uno = nuevoId(), dos = nuevoId(), tres = nuevoId();
  const a = await pide(uno, 'clasica', d('WA UNO'));
  const b = await pide(dos, 'deportiva', d('WA DOS', par2('clasica')));
  await q('update pedidos set pagado = true, pagado_en = now() where id = $1', [dos]);
  await q(`insert into disenos (pedido, version, estado, ficha) values ($1, 1, 'en_cola_diseno', '{}')`, [idHermano(dos)]);
  await cortesia('WAREGALO321', 1);
  const c = await pide(tres, 'clasica', d('WA TRES', par2('deportiva')), 'WAREGALO321');
  const v2 = async (t) => (await como('service_role', () => q('select pedidos_por_whatsapp_v2($1) r', [t])))[0].r;
  const r = await v2('+521' + tel);
  igual(r, [
    { folio: c.folio, producto: 'clasica', fecha: HOY, total_mxn: 0, pagado: true, etapa: 'por_entrar_a_diseno', producto2: null, promo: null, gratis: true, segundo: null },
    { folio: b.folio, producto: 'deportiva', fecha: HOY, total_mxn: 1798, pagado: true, etapa: 'por_entrar_a_diseno', producto2: 'clasica', promo: '2x1_apertura', gratis: false,
      segundo: { folio: b.folio + '-2', producto: 'clasica', etapa: 'en_diseno' } },
    { folio: a.folio, producto: 'clasica', fecha: HOY, total_mxn: 1598, pagado: false, etapa: 'esperando_pago', producto2: null, promo: null, gratis: false, segundo: null }], 'pedidos');
  // Lo que comparte con la vieja es igual; la vieja (que no cambió) además trae el -2 como si fuera otro pedido.
  const viejos = await como('service_role', () => q('select * from pedidos_por_whatsapp($1)', ['+52' + tel]));
  const fecha = (f) => typeof f === 'string' ? f : f.toISOString().slice(0, 10);
  igual(viejos.filter((x) => !x.folio.endsWith('-2')).map((x) => ({ ...x, fecha: fecha(x.fecha) })),
    r.map(({ folio, producto, fecha, total_mxn, pagado, etapa }) => ({ folio, producto, fecha, total_mxn, pagado, etapa })), 'igual que la vieja');
  esperar(viejos.some((x) => x.folio === b.folio + '-2'), 'la vieja cambió');
  igual(await v2('+52' + tel), r, '+52');
  for (const t of ['+1' + tel, '', null, tel, '+5215500000000']) igual(await v2(t), [], 'mostró pedidos a ' + t);
  for (let i = 0; i < 4; i++) await pide(nuevoId(), 'clasica', d('WA MAS ' + i, par2('clasica')));
  const cinco = await v2('+521' + tel);
  esperar(cinco.length === 5 && cinco.at(-1).folio === c.folio && cinco.slice(0, 4).every((x) => x.producto2 === 'clasica' && x.segundo.folio === x.folio + '-2')
    && cinco.every((x) => !x.folio.endsWith('-2')), JSON.stringify(cinco.map((x) => x.folio)));
});

// --- Volver a ejecutar otros SQL ---
await ok('v10: volver a ejecutar la v5 y la v6 no falla (las vistas tienen las mismas columnas); la v10 otra vez lo deja como estaba', async () => {
  await db.exec(V5); await db.exec(V6);
  const id = nuevoId(), a = await pide(id, 'clasica', datos10('V6 ENCIMA', par2('clasica')));
  esperar(a.pares === 2 && !('producto2' in (await ver(id))) && (await panel6(a.folio + '-2')), 'la v6 no repuso lo suyo');
  esperar((await q('select marcar_pagado($1) r', [a.folio + '-2']))[0].r === a.folio + '-2' && !(await fila(id)).pagado, 'la v6 no repuso marcar_pagado');
  await q('update pedidos set pagado = false, pagado_en = null where id = $1', [idHermano(id)]);
  await db.exec(V10);
  esperar((await ver(id)).producto2 === 'clasica' && !(await panel6(a.folio + '-2')), 'la v10 no lo regresó');
  esperar((await q('select marcar_pagado($1) r', [a.folio + '-2']))[0].r === a.folio && (await fila(id)).pagado, 'la v10 no regresó marcar_pagado');
});
await ok('v10: un solo crear_pedido (5 parámetros), también después de volver a ejecutar la v7 y luego la v10', async () => {
  const firma = async () => (await q(`select count(*)::int n, min(pronargs)::int a, min(array_to_string(proargnames, ',')) nombres
                                        from pg_proc where proname = 'crear_pedido' and pronamespace = 'public'::regnamespace`))[0];
  const bien = (f) => f.n === 1 && f.a === 5 && f.nombres === 'p_id,p_producto,p_datos,p_archivos,p_cupon';
  esperar(bien(await firma()), JSON.stringify(await firma()));
  const dos = nuevoId(); await pide(dos, 'clasica', datos10('ANTES DE LA V7', par2('deportiva')));
  await db.exec(V7);
  esperar(bien(await firma()), 'con la v7: ' + JSON.stringify(await firma()));
  // Con la v7 encima, un 2x1 se registra de 1 par sin caerse...
  const id = nuevoId(), r = await pide(id, 'clasica', datos10('V7 ENCIMA', par2('deportiva')));
  esperar(r.total === 1598 && !('pares' in r) && !(await hermanos(id)).length && (await fila(id)).producto2 === null, JSON.stringify(r));
  // ...y su reintento con código no puede regalar un 2x1 de 2 pares: la tabla lo frena y el código no se gasta.
  const usos = (await cupon('PASOFELIZ918')).usos;
  esperar(/pedidos_cortesia_un_par/.test(await errorDe(() => pide(dos, 'clasica', datos10('ANTES DE LA V7'), 'PASOFELIZ918'))) && (await cupon('PASOFELIZ918')).usos === usos, 'la v7 regaló 2 pares');
  await db.exec(V10);
  esperar(bien(await firma()), 'con la v10 otra vez');
  const r2 = await pide(nuevoId(), 'clasica', datos10('V10 OTRA VEZ', par2('deportiva')));
  esperar(r2.pares === 2 && r2.total === 1798, JSON.stringify(r2));
});
await ok('v10: volver a ejecutar la v9 quita lo nuevo del tablero; con la v10 otra vez, vuelve', async () => {
  await db.exec(V9); const a = (await tablero(7)).pedidos;
  esperar(!('pares' in a) && !('pedidos_2x1' in a), 'la v9 no repuso su tablero');
  await db.exec(V10); const b = (await tablero(7)).pedidos;
  esperar('pares' in b && 'pedidos_2x1' in b && 'pares' in b.por_producto[0], JSON.stringify(b));
});
await ok('v10: ejecutar otra vez todo en orden (schema.sql … v9) y al final la v10 deja el 2x1 completo', async () => {
  for (const f of ['schema.sql', 'schema_v3_integracion.sql', 'schema_v4_whatsapp.sql', 'schema_v5_diseno_automatico.sql', 'schema_v6_pagos.sql',
    'schema_v7_cortesia.sql', 'schema_v8_textos.sql', 'schema_v9_tablero.sql', 'schema_v10_2x1_apertura.sql'])
    await db.exec(fs.readFileSync(RAIZ + f, 'utf8'));
  esperar((await q(`select valor from ajustes where clave = 'promo_2x1_hasta'`))[0].valor === MANANA && (await publicos()).promo_2x1 === 'si', 'perdió el ajuste');
  const id = nuevoId(), r = await pide(id, 'deportiva', datos10('TODO OTRA VEZ', par2('clasica')));
  esperar(r.pares === 2 && r.total === 1798 && (await ver(id)).producto2 === 'clasica' && 'pares' in (await tablero(1)).pedidos, JSON.stringify(r));
  await q(`select marcar_pagado($1)`, [r.folio]); esperar((await fila(idHermano(id))).pagado, 'perdió el disparador');
  esperar((await como('service_role', () => q('select pedidos_por_whatsapp_v2($1) r', ['+5215510101010'])))[0].r.length > 0, 'pedidos_por_whatsapp_v2');
});

// --- Permisos ---
for (const rol of ['anon', 'authenticated'])
  for (const [que, sql] of [['saber si vale el 2x1', 'select promo_2x1_vigente()'], ['revisar otra fecha del 2x1', `select promo_2x1_vigente('2026-12-01')`],
    ['ver los pedidos de un número', `select pedidos_por_whatsapp_v2('+5215510101010')`], ['ver el tablero', 'select wa_tablero(7)'],
    ['ver un cobro', `select pago_ver('${ids.a}', false)`], ['pedir un precio', `select precio_de('clasica')`], ['ver el panel de pedidos', 'select * from panel_pedidos'],
    ['ver el panel de pagos', 'select * from panel_pagos'], ['marcar un pedido como pagado', `select marcar_pagado('OS-X')`]])
    await falla(`v10: ${rol === 'anon' ? 'la página (anon)' : 'un usuario con sesión (authenticated)'} no puede ${que}`, () => como(rol, () => q(sql)), 'permission denied');
await ok('v10: la página (anon) sí puede crear pedidos y leer los datos públicos; el disparador no se puede llamar', async () => {
  const puede = async (rol, f) => (await q(`select has_function_privilege($1, $2, 'execute') v`, [rol, f]))[0].v;
  for (const rol of ['anon', 'authenticated']) {
    esperar(await puede(rol, 'public.crear_pedido(uuid, text, jsonb, jsonb, text)') && await puede(rol, 'public.ajustes_publicos()'), rol + ': sin permiso');
    esperar(!(await puede(rol, 'public.pedido_hermano_al_dia()')) && !(await puede(rol, 'public.promo_2x1_vigente(timestamptz)')), rol + ': con permiso de más');
  }
  for (const f of ['public.promo_2x1_vigente(timestamptz)', 'public.pedidos_por_whatsapp_v2(text)', 'public.wa_tablero(integer)', 'public.pago_ver(uuid, boolean)', 'public.crear_pedido(uuid, text, jsonb, jsonb, text)',
    'public.marcar_pagado(text, text, text)'])
    esperar(await puede('service_role', f), 'el servidor no puede ' + f);
});

// --- Tablero ---
// Los datos y números del tablero de la v9, con la v10: lo mismo de antes y además sus claves nuevas.
conV10 = true;
await q(`delete from pedidos where folio like 'OS-V9-%'`);
await ok('v10: se siembran otra vez los datos del tablero de la v9', sembrarV9);
await tableroV9('v10 (datos de la v9)');
await ok('v10: el tablero cuenta un 2x1 como 1 pedido y sus 2 pares; ventas y etapas, solo del principal', async () => {
  await q('update pedidos set de_prueba = true');
  await cortesia('TABLERODOSX1', 5);
  const crea = async (n, p1, p2, codigo = null) => {
    const id = nuevoId(); return { id, ...(await pide(id, p1, datos10('TAB ' + n, { whatsapp: '55770000' + n + '0', ...(p2 ? par2(p2) : {}) }), codigo)) };
  };
  const x1 = await crea(1, 'clasica', 'deportiva'), x2 = await crea(2, 'deportiva', 'deportiva'), x3 = await crea(3, 'clasica', 'clasica'),
        x4 = await crea(4, 'clasica'), x5 = await crea(5, 'clasica', 'deportiva', 'TABLERODOSX1'), x6 = await crea(6, 'deportiva', 'clasica');
  await pide(x6.id, 'deportiva', datos10('TAB 6'), 'TABLERODOSX1');      // agregó el código al reintentar: 1 par y su -2 cancelado
  for (const x of [x1, x4]) await q('update pedidos set pagado = true, pagado_en = now() where id = $1', [x.id]);
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [x3.id]);
  const t = await tablero(1);
  // Por producto, pedidos, pagados y ventas cuentan en el par que se cobra: x1 (Clásica + Deportiva) es venta de la Deportiva.
  igual(t.pedidos, { nuevos: 6, pagados: 2, ventas_mxn: 3396, ticket_promedio_mxn: 1698, cortesias: 2, cancelados: 1, desde_whatsapp: 0, pedidos_2x1: 3, pares: 7,
    por_producto: [{ producto: 'clasica', pedidos: 3, pagados: 1, ventas_mxn: 1598, pares: 3 }, { producto: 'deportiva', pedidos: 3, pagados: 1, ventas_mxn: 1798, pares: 4 },
                   { producto: 'sandalia', pedidos: 0, pagados: 0, ventas_mxn: 0, pares: 0 }, { producto: 'bostoniana', pedidos: 0, pagados: 0, ventas_mxn: 0, pares: 0 }],
    por_etapa: etapas(1, 4, 0, 0, 0, 0, 0, 0, 1) }, 'pedidos');
  esperar(t.por_dia.at(-1).pedidos === 6, 'por día: ' + JSON.stringify(t.por_dia.at(-1)));
  const renglon = (x, producto, total_mxn, pago, etapa, producto2 = null) =>
    ({ folio: x.folio, fecha: HOY, producto, total_mxn, pago, etapa, producto2, promo: producto2 && '2x1_apertura' });
  igual(t.ultimos_pedidos, [renglon(x6, 'deportiva', 0, 'cortesia', 'por_entrar_a_diseno'), renglon(x5, 'clasica', 0, 'cortesia', 'por_entrar_a_diseno'),
    renglon(x4, 'clasica', 1598, 'pagado', 'por_entrar_a_diseno'), renglon(x3, 'clasica', 1598, 'cancelado', 'cancelado', 'clasica'),
    renglon(x2, 'deportiva', 1798, 'pendiente', 'esperando_pago', 'deportiva'), renglon(x1, 'clasica', 1798, 'pagado', 'por_entrar_a_diseno', 'deportiva')], 'últimos pedidos');
});

// ==========================================================
// v11: logística (revisar, guía, enviado, entregado) y avisos automáticos por WhatsApp
// ==========================================================
const V11 = fs.readFileSync(RAIZ + 'schema_v11_logistica_avisos.sql', 'utf8');
const srv11 = (sql, p) => como('service_role', () => q(sql, p));
const uno11 = async (sql, p) => (await srv11(sql, p))[0].r;
const lista11 = (pruebas = false) => uno11('select logistica_pedidos($1) r', [pruebas]);
const revisar = (folio, quien = 'Lupita Logística', nota = null) => uno11('select logistica_revisar($1, $2, $3) r', [folio, quien, nota]);
const enviar = (folio, paq = 'DHL', guia = 'JD0146000062', url = null, quien = 'Lupita Logística', corregir = false) =>
  uno11('select logistica_enviado($1, $2, $3, $4, $5, $6) r', [folio, paq, guia, url, quien, corregir]);
const corregir = (folio, paq, guia, url = null, quien = 'Lupita Logística') => enviar(folio, paq, guia, url, quien, true);   // «Corregir guía»
const entregar = (folio, quien = 'Lupita Logística') => uno11('select logistica_entregado($1, $2) r', [folio, quien]);
const avisos11 = (id) => q('select * from avisos where pedido = $1 order by id', [id]);
const aviso11 = async (id) => (await q('select * from avisos where id = $1', [id]))[0];
const tomar = (n = 50) => srv11('select * from tomar_avisos($1)', [n]);
const resultado = (id, bien, sid = null, error = null, definitivo = false) => uno11('select aviso_resultado($1, $2, $3, $4, $5) r', [id, bien, sid, error, definitivo]);
const porSid = (sid, estado, error = null) => uno11('select aviso_por_sid($1, $2, $3) r', [sid, estado, error]);
const destino = (t) => uno11('select rastreo_destino($1) r', [t]);
const v3 = (t) => uno11('select pedidos_por_whatsapp_v3($1) r', [t]);
const interruptor = (v) => q(`update ajustes set valor = $1 where clave = 'avisos_whatsapp'`, [v]);
const plantilla = (tipo, v) => q(`update ajustes set valor = $1 where clave = 'plantilla_' || $2`, [v, tipo]);
const ya = (id) => q(`update avisos set enviar_desde = now() - interval '1 minute' where id = $1`, [id]);   // ya toca mandarlo
const SID_ENV = 'HX' + '0123456789abcdef'.repeat(2), SID_ENT = 'HX' + 'fedcba9876543210'.repeat(2);
const ENTREGA = { calle: 'Av. Siempre Viva 742, int. 3', colonia: 'Centro', cp: '06000', ciudad: 'Ciudad de México', estado: 'CDMX', referencias: 'Portón verde' };
const SECCIONES = ['en_diseno', 'por_revisar', 'listos_para_guia', 'en_camino', 'entregados'];
const enLista = (l, folio) => SECCIONES.filter((s) => l[s].some((x) => x.folio === folio));
const ficha11 = async (folio, pruebas = false) => { const l = await lista11(pruebas); for (const s of SECCIONES) { const f = l[s].find((x) => x.folio === folio); if (f) return f; } return null; };
let n11 = 0;
const tel11 = () => '55660' + String(++n11).padStart(5, '0');   // un WhatsApp distinto por pedido
// Un pedido pagado con su diseño terminado (stl_listo). p2: el 2.º par del 2x1; e2: el estado del -2.
const pedido11 = async (nombre, { p1 = 'clasica', p2 = null, e1 = 'stl_listo', e2 = 'stl_listo', pagado = true, tel = tel11() } = {}) => {
  const id = nuevoId(), r = await pide(id, p1, datos10(nombre, { whatsapp: tel, entrega: ENTREGA, ...(p2 ? par2(p2) : {}) }));
  if (pagado) await q('update pedidos set pagado = true, pagado_en = now() where id = $1', [id]);
  if (e1 !== 'nuevo') await q('update pedidos set estado = $2 where id = $1', [id, e1]);
  if (p2 && e2 !== 'nuevo') await q('update pedidos set estado = $2 where id = $1', [idHermano(id), e2]);
  return { id, folio: r.folio, tel };
};
// Revisado y enviado con la guía que se dé: devuelve el pedido y su aviso «va en camino».
const enviado11 = async (nombre, guia, o = {}) => {
  const p = await pedido11(nombre, o); await revisar(p.folio); await enviar(p.folio, 'DHL', guia);
  return { ...p, aviso: (await avisos11(p.id)).at(-1) };
};
const horarioDe = async (id, minutos) => (await q(`select enviar_desde = aviso_horario(creado + make_interval(mins => $2)) b from avisos where id = $1`, [id, minutos]))[0].b;

await ok('schema_v11_logistica_avisos.sql se ejecuta dos veces', async () => {
  await db.exec(V11);
  const r = (await db.exec(V11)).at(-1).rows[0];
  esperar(r.avisos_whatsapp === 'no' && r.plantilla_enviado_lista === false && r.plantilla_entregado_lista === false && Number(r.avisos_pendientes) === 0
    && Number.isInteger(Number(r.pedidos_en_camino)), JSON.stringify(r));
});
await ok('v11: columnas nuevas en pedidos; ajustes apagados, privados y explicados; la tabla avisos con RLS', async () => {
  const cols = await q(`select column_name c, data_type t from information_schema.columns where table_schema = 'public' and table_name = 'pedidos'
    and column_name in ('envio_revisado_en', 'envio_revisado_por', 'envio_nota', 'paqueteria', 'guia', 'rastreo_url', 'rastreo_token', 'enviado_en', 'enviado_por', 'entregado_en', 'entregado_por') order by c`);
  igual(cols.map((x) => x.c + ':' + x.t), ['entregado_en:timestamp with time zone', 'entregado_por:text', 'enviado_en:timestamp with time zone', 'enviado_por:text',
    'envio_nota:text', 'envio_revisado_en:timestamp with time zone', 'envio_revisado_por:text', 'guia:text', 'paqueteria:text', 'rastreo_token:text', 'rastreo_url:text'], 'columnas');
  const a = await q(`select clave, valor, publico, descripcion from ajustes where clave in ('avisos_whatsapp', 'plantilla_pedido_enviado', 'plantilla_pedido_entregado') order by orden`);
  igual(a.map((x) => [x.clave, x.valor, x.publico]), [['avisos_whatsapp', 'no', false], ['plantilla_pedido_enviado', '', false], ['plantilla_pedido_entregado', '', false]], 'ajustes');
  esperar(a.every((x) => x.descripcion.length > 40) && /si o no/.test(a[0].descripcion) && a.slice(1).every((x) => /HX/.test(x.descripcion)), 'descripciones');
  const pub = await publicos(); for (const x of a) esperar(!(x.clave in pub), 'salió en los datos públicos: ' + x.clave);
  esperar((await q(`select relrowsecurity r from pg_class where relname = 'avisos' and relkind = 'r'`))[0].r, 'sin RLS');
});
for (const x of ['sí', 'SI', 'yes', '', ' si'])
  await falla(`v11: el interruptor de avisos no acepta «${x}»`, () => interruptor(x), 'ajustes_avisos_whatsapp_valido');
for (const x of ['HX123', 'hx' + 'a'.repeat(32), 'HX' + 'A'.repeat(32), ' ' + SID_ENV, SID_ENV + ' ', 'MG' + 'a'.repeat(32), 'HX' + 'a'.repeat(33), 'HX' + 'g'.repeat(32)])
  await falla(`v11: una plantilla no acepta «${x}»`, () => plantilla('pedido_enviado', x), 'ajustes_plantilla_valida');
await ok('v11: la plantilla acepta un Content SID o vacío; volver a ejecutar la v11 no pisa lo que editó el dueño', async () => {
  await interruptor('si'); await plantilla('pedido_enviado', SID_ENV); await plantilla('pedido_entregado', SID_ENT);
  await db.exec(V11);
  igual((await q(`select clave, valor from ajustes where clave in ('avisos_whatsapp', 'plantilla_pedido_enviado', 'plantilla_pedido_entregado') order by orden`)).map((x) => x.valor),
    ['si', SID_ENV, SID_ENT], 'los pisó');
  const l = await lista11(); igual(l.avisos, { encendidos: true, plantilla_pedido_enviado: true, plantilla_pedido_entregado: true }, 'lista');
  esperar(!JSON.stringify(l).includes(SID_ENV), 'la lista de logística muestra el Content SID');
  await interruptor('no'); await plantilla('pedido_enviado', ''); await plantilla('pedido_entregado', '');
  igual((await lista11()).avisos, { encendidos: false, plantilla_pedido_enviado: false, plantilla_pedido_entregado: false }, 'apagado');
});

// --- Ayudantes ---
await ok('v11: horario de día: de 9:00 a 20:00 del centro de México; fuera, a las 9:00 que siguen', async () => {
  for (const [t, e] of [['2026-12-21 08:59:59-06', '2026-12-21 09:00-06'], ['2026-12-21 00:00-06', '2026-12-21 09:00-06'], ['2026-12-21 09:00-06', '2026-12-21 09:00-06'],
    ['2026-12-21 13:30-06', '2026-12-21 13:30-06'], ['2026-12-21 20:00-06', '2026-12-21 20:00-06'], ['2026-12-21 20:00:01-06', '2026-12-22 09:00-06'],
    ['2026-12-21 23:59:59-06', '2026-12-22 09:00-06'], ['2026-12-22 03:00+00', '2026-12-22 09:00-06'], ['2026-12-21 15:00+00', '2026-12-21 09:00-06'],
    ['2026-12-31 22:00-06', '2027-01-01 09:00-06'], ['2027-07-15 21:00-06', '2027-07-16 09:00-06']])
    esperar((await q('select aviso_horario($1::timestamptz) = $2::timestamptz b', [t, e]))[0].b, `${t} → ${e}: ${(await q('select aviso_horario($1::timestamptz) x', [t]))[0].x}`);
});
await ok('v11: el teléfono del aviso: México con +521; con lada internacional, tal cual; si no sirve, ninguno', async () => {
  for (const [w, e] of [['5512345678', '+5215512345678'], [' 55 1234 5678 ', '+5215512345678'], ['(55) 1234-5678', '+5215512345678'], ['525512345678', '+5215512345678'],
    ['5215512345678', '+5215512345678'], ['+52 1 55 1234 5678', '+5215512345678'], ['+525512345678', '+5215512345678'], ['+52 55 1234 9999', '+5215512349999'],
    ['+1 (415) 555-0100', '+14155550100'],
    ['+34 612 345 678', '+34612345678'], ['12345', null], ['+1234567', null], ['+1234567890123456', null], ['', null], [null, null], ['sin número', null], ['15512345678', null]])
    esperar((await q('select aviso_telefono($1) t', [w]))[0].t === e, `${w} → ${(await q('select aviso_telefono($1) t', [w]))[0].t}`);
});
await ok('v11: el primer nombre del aviso: primera palabra con letras y mayúscula inicial; sin nombre, «cliente»', async () => {
  for (const [n, e] of [['MARÍA JOSÉ PÉREZ', 'María'], ['  \t juan\n carlos', 'Juan'], ['ñandú', 'Ñandú'], ['(Ana) López', 'Ana'], ['¡Beto!', 'Beto'], ['1234 Luis', 'Luis'],
    ['o\'connor smith', 'O\'Connor'], ['ana-sofía ruiz', 'Ana-Sofía'], ['', 'cliente'], ['   ', 'cliente'], [null, 'cliente'], ['¡¡!! 123', 'cliente'], ['x'.repeat(50), 'X' + 'x'.repeat(29)],
    // Abreviaturas y títulos: se saltan (si solo hay de esas, la primera).
    ['Ma. Guadalupe Hernández', 'Guadalupe'], ['MA GUADALUPE', 'Guadalupe'], ['J. Carmen Ruiz', 'Carmen'], ['Dr. Juan Pérez', 'Juan'], ['Sra María López', 'María'],
    ['Lic. José Luis', 'José'], ['Ma. de la Luz', 'Luz'], ['José Ma.', 'José'], ['Ma.', 'Ma'], ['Lu', 'Lu'], ['Ana', 'Ana'], ['Eva Ma', 'Eva']])
    esperar((await q('select aviso_primer_nombre($1) n', [n]))[0].n === e, `${JSON.stringify(n)} → ${(await q('select aviso_primer_nombre($1) n', [n]))[0].n}`);
});
await ok('v11: las variables quedan sin saltos de línea, tabuladores ni 4 espacios seguidos (regla de WhatsApp)', async () => {
  for (const [t, e] of [['  hola\t\tmundo\n\n  x  ', 'hola mundo x'], ['a    b', 'a b'], ['a\u00a0\u00a0\u00a0\u00a0b\u200b', 'a b'], ['\r\n', null], [null, null], ['x'.repeat(70), 'x'.repeat(60)]])
    esperar((await q('select aviso_limpio($1) t', [t]))[0].t === e, JSON.stringify(t) + ' → ' + JSON.stringify((await q('select aviso_limpio($1) t', [t]))[0].t));
});

// --- Pedido de 1 par, de principio a fin ---
let P1, tokenP1;
await ok('v11: un pedido pagado que aún se diseña sale solo en «En diseño» y no se puede revisar', async () => {
  P1 = await pedido11('  maría\tJOSÉ  pérez ', { e1: 'ficha_lista' });
  const l = await lista11(), f = l.en_diseno.find((x) => x.folio === P1.folio);
  esperar(f && f.seccion === 'en_diseno' && !f.diseno_terminado && enLista(l, P1.folio).join() === 'en_diseno', JSON.stringify(f));
  esperar(/^Falta terminar el diseño del pedido OS-/.test(await errorDe(() => revisar(P1.folio))), 'lo revisó');
});
await ok('v11: con su diseño terminado pasa a «Por revisar» con lo que logística necesita y nada más', async () => {
  await q(`update pedidos set estado = 'stl_listo' where id = $1`, [P1.id]);
  const l = await lista11(), f = l.por_revisar.find((x) => x.folio === P1.folio), p = await fila(P1.id);
  esperar(f && enLista(l, P1.folio).join() === 'por_revisar', 'no está en por_revisar');
  igual(Object.keys(f).sort(), ['avisos', 'color', 'creado', 'de_prueba', 'direccion', 'diseno_terminado', 'entregado_en', 'entregado_por', 'enviado_en', 'enviado_por',
    'envio_nota', 'envio_revisado_en', 'envio_revisado_por', 'estado', 'folio', 'gratis', 'guia', 'id', 'liga_rastreo', 'nombre', 'pagado', 'pagado_en', 'pago', 'paqueteria',
    'pares', 'producto', 'producto2', 'producto_nombre', 'promo', 'rastreo_token', 'rastreo_url', 'seccion', 'segundo', 'talla', 'total_mxn', 'whatsapp'], 'claves');
  igual(f.direccion, ENTREGA, 'dirección');
  esperar(f.id === P1.id && f.nombre === '  maría\tJOSÉ  pérez ' && f.whatsapp === P1.tel && f.producto === 'clasica' && f.producto_nombre === 'Plantilla Clásica' && f.producto2 === null
    && f.pares === 1 && f.segundo === null && f.talla === '26' && f.color === null && f.pago === 'pagado' && f.pagado && !f.gratis && f.total_mxn === p.total_mxn && !f.de_prueba
    && f.estado === 'stl_listo' && f.diseno_terminado && f.envio_revisado_en === null && f.guia === null && f.liga_rastreo === null, JSON.stringify(f));
  igual(f.avisos, { pedido_enviado: null, pedido_entregado: null, va_en_camino_mandados: 0 }, 'avisos');
  esperar(!/actividad|salud|dolor|medicion|archivos/.test(JSON.stringify(f)), 'datos de más');
});
for (const [que, quien, por] of [['sin decir quién', null, 'Escribe tu nombre'], ['con el nombre en blanco', ' \t\n ', 'Escribe tu nombre'], ['con un nombre de 61 letras', 'x'.repeat(61), 'hasta 60 letras']])
  await falla(`v11: no se revisa ${que}`, () => revisar(P1.folio, quien), por);
for (const [que, folio, por] of [['un folio que no existe', 'OS-000000-NOEXISTE', 'No existe el pedido OS-000000-NOEXISTE'], ['sin folio', '  ', 'Falta el folio']])
  await falla(`v11: no se revisa ${que}`, () => revisar(folio), por);
await ok('v11: «Datos revisados» (folio en minúsculas y con espacios) lo pasa a «Listos para guía» con quién y su nota; no manda avisos', async () => {
  const f = await revisar('  ' + P1.folio.toLowerCase() + ' ', '  Lupita   Logística ', '  Confirmé el CP por teléfono  ');
  esperar(f.seccion === 'listos_para_guia' && f.envio_revisado_por === 'Lupita Logística' && f.envio_nota === 'Confirmé el CP por teléfono' && f.envio_revisado_en && f.estado === 'stl_listo', JSON.stringify(f));
  esperar(enLista(await lista11(), P1.folio).join() === 'listos_para_guia', 'lista');
  const g = await revisar(P1.folio, 'x'.repeat(60)); esperar(g.envio_revisado_por === 'x'.repeat(60) && g.envio_nota === null, 'repetirlo con otra persona');
  await revisar(P1.folio, 'Lupita', 'Confirmé el CP por teléfono');
  esperar((await avisos11(P1.id)).length === 0, 'revisar mandó un aviso');
});
for (const [que, args, por] of [
  ['sin paquetería', ['', 'JD0146000062'], 'Escribe la paquetería'], ['con paquetería de 1 letra', [' X ', 'JD0146000062'], 'Escribe la paquetería'],
  ['con paquetería de 41 letras', ['x'.repeat(41), 'JD0146000062'], 'Escribe la paquetería'], ['sin guía', ['DHL', null], 'número de guía'],
  ['con guía de 3', ['DHL', 'A12'], 'número de guía'], ['con guía de 41', ['DHL', '1'.repeat(41)], 'número de guía'], ['con símbolos en la guía', ['DHL', 'JD01$46000'], 'número de guía'],
  ['con acentos en la guía', ['DHL', 'GUÍA12345'], 'número de guía'], ['con guion al inicio', ['DHL', '-JD0146000'], 'número de guía'], ['con guion al final', ['DHL', 'JD0146000-'], 'número de guía'],
  ['con una liga http', ['DHL', 'JD0146000062', 'http://www.dhl.com/x'], 'https://'], ['con una liga javascript:', ['DHL', 'JD0146000062', 'javascript:alert(1)'], 'https://'],
  ['con una liga sin dominio', ['DHL', 'JD0146000062', 'https:///x'], 'https://'], ['con espacios en la liga', ['DHL', 'JD0146000062', 'https://dhl.com/a b'], 'https://'],
  ['con comillas en la liga', ['DHL', 'JD0146000062', 'https://dhl.com/"><script>'], 'https://'], ['con una liga de 501 letras', ['DHL', 'JD0146000062', 'https://a.mx/' + 'x'.repeat(488)], 'https://'],
  // Nadie puede meter otra página ni texto con ligas en el WhatsApp del cliente.
  ['con una liga que no es de una paquetería', ['DHL', 'JD0146000062', 'https://www.dhl.com.pago-aduana.example/mx'], 'debe ser de la página de la paquetería \\(dhl\\.com, dhl\\.com\\.mx, fedex\\.com'],
  ['con una liga con usuario (otra página)', ['DHL', 'JD0146000062', 'https://www.dhl.com@pago-aduana.example/'], 'debe ser de la página de la paquetería'],
  ['con una liga con puerto', ['DHL', 'JD0146000062', 'https://www.dhl.com:8443/x'], 'debe ser de la página de la paquetería'],
  ['con una liga de un dominio parecido', ['DHL', 'JD0146000062', 'https://fakedhl.com/x'], 'debe ser de la página de la paquetería'],
  ['con una liga escondida en la paquetería', ['DHL. Paga aduana en bit.ly/x', 'JD0146000062'], 'La paquetería solo lleva letras, números, espacios, & o guiones'],
  ['con una dirección en la paquetería', ['pago-dhl.mx', 'JD0146000062'], 'La paquetería solo lleva letras'],
  ['con dos puntos en la paquetería', ['DHL: paga en', 'JD0146000062'], 'La paquetería solo lleva letras'],
  ['con una paquetería sin letras', ['123', 'JD0146000062'], 'Escribe la paquetería'],
  ['sin decir quién', ['DHL', 'JD0146000062', null, ''], 'Escribe tu nombre']])
  await falla(`v11: no se marca enviado ${que}`, () => enviar(P1.folio, ...args), por);
await falla('v11: «Corregir guía» no sirve en un pedido que no está en camino', () => corregir(P1.folio, 'DHL', 'JD0146000062'), 'ya no está en camino: actualiza la lista');
await ok('v11: el mensaje de la guía no se puede leer al revés', async () => {
  const m = await errorDe(() => enviar(P1.folio, 'DHL', 'JD.01'));
  esperar(m === 'El número de guía debe tener de 4 a 40 caracteres: solo letras sin acento, números y guiones (sin puntos ni diagonales)', m);
});
await ok('v11: los intentos rechazados no cambiaron nada', async () => {
  const p = await fila(P1.id); esperar(p.estado === 'stl_listo' && p.guia === null && p.rastreo_token === null && (await avisos11(P1.id)).length === 0, JSON.stringify(p));
});
await ok('v11: marcar enviado guarda paquetería, guía (sin espacios), liga y su liga propia; crea UN aviso a los 5 minutos en horario de día', async () => {
  const url = 'https://rastreo.estafeta.com/?guia=79461234-5678';
  const f = await enviar(P1.folio, '  Estafeta\t\tExpress ', ' 7946 1234-5678 ', ' ' + url + ' ', 'Lupita');
  esperar(f.seccion === 'en_camino' && f.estado === 'enviado' && f.paqueteria === 'Estafeta Express' && f.guia === '79461234-5678' && f.rastreo_url === url
    && f.enviado_por === 'Lupita' && f.enviado_en && /^[0-9a-f]{32}$/.test(f.rastreo_token) && f.liga_rastreo === 'https://ortostep.com.mx/rastreo/' + f.rastreo_token, JSON.stringify(f));
  tokenP1 = f.rastreo_token;
  const a = await avisos11(P1.id);
  esperar(a.length === 1 && a[0].tipo === 'pedido_enviado' && a[0].clave === '79461234-5678' && a[0].estado === 'pendiente' && a[0].telefono === '+521' + P1.tel
    && a[0].intentos === 0 && a[0].twilio_sid === null && a[0].error === null, JSON.stringify(a));
  igual(a[0].variables, { 1: 'María', 2: P1.folio, 3: 'Estafeta Express', 4: '79461234-5678', 5: tokenP1 }, 'variables');
  esperar(await horarioDe(a[0].id, 5) && +a[0].enviar_desde >= +a[0].creado + 5 * 60000, 'no esperó 5 minutos en horario de día');
  esperar(f.avisos.pedido_enviado.estado === 'pendiente' && f.avisos.pedido_enviado.guia === '79461234-5678' && f.avisos.pedido_entregado === null, JSON.stringify(f.avisos));
  esperar(enLista(await lista11(), P1.folio).join() === 'en_camino', 'lista');
});
await ok('v11: «Marcar enviado» otra vez con la misma guía (por ejemplo, por un corte de red) no cambia nada ni repite el aviso', async () => {
  const antes = await fila(P1.id); await new Promise((r) => setTimeout(r, 15));
  const f = await enviar(P1.folio, 'DHL', ' 7946 1234-5678 ', null, 'Otra Persona');
  const a = await avisos11(P1.id), p = await fila(P1.id);
  esperar(a.length === 1 && a[0].estado === 'pendiente' && +p.enviado_en === +antes.enviado_en && f.rastreo_token === tokenP1 && p.enviado_por === 'Lupita'
    && p.paqueteria === 'Estafeta Express' && p.rastreo_url === antes.rastreo_url && f.seccion === 'en_camino', JSON.stringify([a, p]));
});
await ok('v11: «Marcar enviado» otra vez con OTRA guía no la cambia: dice quién lo marcó, cuándo y con qué guía', async () => {
  const m = await errorDe(() => enviar(P1.folio, 'FedEx', '771234567890', null, 'Beto'));
  esperar(new RegExp(`^El pedido ${P1.folio} ya lo marcó enviado Lupita el \\d\\d/\\d\\d/\\d{4} a las \\d\\d:\\d\\d con la guía 79461234-5678 \\(Estafeta Express\\)\\. `
    + 'Si hay que cambiarla, usa «Corregir guía» en «En camino»$').test(m), m);
  const p = await fila(P1.id); esperar(p.guia === '79461234-5678' && p.paqueteria === 'Estafeta Express' && (await avisos11(P1.id)).length === 1, 'la cambió');
});
await ok('v11: corregir solo la paquetería actualiza el aviso pendiente (misma hora)', async () => {
  const antes = (await avisos11(P1.id))[0];
  await corregir(P1.folio, 'Estafeta', '79461234-5678', null);
  const a = await avisos11(P1.id);
  esperar(a.length === 1 && a[0].id === antes.id && a[0].variables['3'] === 'Estafeta' && +a[0].enviar_desde === +antes.enviar_desde && a[0].estado === 'pendiente', JSON.stringify(a));
  esperar((await fila(P1.id)).rastreo_url === null, 'no quitó la liga de la paquetería');
});
await ok('v11: corregir la guía antes de que salga el aviso cancela el viejo y crea otro; regresar a la guía de antes lo revive', async () => {
  const antes = await fila(P1.id);
  await corregir(P1.folio, 'DHL', 'JD0146000062');
  let a = await avisos11(P1.id);
  esperar(a.length === 2 && a[0].estado === 'cancelado' && /corrigió la guía/.test(a[0].error) && a[1].estado === 'pendiente' && a[1].clave === 'JD0146000062', JSON.stringify(a));
  igual(a[1].variables, { 1: 'María', 2: P1.folio, 3: 'DHL', 4: 'JD0146000062', 5: tokenP1 }, 'variables');
  const p = await fila(P1.id); esperar(+p.enviado_en === +antes.enviado_en && p.rastreo_token === tokenP1 && p.estado === 'enviado', 'perdió la fecha o la liga');
  await corregir(P1.folio, 'Estafeta', '79461234-5678', 'https://rastreo.estafeta.com/?guia=79461234-5678');
  a = await avisos11(P1.id);
  esperar(a.length === 2 && a[0].estado === 'pendiente' && a[0].error === null && a[0].intentos === 0 && a[0].variables['3'] === 'Estafeta' && a[1].estado === 'cancelado', JSON.stringify(a));
  const f = await ficha11(P1.folio); esperar(f.avisos.pedido_enviado.id === a[0].id && f.avisos.pedido_enviado.guia === '79461234-5678', 'la ficha no muestra el aviso de la guía de hoy');
});
await ok('v11: rastreo_destino da paquetería, guía y liga del pedido de ese token, sin datos personales', async () => {
  const esperado = { folio: P1.folio, folio2: null, estado: 'enviado', paqueteria: 'Estafeta', guia: '79461234-5678', rastreo_url: 'https://rastreo.estafeta.com/?guia=79461234-5678' };
  igual(await destino(tokenP1), esperado, 'destino'); igual(await destino(' ' + tokenP1.toUpperCase() + ' '), esperado, 'en mayúsculas');
  for (const t of [null, '', 'abc', tokenP1.slice(0, 31) + 'g', "' or '1'='1", tokenP1 + 'x', '0'.repeat(32), tokenP1.slice(0, 16)]) esperar(await destino(t) === null, 'token ' + t);
});
await ok('v11: pedidos_por_whatsapp_v3 da lo mismo que la v2 (que no cambió) y además paquetería, guía, ligas y fechas', async () => {
  const r3 = await v3('+521' + P1.tel), r2 = await uno11('select pedidos_por_whatsapp_v2($1) r', ['+521' + P1.tel]);
  esperar(r3.length === 1 && r2.length === 1, JSON.stringify([r2, r3]));
  igual(Object.keys(r2[0]).sort(), ['etapa', 'fecha', 'folio', 'gratis', 'pagado', 'producto', 'producto2', 'promo', 'segundo', 'total_mxn'], 'la v2 cambió');
  const { paqueteria, guia, rastreo_url, liga_rastreo, enviado_en, entregado_en, ...resto } = r3[0];
  igual(resto, r2[0], 'lo de la v2');
  igual({ paqueteria, guia, rastreo_url, liga_rastreo, enviado_en, entregado_en }, { paqueteria: 'Estafeta', guia: '79461234-5678', rastreo_url: 'https://rastreo.estafeta.com/?guia=79461234-5678',
    liga_rastreo: 'https://ortostep.com.mx/rastreo/' + tokenP1, enviado_en: HOY, entregado_en: null }, 'envío');
  esperar(r3[0].etapa === 'enviado', r3[0].etapa);
  igual(await v3('+52' + P1.tel), r3, '+52');
  for (const t of ['+1' + P1.tel, '', null, P1.tel, '+5215500000000']) igual(await v3(t), [], 'mostró pedidos a ' + t);
});
await ok('v11: «Marcar entregado» crea el aviso de gracias a los 30 minutos en horario de día y cancela el «va en camino» que no salió', async () => {
  const f = await entregar(P1.folio, '  Beto   Reparto ');
  esperar(f.seccion === 'entregados' && f.estado === 'entregado' && f.entregado_por === 'Beto Reparto' && f.entregado_en && f.enviado_en, JSON.stringify(f));
  const a = await avisos11(P1.id), env = a.filter((x) => x.tipo === 'pedido_enviado'), ent = a.filter((x) => x.tipo === 'pedido_entregado');
  esperar(env.length === 2 && env.every((x) => x.estado === 'cancelado') && ent.length === 1 && ent[0].estado === 'pendiente' && ent[0].clave === '1' && ent[0].telefono === '+521' + P1.tel, JSON.stringify(a));
  igual(ent[0].variables, { 1: 'María', 2: P1.folio }, 'variables');
  esperar(await horarioDe(ent[0].id, 30), 'no esperó 30 minutos en horario de día');
  esperar(f.avisos.pedido_entregado.estado === 'pendiente' && f.avisos.pedido_enviado.estado === 'cancelado', JSON.stringify(f.avisos));
  const g = await entregar(P1.folio); esperar(g.entregado_en === f.entregado_en && g.entregado_por === 'Beto Reparto' && (await avisos11(P1.id)).length === 3, 'repetirlo cambió algo');
  esperar((await v3('+521' + P1.tel))[0].entregado_en === HOY && (await destino(tokenP1)).estado === 'entregado', 'v3 o destino');
  esperar(enLista(await lista11(), P1.folio).join() === 'entregados', 'lista');
});
await falla('v11: no se cambia la guía de un pedido entregado', () => enviar(P1.folio, 'DHL', 'JD0146000099'), 'ya se entregó: ya no se puede cambiar la guía');
await falla('v11: no se revisa un pedido entregado', () => revisar(P1.folio), 'ya se entregó');
await ok('v11: regresar a mano de entregado a enviado cancela el aviso de gracias y revive el «va en camino» que no salió', async () => {
  await q(`update pedidos set estado = 'enviado' where id = $1`, [P1.id]);
  const a = await avisos11(P1.id), ent = a.find((x) => x.tipo === 'pedido_entregado'), env = a.find((x) => x.clave === '79461234-5678');
  esperar(ent.estado === 'cancelado' && /pasó a «enviado»/.test(ent.error) && env.estado === 'pendiente', JSON.stringify(a));
  const p = await fila(P1.id); esperar(p.entregado_en === null && p.enviado_en && p.guia === '79461234-5678', 'fechas');
  esperar(/ya se envió/.test(await errorDe(() => revisar(P1.folio))), 'revisó un enviado');
});
await ok('v11: regresarlo a fabricación cancela sus avisos, borra sus fechas y lo devuelve a «Listos para guía» (la guía queda)', async () => {
  await q(`update pedidos set estado = 'en_produccion' where id = $1`, [P1.id]);
  const a = await avisos11(P1.id); esperar(a.every((x) => x.estado === 'cancelado'), JSON.stringify(a));
  const p = await fila(P1.id); esperar(p.enviado_en === null && p.entregado_en === null && p.guia === '79461234-5678' && p.rastreo_token === tokenP1, 'fechas');
  esperar(enLista(await lista11(), P1.folio).join() === 'listos_para_guia', 'lista');
  const d = await destino(tokenP1); igual(d, { folio: P1.folio, folio2: null, estado: 'en_produccion', paqueteria: null, guia: null, rastreo_url: null }, 'destino');
  const r = (await v3('+521' + P1.tel))[0]; esperar(r.guia === null && r.liga_rastreo === null && r.enviado_en === null && r.etapa === 'en_fabricacion', JSON.stringify(r));
  esperar(/todavía no está marcado como enviado/.test(await errorDe(() => entregar(P1.folio))), 'entregó sin enviar');
});
await ok('v11: cambiar a mano en Supabase a enviado con guía también le da su liga propia, su fecha y su aviso; sin guía, no hay aviso', async () => {
  const m = await pedido11('Manual sin página', { e1: 'en_produccion' });
  await q(`update pedidos set estado = 'enviado' where id = $1`, [m.id]);   // como antes de la v11: sin guía
  let p = await fila(m.id);
  esperar((await avisos11(m.id)).length === 0 && p.enviado_en && p.rastreo_token === null, 'sin guía');
  await q(`update pedidos set paqueteria = 'FedEx', guia = '794600001111' where id = $1`, [m.id]);
  p = await fila(m.id); const a = await avisos11(m.id);
  esperar(/^[0-9a-f]{32}$/.test(p.rastreo_token) && a.length === 1 && a[0].estado === 'pendiente', JSON.stringify(a));
  igual(a[0].variables, { 1: 'Manual', 2: m.folio, 3: 'FedEx', 4: '794600001111', 5: p.rastreo_token }, 'variables');
  await q(`update pedidos set estado = 'entregado' where id = $1`, [m.id]);
  p = await fila(m.id); esperar(p.entregado_en && (await avisos11(m.id)).some((x) => x.tipo === 'pedido_entregado' && x.estado === 'pendiente'), 'entregado a mano');
});
await falla('v11: la tabla no acepta una liga de rastreo que no sea https', () => q(`update pedidos set rastreo_url = 'javascript:alert(1)' where id = $1`, [P1.id]), 'pedidos_rastreo_url_https');
await falla('v11: la tabla no acepta una liga propia con otro formato', () => q(`update pedidos set rastreo_token = 'NO-ES-HEX' where id = $1`, [P1.id]), 'pedidos_rastreo_token_valido');

// --- 2x1 ---
let DOS;
await ok('v11: un 2x1 cuyo 2.º par no ha terminado su diseño sigue «En diseño» con el estado de cada par, y no se puede revisar', async () => {
  DOS = await pedido11('Dos Pares', { p1: 'clasica', p2: 'deportiva', e2: 'ficha_lista' });
  const l = await lista11(), f = l.en_diseno.find((x) => x.folio === DOS.folio);
  esperar(f && enLista(l, DOS.folio).join() === 'en_diseno' && f.pares === 2 && f.producto2 === 'deportiva' && f.promo === '2x1_apertura' && f.diseno_terminado, JSON.stringify(f));
  igual(f.segundo, { folio: DOS.folio + '-2', producto: 'deportiva', producto_nombre: 'Plantilla Deportiva', estado: 'ficha_lista', diseno_terminado: false }, 'segundo');
  esperar(!SECCIONES.some((s) => l[s].some((x) => x.folio === DOS.folio + '-2')), 'el -2 salió como otro pedido');
  const msg = await errorDe(() => revisar(DOS.folio));
  esperar(msg === `Falta terminar el diseño del 2.º par (folio ${DOS.folio}-2)`, msg);
});
for (const [que, fn] of [['revisar', () => revisar(DOS.folio + '-2')], ['enviar', () => enviar(DOS.folio + '-2')], ['entregar', () => entregar(DOS.folio + '-2')]])
  await falla(`v11: no se puede ${que} con el folio del -2`, fn, 'es el 2.º par de un 2x1: usa el folio del pedido principal \\(OS-');
await ok('v11: con los dos diseños terminados se revisa; si se reabre el del -2 no se envía; los dos salen juntos con UN aviso de 2 pares', async () => {
  await q(`update pedidos set estado = 'stl_listo' where id = $1`, [idHermano(DOS.id)]);
  esperar(enLista(await lista11(), DOS.folio).join() === 'por_revisar', 'por revisar');
  await revisar(DOS.folio);
  await q(`update pedidos set estado = 'ficha_lista' where id = $1`, [idHermano(DOS.id)]);
  esperar((await errorDe(() => enviar(DOS.folio))) === `Falta terminar el diseño del 2.º par (folio ${DOS.folio}-2)`, 'envió sin el 2.º par');
  const f0 = await ficha11(DOS.folio); esperar(f0.seccion === 'en_diseno' && f0.envio_revisado_por === 'Lupita Logística', JSON.stringify(f0));
  await q(`update pedidos set estado = 'stl_listo' where id = $1`, [idHermano(DOS.id)]);
  const f = await enviar(DOS.folio, 'Paquetexpress', 'PX-12345678');
  const h = await fila(idHermano(DOS.id));
  esperar(f.estado === 'enviado' && h.estado === 'enviado' && h.enviado_en && f.segundo.estado === 'enviado', 'el -2 no salió con el principal');
  const a = await avisos11(DOS.id);
  esperar(a.length === 1 && a[0].variables['2'] === `${DOS.folio} y ${DOS.folio}-2 (2 pares)`, JSON.stringify(a));
  esperar((await avisos11(idHermano(DOS.id))).length === 0, 'el -2 tiene su propio aviso');
  igual(await destino(f.rastreo_token), { folio: DOS.folio, folio2: DOS.folio + '-2', estado: 'enviado', paqueteria: 'Paquetexpress', guia: 'PX-12345678', rastreo_url: null }, 'destino');
  const r = (await v3('+521' + DOS.tel))[0]; esperar(r.segundo.etapa === 'enviado' && r.guia === 'PX-12345678', JSON.stringify(r));
  await entregar(DOS.folio);
  esperar((await fila(idHermano(DOS.id))).estado === 'entregado', 'el -2 no se entregó');
  const e = (await avisos11(DOS.id)).find((x) => x.tipo === 'pedido_entregado');
  igual(e.variables, { 1: 'Dos', 2: `${DOS.folio} y ${DOS.folio}-2 (2 pares)` }, 'aviso de entregado');
});
await ok('v11: un 2x1 con el 2.º par cancelado no se revisa; al quitarle el 2.º par (como dice la v10) ya es de 1 par', async () => {
  const c = await pedido11('Par Cancelado', { p1: 'deportiva', p2: 'clasica' });
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [idHermano(c.id)]);
  esperar(/^El 2\.º par \(folio OS-.*-2\) está cancelado/.test(await errorDe(() => revisar(c.folio))), await errorDe(() => revisar(c.folio)));
  esperar((await ficha11(c.folio)).seccion === 'en_diseno', 'sección');
  await q(`update pedidos set producto2 = null, promo = null, precio_mxn = precio_de(producto), total_mxn = precio_de(producto) where id = $1`, [c.id]);
  const f = await revisar(c.folio); esperar(f.pares === 1 && f.segundo === null && f.seccion === 'listos_para_guia', JSON.stringify(f));
});

await ok('v11: si el 1.er par de un 2x1 sale solo (a mano, sin el diseño del 2.º), el aviso y /rastreo dicen solo su folio', async () => {
  const s = await pedido11('Sale Solo', { p1: 'clasica', p2: 'deportiva', e2: 'ficha_lista' });
  await q(`update pedidos set estado = 'enviado', paqueteria = 'DHL', guia = 'SOLO-0001' where id = $1`, [s.id]);
  const a = (await avisos11(s.id))[0], p = await fila(s.id);
  esperar(a.variables['2'] === s.folio && (await fila(idHermano(s.id))).estado === 'ficha_lista', JSON.stringify(a.variables));
  igual(await destino(p.rastreo_token), { folio: s.folio, folio2: null, estado: 'enviado', paqueteria: 'DHL', guia: 'SOLO-0001', rastreo_url: null }, 'destino');
  // Antes de salir, /rastreo sí dice los 2 folios (los 2 pares van a salir).
  await q(`update pedidos set estado = 'en_produccion' where id = $1`, [s.id]);
  esperar((await destino(p.rastreo_token)).folio2 === s.folio + '-2', 'antes de salir');
});

// --- Ligas, guías repetidas, correcciones y teléfono ---
const dominios = (v) => q(`update ajustes set valor = $1 where clave = 'dominios_rastreo'`, [v]);
const permitida = async (u) => (await q('select rastreo_liga_permitida($1) b', [u]))[0].b;
const DOMINIOS = 'dhl.com, dhl.com.mx, fedex.com, estafeta.com, ups.com, paquetexpress.com.mx, redpack.com.mx, 99minutos.com, enviosinternacionales.com';
await ok('v11: dominios_rastreo: privado, con las paqueterías de la página de logística y Envíos Internacionales', async () => {
  const d = (await q(`select valor, publico, descripcion from ajustes where clave = 'dominios_rastreo'`))[0];
  esperar(d.valor === DOMINIOS && !d.publico && /separadas por comas/.test(d.descripcion) && !('dominios_rastreo' in await publicos()), JSON.stringify(d));
});
await ok('v11: la liga de rastreo solo vale si es https de una paquetería de la lista (o un subdominio), sin usuario ni puerto', async () => {
  for (const u of ['https://www.dhl.com/mx-es/home/rastreo.html?submit=1&tracking-id=JD0146000062', 'https://dhl.com', 'https://DHL.com/x', 'https://cs.estafeta.com/es/Tracking/searchByGet?wayBill=1',
    'https://tracking.99minutos.com/search/1', 'https://www.fedex.com/fedextrack/?trknbr=1', 'https://www.ups.com/track?tracknum=1', 'https://www.paquetexpress.com.mx/rastreo/1',
    'https://enviosinternacionales.com/rastreo/1', 'https://www.dhl.com#x'])
    esperar(await permitida(u), 'no aceptó ' + u);
  for (const u of ['https://www.dhl.com.pago-aduana.example/mx', 'https://www.dhl.com@otra.example/', 'https://dhl.com:443/x', 'https://fakedhl.com/x', 'http://www.dhl.com/x',
    'https://otra.example/?u=dhl.com', 'https://otra.example/dhl.com', 'https://dhl.com/a b', 'https://com', 'https://dhl.com.', 'javascript:alert(1)', '', null, 'https://dhl.com/' + 'x'.repeat(490)])
    esperar(!(await permitida(u)), 'aceptó ' + u);
});
await ok('v11: el dueño puede agregar una paquetería a dominios_rastreo; vacía, no se acepta ninguna liga', async () => {
  try {
    await dominios(DOMINIOS + ', paqueteria-nueva.com.mx');
    esperar(await permitida('https://rastreo.paqueteria-nueva.com.mx/1'), 'no aceptó la nueva');
    await dominios('');
    esperar(!(await permitida('https://www.dhl.com/x')), 'aceptó sin lista');
    const x = await pedido11('Sin Lista'); await revisar(x.folio);
    const m = await errorDe(() => enviar(x.folio, 'DHL', 'LISTA-0001', 'https://www.dhl.com/x'));
    esperar(/\(no hay ninguna en la lista dominios_rastreo\)/.test(m), m);
  } finally { await dominios(DOMINIOS); }
});
for (const x of ['DHL.COM', 'dhl', 'https://dhl.com', 'dhl.com/rastreo', 'dhl..com', 'dhl.com; drop'])
  await falla(`v11: dominios_rastreo no acepta «${x}»`, () => dominios(x), 'ajustes_dominios_rastreo_valido');
await ok('v11: una liga guardada a mano que no es de la lista no la usa /rastreo ni el WhatsApp (se ve la guía)', async () => {
  const x = await enviado11('Liga Rara', 'RARA-0001');
  await q(`update pedidos set rastreo_url = 'https://pago-aduana.example/dhl' where id = $1`, [x.id]);
  const t = (await fila(x.id)).rastreo_token;
  igual(await destino(t), { folio: x.folio, folio2: null, estado: 'enviado', paqueteria: 'DHL', guia: 'RARA-0001', rastreo_url: null }, 'destino');
  esperar((await v3('+521' + x.tel))[0].rastreo_url === null, 'v3');
});
await ok('v11: una guía que ya está en el pedido de otro cliente no se acepta (dice cuál); del mismo cliente, sí (van juntos)', async () => {
  const a = await enviado11('Cliente Uno', 'REPETIDA-0001');
  const b = await pedido11('Cliente Dos'); await revisar(b.folio);
  for (const g of ['REPETIDA-0001', 'repetida-0001', ' REPETIDA-0001 ']) {
    const m = await errorDe(() => enviar(b.folio, 'DHL', g));
    esperar(m === `Esa guía ya está en el pedido ${a.folio} (de otro cliente): revisa que copiaste la guía correcta`, m);
  }
  await enviar(b.folio, 'DHL', 'REPETIDA-0002');
  esperar(/ya está en el pedido/.test(await errorDe(() => corregir(b.folio, 'DHL', 'REPETIDA-0001'))), 'la corrección sí la aceptó');
  const c = await pedido11('Cliente Uno Otra Vez', { tel: a.tel }); await revisar(c.folio);
  const f = await enviar(c.folio, 'DHL', 'REPETIDA-0001');
  esperar(f.guia === 'REPETIDA-0001' && f.estado === 'enviado', JSON.stringify(f));
});
await ok('v11: al cliente le llegan como máximo 2 avisos «va en camino»; una 3.ª guía nace cancelada y la ficha lo dice', async () => {
  const x = await enviado11('Tres Guias', 'TRES-0001');
  const salio = async () => { const a = (await avisos11(x.id)).at(-1); await q(`update avisos set estado = 'enviado', enviado_en = now() where id = $1`, [a.id]); return a; };
  await salio();
  esperar((await ficha11(x.folio)).avisos.va_en_camino_mandados === 1, 'uno');
  await corregir(x.folio, 'DHL', 'TRES-0002');
  esperar((await avisos11(x.id)).at(-1).estado === 'pendiente', 'la 1.ª corrección sí se manda');
  await salio();
  await corregir(x.folio, 'DHL', 'TRES-0003');
  const a = (await avisos11(x.id)).at(-1), f = await ficha11(x.folio);
  esperar(a.clave === 'TRES-0003' && a.estado === 'cancelado' && /Ya le llegaron 2 avisos/.test(a.error), JSON.stringify(a));
  esperar(f.avisos.va_en_camino_mandados === 2 && f.avisos.pedido_enviado.estado === 'cancelado' && f.guia === 'TRES-0003', JSON.stringify(f.avisos));
  await corregir(x.folio, 'FedEx', 'TRES-0003');   // cambiar la paquetería tampoco la manda
  esperar((await avisos11(x.id)).at(-1).estado === 'cancelado', 'la mandó al cambiar la paquetería');
  await corregir(x.folio, 'DHL', 'TRES-0001');     // regresar a una guía que ya salió no la repite
  esperar((await avisos11(x.id)).filter((v) => v.estado === 'pendiente').length === 0, 'repitió una');
});
await ok('v11: corregir el WhatsApp de un pedido: el aviso que espera sale al número nuevo; uno sin número válido (de hace poco) vuelve a la cola', async () => {
  const x = await enviado11('Cambia Numero', 'TEL-0001');
  await q(`update pedidos set whatsapp = '33 1234 9876' where id = $1`, [x.id]);
  esperar((await aviso11(x.aviso.id)).telefono === '+5213312349876' && (await aviso11(x.aviso.id)).estado === 'pendiente', 'no cambió el número');
  await q(`update pedidos set whatsapp = '123' where id = $1`, [x.id]);
  esperar((await aviso11(x.aviso.id)).telefono === null, 'quedó con el número viejo');
  const y = await enviado11('Sin Numero Al Principio', 'TEL-0002', { tel: '12345' });
  esperar(y.aviso.estado === 'fallido', 'no nació fallido');
  await q(`update pedidos set whatsapp = '5598765432' where id = $1`, [y.id]);
  const a = await aviso11(y.aviso.id);
  esperar(a.estado === 'pendiente' && a.telefono === '+5215598765432' && a.error === null && a.intentos === 0 && +a.creado > Date.now() - 60000, JSON.stringify(a));
  esperar(await horarioDe(a.id, 5), 'no esperó 5 minutos en horario de día');
  // Uno de hace más de 3 días no se revive (sería un aviso viejo).
  const z = await enviado11('Numero Viejo', 'TEL-0003', { tel: '12345' });
  await q(`update avisos set creado = now() - interval '4 days' where id = $1`, [z.aviso.id]);
  await q(`update pedidos set whatsapp = '5598765433' where id = $1`, [z.id]);
  esperar((await aviso11(z.aviso.id)).estado === 'fallido', 'revivió uno viejo');
  // Uno que ya salió no se repite al corregir el número.
  const w = await enviado11('Ya Salio', 'TEL-0004');
  await q(`update avisos set estado = 'enviado', enviado_en = now() where id = $1`, [w.aviso.id]);
  await q(`update pedidos set whatsapp = '5598765434' where id = $1`, [w.id]);
  esperar((await aviso11(w.aviso.id)).estado === 'enviado' && (await avisos11(w.id)).length === 1, 'lo repitió');
});

// --- Quién entra a la lista ---
await ok('v11: sin pagar o cancelado no aparece ni se revisa; la cortesía sí (como «cortesia»); en fabricación también se revisa', async () => {
  const s = await pedido11('Sin Pagar', { pagado: false }), c = await pedido11('Cancelado'), g = await pedido11('Regalo', { pagado: false }), e = await pedido11('En Fabrica', { e1: 'en_produccion' });
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [c.id]);
  await q(`update pedidos set gratis = true, total_mxn = 0 where id = $1`, [g.id]);
  const l = await lista11();
  esperar(!enLista(l, s.folio).length && !enLista(l, c.folio).length && enLista(l, g.folio).join() === 'por_revisar' && enLista(l, e.folio).join() === 'por_revisar', 'lista');
  const fg = l.por_revisar.find((x) => x.folio === g.folio); esperar(fg.pago === 'cortesia' && fg.gratis && fg.total_mxn === 0, JSON.stringify(fg));
  esperar(/no está pagado/.test(await errorDe(() => revisar(s.folio))) && /está cancelado/.test(await errorDe(() => revisar(c.folio))), 'revisó sin pago o cancelado');
  esperar(/no está pagado/.test(await errorDe(() => enviar(s.folio))) && /está cancelado/.test(await errorDe(() => enviar(c.folio))), 'envió sin pago o cancelado');
  esperar((await revisar(g.folio)).seccion === 'listos_para_guia' && (await revisar(e.folio)).seccion === 'listos_para_guia', 'cortesía o en fabricación');
  const sr = await pedido11('Sin Revisar'); esperar(/Primero revisa los datos/.test(await errorDe(() => enviar(sr.folio))), 'envió sin revisar');
});
await ok('v11: los pedidos de prueba solo salen si se piden y nunca generan avisos; marcar uno de prueba cancela su aviso', async () => {
  const t = await pedido11('Prueba Logistica');
  await q('update pedidos set de_prueba = true where id = $1', [t.id]);
  esperar(!enLista(await lista11(), t.folio).length && enLista(await lista11(true), t.folio).join() === 'por_revisar' && (await ficha11(t.folio, true)).de_prueba, 'lista');
  await revisar(t.folio); await enviar(t.folio, 'DHL', 'PRUEBA-0001'); await entregar(t.folio);
  esperar((await avisos11(t.id)).length === 0, 'creó avisos de un pedido de prueba');
  const u = await enviado11('Se Vuelve Prueba', 'PRUEBA-0002');
  await q('update pedidos set de_prueba = true where id = $1', [u.id]);
  const a = await avisos11(u.id); esperar(a.length === 1 && a[0].estado === 'cancelado' && /de prueba/.test(a[0].error), JSON.stringify(a));
});
await ok('v11: «Entregados» muestra solo los últimos 30 días; en camino y entregados van en su orden', async () => {
  await q(`update pedidos set entregado_en = now() - interval '31 days' where id = $1`, [DOS.id]);
  esperar(!enLista(await lista11(), DOS.folio).length, 'salió uno viejo');
  await q(`update pedidos set entregado_en = now() - interval '29 days' where id = $1`, [DOS.id]);
  const l = await lista11(); esperar(enLista(l, DOS.folio).join() === 'entregados' && l.entregados.at(-1).folio === DOS.folio, 'orden de entregados');
  const fechas = l.en_camino.map((x) => x.enviado_en); esperar(fechas.every((f, i) => i === 0 || f === null || fechas[i - 1] === null || fechas[i - 1] <= f), 'orden de en camino');
});
await ok('v11: sin un WhatsApp válido el aviso queda «fallido» con el motivo; con lada internacional se usa tal cual', async () => {
  const x = await enviado11('Sin Número', 'JD0000000001', { tel: '12345' });
  esperar(x.aviso.estado === 'fallido' && x.aviso.telefono === null && /WhatsApp válido/.test(x.aviso.error), JSON.stringify(x.aviso));
  esperar((await ficha11(x.folio)).avisos.pedido_enviado.estado === 'fallido', 'la ficha no dice que falló');
  const y = await enviado11('Lada Fuera', 'JD0000000002', { tel: '+1 (415) 555-0100' });
  esperar(y.aviso.estado === 'pendiente' && y.aviso.telefono === '+14155550100', JSON.stringify(y.aviso));
});
await ok('v11: ninguna variable de ningún aviso lleva saltos de línea, tabuladores ni 4 espacios seguidos, ni va vacía', async () => {
  const todos = await q('select variables from avisos');
  esperar(todos.length >= 10, 'pocos avisos: ' + todos.length);
  for (const { variables } of todos) for (const v of Object.values(variables))
    esperar(typeof v === 'string' && v.length > 0 && !/[\n\r\t]/.test(v) && !/ {4}/.test(v), JSON.stringify(variables));
});
for (const [que, sql, por] of [
  ['dos avisos iguales (mismo pedido, tipo y clave)', (id) => `insert into avisos (pedido, tipo, clave) select pedido, tipo, clave from avisos where pedido = '${id}' limit 1`, 'avisos_pedido_tipo_clave_key'],
  ['un tipo de aviso que no existe', (id) => `insert into avisos (pedido, tipo, clave) values ('${id}', 'promocion', 'x')`, 'avisos_tipo_check'],
  ['un estado que no existe', (id) => `insert into avisos (pedido, tipo, clave, estado) values ('${id}', 'pedido_enviado', 'zz', 'mandado')`, 'avisos_estado_check'],
  ['un teléfono sin +', (id) => `insert into avisos (pedido, tipo, clave, telefono) values ('${id}', 'pedido_enviado', 'zz', '5512345678')`, 'avisos_telefono_check']])
  await falla(`v11: la cola no acepta ${que}`, () => q(sql(P1.id)), por);

// --- Horario de día al mandar ---
// tomar_avisos no manda nada fuera de 9:00–20:00 (aviso_de_dia(now())). PGlite no deja mover now(): aviso_de_dia se
// prueba con horas fijas, y para probar tomar_avisos a cualquier hora se cambia por una que dice «es de día» o «es de
// noche». La última prueba de la v11 vuelve a ejecutar el archivo, que repone la de verdad.
const fingirHora = (dia) => db.exec(`create or replace function public.aviso_de_dia(p_cuando timestamptz) returns boolean
  language sql stable set search_path = public as $$ select ${dia ? 'true' : 'false'} $$`);
await ok('v11: aviso_de_dia: de 9:00 a 20:00 del centro de México, contando los bordes', async () => {
  for (const [t, e] of [['2026-12-21 08:59:59-06', false], ['2026-12-21 09:00-06', true], ['2026-12-21 13:30-06', true], ['2026-12-21 20:00-06', true],
    ['2026-12-21 20:00:01-06', false], ['2026-12-21 23:30-06', false], ['2026-12-22 03:00+00', false], ['2026-12-21 15:00+00', true], ['2027-07-15 21:00-06', false]])
    esperar((await q('select aviso_de_dia($1::timestamptz) d', [t]))[0].d === e, `${t} → ${!e}`);
});
await ok('v11: de noche no sale nada aunque ya toque, esté encendido y haya plantilla (ni al encenderlo, ni lo que se reintenta); de día, sí', async () => {
  const x = await enviado11('De Noche', 'NOCHE-0001'); await ya(x.aviso.id);
  const y = await enviado11('Atorado De Noche', 'NOCHE-0002');
  await q(`update avisos set estado = 'enviando', intentos = 1, tomado_en = now() - interval '16 minutes' where id = $1`, [y.aviso.id]);
  await interruptor('si'); await plantilla('pedido_enviado', SID_ENV);
  try {
    await fingirHora(false);
    esperar((await tomar()).length === 0, 'tomó de noche');
    esperar((await aviso11(x.aviso.id)).estado === 'pendiente' && (await aviso11(y.aviso.id)).estado === 'enviando', 'cambió algo de noche');
    await fingirHora(true);
    igual((await tomar()).map((t) => t.id).sort(), [x.aviso.id, y.aviso.id].sort(), 'de día');
  } finally {
    await fingirHora(true);   // las pruebas que siguen toman avisos: «es de día» sin importar la hora real
    await q(`update avisos set estado = 'cancelado', error = 'limpieza de la prueba' where estado in ('pendiente', 'enviando')`);
    await interruptor('no'); await plantilla('pedido_enviado', '');
  }
});

// --- Mandar los avisos ---
let A1, A2, A3;
await ok('v11: con el interruptor apagado no se toma nada, aunque ya toque y haya plantillas', async () => {
  await q(`update avisos set estado = 'cancelado', error = 'limpieza de la prueba' where estado in ('pendiente', 'enviando')`);
  A1 = await enviado11('Toma Uno', 'TOMA-0001');
  A2 = await enviado11('Toma Dos', 'TOMA-0002'); await entregar(A2.folio); A2.aviso = (await avisos11(A2.id)).find((x) => x.tipo === 'pedido_entregado');
  A3 = await enviado11('Toma Tres', 'TOMA-0003');
  for (const a of [A1, A2, A3]) await ya(a.aviso.id);
  await plantilla('pedido_enviado', SID_ENV); await plantilla('pedido_entregado', SID_ENT);
  esperar((await tomar()).length === 0, 'tomó con el interruptor apagado');
  esperar((await Promise.all([A1, A2, A3].map((a) => aviso11(a.aviso.id)))).every((x) => x.estado === 'pendiente' && x.intentos === 0), 'cambió algo');
});
await ok('v11: encendido pero sin plantillas no se toma nada', async () => {
  await interruptor('si'); await plantilla('pedido_enviado', ''); await plantilla('pedido_entregado', '');
  esperar((await tomar()).length === 0, 'tomó sin plantilla');
});
await ok('v11: con solo la plantilla de «enviado» toma solo esos, con su Content SID, teléfono, variables, nombre y folio; quedan «enviando» una vez', async () => {
  await plantilla('pedido_enviado', SID_ENV);
  const B = await enviado11('Toma Cuatro', 'TOMA-0004');   // recién enviado: le faltan 5 minutos
  const t = await tomar();
  igual(t.map((x) => x.id).sort(), [A1.aviso.id, A3.aviso.id].sort(), 'tomados');
  igual(t.find((x) => x.id === A1.aviso.id), { id: A1.aviso.id, tipo: 'pedido_enviado', telefono: '+521' + A1.tel, variables: A1.aviso.variables, content_sid: SID_ENV,
    nombre: 'Toma Uno', folio: A1.folio }, 'lo que devuelve');
  const a = await aviso11(A1.aviso.id); esperar(a.estado === 'enviando' && a.intentos === 1 && a.tomado_en, JSON.stringify(a));
  esperar((await aviso11(A2.aviso.id)).estado === 'pendiente' && (await aviso11(B.aviso.id)).estado === 'pendiente', 'tomó uno sin plantilla o que aún no toca');
  esperar((await tomar()).length === 0, 'los tomó dos veces');
});
await ok('v11: Twilio aceptó: «enviado» con su SID; la ficha lo dice; repetirlo no cambia nada', async () => {
  const r = await resultado(A1.aviso.id, true, 'SM' + 'a1'.repeat(16));
  igual(r, { id: A1.aviso.id, estado: 'enviado', intentos: 1, cambio: true }, 'respuesta');
  const a = await aviso11(A1.aviso.id); esperar(a.estado === 'enviado' && a.twilio_sid === 'SM' + 'a1'.repeat(16) && a.enviado_en && a.error === null, JSON.stringify(a));
  esperar((await ficha11(A1.folio)).avisos.pedido_enviado.estado === 'enviado', 'ficha');
  igual(await resultado(A1.aviso.id, false, null, 'otra cosa'), { id: A1.aviso.id, estado: 'enviado', intentos: 1, cambio: false }, 'repetido');
});
await ok('v11: el aviso de Twilio «entregado» no cambia nada; «failed» o «undelivered» lo marca fallido con el error', async () => {
  const sid = 'SM' + 'a1'.repeat(16);
  for (const e of ['sent', 'delivered', 'read', 'queued']) {
    const r = await porSid(sid, e);
    igual(r, { id: A1.aviso.id, pedido: A1.id, folio: A1.folio, tipo: 'pedido_enviado', telefono: '+521' + A1.tel, estado: 'enviado', cambio: false }, e);
  }
  const r = await porSid(sid, 'failed', '63016: fuera de la ventana');
  esperar(r.estado === 'fallido' && r.cambio === true && r.folio === A1.folio && r.telefono === '+521' + A1.tel, JSON.stringify(r));
  esperar((await aviso11(A1.aviso.id)).error === '63016: fuera de la ventana', 'error');
  esperar((await porSid(sid, 'undelivered')).cambio === false, 'otra vez');
  esperar(await porSid('SM-no-existe', 'failed') === null && await porSid(null, 'failed') === null, 'un SID que no es de un aviso');
  // Sin texto de error, uno claro.
  await tomar(); await resultado(A3.aviso.id, true, 'SM' + 'a3'.repeat(16));
  esperar((await porSid('SM' + 'a3'.repeat(16), 'UNDELIVERED')).estado === 'fallido' && /WhatsApp no lo entregó \(undelivered\)/.test((await aviso11(A3.aviso.id)).error), 'sin error');
});
await ok('v11: Twilio no aceptó: vuelve a la cola 10 minutos después (en horario de día) hasta 3 intentos; después, fallido', async () => {
  await plantilla('pedido_entregado', SID_ENT);
  const id = A2.aviso.id;
  for (const n of [1, 2]) {
    await ya(id); const t = await tomar(); esperar(t.length === 1 && t[0].id === id && t[0].content_sid === SID_ENT, 'vuelta ' + n + ': ' + JSON.stringify(t));
    igual(t[0].variables, { 1: 'Toma', 2: A2.folio }, 'variables');
    igual(await resultado(id, false, null, '  Error 20429: demasiadas peticiones  '), { id, estado: 'pendiente', intentos: n, cambio: true }, 'vuelta ' + n);
    const a = (await q(`select *, enviar_desde >= now() + interval '9 minutes' as despues, (enviar_desde at time zone 'America/Mexico_City')::time between '09:00' and '20:00' as de_dia from avisos where id = $1`, [id]))[0];
    esperar(a.estado === 'pendiente' && a.despues && a.de_dia && a.error === 'Error 20429: demasiadas peticiones', JSON.stringify(a));
    esperar((await tomar()).length === 0, 'lo tomó antes de tiempo');
  }
  await ya(id); await tomar();
  igual(await resultado(id, false), { id, estado: 'fallido', intentos: 3, cambio: true }, 'tercera');
  esperar((await aviso11(id)).error === 'Twilio no aceptó el mensaje', 'error');
});
await ok('v11: un error definitivo (por ejemplo, un número sin WhatsApp) lo marca fallido de una vez', async () => {
  const x = await enviado11('Definitivo', 'TOMA-0005'); await ya(x.aviso.id); await tomar();
  igual(await resultado(x.aviso.id, false, null, '63003: el número no tiene WhatsApp', true), { id: x.aviso.id, estado: 'fallido', intentos: 1, cambio: true }, 'definitivo');
});
await falla('v11: el resultado de un aviso que no existe avisa', () => resultado(999999999, true), 'No existe el aviso 999999999');
await ok('v11: un «enviando» de hace más de 15 minutos se vuelve a tomar (el servicio se cayó); a los 3 intentos, fallido', async () => {
  const x = await enviado11('Se Cayó', 'TOMA-0006'); await ya(x.aviso.id);
  esperar((await tomar()).length === 1, 'primera');
  esperar((await tomar()).length === 0, 'lo retomó antes de 15 minutos');
  for (const n of [2, 3]) {
    await q(`update avisos set tomado_en = now() - interval '16 minutes' where id = $1`, [x.aviso.id]);
    const t = await tomar(); esperar(t.length === 1 && (await aviso11(x.aviso.id)).intentos === n, 'vuelta ' + n);
  }
  await q(`update avisos set tomado_en = now() - interval '16 minutes' where id = $1`, [x.aviso.id]);
  esperar((await tomar()).length === 0 && (await aviso11(x.aviso.id)).estado === 'fallido' && /3 veces/.test((await aviso11(x.aviso.id)).error), 'no lo dio por fallido');
});
await ok('v11: al tomarlo, si el pedido ya no está en ese paso o ahora es de prueba, se cancela en lugar de mandarlo', async () => {
  const listo = await pedido11('Ya No Entregado'), prueba = await pedido11('Ahora Prueba');
  await q('update pedidos set de_prueba = true where id = $1', [prueba.id]);
  const mete = async (id, tipo, clave) => (await q(`insert into avisos (pedido, tipo, clave, telefono, variables, enviar_desde) values ($1, $2, $3, '+5215500000001', '{"1": "X", "2": "Y"}', now() - interval '1 minute') returning id`, [id, tipo, clave]))[0].id;
  const a = await mete(listo.id, 'pedido_entregado', '1'), b = await mete(listo.id, 'pedido_enviado', 'OTRA-GUIA'), c = await mete(prueba.id, 'pedido_enviado', 'X');
  esperar((await tomar()).length === 0, 'mandó alguno');
  const [ra, rb, rc] = [await aviso11(a), await aviso11(b), await aviso11(c)];
  esperar(ra.estado === 'cancelado' && /ya no está entregado/.test(ra.error) && rb.estado === 'cancelado' && /ya no está enviado/.test(rb.error)
    && rc.estado === 'cancelado' && /de prueba/.test(rc.error), JSON.stringify([ra, rb, rc]));
});
await ok('v11: el reporte de diseño (aún sin plantilla) nunca se toma', async () => {
  const x = await pedido11('Reporte');
  const id = (await q(`insert into avisos (pedido, tipo, clave, telefono, enviar_desde) values ($1, 'reporte_diseno', 'v1', '+5215500000002', now() - interval '1 minute') returning id`, [x.id]))[0].id;
  esperar((await tomar()).length === 0 && (await aviso11(id)).estado === 'pendiente', 'lo tomó');
  await q('delete from avisos where id = $1', [id]);
});
await ok('v11: toma como máximo p_limite (y al menos 1), primero los más antiguos', async () => {
  const xs = []; for (let i = 1; i <= 3; i++) xs.push(await enviado11('Limite ' + i, 'LIMITE-000' + i));
  for (const [i, x] of xs.entries()) await q(`update avisos set enviar_desde = now() - make_interval(mins => $2) where id = $1`, [x.aviso.id, 10 - i]);
  const t1 = await tomar(2), t2 = await tomar(0), t3 = await tomar(5);
  esperar(t1.map((x) => x.folio).join() === [xs[0].folio, xs[1].folio].join() && t2.length === 1 && t2[0].folio === xs[2].folio && t3.length === 0, JSON.stringify([t1, t2, t3]));
});
await ok('v11: los pendientes de más de 3 días caducan (también apagado): al encender no le llegan avisos viejos', async () => {
  await interruptor('no');
  const x = await enviado11('Viejo', 'VIEJO-0001'), y = await enviado11('Atorado', 'VIEJO-0002');
  await q(`update avisos set creado = now() - interval '73 hours', enviar_desde = now() - interval '73 hours' where id = $1`, [x.aviso.id]);
  await q(`update avisos set estado = 'enviando', tomado_en = now() - interval '72 hours', creado = now() - interval '73 hours' where id = $1`, [y.aviso.id]);
  esperar((await tomar()).length === 0, 'apagado');
  const [a, b] = [await aviso11(x.aviso.id), await aviso11(y.aviso.id)];
  esperar(a.estado === 'caducado' && /3 días/.test(a.error) && b.estado === 'fallido' && /no se supo si llegó/i.test(b.error), JSON.stringify([a, b]));
  await interruptor('si');
  esperar(!(await tomar()).some((t) => [x.aviso.id, y.aviso.id].includes(t.id)), 'mandó uno viejo');
  // Si el pedido vuelve a ese paso con la misma guía, el caducado vuelve a la cola como nuevo.
  await q(`update pedidos set estado = 'en_produccion' where id = $1`, [x.id]); await enviar(x.folio, 'DHL', 'VIEJO-0001');
  const c = await aviso11(x.aviso.id); esperar(c.estado === 'pendiente' && c.error === null && +c.creado > Date.now() - 60000, JSON.stringify(c));
});
await ok('v11: un «enviando» de hace casi 3 días que se acaba de tomar no se da por fallido (aún puede salir bien)', async () => {
  const x = await enviado11('Recien Tomado', 'VIEJO-0003');
  await q(`update avisos set estado = 'enviando', intentos = 1, tomado_en = now(), creado = now() - interval '73 hours' where id = $1`, [x.aviso.id]);
  await tomar();
  esperar((await aviso11(x.aviso.id)).estado === 'enviando', 'lo dio por fallido recién tomado');
  igual(await resultado(x.aviso.id, true, 'SM' + 'b7'.repeat(16)), { id: x.aviso.id, estado: 'enviado', intentos: 1, cambio: true }, 'Twilio sí lo aceptó');
});
await ok('v11: apagar el interruptor detiene los avisos que esperan', async () => {
  const x = await enviado11('Apagado', 'APAGADO-0001'); await ya(x.aviso.id);
  await interruptor('no'); esperar((await tomar()).length === 0 && (await aviso11(x.aviso.id)).estado === 'pendiente', 'mandó con el interruptor apagado');
  await interruptor('si'); esperar((await tomar()).some((t) => t.id === x.aviso.id), 'al encender no lo mandó');
});
await ok('v11: borrar un pedido borra sus avisos', async () => {
  const x = await enviado11('Se Borra', 'BORRA-0001');
  await q('delete from pedidos where id = $1', [x.id]); esperar((await avisos11(x.id)).length === 0 && !(await aviso11(x.aviso.id)), 'quedaron avisos');
});

// --- Permisos ---
for (const rol of ['anon', 'authenticated'])
  for (const [que, sql] of [['leer la cola de avisos', 'select * from avisos'], ['agregar avisos', `insert into avisos (pedido, tipo, clave) values ('${ids.a}', 'pedido_enviado', 'X')`],
    ['cambiar avisos', `update avisos set estado = 'enviado'`], ['usar el contador de avisos', `select nextval('public.avisos_id_seq')`],
    ['ver la lista de logística', 'select logistica_pedidos()'], ['ver los pedidos de prueba de logística', 'select logistica_pedidos(true)'],
    ['revisar un pedido', `select logistica_revisar('OS-X', 'yo')`], ['marcar enviado', `select logistica_enviado('OS-X', 'DHL', 'JD0146000062', null, 'yo')`],
    ['marcar entregado', `select logistica_entregado('OS-X', 'yo')`], ['tomar avisos', 'select * from tomar_avisos(1)'], ['anotar el resultado de un aviso', 'select aviso_resultado(1, true)'],
    ['marcar un aviso por su SID', `select aviso_por_sid('SM1', 'failed')`], ['ver a dónde lleva una liga de rastreo', `select rastreo_destino('0123456789abcdef0123456789abcdef')`],
    ['ver los pedidos de un número con su guía', `select pedidos_por_whatsapp_v3('+5215510101010')`], ['ver la ficha de un pedido', `select logistica_ficha('${ids.a}')`],
    ['usar los ayudantes de avisos', 'select aviso_horario(now())'], ['revisar el horario de los avisos', 'select aviso_de_dia(now())'],
    ['revisar una liga de rastreo', `select rastreo_liga_permitida('https://www.dhl.com/')`], ['corregir una guía', `select logistica_enviado('OS-X', 'DHL', 'JD0146000062', null, 'yo', true)`],
    ['ver el resumen del panel', 'select wa_tablero(7)']])
    await falla(`v11: ${rol === 'anon' ? 'la página (anon)' : 'un usuario con sesión (authenticated)'} no puede ${que}`, () => como(rol, () => q(sql)), 'permission denied');
await ok('v11: nadie de fuera puede llamar ayudantes ni disparadores; el servidor (service_role) llama lo suyo y lee la cola', async () => {
  const puede = async (rol, f) => (await q(`select has_function_privilege($1, $2, 'execute') v`, [rol, f]))[0].v;
  const ayudantes = ['aviso_limpio(text, integer)', 'aviso_primer_nombre(text)', 'aviso_telefono(text)', 'aviso_horario(timestamptz)', 'aviso_de_dia(timestamptz)',
    'rastreo_liga_permitida(text)', 'aviso_folios(uuid)', 'pedido_envio_al_dia()',
    'pedido_avisos_al_dia()', 'logistica_principal(text)', 'logistica_quien(text)', 'logistica_exigir_activo(uuid)', 'logistica_exigir_pares(uuid)', 'logistica_ficha(uuid)'];
  const servicio = ['logistica_pedidos(boolean)', 'logistica_revisar(text, text, text)', 'logistica_enviado(text, text, text, text, text, boolean)', 'logistica_entregado(text, text)',
    'tomar_avisos(integer)', 'aviso_resultado(bigint, boolean, text, text, boolean)', 'aviso_por_sid(text, text, text)', 'rastreo_destino(text)', 'pedidos_por_whatsapp_v3(text)',
    'wa_tablero(integer)'];
  for (const rol of ['anon', 'authenticated', 'public']) for (const f of [...ayudantes, ...servicio]) esperar(!(await puede(rol, 'public.' + f)), `${rol} puede ${f}`);
  for (const f of servicio) esperar(await puede('service_role', 'public.' + f), 'el servidor no puede ' + f);
  // La versión de 5 datos de logistica_enviado (antes de «Corregir guía») ya no existe: no quedan dos.
  esperar((await q(`select count(*)::int n from pg_proc where proname = 'logistica_enviado'`))[0].n === 1, 'quedaron dos logistica_enviado');
  await srv11('select count(*) from avisos'); await srv11('select logistica_pedidos(true)'); await srv11(`select rastreo_destino('x')`);
});

// --- Volver a ejecutar ---
await ok('v11: ejecutar otra vez todo en orden (schema.sql … v10) y al final la v11 conserva guías, avisos y ajustes, y sigue funcionando', async () => {
  await interruptor('si'); await plantilla('pedido_enviado', SID_ENV);
  const foto = async () => ({ avisos: await q('select id, estado, clave, variables from avisos order by id'),
    pedidos: await q(`select folio, estado, guia, paqueteria, rastreo_token, enviado_en, entregado_en, envio_revisado_por from pedidos where guia is not null or envio_revisado_en is not null order by folio`) });
  const antes = await foto();
  for (const f of ['schema.sql', 'schema_v3_integracion.sql', 'schema_v4_whatsapp.sql', 'schema_v5_diseno_automatico.sql', 'schema_v6_pagos.sql',
    'schema_v7_cortesia.sql', 'schema_v8_textos.sql', 'schema_v9_tablero.sql', 'schema_v10_2x1_apertura.sql', 'schema_v11_logistica_avisos.sql'])
    await db.exec(fs.readFileSync(RAIZ + f, 'utf8'));
  igual(await foto(), antes, 'cambió algo');
  igual((await q(`select valor from ajustes where clave in ('avisos_whatsapp', 'plantilla_pedido_enviado', 'plantilla_pedido_entregado') order by orden`)).map((x) => x.valor), ['si', SID_ENV, SID_ENT], 'ajustes');
  esperar((await q(`select count(*)::int n from pg_trigger where tgrelid = 'public.pedidos'::regclass and tgname in ('pedidos_avisos_envio', 'pedidos_envio_al_dia', 'pedidos_hermano_al_dia')`))[0].n === 3, 'disparadores');
  const x = await enviado11('Después De Todo', 'TODO-0001', { p2: 'deportiva' });
  esperar(x.aviso.estado === 'pendiente' && / y OS-.*-2 \(2 pares\)$/.test(x.aviso.variables['2']) && (await fila(idHermano(x.id))).estado === 'enviado', JSON.stringify(x.aviso));
  await interruptor('no'); await plantilla('pedido_enviado', ''); await plantilla('pedido_entregado', '');
});
await ok('v11: después de ejecutar otra vez el archivo, aviso_de_dia vuelve a ser la de verdad (no la de las pruebas)', async () => {
  esperar((await q(`select aviso_de_dia('2026-12-21 23:00-06'::timestamptz) d`))[0].d === false, 'quedó la de las pruebas');
});

// --- Resumen del panel: los chats que abre un aviso no cuentan como personas que escribieron ---
await ok('v11: el Resumen es el mismo de la v10 (mismos datos, mismos números) salvo «personas nuevas», que ya no cuenta un chat sin mensajes del cliente', async () => {
  // La de la v10, con otro nombre, para comparar con los datos de la v9 sembrados otra vez.
  const ini = V10.indexOf('create or replace function public.wa_tablero(p_dias integer)');
  await db.exec(V10.slice(ini, V10.indexOf('\n$$;', ini) + 4).replace('public.wa_tablero(', 'public.wa_tablero_v10('));
  try {
    await q(`delete from pedidos where folio like 'OS-V9-%'`);
    await sembrarV9();
    for (const n of [1, 2, 7, 30, 90, 366]) {
      const nuevo = await tablero(n), viejo = (await q('select wa_tablero_v10($1) t', [n]))[0].t;
      // En los 90 y 366 días, la v10 contaba el chat F (solo tiene pases, ningún mensaje del cliente).
      const f = n >= 90 ? 1 : 0;
      esperar(nuevo.whatsapp.personas_nuevas === viejo.whatsapp.personas_nuevas - f, `${n} días: ${nuevo.whatsapp.personas_nuevas} y ${viejo.whatsapp.personas_nuevas}`);
      igual({ ...nuevo, whatsapp: { ...nuevo.whatsapp, personas_nuevas: 0 } }, { ...viejo, whatsapp: { ...viejo.whatsapp, personas_nuevas: 0 } }, `${n} días`);
    }
  } finally { await q('drop function if exists public.wa_tablero_v10(integer)'); }
});
await ok('v11: un chat que abrió un aviso automático no cuenta como persona nueva ni hace que su pedido cuente «desde WhatsApp», hasta que el cliente escribe', async () => {
  // Periodo de 2 días (desde ayer): las horas de abajo (minutos atrás) siempre caen dentro.
  const T0 = await tablero(2), tel = '+5215577001100';
  await q(`insert into wa_conversaciones (telefono, nombre, creado) values ($1, 'Aviso', now() - interval '20 minutes')`, [tel]);
  await q(`insert into wa_mensajes (telefono, autor, texto, envio, creado) values ($1, 'sistema', 'Hola, tu pedido va en camino', 'queued', now() - interval '20 minutes')`, [tel]);
  await q(`insert into pedidos (id, folio, creado, producto, precio_mxn, total_mxn, whatsapp, datos, archivos)
           values ('99999999-0000-0000-0000-000000000990', 'OS-V11-T1', now() - interval '10 minutes', 'clasica', 1798, 1798, '5577001100', '{}', '{}')`);
  const T1 = await tablero(2);
  esperar(T1.whatsapp.personas_nuevas === T0.whatsapp.personas_nuevas && T1.whatsapp.personas === T0.whatsapp.personas, JSON.stringify([T0.whatsapp, T1.whatsapp]));
  esperar(T1.pedidos.nuevos === T0.pedidos.nuevos + 1 && T1.pedidos.desde_whatsapp === T0.pedidos.desde_whatsapp, JSON.stringify([T0.pedidos.nuevos, T1.pedidos.nuevos, T0.pedidos.desde_whatsapp, T1.pedidos.desde_whatsapp]));
  // Cuando contesta, ya es una persona nueva; y si escribió antes de su pedido, el pedido cuenta «desde WhatsApp».
  await q(`insert into wa_mensajes (telefono, autor, texto, creado) values ($1, 'cliente', 'gracias', now() - interval '15 minutes')`, [tel]);
  const T2 = await tablero(2);
  esperar(T2.whatsapp.personas_nuevas === T0.whatsapp.personas_nuevas + 1 && T2.pedidos.desde_whatsapp === T0.pedidos.desde_whatsapp + 1, JSON.stringify([T2.whatsapp, T2.pedidos.desde_whatsapp]));
  // Quien escribió por primera vez antes del periodo no es nuevo, aunque escriba hoy.
  await q(`insert into wa_conversaciones (telefono, nombre, creado) values ('+5215577001101', 'Vieja', now() - interval '40 days')`);
  await q(`insert into wa_mensajes (telefono, autor, texto, creado) values ('+5215577001101', 'cliente', 'hola', now() - interval '40 days'), ('+5215577001101', 'cliente', 'otra vez', now() - interval '1 minute')`);
  const T3 = await tablero(2);
  esperar(T3.whatsapp.personas === T2.whatsapp.personas + 1 && T3.whatsapp.personas_nuevas === T2.whatsapp.personas_nuevas, JSON.stringify(T3.whatsapp));
});

// ==========================================================
// v12: pedidos de Amazon (un código de un solo uso por cada pedido de Amazon)
// ==========================================================
const V12 = fs.readFileSync(RAIZ + 'schema_v12_amazon.sql', 'utf8');
const crearAmz = (num, prod = 'clasica', quien = 'Lupita Ventas') => uno11('select amazon_crear_codigo($1, $2, $3) r', [num, prod, quien]);
const codigosAmz = (dias) => dias === undefined ? uno11('select amazon_codigos() r') : uno11('select amazon_codigos($1) r', [dias]);
const v2 = async (c, rol = 'anon') => (await como(rol, () => q('select validar_cupon_v2($1) r', [c])))[0].r;
// El código de error de Postgres y el mensaje («P0001 …»), o '' si no falló.
const errorConCodigo = async (fn) => { try { await fn(); } catch (e) { return e.code + ' ' + e.message; } return ''; };
let n12 = 0;
const amz = () => { n12++; return `702-${1000000 + n12}-${2000000 + n12}`; };   // un número de pedido de Amazon distinto cada vez
const NO_SIRVE = { valido: false, producto: null, amazon: false };
const CLAVES_AMZ = ['amazon_pedido', 'codigo', 'folio', 'liga', 'nuevo', 'producto', 'usado'];
const CLAVES_LISTA = ['activo', 'amazon_pedido', 'codigo', 'creado', 'estado_pedido', 'folio', 'liga', 'producto', 'quien', 'usado', 'usado_en'];
const ligaAmz = (codigo) => 'https://ortostep.com.mx/?codigo=' + codigo;
const otroProducto = (nombre) => `P0001 CODIGO_OTRO_PRODUCTO: el código de tu pedido es para ${nombre}. Elige ${nombre} y envía tu pedido otra vez.`;
// Un pedido de Amazon como lo hace el comprador: código del equipo y escaneo en la página. e1: el estado al que se pasa.
const pedidoAmz = async (nombre, { producto = 'clasica', e1 = 'stl_listo', tel = tel11() } = {}) => {
  const num = amz(), c = await crearAmz(num, producto), id = nuevoId();
  const r = await pide(id, producto, datos10(nombre, { whatsapp: tel, entrega: ENTREGA }), c.codigo);
  if (e1 !== 'nuevo') await q('update pedidos set estado = $2 where id = $1', [id, e1]);
  return { id, folio: r.folio, tel, num, codigo: c.codigo, r };
};
// El texto de una función tal como está en el archivo SQL, y sin el bloque [v12] … [/v12].
const funcionDe = (texto, nombre) => {
  const t = texto.replace(/\r\n/g, '\n'), i = t.indexOf(`create or replace function public.${nombre}(`), f = t.indexOf('\nend; $$;', i);
  esperar(i >= 0 && f > i, 'no encontré ' + nombre); return t.slice(i, f + 9);
};
const sinV12 = (t) => t.replace(/\n[ \t]*-- \[v12\][\s\S]*?-- \[\/v12\][^\n]*/g, '');

await ok('schema_v12_amazon.sql se ejecuta dos veces', async () => {
  await db.exec(V12);
  const r = (await db.exec(V12)).at(-1).rows[0];
  igual([r.codigos_amazon, r.codigos_amazon_sin_usar, r.pedidos_amazon].map(Number), [0, 0, 0], JSON.stringify(r));
});
await ok('v12: los pedidos y códigos de antes quedan igual: canal «pagina», sin plantilla ni pedido de Amazon; los códigos nuevos guardan cuándo se crearon', async () => {
  esperar((await q(`select count(*)::int n from pedidos where canal <> 'pagina' or amazon_pedido is not null`))[0].n === 0, 'cambió un pedido');
  esperar((await q(`select count(*)::int n from pedidos`))[0].n > 50, 'pocos pedidos');
  esperar((await q(`select count(*)::int n from cupones where producto is not null or amazon_pedido is not null or creado is not null or creado_por is not null`))[0].n === 0, 'cambió un código');
  const d = (await q(`select column_default d from information_schema.columns where table_name = 'pedidos' and column_name = 'canal'`))[0].d;
  esperar(/'pagina'/.test(d), d);
  esperar((await cortesia('ZAPATOVERDE512', 10)) === 'ZAPATOVERDE512: sirve para 10 pedidos, sin fecha de vencimiento', 'crear_cortesia');
  const c = await cupon('ZAPATOVERDE512'); esperar(c.creado && +c.creado > Date.now() - 60000 && c.producto === null && c.amazon_pedido === null, JSON.stringify(c));
  igual(await v2('zapato verde 512'), { valido: true, producto: null, amazon: false }, 'una cortesía');
});
await ok('v12: el número de pedido de Amazon se acomoda como 702-1234567-1234567 (espacios, sin guiones, otros guiones); si no tiene 17 números, ninguno', async () => {
  const N = '702-1234567-1234567';
  for (const [t, e] of [[N, N], [' 702 1234567 1234567 ', N], ['70212345671234567', N], ['#702\u20131234567\u20141234567', N], ['Pedido n.º 702-1234567-1234567', N],
    ['702-123456-1234567', null], ['702-1234567-12345678', null], ['702-1234567-1234567 702', null], ['ABC-DEFGHIJ-KLMNOPQ', null], ['', null], [null, null]])
    esperar((await q('select amazon_numero($1) n', [t]))[0].n === e, `${JSON.stringify(t)} → ${(await q('select amazon_numero($1) n', [t]))[0].n}`);
  for (const [t, e] of [['clasica', 'clasica'], [' Clásica ', 'clasica'], ['PLANTILLA CLÁSICA', 'clasica'], ['Plantilla Deportiva', 'deportiva'], ['deportiva', 'deportiva'],
    ['sandalia', null], ['bostoniana', null], ['clasica deportiva', null], ['', null], [null, null]])
    esperar((await q('select amazon_producto($1) p', [t]))[0].p === e, `${JSON.stringify(t)} → ${(await q('select amazon_producto($1) p', [t]))[0].p}`);
});

// --- Crear el código ---
let AZ;  // el pedido de Amazon de las pruebas: {num, r (lo que devolvió amazon_crear_codigo)}
await ok('v12: amazon_crear_codigo crea UN código de un solo uso, sin vencimiento, para esa plantilla, con su liga', async () => {
  const num = amz(), r = await crearAmz(' ' + num.replace(/-/g, ' ') + ' ', 'Clásica', '  Lupita   Ventas ');
  igual(Object.keys(r).sort(), CLAVES_AMZ, 'claves');
  esperar(/^AMZ[A-HJKMNP-Z2-9]{10}$/.test(r.codigo) && r.producto === 'clasica' && r.amazon_pedido === num && r.nuevo === true && r.usado === false
    && r.folio === null && r.liga === ligaAmz(r.codigo), JSON.stringify(r));
  const c = await cupon(r.codigo);
  esperar(c.usos_max === 1 && c.usos === 0 && !c.usado && c.activo && c.vence === null && c.pedido === null && c.producto === 'clasica' && c.amazon_pedido === num
    && c.nota === `amazon ${num} · Lupita Ventas` && c.creado_por === 'Lupita Ventas' && +c.creado > Date.now() - 60000, JSON.stringify(c));
  AZ = { num, r };
});
await ok('v12: el mismo pedido de Amazon otra vez (escrito de otra forma, por otra persona) devuelve EL MISMO código y no crea otro', async () => {
  for (const [n, quien] of [[AZ.num, 'Lupita Ventas'], [AZ.num.replace(/-/g, ''), 'Beto'], ['  ' + AZ.num + '  ', 'Otra Persona']])
    igual(await crearAmz(n, 'plantilla clásica', quien), { ...AZ.r, nuevo: false }, n);
  const c = await q('select nota, creado_por from cupones where amazon_pedido = $1', [AZ.num]);
  esperar(c.length === 1 && c[0].nota === `amazon ${AZ.num} · Lupita Ventas` && c[0].creado_por === 'Lupita Ventas', JSON.stringify(c));
});
await ok('v12: el mismo pedido de Amazon con la OTRA plantilla es un error claro (P0001) y no cambia el código', async () => {
  const m = await errorConCodigo(() => crearAmz(AZ.num, 'deportiva', 'Beto'));
  esperar(m.startsWith(`P0001 El pedido de Amazon ${AZ.num} ya tiene su código para Plantilla Clásica. Revisa en Amazon qué plantilla compró`), m);
  const c = await q('select codigo, producto from cupones where amazon_pedido = $1', [AZ.num]);
  esperar(c.length === 1 && c[0].codigo === AZ.r.codigo && c[0].producto === 'clasica', JSON.stringify(c));
});
const cuantosAmz = async () => (await q('select count(*)::int n from cupones where amazon_pedido is not null'))[0].n;
const amzAntes = await cuantosAmz();
for (const [que, args, por] of [
  ['sin número', [null], 'P0001 Escribe el número de pedido de Amazon \\(por ejemplo 702-1234567-1234567\\)'], ['con el número en blanco', [' \t '], 'Escribe el número de pedido de Amazon'],
  ['con 16 números', ['702-123456-1234567'], 'P0001 El número de pedido de Amazon tiene 17 números, como 702-1234567-1234567\\. Revisa «702-123456-1234567»'],
  ['con 18 números', ['702-1234567-12345678'], 'tiene 17 números'], ['con letras en lugar de números', ['ABC-DEFGHIJ-KLMNOPQ'], 'tiene 17 números'],
  ['de la Sandalia', ['702-3000001-3000001', 'sandalia'], 'P0001 La plantilla debe ser clasica \\(Plantilla Clásica\\) o deportiva \\(Plantilla Deportiva\\)'],
  ['de la Bostoniana', ['702-3000001-3000001', 'bostoniana'], 'La plantilla debe ser clasica'], ['sin plantilla', ['702-3000001-3000001', null], 'La plantilla debe ser clasica'],
  ['sin decir quién', ['702-3000001-3000001', 'clasica', ' '], 'P0001 Escribe tu nombre'], ['con un nombre de 61 letras', ['702-3000001-3000001', 'clasica', 'x'.repeat(61)], 'hasta 60 letras']])
  await ok(`v12: amazon_crear_codigo no crea código ${que}`, async () => {
    const [num, prod = 'clasica', quien = 'Lupita'] = args, m = await errorConCodigo(() => crearAmz(num, prod, quien));
    esperar(m.startsWith('P0001 ') && new RegExp(por).test(m), m);
  });
await ok('v12: los intentos rechazados no crearon códigos', async () => { esperar(await cuantosAmz() === amzAntes, 'creó alguno'); });
for (const n of ['000-0000000-0000000', '111 1111111 1111111', '99999999999999999'])
  await ok(`v12: amazon_crear_codigo no acepta un número de puros números iguales (${n})`, async () => {
    const m = await errorConCodigo(() => crearAmz(n));
    esperar(/^P0001 El número de pedido de Amazon \d{3}-\d{7}-\d{7} no es de un pedido real\. Cópialo del pedido en Seller Central\.$/.test(m), m);
    esperar(await cuantosAmz() === amzAntes, 'creó uno');
  });
const tope = (v) => q(`update ajustes set valor = $1 where clave = 'amazon_codigos_por_dia'`, [v]);
const en24h = async () => (await q(`select count(*)::int n from cupones where amazon_pedido is not null and creado > now() - interval '24 hours'`))[0].n;
await ok('v12: tope de códigos nuevos en 24 horas (ajuste amazon_codigos_por_dia, 20 de entrada): al llegar no crea más; pedir otra vez uno que ya existe sí sirve; los de hace más de 24 horas no cuentan; con 0 no crea ninguno', async () => {
  igual((await q(`select valor, publico, orden from ajustes where clave = 'amazon_codigos_por_dia'`))[0], { valor: '20', publico: false, orden: 80 }, 'el ajuste');
  const hoy = await en24h();
  try {
    await tope(String(hoy + 1));
    const X = await crearAmz(amz());
    esperar(X.nuevo, 'no creó el que cabía');
    const m = await errorConCodigo(() => crearAmz(amz()));
    esperar(m === `P0001 Ya se crearon ${hoy + 1} códigos de Amazon en las últimas 24 horas y el tope es ${hoy + 1}. Revisa en Seller Central que cada uno sea de un pedido real. Si de verdad hay más pedidos, pídele al dueño que suba el tope en el panel del WhatsApp (pestaña Datos: «Tope de códigos de Amazon por día»).`, m);
    igual(await crearAmz(X.amazon_pedido, 'clasica', 'Otra Vez'), { ...X, nuevo: false }, 'el que ya existe');
    esperar(await en24h() === hoy + 1, 'creó otro');
    await q(`update cupones set creado = now() - interval '25 hours' where codigo = $1`, [X.codigo]);
    const Y = await crearAmz(amz()); esperar(Y.nuevo, 'contó uno de hace más de 24 horas');
    await q(`update cupones set creado = now() where codigo = $1`, [X.codigo]);
    await tope('0');
    const m0 = await errorConCodigo(() => crearAmz(amz()));
    esperar(m0 === 'P0001 Crear códigos de Amazon está apagado: el tope por día está en 0. Si hay pedidos nuevos en Seller Central, pídele al dueño que lo suba en el panel del WhatsApp (pestaña Datos: «Tope de códigos de Amazon por día»).', m0);
    igual(await crearAmz(Y.amazon_pedido), { ...Y, nuevo: false }, 'con 0, el que ya existe');
    await falla('v12: el tope de códigos de Amazon por día solo acepta números', () => tope('veinte'), 'ajustes_amazon_tope_valido');
    await falla('v12: el tope de códigos de Amazon por día no acepta vacío', () => tope(''), 'ajustes_amazon_tope_valido');
  } finally { await tope('1000'); }   // las pruebas que siguen crean muchos códigos
  await db.exec(V12);
  esperar((await q(`select valor from ajustes where clave = 'amazon_codigos_por_dia'`))[0].valor === '1000', 'la v12 pisó el tope');
});

// --- La página: validar_cupon_v2 ---
await ok('v12: validar_cupon_v2 (la página) dice si sirve, para qué plantilla y si es de Amazon; nunca el número de Amazon', async () => {
  for (const c of [AZ.r.codigo, AZ.r.codigo.toLowerCase(), ` *${AZ.r.codigo}* `]) {
    const r = await v2(c); igual(r, { valido: true, producto: 'clasica', amazon: true }, c);
    esperar(!JSON.stringify(r).includes(AZ.num.slice(4, 11)) && !JSON.stringify(r).includes(AZ.num.slice(-7)), 'dio el número de Amazon');
  }
  for (const c of [null, '', '   ', 'NOEXISTE', 'AMZ0000000000', AZ.num, AZ.num.replace(/-/g, '')]) igual(await v2(c), NO_SIRVE, 'aceptó ' + c);
  esperar(await sirve(AZ.r.codigo), 'validar_cupon (la de la v7, páginas viejas) ya no lo acepta');
  for (const rol of ['authenticated', 'service_role']) igual(await v2(AZ.r.codigo, rol), { valido: true, producto: 'clasica', amazon: true }, rol);
});

// --- Registrar el pedido con el código ---
await ok('v12: con la OTRA plantilla (u otro producto) el código no sirve: error P0001 claro, no se registra nada y el código sigue sin usar', async () => {
  for (const [producto, extra] of [['deportiva', {}], ['sandalia', {}], ['bostoniana', {}], ['deportiva', par2('clasica')]]) {
    const id = nuevoId(), m = await errorConCodigo(() => pide(id, producto, datos10('AMAZON EQUIVOCADO', extra), AZ.r.codigo));
    esperar(m === otroProducto('Plantilla Clásica'), producto + ': ' + m);
    esperar(!(await fila(id)) && !(await fila(idHermano(id))), 'registró el pedido');
  }
  const c = await cupon(AZ.r.codigo); esperar(c.usos === 0 && !c.usado && c.pedido === null, JSON.stringify(c));
  igual(await v2(AZ.r.codigo), { valido: true, producto: 'clasica', amazon: true }, 'ya no sirve');
});
await ok('v12: con su plantilla el pedido queda en $0, de 1 par (aunque pida el 2x1), con canal «amazon» y su número; el código queda usado', async () => {
  const id = nuevoId(), r = await pide(id, 'clasica', datos10('AMAZON BIEN', { entrega: ENTREGA, ...par2('deportiva') }), ' ' + AZ.r.codigo.toLowerCase() + ' ');
  igual(r, { folio: r.folio, gratis: true, total: 0, pares: 1, promo: null, folio2: null }, 'respuesta');
  const p = await fila(id);
  esperar(p.canal === 'amazon' && p.amazon_pedido === AZ.num && p.cupon === AZ.r.codigo && p.gratis && p.total_mxn === 0 && p.precio_mxn === 1598 && p.producto === 'clasica'
    && p.producto2 === null && p.promo === null && !p.pagado && p.estado === 'nuevo' && p.datos.segundo_par_descartado && !p.datos.segundo_par, JSON.stringify(p));
  esperar(!(await hermanos(id)).length && !(await fila(idHermano(id))), 'creó el 2.º par');
  const c = await cupon(AZ.r.codigo); esperar(c.usado && c.usos === 1 && c.pedido === id && c.usado_en, JSON.stringify(c));
  igual(await v2(AZ.r.codigo), NO_SIRVE, 'sigue sirviendo'); esperar(!(await sirve(AZ.r.codigo)), 'validar_cupon lo sigue aceptando');
  AZ.id = id; AZ.folio = r.folio;
});
await ok('v12: amazon_crear_codigo de un pedido de Amazon cuyo código ya se usó: el mismo código, usado, con el folio y sin liga', async () => {
  igual(await crearAmz(AZ.num, 'clasica', 'Beto'), { codigo: AZ.r.codigo, producto: 'clasica', amazon_pedido: AZ.num, nuevo: false, usado: true, folio: AZ.folio, liga: null }, 'respuesta');
  esperar(/ya tiene su código para Plantilla Clásica/.test(await errorDe(() => crearAmz(AZ.num, 'deportiva'))), 'con la otra plantilla');
});
await ok('v12: un código de Amazon ya usado no vuelve a servir: otro pedido queda con su precio normal y canal «pagina»', async () => {
  const id = nuevoId(), r = await pide(id, 'clasica', datos10('REUSO AMAZON'), AZ.r.codigo);
  esperar(!r.gratis && r.total === 1598, JSON.stringify(r));
  const p = await fila(id); esperar(p.canal === 'pagina' && p.amazon_pedido === null && p.cupon === null, JSON.stringify(p));
  esperar((await cupon(AZ.r.codigo)).pedido === AZ.id, 'cambió el pedido del código');
});
await ok('v12: reintentar el mismo pedido no gasta nada ni cambia nada', async () => {
  igual(await pide(AZ.id, 'clasica', datos10('AMAZON BIEN'), AZ.r.codigo), { folio: AZ.folio, gratis: true, total: 0, pares: 1, promo: null, folio2: null }, 'reintento');
  const p = await fila(AZ.id); esperar(p.canal === 'amazon' && p.amazon_pedido === AZ.num && (await cupon(AZ.r.codigo)).usos === 1, JSON.stringify(p));
});
await ok('v12: el código agregado al reintentar (el 1.er envío llegó sin código) solo se aplica con su plantilla', async () => {
  const id = nuevoId(), d = datos10('REINTENTO AMAZON'), r0 = await pide(id, 'deportiva', d);
  esperar(!r0.gratis && r0.total === 1798, JSON.stringify(r0));
  const C = await crearAmz(amz(), 'clasica'), D = await crearAmz(amz(), 'deportiva');
  esperar((await errorConCodigo(() => pide(id, 'deportiva', d, C.codigo))) === otroProducto('Plantilla Clásica'), 'con la otra plantilla');
  let p = await fila(id); esperar(!p.gratis && p.total_mxn === 1798 && p.canal === 'pagina' && p.cupon === null && (await cupon(C.codigo)).usos === 0, JSON.stringify(p));
  igual(await pide(id, 'deportiva', d, D.codigo), { folio: r0.folio, gratis: true, total: 0, pares: 1, promo: null, folio2: null }, 'con su plantilla');
  p = await fila(id); esperar(p.gratis && p.canal === 'amazon' && p.amazon_pedido === D.amazon_pedido && p.cupon === D.codigo, JSON.stringify(p));
});
await ok('v12: un 2x1 registrado sin código al que se le agrega uno de Amazon queda de 1 par, en $0, canal «amazon», y su -2 se cancela', async () => {
  const id = nuevoId(), d = datos10('DOS PARES AMAZON', par2('deportiva')), r0 = await pide(id, 'clasica', d);
  esperar(r0.pares === 2, JSON.stringify(r0));
  const C = await crearAmz(amz(), 'clasica');
  igual(await pide(id, 'clasica', d, C.codigo), { folio: r0.folio, gratis: true, total: 0, pares: 1, promo: null, folio2: null }, 'respuesta');
  const p = await fila(id), h = await fila(idHermano(id));
  esperar(p.canal === 'amazon' && p.producto2 === null && h.estado === 'cancelado' && h.canal === 'pagina', JSON.stringify([p.canal, p.producto2, h.estado]));
});
await ok('v12: los códigos de cortesía siguen sirviendo para cualquier producto y su pedido queda «pagina»; uno con plantilla puesta a mano solo sirve para ella', async () => {
  const id = nuevoId(), r = await pide(id, 'bostoniana', datos10('CORTESIA NORMAL'), 'ZAPATOVERDE512');
  const p = await fila(id); esperar(r.gratis && p.canal === 'pagina' && p.amazon_pedido === null && p.cupon === 'ZAPATOVERDE512', JSON.stringify(p));
  await q(`update cupones set producto = 'deportiva' where codigo = 'ZAPATOVERDE512'`);
  igual(await v2('ZAPATOVERDE512'), { valido: true, producto: 'deportiva', amazon: false }, 'v2');
  esperar((await errorConCodigo(() => pide(nuevoId(), 'clasica', datos10('CORTESIA OTRA'), 'ZAPATOVERDE512'))) === otroProducto('Plantilla Deportiva'), 'con otra plantilla');
  const id2 = nuevoId(), r2 = await pide(id2, 'deportiva', datos10('CORTESIA BIEN'), 'ZAPATOVERDE512');
  esperar(r2.gratis && (await fila(id2)).canal === 'pagina', JSON.stringify(r2));
  await q(`update cupones set producto = null where codigo = 'ZAPATOVERDE512'`);
});
await ok('v12: un pedido agregado a mano con un código de Amazon también respeta la plantilla y queda «amazon»; reactivar el código (usado = false) deja usarlo otra vez', async () => {
  const num = amz(), C = await crearAmz(num, 'deportiva'), mete = (id, producto) => q(`insert into pedidos (id, folio, producto, precio_mxn, total_mxn, gratis, cupon, datos, archivos)
    values ($1, $2, $3, 0, 0, true, $4, '{}', '{}')`, [id, 'OS-V12-' + id.slice(0, 5), producto, C.codigo]);
  esperar((await errorConCodigo(() => mete(nuevoId(), 'clasica'))) === otroProducto('Plantilla Deportiva'), 'a mano con otra plantilla');
  const id = nuevoId(); await mete(id, 'deportiva');
  let p = await fila(id); esperar(p.canal === 'amazon' && p.amazon_pedido === num, JSON.stringify(p));
  // El pedido del comprador se canceló: el equipo reactiva el código y el comprador lo usa en un pedido nuevo.
  await q(`update cupones set usos = 1, usado_en = now(), pedido = $2 where codigo = $1`, [C.codigo, id]);
  esperar((await crearAmz(num, 'deportiva')).usado, 'no quedó usado');
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]);
  await q(`update cupones set usado = false where amazon_pedido = $1`, [num]);
  igual(await v2(C.codigo), { valido: true, producto: 'deportiva', amazon: true }, 'reactivado');
  const id2 = nuevoId(), r = await pide(id2, 'deportiva', datos10('OTRA VEZ AMAZON'), C.codigo);
  p = await fila(id2); esperar(r.gratis && p.canal === 'amazon' && p.amazon_pedido === num && (await cupon(C.codigo)).pedido === id2, JSON.stringify(p));
  igual(await crearAmz(num, 'deportiva'), { codigo: C.codigo, producto: 'deportiva', amazon_pedido: num, nuevo: false, usado: true, folio: r.folio, liga: null }, 'el folio nuevo');
});
await ok('v12: un código de Amazon apagado (Amazon canceló el pedido) no sirve, y amazon_crear_codigo lo dice en lugar de darlo', async () => {
  const num = amz(), C = await crearAmz(num, 'deportiva');
  esperar((await q('select apagar_cortesia($1) r', [C.codigo.toLowerCase()]))[0].r === C.codigo + ': apagado', 'apagar');
  igual(await v2(C.codigo), NO_SIRVE, 'v2'); esperar(!(await sirve(C.codigo)), 'validar_cupon');
  const m = await errorConCodigo(() => crearAmz(num, 'deportiva'));
  esperar(m.startsWith(`P0001 El código del pedido de Amazon ${num} está apagado o venció`), m);
  const id = nuevoId(); esperar(!(await pide(id, 'deportiva', datos10('APAGADO'), C.codigo)).gratis && (await fila(id)).canal === 'pagina', 'sirvió apagado');
  await q(`update cupones set activo = true, vence = now() - interval '1 minute' where codigo = $1`, [C.codigo]);
  esperar(/está apagado o venció/.test(await errorDe(() => crearAmz(num, 'deportiva'))) && !(await v2(C.codigo)).valido, 'vencido');
  await q(`update cupones set vence = null where codigo = $1`, [C.codigo]);
  igual(await crearAmz(num, 'deportiva'), { codigo: C.codigo, producto: 'deportiva', amazon_pedido: num, nuevo: false, usado: false, folio: null, liga: ligaAmz(C.codigo) }, 'encendido otra vez');
});
for (const [que, sql, por] of [
  ['un código con otra plantilla', `update cupones set producto = 'sandalia' where codigo = 'ZAPATOVERDE512'`, 'cupones_producto_valido'],
  ['un número de Amazon mal escrito', `update cupones set producto = 'clasica', amazon_pedido = '70212345671234567' where codigo = 'ZAPATOVERDE512'`, 'cupones_amazon_pedido_valido'],
  ['un código de Amazon sin plantilla', `insert into cupones (codigo, amazon_pedido) values ('AMZPRUEBA', '702-9000001-9000001')`, 'cupones_amazon_con_producto'],
  ['dos códigos para el mismo pedido de Amazon', () => `insert into cupones (codigo, producto, amazon_pedido) values ('AMZOTRO', 'clasica', '${AZ.num}')`, 'cupones_un_codigo_por_amazon'],
  ['un pedido con otro canal', `update pedidos set canal = 'tienda' where folio = 'OS-V11-T1'`, 'pedidos_canal_valido'],
  ['un pedido sin canal', `update pedidos set canal = null where folio = 'OS-V11-T1'`, 'null value in column "canal"'],
  ['un pedido con un número de Amazon mal escrito', `update pedidos set canal = 'amazon', amazon_pedido = '702-1234567' where folio = 'OS-V11-T1'`, 'pedidos_amazon_pedido_valido'],
  ['un número de Amazon en un pedido de la página', `update pedidos set amazon_pedido = '702-9000001-9000001' where folio = 'OS-V11-T1'`, 'pedidos_amazon_coherente']])
  await falla(`v12: la tabla no acepta ${que}`, () => q(typeof sql === 'function' ? sql() : sql), por);

// --- Logística y avisos ---
const CLAVES_FICHA11 = ['avisos', 'color', 'creado', 'de_prueba', 'direccion', 'diseno_terminado', 'entregado_en', 'entregado_por', 'enviado_en', 'enviado_por',
  'envio_nota', 'envio_revisado_en', 'envio_revisado_por', 'estado', 'folio', 'gratis', 'guia', 'id', 'liga_rastreo', 'nombre', 'pagado', 'pagado_en', 'pago', 'paqueteria',
  'pares', 'producto', 'producto2', 'producto_nombre', 'promo', 'rastreo_token', 'rastreo_url', 'seccion', 'segundo', 'talla', 'total_mxn', 'whatsapp'];
await ok('v12: la ficha de logística es la de la v11 y además canal y amazon_pedido (también en un pedido de la página)', async () => {
  const P = await pedido11('Pagina Con Canal'), f = await ficha11(P.folio);
  igual(Object.keys(f).sort(), [...CLAVES_FICHA11, 'amazon_pedido', 'canal'].sort(), 'claves');
  esperar(f.canal === 'pagina' && f.amazon_pedido === null, JSON.stringify(f));
});
await ok('v12: un pedido de Amazon pasa por logística como cualquiera (con canal y su número) y NUNCA crea avisos, aunque estén encendidos; los de la página sí', async () => {
  await interruptor('si'); await plantilla('pedido_enviado', SID_ENV); await plantilla('pedido_entregado', SID_ENT);
  try {
    await q(`update avisos set estado = 'cancelado', error = 'limpieza de la prueba' where estado in ('pendiente', 'enviando')`);
    const X = await pedidoAmz('Compra En Amazon', { producto: 'deportiva' });
    let f = (await lista11()).por_revisar.find((x) => x.folio === X.folio);
    esperar(f && f.canal === 'amazon' && f.amazon_pedido === X.num && f.gratis && f.total_mxn === 0 && f.pago === 'cortesia' && f.producto === 'deportiva' && f.pares === 1, JSON.stringify(f));
    esperar(!JSON.stringify(await lista11()).includes(X.codigo), 'la lista de logística muestra el código');
    f = await revisar(X.folio); esperar(f.seccion === 'listos_para_guia' && f.canal === 'amazon', JSON.stringify(f));
    f = await enviar(X.folio, 'Amazon', 'AMZMX0012345678');
    esperar(f.seccion === 'en_camino' && f.canal === 'amazon' && f.amazon_pedido === X.num && f.avisos.pedido_enviado === null, JSON.stringify(f));
    await corregir(X.folio, 'Estafeta', 'AMZMX0012345679');
    f = await entregar(X.folio); esperar(f.seccion === 'entregados' && f.avisos.pedido_entregado === null && f.avisos.va_en_camino_mandados === 0, JSON.stringify(f.avisos));
    esperar((await avisos11(X.id)).length === 0, 'creó avisos: ' + JSON.stringify(await avisos11(X.id)));
    // A mano también: de entregado a enviado con otra guía, y otra vez entregado.
    await q(`update pedidos set estado = 'enviado', guia = 'AMZMX0099999999' where id = $1`, [X.id]);
    await q(`update pedidos set estado = 'entregado' where id = $1`, [X.id]);
    esperar((await avisos11(X.id)).length === 0, 'creó avisos a mano');
    // Uno de la página, al mismo tiempo, sí tiene su aviso.
    const P = await enviado11('Pagina Con Aviso', 'PAG-AMZ-0001'); await ya(P.aviso.id);
    esperar(P.aviso.estado === 'pendiente' && P.aviso.tipo === 'pedido_enviado', JSON.stringify(P.aviso));
    await entregar(P.folio); esperar((await avisos11(P.id)).some((a) => a.tipo === 'pedido_entregado' && a.estado === 'pendiente'), 'el de la página no tuvo su aviso de gracias');
  } finally {
    await q(`update avisos set estado = 'cancelado', error = 'limpieza de la prueba' where estado in ('pendiente', 'enviando')`);
    await interruptor('no'); await plantilla('pedido_enviado', ''); await plantilla('pedido_entregado', '');
  }
});
await ok('v12: si un pedido de la página con un aviso esperando se pasa a mano a Amazon, el aviso se cancela y ya no nacen otros', async () => {
  const P = await enviado11('Se Pasa A Amazon', 'PASA-AMZ-0001');
  esperar(P.aviso.estado === 'pendiente', JSON.stringify(P.aviso));
  await q(`update pedidos set canal = 'amazon', amazon_pedido = $2 where id = $1`, [P.id, amz()]);
  const a = await aviso11(P.aviso.id); esperar(a.estado === 'cancelado' && a.error === 'Pedido de Amazon: Amazon le avisa al comprador', JSON.stringify(a));
  await entregar(P.folio); esperar((await avisos11(P.id)).length === 1, 'nació otro aviso');
});
await ok('v12: la función de los avisos y la ficha de logística son las de la v11, más solo el bloque [v12]', async () => {
  for (const f of ['pedido_avisos_al_dia', 'logistica_ficha']) {
    const de12 = funcionDe(V12, f), de11 = funcionDe(V11, f);
    esperar(de12 !== de11 && /-- \[v12\]/.test(de12), f + ': no tiene el bloque [v12]');
    esperar(sinV12(de12) === de11, f + ': cambió algo más que el bloque [v12]');
  }
  // El disparador es el de la v11, y además se revisa cuando cambia el canal.
  const t = (await q(`select pg_get_triggerdef(oid) d from pg_trigger where tgname = 'pedidos_avisos_envio'`))[0].d;
  esperar(/old\.canal IS DISTINCT FROM new\.canal/i.test(t) && /old\.whatsapp IS DISTINCT FROM new\.whatsapp/i.test(t) && /pedido_principal IS NULL/i.test(t), t);
});

// --- La lista de códigos (para el equipo) ---
await ok('v12: amazon_codigos da los códigos de Amazon (del más nuevo al más viejo), quién los creó, si se usaron y en qué pedido; nunca las cortesías', async () => {
  const Z = await crearAmz(amz(), 'clasica', 'Para Apagar'); await q('select apagar_cortesia($1)', [Z.codigo]);   // Amazon canceló ese pedido
  const l = await codigosAmz();
  esperar(Array.isArray(l) && l.length === await cuantosAmz() && l.every((x) => isDeepStrictEqual(Object.keys(x).sort(), CLAVES_LISTA)), JSON.stringify(l[0]));
  esperar(!l.some((x) => x.codigo === 'ZAPATOVERDE512'), 'salió una cortesía');
  const fechas = l.map((x) => +new Date(x.creado)); esperar(fechas.every((f, i) => i === 0 || fechas[i - 1] >= f), 'orden');
  const u = l.find((x) => x.codigo === AZ.r.codigo);
  igual({ ...u, creado: null, usado_en: null }, { codigo: AZ.r.codigo, producto: 'clasica', amazon_pedido: AZ.num, creado: null, quien: 'Lupita Ventas', activo: true, usado: true,
    usado_en: null, folio: AZ.folio, estado_pedido: 'nuevo', liga: null }, 'el usado');
  esperar(u.creado && u.usado_en, 'fechas');
  const s = l.find((x) => !x.usado && x.activo);
  esperar(s && s.folio === null && s.estado_pedido === null && s.usado_en === null && s.liga === ligaAmz(s.codigo), JSON.stringify(s));
  const z = l.find((x) => x.codigo === Z.codigo);
  esperar(z && !z.activo && !z.usado && z.liga === null && z.quien === 'Para Apagar' && z.folio === null, JSON.stringify(z));
  igual(await codigosAmz(null), l, 'null = 90 días'); igual(await codigosAmz(90), l, '90 días');
});
await ok('v12: amazon_codigos(p_dias): los usados o apagados más viejos que p_dias no salen; los que siguen sin usar salen siempre', async () => {
  const s = (await codigosAmz()).find((x) => !x.usado && x.activo), apagado = (await codigosAmz()).find((x) => !x.activo);
  await q(`update cupones set creado = now() - interval '120 days' where codigo in ($1, $2, $3)`, [AZ.r.codigo, s.codigo, apagado.codigo]);
  try {
    const l90 = (await codigosAmz(90)).map((x) => x.codigo), l150 = (await codigosAmz(150)).map((x) => x.codigo);
    esperar(!l90.includes(AZ.r.codigo) && !l90.includes(apagado.codigo) && l90.includes(s.codigo), 'con 90 días');
    esperar(l150.includes(AZ.r.codigo) && l150.includes(apagado.codigo) && l150.includes(s.codigo), 'con 150 días');
    esperar((await codigosAmz(1)).length >= 1 && (await codigosAmz(3650)).length === await cuantosAmz(), '1 y 3650 días');
  } finally { await q(`update cupones set creado = now() where codigo in ($1, $2, $3)`, [AZ.r.codigo, s.codigo, apagado.codigo]); }
});
for (const d of [0, -1, 3651])
  await falla(`v12: amazon_codigos no acepta ${d} días`, () => codigosAmz(d), 'Periodo no válido: de 1 a 3650 días');

// --- Permisos ---
for (const rol of ['anon', 'authenticated'])
  for (const [que, sql] of [['leer los códigos', 'select * from cupones'], ['leer los números de Amazon de los códigos', 'select amazon_pedido from cupones'],
    ['agregar códigos', `insert into cupones (codigo) values ('HACKEADO123')`], ['cambiar códigos', 'update cupones set activo = true'],
    ['crear el código de un pedido de Amazon', `select amazon_crear_codigo('702-1234567-1234567', 'clasica', 'yo')`],
    ['ver los códigos de Amazon', 'select amazon_codigos()'], ['ver los códigos de Amazon de un periodo', 'select amazon_codigos(3650)'],
    ['inventar un código', 'select amazon_codigo_nuevo()'], ['usar los ayudantes de Amazon', `select amazon_numero('702-1234567-1234567')`],
    ['usar el ayudante de plantillas', `select amazon_producto('clasica')`], ['descartar avisos', 'select amazon_avisos_descartar(array[1]::bigint[])'],
    ['ver la salud de la v12', 'select amazon_salud()'], ['ver los pedidos de un número', `select pedidos_por_whatsapp_v4('+5215566099001')`],
    ['ver el Resumen con Amazon', 'select wa_tablero_amazon(7)']])
    await falla(`v12: ${rol === 'anon' ? 'la página (anon)' : 'un usuario con sesión (authenticated)'} no puede ${que}`, () => como(rol, () => q(sql)), 'permission denied');
await ok('v12: la página (anon) solo puede validar_cupon_v2 (y lo de antes); el servidor (service_role) llama lo suyo y lee los códigos', async () => {
  const puede = async (rol, f) => (await q(`select has_function_privilege($1, $2, 'execute') v`, [rol, 'public.' + f]))[0].v;
  const fuera = ['amazon_numero(text)', 'amazon_producto(text)', 'amazon_codigo_nuevo()', 'pedido_cupon_al_dia()', 'pedido_avisos_al_dia()', 'logistica_ficha(uuid)',
    'aviso_sin_amazon()'];
  const servicio = ['amazon_crear_codigo(text, text, text)', 'amazon_codigos(integer)', 'amazon_avisos_descartar(bigint[])', 'amazon_salud()',
    'pedidos_por_whatsapp_v4(text)', 'wa_tablero_amazon(integer)'];
  for (const rol of ['anon', 'authenticated', 'public']) for (const f of [...fuera, ...servicio]) esperar(!(await puede(rol, f)), `${rol} puede ${f}`);
  for (const f of [...servicio, 'validar_cupon_v2(text)']) esperar(await puede('service_role', f), 'el servidor no puede ' + f);
  for (const rol of ['anon', 'authenticated']) for (const f of ['validar_cupon_v2(text)', 'validar_cupon(text)', 'crear_pedido(uuid, text, jsonb, jsonb, text)'])
    esperar(await puede(rol, f), `${rol} no puede ${f}`);
  esperar(!(await puede('public', 'validar_cupon_v2(text)')), 'public puede validar_cupon_v2');
  const n = (await srv11('select count(*)::int n from cupones where amazon_pedido is not null'))[0].n; esperar(n === await cuantosAmz(), 'el servidor no lee los códigos');
  const C = await crearAmz(amz(), 'deportiva', 'Servidor'); esperar(C.nuevo, 'el servidor no crea códigos');
  igual(await v2(C.codigo), { valido: true, producto: 'deportiva', amazon: true }, 'la página no lo valida');
});

// --- Volver a ejecutar ---
await ok('v12: volver a ejecutar la v7 y la v10 no quita la regla de la plantilla ni el canal (los pone un disparador)', async () => {
  await db.exec(V7); await db.exec(V10);
  const C = await crearAmz(amz(), 'clasica');
  esperar((await errorConCodigo(() => pide(nuevoId(), 'deportiva', datos10('DESPUES DE LA V7'), C.codigo))) === otroProducto('Plantilla Clásica'), 'con la otra plantilla');
  const id = nuevoId(); esperar((await pide(id, 'clasica', datos10('DESPUES DE LA V7'), C.codigo)).gratis && (await fila(id)).canal === 'amazon', 'con su plantilla');
  await db.exec(V11); await db.exec(V12);
});
const salud12 = () => uno11('select amazon_salud() r');
const descartar = (ids) => uno11('select amazon_avisos_descartar($1::bigint[]) r', [ids]);
await ok('v12: amazon_salud dice que todo está al día', async () => {
  igual(await salud12(), { ok: true, avisos: true, ficha: true, disparadores: true }, 'salud');
});
await ok('v12: si se vuelve a ejecutar la v11 sin la v12, el aviso de un pedido de Amazon nace cancelado (disparador avisos_sin_amazon) y amazon_salud lo dice; al ejecutar otra vez la v12 queda todo al día', async () => {
  await db.exec(V11);
  igual(await salud12(), { ok: false, avisos: false, ficha: false, disparadores: false }, 'con la v11 sola');
  const X = await pedidoAmz('Sin La V12'); await revisar(X.folio); await enviar(X.folio, 'Amazon', 'AMZMX0055555555');
  const a = await avisos11(X.id);
  esperar(a.length === 1 && a[0].estado === 'cancelado' && a[0].error === 'Pedido de Amazon: Amazon le avisa al comprador', 'con la v11 sola: ' + JSON.stringify(a));
  esperar(!('canal' in (await ficha11(X.folio))), 'la v11 sola ya tenía canal en la ficha');
  // Lo que la v11 sola no cuida: un aviso que ya esperaba y cuyo pedido se pasa a mano a Amazon. tomar_avisos lo da (ya
  // cancelado por el disparador) y amazon_avisos_descartar le dice al servicio que no lo mande.
  await interruptor('si'); await plantilla('pedido_enviado', SID_ENV); await fingirHora(true);
  try {
    await q(`update avisos set estado = 'cancelado', error = 'limpieza de la prueba' where estado in ('pendiente', 'enviando')`);
    const P = await enviado11('Pasa A Amazon Sin V12', 'PASA-AMZ-0002'), Q = await enviado11('Pagina Sin V12', 'PAG-SINV12-0001');
    await ya(P.aviso.id); await ya(Q.aviso.id);   // antes de pasarlo a Amazon: después, cualquier cambio al aviso lo cancela
    await q(`update pedidos set canal = 'amazon', amazon_pedido = $2 where id = $1`, [P.id, amz()]);
    esperar((await aviso11(P.aviso.id)).estado === 'pendiente', 'la v11 sola lo canceló');
    const t = await tomar();
    igual(t.map((x) => x.id).sort(), [P.aviso.id, Q.aviso.id].sort(), 'tomados');
    esperar((await aviso11(P.aviso.id)).estado === 'cancelado' && (await aviso11(Q.aviso.id)).estado === 'enviando', 'estados');
    igual(await descartar(t.map((x) => x.id)), [P.aviso.id], 'descartados');
    igual(await descartar([]), [], 'vacío'); igual(await descartar(null), [], 'null');
    esperar((await aviso11(Q.aviso.id)).estado === 'enviando', 'canceló el de la página');
    await resultado(Q.aviso.id, true, 'SM' + 'c9'.repeat(16));
    // Si Twilio dijera después que el de Amazon falló, no queda «fallido» (no pide avisarle por el chat).
    await q(`update avisos set estado = 'fallido' where id = $1`, [P.aviso.id]);
    esperar((await aviso11(P.aviso.id)).estado === 'cancelado', 'quedó fallido');
  } finally {
    await q(`update avisos set estado = 'cancelado', error = 'limpieza de la prueba' where estado in ('pendiente', 'enviando')`);
    await interruptor('no'); await plantilla('pedido_enviado', '');
  }
  await db.exec(V12);
  igual(await salud12(), { ok: true, avisos: true, ficha: true, disparadores: true }, 'con la v12 otra vez');
  const b = await avisos11(X.id); esperar(b.length === 1 && b[0].estado === 'cancelado' && /Pedido de Amazon/.test(b[0].error), JSON.stringify(b));
  await entregar(X.folio); esperar((await avisos11(X.id)).length === 1 && (await ficha11(X.folio)).canal === 'amazon', 'nació otro aviso');
});
await ok('v12: al ejecutarla, los avisos de pedidos de Amazon que no salieron (pendiente, enviando o fallido) se cancelan; los que ya salieron no cambian', async () => {
  const X = await pedidoAmz('Avisos Viejos'), ids = [];
  await q('alter table avisos disable trigger avisos_sin_amazon');   // como si se hubieran creado antes de la v12
  try {
    for (const [estado, clave] of [['pendiente', 'G1'], ['enviando', 'G2'], ['fallido', 'G3'], ['enviado', 'G4']])
      ids.push((await q(`insert into avisos (pedido, tipo, clave, telefono, estado) values ($1, 'pedido_enviado', $2, '+5215566000001', $3) returning id`, [X.id, clave, estado]))[0].id);
  } finally { await q('alter table avisos enable trigger avisos_sin_amazon'); }
  await db.exec(V12);
  igual((await avisos11(X.id)).map((a) => a.estado), ['cancelado', 'cancelado', 'cancelado', 'enviado'], 'estados');
});
await ok('v12: pedidos_por_whatsapp_v4 es lo mismo que la v3 y además canal en cada pedido', async () => {
  const X = await pedidoAmz('Pregunta Por WhatsApp', { tel: '5566099001' });
  const P = await pedido11('Pagina Mismo Numero', { tel: '5566099001' });
  const v3r = await v3('+5215566099001'), v4r = await uno11('select pedidos_por_whatsapp_v4($1) r', ['+5215566099001']);
  esperar(v3r.length === 2 && v4r.length === 2, JSON.stringify(v4r));
  igual(v4r.map(({ canal, ...resto }) => resto), v3r, 'lo de la v3');
  igual(Object.fromEntries(v4r.map((p) => [p.folio, p.canal])), { [X.folio]: 'amazon', [P.folio]: 'pagina' }, 'canal');
  igual(await uno11('select pedidos_por_whatsapp_v4($1) r', ['+5215500000000']), [], 'sin pedidos');
});
await ok('v12: wa_tablero_amazon es el Resumen de la v11, pero los pedidos de Amazon van en «amazon» y no en cortesías; en los últimos pedidos su pago dice «amazon»', async () => {
  const T = await tablero(7), A = await uno11('select wa_tablero_amazon(7) r');
  const amzHoy = (await q(`select count(*)::int n, count(*) filter (where gratis)::int g from pedidos where canal = 'amazon' and not de_prueba and pedido_principal is null and creado >= ($1::date)::timestamp at time zone 'America/Mexico_City'`, [T.desde]))[0];
  esperar(amzHoy.n >= 5, 'pocos pedidos de Amazon: ' + amzHoy.n);
  esperar(A.pedidos.amazon === amzHoy.n && A.pedidos.cortesias === T.pedidos.cortesias - amzHoy.g, JSON.stringify([A.pedidos, T.pedidos.cortesias, amzHoy]));
  const { amazon, cortesias, ...restoA } = A.pedidos, { cortesias: c2, ...restoT } = T.pedidos;
  igual(restoA, restoT, 'lo demás de pedidos'); igual(A.whatsapp, T.whatsapp, 'whatsapp');
  const folios = new Set((await q(`select folio from pedidos where canal = 'amazon'`)).map((x) => x.folio));
  esperar(A.ultimos_pedidos.length === T.ultimos_pedidos.length && A.ultimos_pedidos.every((x, i) =>
    isDeepStrictEqual(x, folios.has(x.folio) ? { ...T.ultimos_pedidos[i], pago: 'amazon' } : T.ultimos_pedidos[i])), JSON.stringify(A.ultimos_pedidos.slice(0, 3)));
  await falla('v12: wa_tablero_amazon no acepta 0 días', () => uno11('select wa_tablero_amazon(0) r'), 'Periodo no válido');
});
await ok('v12: ejecutar otra vez todo en orden (schema.sql … v11) y al final la v12 conserva códigos, pedidos de Amazon y avisos, y sigue funcionando', async () => {
  const foto = async () => ({
    cupones: await q('select codigo, producto, amazon_pedido, usos, usos_max, usado, activo, vence, pedido, nota, creado, creado_por from cupones order by codigo'),
    pedidos: await q(`select folio, canal, amazon_pedido, gratis, cupon, total_mxn, estado, guia from pedidos order by folio`),
    avisos: await q('select id, estado, error from avisos order by id') });
  const antes = await foto();
  esperar(antes.pedidos.filter((p) => p.canal === 'amazon').length >= 7 && antes.cupones.filter((c) => c.amazon_pedido).length >= 10, 'pocos datos de Amazon');
  for (const f of ['schema.sql', 'schema_v3_integracion.sql', 'schema_v4_whatsapp.sql', 'schema_v5_diseno_automatico.sql', 'schema_v6_pagos.sql',
    'schema_v7_cortesia.sql', 'schema_v8_textos.sql', 'schema_v9_tablero.sql', 'schema_v10_2x1_apertura.sql', 'schema_v11_logistica_avisos.sql', 'schema_v12_amazon.sql'])
    await db.exec(fs.readFileSync(RAIZ + f, 'utf8'));
  igual(await foto(), antes, 'cambió algo');
  esperar((await q(`select count(*)::int n from pg_trigger where tgrelid = 'public.pedidos'::regclass
    and tgname in ('pedidos_cupon_al_dia', 'pedidos_avisos_envio', 'pedidos_envio_al_dia', 'pedidos_hermano_al_dia')`))[0].n === 4, 'disparadores');
  const C = await crearAmz(amz(), 'deportiva'), id = nuevoId();
  esperar((await errorConCodigo(() => pide(nuevoId(), 'clasica', datos10('TODO OTRA VEZ'), C.codigo))) === otroProducto('Plantilla Deportiva'), 'regla de la plantilla');
  const r = await pide(id, 'deportiva', datos10('TODO OTRA VEZ', { entrega: ENTREGA }), C.codigo);
  esperar(r.gratis && (await fila(id)).canal === 'amazon', JSON.stringify(r));
  await q(`update pedidos set estado = 'stl_listo' where id = $1`, [id]); await revisar(r.folio); await enviar(r.folio, 'Amazon', 'AMZMX0077777777');
  esperar((await avisos11(id)).length === 0 && (await ficha11(r.folio)).canal === 'amazon', 'avisos o ficha');
  igual(await v2(C.codigo), NO_SIRVE, 'v2'); await falla('v12: después de todo, la página (anon) sigue sin leer los códigos', () => como('anon', () => q('select * from cupones')), 'permission denied');
});
await ok('v12: en una base nueva, ejecutarla antes de la v11 avisa y no cambia nada; en orden (schema.sql … v12) funciona', async () => {
  const db2 = new PGlite();
  try {
    await db2.exec(`create role anon; create role authenticated; create role service_role bypassrls; create schema storage;
      create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text);`);
    for (const f of ['schema.sql', 'schema_v3_integracion.sql', 'schema_v4_whatsapp.sql', 'schema_v5_diseno_automatico.sql', 'schema_v6_pagos.sql',
      'schema_v7_cortesia.sql', 'schema_v8_textos.sql', 'schema_v9_tablero.sql', 'schema_v10_2x1_apertura.sql'])
      await db2.exec(fs.readFileSync(RAIZ + f, 'utf8'));
    let m = ''; try { await db2.exec(V12); } catch (e) { m = e.message; }
    esperar(m === 'Primero ejecuta schema_v11_logistica_avisos.sql (y antes, en orden, las anteriores). No se cambió nada.', m);
    esperar((await db2.query(`select count(*)::int n from information_schema.columns where table_name in ('cupones', 'pedidos') and column_name in ('canal', 'amazon_pedido', 'producto', 'creado_por')`)).rows[0].n === 1,
      'cambió algo (solo debía estar pedidos.producto)');
    await db2.exec(fs.readFileSync(RAIZ + 'schema_v11_logistica_avisos.sql', 'utf8')); await db2.exec(V12);
    const c = (await db2.query(`select amazon_crear_codigo('702 7000001 7000001', 'clasica', 'Nueva') r`)).rows[0].r;
    const r = (await db2.query(`select crear_pedido('7a120000-0000-4000-8000-000000000001', 'clasica', '{"nombre": "BASE NUEVA", "whatsapp": "5512345678"}'::jsonb, '{}'::jsonb, $1) r`, [c.codigo])).rows[0].r;
    const p = (await db2.query(`select canal, amazon_pedido, gratis from pedidos where folio = $1`, [r.folio])).rows[0];
    igual(p, { canal: 'amazon', amazon_pedido: '702-7000001-7000001', gratis: true }, 'pedido');
  } finally { await db2.close(); }
});

console.log(`\n${pasos} correctas, ${fallos} con fallo`);
process.exit(fallos ? 1 : 0);
