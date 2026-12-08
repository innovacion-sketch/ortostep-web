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

console.log(`\n${pasos} correctas, ${fallos} con fallo`);
process.exit(fallos ? 1 : 0);
