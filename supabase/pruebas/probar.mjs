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

console.log(`\n${pasos} correctas, ${fallos} con fallo`);
process.exit(fallos ? 1 : 0);
