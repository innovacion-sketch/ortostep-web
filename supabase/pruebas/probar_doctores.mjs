// Prueba schema_v13_doctores.sql y schema_v14_doctores_ajustes.sql en PGlite (Postgres en WASM), después de los SQL reales en orden.
// Uso:  cd supabase/pruebas && npm install && node probar_doctores.mjs     (o npm test, que corre también las de antes)
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const RAIZ = fileURLToPath(new URL('../', import.meta.url));
const leer = (f) => fs.readFileSync(RAIZ + f, 'utf8');
const ANTES = ['schema.sql', 'schema_v3_integracion.sql', 'schema_v4_whatsapp.sql', 'schema_v5_diseno_automatico.sql', 'schema_v6_pagos.sql', 'schema_v7_cortesia.sql',
  'schema_v8_textos.sql', 'schema_v9_tablero.sql', 'schema_v10_2x1_apertura.sql', 'schema_v11_logistica_avisos.sql', 'schema_v12_amazon.sql'];
const V13 = leer('schema_v13_doctores.sql'), V14 = leer('schema_v14_doctores_ajustes.sql');
const db = new PGlite({ extensions: { pgcrypto } });
let fallos = 0, pasos = 0;
const q = async (sql, p) => (await db.query(sql, p)).rows;
const uno = async (sql, p) => Object.values((await q(sql, p))[0])[0];
const esperar = (c, m) => { if (!c) throw new Error(typeof m === 'string' ? m : JSON.stringify(m)); };
async function ok(nombre, fn) { try { await fn(); pasos++; console.log('✓', nombre); } catch (e) { fallos++; console.log('✗', nombre, '→', e.message); } }
async function falla(nombre, fn, patron) {
  try { await fn(); } catch (e) {
    if (e.message.includes(patron)) { pasos++; console.log('✓', nombre); } else { fallos++; console.log('✗', nombre, '→ otro error:', e.message); }
    return;
  }
  fallos++; console.log('✗', nombre, '→ debía fallar y no falló');
}
// Como la página (anon) o como el servidor (service_role).
async function como(rol, fn) { await db.exec('set role ' + rol); try { return await fn(); } finally { await db.exec('reset role'); } }
const pag = (sql, p) => como('anon', () => uno(sql, p));
const srv = (sql, p) => como('service_role', () => uno(sql, p));

await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text); alter table storage.objects enable row level security;`);
for (const f of ANTES.slice(0, -1)) await db.exec(leer(f));
await ok('sin la v12 avisa y no cambia nada', async () => {
  let m = ''; try { await db.exec(V13); } catch (e) { m = e.message; }
  esperar(m.startsWith('Primero ejecuta schema_v12_amazon.sql'), m); esperar(await uno(`select to_regclass('public.doctores') is null`), 'creó la tabla');
});
await db.exec(leer('schema_v12_amazon.sql'));
await q(`select crear_pedido('10000000-0000-4000-8000-000000000001', 'clasica', '{"nombre":"ANA ANTES","whatsapp":"5511112222"}', '{}')`);
await ok('v14: sin la v13 avisa y no cambia nada', async () => {
  const todas = () => q(`select p.oid::regprocedure::text f, md5(prosrc) m from pg_proc p where pronamespace = 'public'::regnamespace order by 1`), antes = await todas();
  let m = ''; try { await db.exec(V14); } catch (e) { m = e.message; }
  esperar(m === 'Primero ejecuta schema_v13_doctores.sql (y antes, en orden, las anteriores). No se cambió nada.', m); esperar(JSON.stringify(antes) === JSON.stringify(await todas()), 'cambió una función');
});
await ok('se ejecuta dos veces', async () => { await db.exec(V13); await db.exec(V13); });
await ok('v14: se ejecuta dos veces, no toca los datos y cada función conserva sus permisos; la nueva es solo de la base', async () => {
  const permisos = () => q(`select p.oid::regprocedure::text f, p.proacl::text a from pg_proc p where pronamespace = 'public'::regnamespace and proname <> 'doctor_pago' order by 1`);
  const datos = async () => JSON.stringify([await q('select * from pedidos'), await q('select * from doctores'), await q('select * from ajustes order by clave')]);
  await db.exec('alter default privileges in schema public grant execute on functions to anon, authenticated');   // como Supabase con cada función nueva
  const antes = await permisos(), d = await datos(); await db.exec(V14); const r = (await db.exec(V14)).at(-1).rows[0];
  await db.exec('alter default privileges in schema public revoke execute on functions from anon, authenticated');
  esperar(r.v14_lista && r.lo_de_amazon_sigue_bien, r); esperar(JSON.stringify(antes) === JSON.stringify(await permisos()), 'cambió un permiso'); esperar(d === await datos(), 'cambió datos');
  for (const rol of ['anon', 'authenticated']) esperar(!(await uno(`select has_function_privilege('${rol}', 'doctor_pago(uuid)', 'execute')`)), rol + ' puede llamar doctor_pago');
});
await ok('v14: la ficha de logística es la de la v12 más el bloque [v14]', async () => {
  const de = (t) => { const s = t.replace(/\r\n/g, '\n'), i = s.indexOf('create or replace function public.logistica_ficha('); return s.slice(i, s.indexOf('\nend; $$;', i)); };
  esperar(de(V14).replace(/\n[ \t]*-- \[v14\][\s\S]*?-- \[\/v14\]/, '') === de(leer('schema_v12_amazon.sql')), 'cambió algo fuera del bloque');
});
await q(`update ajustes set valor = '1598' where clave = 'precio_clasica'`);
await ok('los pedidos de antes quedan igual', async () => {
  const p = (await q(`select canal, doctor, receta_estado, estado from pedidos`))[0];
  esperar(p.canal === 'pagina' && p.doctor === null && p.receta_estado === null && p.estado === 'nuevo', p);
});
await ok('el almacén acepta PDF y sigue privado', async () => {
  const b = (await q(`select public, allowed_mime_types m from storage.buckets where id = 'expedientes'`))[0];
  esperar(!b.public && b.m.includes('application/pdf') && b.m.includes('image/*'), b);
});

// ---------- Registro ----------
const DIR = { calle: 'Av. Juárez 120', colonia: 'Centro', cp: '06000', ciudad: 'Ciudad de México', estado: 'CDMX', referencias: 'Portón' };
const REG = { nombre: 'Dra. Laura Prueba Uno', cedula: '1234567', especialidad: 'Podología', consultorio: 'Consultorio Centro', correo: 'Laura@Ejemplo.MX', whatsapp: '55 1234 5678', direccion: DIR, acepto: true };
const registrar = (d) => pag('select doctor_registrar($1)', [d]);
await ok('un doctor se registra; queda pendiente, con el correo en minúsculas y el teléfono a 10 números', async () => {
  const r = await registrar(REG); esperar(r.ok && Object.keys(r).length === 1, r);
  const d = (await q('select * from doctores'))[0];
  esperar(d.estado === 'pendiente' && d.correo === 'laura@ejemplo.mx' && d.whatsapp === '5512345678' && d.clave_hash === null && d.acceso_hash === null, d);
});
const ficha = async (correo) => (await srv('select doctores_panel()')).doctores.find((d) => d.correo === correo);
await ok('mandar el mismo registro dos veces no cambia nada', async () => {
  const antes = await q('select * from doctores'), r = await registrar(REG);
  esperar(JSON.stringify(r) === '{"ok":true}' && JSON.stringify(antes) === JSON.stringify(await q('select * from doctores')), r);
});
await ok('si se equivocó y se registra otra vez antes de que lo aprueben, queda lo último y el dueño ve lo que decía antes', async () => {
  const correo = 'corrige@ejemplo.mx', malo = { ...REG, correo, cedula: '1111111', whatsapp: '5511111111' }; await registrar(malo); const leida = (await ficha(correo)).version;
  const r = await registrar({ ...malo, cedula: '2222222', whatsapp: '5522222222' }), d = await ficha(correo);
  esperar(JSON.stringify(r) === '{"ok":true}' && d.estado === 'pendiente' && d.cedula === '2222222' && d.whatsapp === '5522222222' && /se registró otra vez\. Antes escribió: cédula 1111111, WhatsApp 5511111111\.$/.test(d.nota), d);
  await falla('no se aprueba con los datos que se leyeron antes', () => srv(`select doctor_decidir($1, 'aprobar', null, $2)`, [d.id, leida]), 'cambiaron mientras los revisabas');
  await falla('ni sin decir qué se leyó', () => srv(`select doctor_decidir($1, 'aprobar')`, [d.id]), 'cambiaron mientras los revisabas');
  await srv(`select doctor_decidir($1, 'rechazar')`, [d.id]); await registrar({ ...malo, cedula: '3333333', whatsapp: '5522222222' }); const e = await ficha(correo);
  esperar(e.estado === 'pendiente' && e.cedula === '3333333' && e.nota.includes('después de que lo rechazaste. Antes escribió: cédula 2222222.') && e.nota.includes('5511111111'), e);
  for (let i = 0; i < 40; i++) await registrar({ ...malo, cedula: String(4000000 + i) }); esperar((await ficha(correo)).nota.length < 1700, 'la nota crece sin fin');
  await q('delete from doctores where correo = $1', [correo]);
});
await ok('aprobado sin contraseña, o rechazado que ya la tenía, y se registra otra vez: sus datos no cambian, pero el dueño lo ve en la nota', async () => {
  const correo = 'mal@ejemplo.mx', base = { ...REG, correo, whatsapp: '5533330001' }, decide = async (a, n = null) => { const d = await ficha(correo); return srv('select doctor_decidir($1, $2, $3, $4)', [d.id, a, n, d.version]); };
  const hoy = await uno(`select to_char(now() at time zone 'America/Mexico_City', 'DD/MM/YYYY')`), otraVez = (tel) => `El ${hoy} se registró otra vez con el WhatsApp ${tel}.`, sinNota = ({ nota, ...d }) => JSON.stringify(d);
  await registrar(base); await q(`update doctores set nota = 'Le llamé: es de confianza' where correo = $1`, [correo]); await decide('aprobar'); const antes = await ficha(correo);
  for (let i = 0; i < 2; i++) { const r = await registrar({ ...base, nombre: 'Otra Persona Distinta', whatsapp: '55 3333 9999' }); esperar(JSON.stringify(r) === '{"ok":true}', r); }
  let d = await ficha(correo); esperar(sinNota(d) === sinNota(antes) && d.nota === 'Le llamé: es de confianza\n' + otraVez('5533339999'), d);
  for (let i = 0; i < 40; i++) await registrar({ ...base, whatsapp: String(5540000000 + i) }); d = await ficha(correo); esperar(d.nota.length < 1600 && d.nota.startsWith('Le llamé') && d.estado === 'aprobado', 'la nota crece sin fin');
  await q('update doctores set nota = null where correo = $1', [correo]);
  // En cuanto se le hace otra liga (o se cambia su WhatsApp) queda como atendido; si se registra otra vez, vuelve a avisar.
  const avisa = async () => /otra vez con el WhatsApp \d{10}/.test((await ficha(correo)).nota || '');
  await registrar({ ...base, whatsapp: '5533339999' }); esperar(await avisa(), 'debe avisar');
  await decide('whatsapp', '5533339999'); d = await ficha(correo); esperar(!(await avisa()) && d.whatsapp === '5533339999' && d.nota.endsWith('se registró otra vez (ya le hiciste otra liga) con el WhatsApp 5533339999.'), d);
  await registrar({ ...base, whatsapp: '5533339999' }); esperar(await avisa(), 'se registró otra vez con el mismo número: vuelve a avisar'); await decide('liga'); esperar(!(await avisa()), 'ya se le hizo otra liga');
  await q('update doctores set nota = null where correo = $1', [correo]); await pag('select doctor_activar($1, $2)', [(await decide('liga')).liga.split('=')[1], 'una-clave-de-prueba']);
  await registrar({ ...base, whatsapp: '5533339999' }); esperar((await ficha(correo)).nota === null, 'ya tiene su cuenta: no se anota nada');
  await decide('rechazar', 'No contesta'); await registrar(base); d = await ficha(correo); esperar(d.estado === 'rechazado' && d.tiene_clave && d.nota === 'No contesta\n' + otraVez('5533330001'), d);
  await q('delete from doctores where correo = $1', [correo]);
});
for (const [que, cambio, msj] of [['sin nombre', { nombre: ' ' }, 'nombre completo'], ['con letras en la cédula', { cedula: 'ABC' }, 'cédula profesional'], ['con cédula de 9', { cedula: '123456789' }, 'cédula profesional'],
  ['con correo malo', { correo: 'laura@' }, 'correo válido'], ['con teléfono corto', { whatsapp: '551234' }, 'WhatsApp a 10'], ['sin aceptar el aviso', { acepto: false }, 'aviso de privacidad'],
  ['sin colonia', { direccion: { ...DIR, colonia: '' } }, 'la colonia'], ['con CP malo', { direccion: { ...DIR, cp: '6000' } }, 'código postal'], ['sin dirección', { direccion: null }, 'la calle']])
  await falla(`no registra ${que}`, () => registrar({ ...REG, correo: 'x@ejemplo.mx', ...cambio }), msj);

// ---------- Aprobar y entrar ----------
const LAURA = await uno('select id from doctores');
const CLAVE = 'una-clave-de-prueba';
const entrar = (correo, clave, rec = false) => pag('select doctor_entrar($1, $2, $3)', [correo, clave, rec]);
const decidir = async (id, a, n = null) => srv('select doctor_decidir($1, $2, $3, $4)', [id, a, n, (await srv('select doctores_panel()')).doctores.find((d) => d.id === id).version]);
let liga, token;
await ok('sin aprobar no entra', async () => { const r = await entrar(REG.correo, CLAVE); esperar(JSON.stringify(r) === '{"ok":false}', r); });
await falla('no hay liga para uno sin aprobar', () => decidir(LAURA, 'liga'), 'Primero aprueba');
await ok('aprobar devuelve la liga; en la base solo queda su huella', async () => {
  const r = await decidir(LAURA, 'aprobar'); liga = r.liga.split('#liga=')[1];
  esperar(r.estado === 'aprobado' && r.liga.startsWith('https://ortostep.com.mx/doctores/#liga=') && /^[0-9a-f]{64}$/.test(liga), r);
  const d = (await q('select acceso_hash, acceso_vence > now() + interval \'6 days\' as vale from doctores'))[0]; esperar(d.acceso_hash !== liga && d.vale, d);
});
await falla('contraseña corta', () => pag('select doctor_activar($1, $2)', [liga, 'corta']), 'al menos 10');
await falla('liga inventada', () => pag('select doctor_activar($1, $2)', ['x'.repeat(64), CLAVE]), 'ya se usó o venció');
await ok('crea su contraseña (guardada cifrada) y entra de una vez', async () => {
  const r = await pag('select doctor_activar($1, $2)', [liga, CLAVE]); token = r.token; esperar(r.ok && /^[0-9a-f]{64}$/.test(token), r);
  const d = (await q('select clave_hash, acceso_hash from doctores'))[0]; esperar(d.clave_hash.startsWith('$2a$10$') && d.acceso_hash === null, d);
  esperar(await uno('select count(*)::int from doctor_sesiones where token_hash = $1', [token]) === 0, 'guardó el código de la sesión sin cifrar');
});
await falla('no se aprueba dos veces: anularía la liga que ya se mandó', () => decidir(LAURA, 'aprobar'), 'ya está aprobado');
await ok('ya aprobada, registrarse otra vez con su correo no cambia nada', async () => {
  const antes = await q('select * from doctores'), r = await registrar({ ...REG, nombre: 'Otra Persona Distinta', cedula: '7654321', whatsapp: '5500000000' });
  esperar(JSON.stringify(r) === '{"ok":true}' && JSON.stringify(antes) === JSON.stringify(await q('select * from doctores')), r);
});
await falla('la liga sirve una sola vez', () => pag('select doctor_activar($1, $2)', [liga, CLAVE]), 'ya se usó o venció');
await ok('entra con su correo (en mayúsculas también) y su contraseña', async () => { const r = await entrar('LAURA@ejemplo.mx ', CLAVE, true); esperar(r.ok && new Date(r.vence) > Date.now() + 29 * 864e5, r); });
await ok('8 contraseñas malas: espera 15 minutos aunque luego escriba la buena; después vuelve a entrar', async () => {
  for (let i = 1; i <= 8; i++) { const r = await entrar(REG.correo, 'mala-mala-mala'); esperar(JSON.stringify(r) === '{"ok":false}', { i, r }); }
  esperar(await uno('select bloqueado_hasta > now() from doctores where id = $1', [LAURA]) && !(await entrar(REG.correo, CLAVE)).ok, 'entró bloqueado');
  await q(`update doctores set bloqueado_hasta = now() - interval '1 second'`); esperar((await entrar(REG.correo, CLAVE)).ok, 'no entró');
});
await ok('no se puede averiguar qué correos existen: misma respuesta y mismo trabajo en todos los casos', async () => {
  const tarda = async (correo, clave) => { let r, m = Infinity; for (let i = 0; i < 3; i++) { const a = performance.now(); r = await entrar(correo, clave); m = Math.min(m, performance.now() - a); } esperar(JSON.stringify(r) === '{"ok":false}', r); return m; };
  const base = await tarda(REG.correo, 'mala-mala-mala');
  await q(`update doctores set bloqueado_hasta = now() + interval '1 hour', intentos = 0`); const bloqueado = await tarda(REG.correo, CLAVE);
  await q(`update doctores set bloqueado_hasta = null`); const larga = await tarda(REG.correo, 'x'.repeat(100)), nadie = await tarda('nadie@ejemplo.mx', CLAVE), nadieLarga = await tarda('nadie@ejemplo.mx', 'x'.repeat(100));
  await q(`update doctores set intentos = 0`);
  esperar([bloqueado, larga, nadie, nadieLarga].every((x) => x > base / 3 && x < base * 3), { base, bloqueado, larga, nadie, nadieLarga });
});

// ---------- Precio y pedidos ----------
const inicio = (t = token) => pag('select doctor_inicio($1)', [t]);
let n = 0; const nuevoId = () => `20000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const subir = async (id, nombre) => { const r = `doctores/${id}/${nombre}`; await q(`insert into storage.objects (bucket_id, name) values ('expedientes', $1)`, [r]); return r; };
const PIE = { arco: 'medio', cuna: 'interna', cuna_largo: 'corrida', cuna_mm: '4', barra: true, descarga: 'antepie', herradura: false, alza_mm: '' };
const DATOS = { cliente: { nombre: 'Cliente De Prueba', edad: '45', sexo: 'Mujer', peso_kg: '70.5', estatura_cm: '165' }, talla: '25.5', uso: 'Caminar', calzado: 'Tenis', permiso: true,
  receta: { derecho: PIE, izquierdo: { arco: 'alto', alza_mm: '6' }, densidad: 'intermedia', indicaciones: 'Descargar el primer dedo.\nRevisar en un mes.' },
  envio: { a: 'consultorio', direccion: DIR } };
// Como la página: manda el precio que ve el doctor y de qué pantalla salió. Con {total: …} o {pantalla: …} en los datos, manda esos.
const PANTALLA = 'aaaaaaaaaaaa'; let cuantas = 0; const otraPantalla = () => (++cuantas).toString(16).padStart(12, '0');
const crear = async (id, d = DATOS, a = {}, prod = 'clasica', t = token) => pag('select doctor_crear_pedido($1, $2, $3, $4, $5)', [t, id, prod, { total: await uno('select doctor_precio($1)', [prod]), pantalla: PANTALLA, ...d }, a]);
const fila = async (id) => (await q('select * from pedidos where id = $1', [id]))[0];
// Lo que hace el panel: lee el pedido (con su versión) y decide sobre eso.
const version = async (id) => ((await srv('select doctores_panel()')).pedidos.find((p) => p.id === id) || {}).version;
const receta = async (id, a, nota = null, v) => srv('select doctor_receta($1, $2, $3, $4)', [id, a, nota, v === undefined ? await version(id) : v]);
await ok('entra a su cuenta: sin precio todavía, y ve el precio al público', async () => {
  const r = await inicio(); esperar(r.precios.clasica === null && r.precios.deportiva === null && r.publico.clasica === 1598 && r.pedidos.length === 0 && r.doctor.nombre === REG.nombre, r);
  esperar(!JSON.stringify(r).includes('hash'), 'trae huellas');
});
await falla('sin precio de doctor no se puede pedir', () => crear(nuevoId()), 'no hay precio de doctor');
await falla('el precio de doctor solo acepta números', () => q(`update ajustes set valor = 'mil' where clave = 'doctor_precio_clasica'`), 'ajustes_doctor_precio_valido');
await falla('ni un precio de $0', () => q(`update ajustes set valor = '0' where clave = 'doctor_precio_clasica'`), 'ajustes_doctor_precio_valido');
await q(`update ajustes set valor = '999' where clave = 'doctor_precio_clasica'`);
await ok('el precio de doctor no sale en lo que lee la página sin sesión', async () => { const r = JSON.stringify(await pag('select ajustes_publicos()')); esperar(!r.includes('doctor') && !r.includes('999'), r); });
await falla('el producto que sigue sin precio no se puede pedir', () => crear(nuevoId(), DATOS, {}, 'deportiva'), 'no hay precio de doctor');
await falla('un producto que no es para doctores', () => crear(nuevoId(), DATOS, {}, 'sandalia'), 'no hay precio de doctor');
const P1 = nuevoId();
await ok('crea el pedido: precio de doctor, espera la receta, contacto = doctor y diseño = su cliente', async () => {
  const a = { 'receta-a1': await subir(P1, 'receta-a1.pdf'), 'pie-b2': await subir(P1, 'pie-b2.jpg') };
  const r = await crear(P1, DATOS, a), p = await fila(P1);
  esperar(r.etapa === 'por_pagar' && r.total === 999 && JSON.stringify(r.archivos) === '[{"pdf":false,"clave":"pie-b2"},{"pdf":true,"clave":"receta-a1"}]' && r.se_puede_corregir && r.se_puede_cancelar, r);
  esperar(p.canal === 'doctor' && p.doctor === LAURA && p.estado === 'esperando_receta' && p.receta_estado === 'por_revisar' && p.precio_mxn === 999 && !p.gratis && !p.pagado && p.promo === null, p);
  esperar(p.nombre === REG.nombre && p.whatsapp === '5512345678' && p.correo === 'laura@ejemplo.mx', p);
  esperar(p.datos.nombre === 'Cliente De Prueba' && p.datos.medidas.talla_mx === '25.5' && p.datos.peso_kg === 70.5, p.datos);
  esperar(p.datos.entrega.para === 'consultorio' && p.datos.entrega.recibe === REG.nombre && p.datos.entrega.telefono === '5512345678', p.datos.entrega);
});
await ok('la receta en palabras dice lo de cada pie', async () => {
  const t = (await fila(P1)).datos.receta.texto;
  esperar(t === 'Pie derecho: arco medio, cuña interna corrida de 4 mm, barra metatarsal, descarga en antepié. Pie izquierdo: arco alto, alza de talón de 6 mm. Densidad: intermedia. Indicaciones: Descargar el primer dedo.\nRevisar en un mes.', t);
});
await ok('si el precio cambió con la página abierta, no se registra: primero se le enseña el nuevo', async () => {
  const id = nuevoId(); for (const total of [998, '998', null, 'x']) { const r = await crear(id, { ...DATOS, total }); esperar(JSON.stringify(r) === '{"falta":"precio","precio":999}' && !(await fila(id)), { total, r }); }
  esperar((await crear(id, { ...DATOS, total: '999' })).total === 999, 'con el precio de ahora no lo registró');
  await q(`update ajustes set valor = '1050' where clave = 'doctor_precio_clasica'`);
  const r = await crear(id, { ...DATOS, talla: '27', total: 999 }); esperar(r.total === 999 && r.talla === '27', r);   // reenvío de uno ya registrado: conserva su precio
  await q(`update ajustes set valor = '999' where clave = 'doctor_precio_clasica'`); await q('delete from pedidos where id = $1', [id]);
});
const A1 = { 'receta-a1': `doctores/${P1}/receta-a1.pdf`, 'pie-b2': `doctores/${P1}/pie-b2.jpg` };
await ok('mandar el mismo pedido dos veces no crea otro ni cambia nada', async () => {
  const antes = await fila(P1), r = await crear(P1, DATOS, A1); esperar(await uno(`select count(*)::int from pedidos where canal = 'doctor'`) === 1, 'duplicó');
  esperar(r.id === P1 && JSON.stringify(antes) === JSON.stringify(await fila(P1)), 'cambió');
});
await ok('si se perdió la respuesta y el doctor cambió algo antes de reenviar, queda lo último', async () => {
  const id = nuevoId(), a = { 'receta-a1': await subir(id, 'receta-a1.jpg'), 'receta-b2': await subir(id, 'receta-b2.jpg') }; await crear(id, DATOS, a);
  const r = await crear(id, { ...DATOS, talla: '28', receta: { ...DATOS.receta, izquierdo: { arco: 'bajo' } } }, { 'receta-b2': a['receta-b2'], 'receta-c3': await subir(id, 'receta-c3.pdf') });
  esperar(r.talla === '28' && r.receta_texto.includes('Pie izquierdo: arco bajo') && r.archivos.map((x) => x.clave).join() === 'receta-b2,receta-c3' && r.receta_estado === 'por_revisar', r);
  await falla('reenviarlo como otra plantilla lo dice en vez de callarse', () => crear(id, DATOS, a, 'deportiva'), 'ya se había registrado como Plantilla Clásica');
  await receta(id, 'aceptar'); await falla('reenviar cambios cuando ya se aceptó la receta también lo dice', () => crear(id, { ...DATOS, talla: '30' }, a), 'ya no se puede cambiar');
  await ok('y reenviar lo mismo sigue contestando bien', async () => { const f = await crear(id, { ...DATOS, talla: '28', receta: { ...DATOS.receta, izquierdo: { arco: 'bajo' } } }, { 'receta-b2': null, 'receta-c3': null }); esperar(f.receta_estado === 'aceptada', f); });
  await q('delete from pedidos where id = $1', [id]);
});
await ok('a la casa del cliente: va a nombre de quien recibe', async () => {
  const id = nuevoId(); await crear(id, { ...DATOS, envio: { a: 'cliente', recibe: 'Pedro Recibe', telefono: '33 1111 2222', direccion: { ...DIR, ciudad: 'Guadalajara' } } });
  const e = (await fila(id)).datos.entrega; esperar(e.para === 'cliente' && e.recibe === 'Pedro Recibe' && e.telefono === '3311112222' && e.ciudad === 'Guadalajara', e);
});
await ok('en el consultorio, el teléfono de quien recibe solo se cambia por el del doctor si viene vacío', async () => {
  const con = async (telefono) => { const id = nuevoId(), r = await crear(id, { ...DATOS, envio: { ...DATOS.envio, recibe: 'Lucía Recepción', telefono } }); await q('delete from pedidos where id = $1', [id]); return r.entrega.telefono; };
  esperar(await con('') === '5512345678' && await con('  ') === '5512345678' && await con(undefined) === '5512345678', 'vacío no usa el del doctor'); esperar(await con('55 8888 7777') === '5588887777', 'cambió el bueno');
  for (const t of ['55 1234 567', '55 8888 7777 ext 12', 'recepción']) await falla(`no cambia «${t}» sin avisar`, () => con(t), 'Escribe a 10 números el teléfono de quien recibe el paquete.');
});
for (const [que, d, a, msj] of [
  ['sin nombre del cliente', { ...DATOS, cliente: { ...DATOS.cliente, nombre: '' } }, {}, 'nombre completo de tu cliente'], ['sin edad', { ...DATOS, cliente: { ...DATOS.cliente, edad: '' } }, {}, 'la edad'],
  ['con un peso imposible', { ...DATOS, cliente: { ...DATOS.cliente, peso_kg: '900' } }, {}, 'Peso de tu cliente'], ['sin talla', { ...DATOS, talla: '' }, {}, 'talla de calzado'],
  ['sin permiso del cliente', { ...DATOS, permiso: false }, {}, 'te dio permiso'], ['sin receta', { ...DATOS, receta: {} }, {}, 'Falta la receta'],
  ['sin dirección', { ...DATOS, envio: { a: 'consultorio' } }, {}, 'la calle'], ['a casa sin quién recibe', { ...DATOS, envio: { a: 'cliente', direccion: DIR } }, {}, 'quién recibe'],
  ['con una cuña de 90 mm', { ...DATOS, receta: { ...DATOS.receta, derecho: { ...PIE, cuna_mm: '90' } } }, {}, 'Pie derecho. Altura de la cuña en mm: escribe un número entre 1 y 12.'],
  ['con un alza de 40 mm en el izquierdo', { ...DATOS, receta: { ...DATOS.receta, izquierdo: { arco: 'alto', alza_mm: '40' } } }, {}, 'Pie izquierdo. Alza del talón en mm: escribe un número entre 1 y 20.'],
  ['con la misma medida mala en los dos', { ...DATOS, receta: { ...DATOS.receta, derecho: { alza_mm: '40' }, izquierdo: { alza_mm: '40' } } }, {}, 'Los dos pies. Alza del talón en mm'],
  ['con un archivo de otro pedido', DATOS, { 'receta-a1': `doctores/${P1}/receta-a1.pdf` }, 'no es una foto'], ['con un archivo que no subió', DATOS, { 'receta-a1': 'ID/receta-zz.pdf' }, 'no terminó de subir'],
  ['con un archivo raro', DATOS, { 'receta-a1': 'ID/x.html' }, 'no es una foto'], ['con una ruta con ..', DATOS, { 'receta-a1': 'ID/../x.pdf' }, 'no es una foto']])
  await falla(`no crea un pedido ${que}`, () => { const id = nuevoId(); return crear(id, d, Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.replace(/^ID/, 'doctores/' + id)]))); }, msj);
await ok('con solo la foto de la receta basta', async () => {
  const id = nuevoId(), r = await crear(id, { ...DATOS, receta: {} }, { 'receta-a1': await subir(id, 'receta-a1.jpg') }); esperar(r.receta_texto === 'No marcó ajustes: lee sus indicaciones o los archivos que subió.', r);
});

// ---------- Otro doctor y sesiones ----------
await registrar({ ...REG, nombre: 'Dr. Mario Prueba Dos', cedula: '87654321', correo: 'mario@ejemplo.mx', whatsapp: '5599998888' });
const MARIO = await uno(`select id from doctores where correo = 'mario@ejemplo.mx'`);
const tMario = (await pag('select doctor_activar($1, $2)', [(await decidir(MARIO, 'aprobar')).liga.split('=')[1], CLAVE])).token;
await ok('un doctor no ve los pedidos de otro', async () => { esperar((await inicio(tMario)).pedidos.length === 0 && (await inicio()).pedidos.length === 3, 'mezcló'); });
await falla('ni los corrige', () => pag('select doctor_corregir_pedido($1, $2, $3, $4)', [tMario, P1, DATOS, {}]), 'No encontramos');
await falla('ni los cancela', () => pag('select doctor_cancelar_pedido($1, $2)', [tMario, P1]), 'No encontramos');
await falla('ni usa su número de pedido', () => crear(P1, DATOS, {}, 'clasica', tMario), 'No se pudo registrar');
await falla('una sesión inventada no sirve', () => inicio('a'.repeat(64)), 'SESION_VENCIDA');
await falla('ni una vacía', () => inicio(null), 'SESION_VENCIDA');
await ok('suspender cierra sus sesiones y ya no entra', async () => {
  await decidir(MARIO, 'suspender', 'prueba'); let m = ''; try { await inicio(tMario); } catch (e) { m = e.message; } esperar(m.startsWith('SESION_VENCIDA'), m);
  esperar((await entrar('mario@ejemplo.mx', CLAVE)).ok === false, 'entró');
});
await ok('aprobarlo de nuevo no revive su contraseña vieja; crea otra con la liga, y «olvidó su contraseña» no la borra', async () => {
  const activa = async (r, clave) => (await pag('select doctor_activar($1, $2)', [r.liga.split('=')[1], clave])).ok, OTRA = 'otra-clave-de-prueba';
  for (const accion of ['suspender', 'rechazar']) {   // MARIO ya está suspendido; después se rechaza desde una pestaña vieja
    if (accion === 'rechazar') await decidir(MARIO, 'rechazar');
    const r = await decidir(MARIO, 'aprobar'); esperar(!(await entrar('mario@ejemplo.mx', CLAVE)).ok && !(await entrar('mario@ejemplo.mx', OTRA)).ok && !(await ficha('mario@ejemplo.mx')).tiene_clave, accion + ': la vieja volvió a servir');
    esperar(await activa(r, OTRA) && (await entrar('mario@ejemplo.mx', OTRA)).ok, accion + ': la liga nueva no sirve');
  }
  await falla('aprobar a uno ya aprobado (dos pestañas, doble toque) da el error de siempre', () => decidir(MARIO, 'aprobar'), 'ya está aprobado');
  esperar((await entrar('mario@ejemplo.mx', OTRA)).ok, 'aprobar dos veces le borró su contraseña');
  const l = await decidir(MARIO, 'liga'); esperar((await entrar('mario@ejemplo.mx', OTRA)).ok, 'la liga le borró su contraseña'); esperar(await activa(l, CLAVE) && (await entrar('mario@ejemplo.mx', CLAVE)).ok, 'la liga de olvidó no sirve');
});
await ok('una sesión vencida no sirve y salir la cierra', async () => {
  const t = (await entrar(REG.correo, CLAVE)).token; await q(`update doctor_sesiones set vence = now() - interval '1 minute' where token_hash = doctor_huella($1)`, [t]);
  let m = ''; try { await inicio(t); } catch (e) { m = e.message; } esperar(m.startsWith('SESION_VENCIDA'), 'venció y sirvió');
  const t2 = (await entrar(REG.correo, CLAVE)).token; await pag('select doctor_salir($1)', [t2]); m = ''; try { await inicio(t2); } catch (e) { m = e.message; } esperar(m.startsWith('SESION_VENCIDA'), 'salió y sirvió');
});

// ---------- Receta y pago: cuándo entra a diseño ----------
const estado = async (id) => (await fila(id)).estado;
const suVersion = async (id) => ((await inicio()).pedidos.find((p) => p.id === id) || {}).version;   // la que tiene la página al abrir el pedido
const corregir = async (id, d = DATOS, a = {}, v) => pag('select doctor_corregir_pedido($1, $2, $3, $4, $5)', [token, id, { pantalla: otraPantalla(), ...d }, a, v === undefined ? await suVersion(id) : v]);
const folio = async (id) => (await fila(id)).folio;
await ok('devolver la receta: el doctor ve la nota, la corrige y vuelve a revisión; conserva sus archivos', async () => {
  let m = ''; try { await receta(P1, 'devolver'); } catch (e) { m = e.message; } esperar(m.includes('qué debe corregir'), m);
  await receta(P1, 'devolver', 'La foto está borrosa'); let r = (await inicio()).pedidos.find((p) => p.id === P1); esperar(r.etapa === 'corregir_receta' && r.nota === 'La foto está borrosa', r);
  m = ''; try { await receta(P1, 'aceptar'); } catch (e) { m = e.message; } esperar(m.includes('Falta que el doctor corrija'), m);
  r = await corregir(P1, { ...DATOS, talla: '26' }, { 'receta-a1': null, 'pie-b2': null, 'receta-c3': await subir(P1, 'receta-c3.jpg') }); esperar(r.receta_estado === 'por_revisar' && r.talla === '26' && r.archivos.length === 3 && r.nota === null, r);
  esperar((await fila(P1)).archivos['receta-a1'] === A1['receta-a1'], 'perdió la ruta del que ya estaba');
  r = await corregir(P1, { ...DATOS, talla: '26' }, null); esperar(r.archivos.length === 3, 'sin lista de archivos quedan los que estaban');
});
await ok('con 10 archivos puede quitar uno ilegible y subir otro', async () => {
  const id = nuevoId(), a = {}; for (let i = 0; i < 10; i++) a['receta-n' + i] = await subir(id, `receta-n${i}.jpg`);
  await crear(id, DATOS, a); await receta(id, 'devolver', 'La primera no se lee'); const nuevo = await subir(id, 'receta-z9.jpg');
  await falla('11 archivos no', () => corregir(id, DATOS, { ...a, 'receta-z9': nuevo }), 'hasta 10 archivos');
  delete a['receta-n0']; const r = await corregir(id, DATOS, { ...Object.fromEntries(Object.keys(a).map((k) => [k, null])), 'receta-z9': nuevo });
  esperar(r.archivos.length === 10 && !r.archivos.some((x) => x.clave === 'receta-n0'), r.archivos); await q('delete from pedidos where id = $1', [id]);
});
await ok('desde una pantalla vieja no borra lo que ya corrigió en otra, ni se va sin leer la nota', async () => {
  const id = nuevoId(), a = { 'receta-a1': await subir(id, 'receta-a1.jpg') }; await crear(id, DATOS, a); const vieja = await suVersion(id);
  const buena = { ...DATOS, talla: '28', receta: { ...DATOS.receta, indicaciones: 'CORREGIDO: descarga en el otro pie' } }, arch = { 'receta-a1': null, 'receta-b2': await subir(id, 'receta-b2.jpg') };
  await corregir(id, buena, arch);
  await ok('si no le llegó la respuesta y vuelve a tocar, contesta bien', async () => { const r = await corregir(id, buena, { ...arch, 'receta-b2': `doctores/${id}/receta-b2.jpg` }, vieja); esperar(r.talla === '28' && r.receta_estado === 'por_revisar' && !r.falta, r); });
  await falla('desde la pantalla vieja no pisa lo nuevo', () => corregir(id, { ...DATOS, calzado: 'Botas' }, { 'receta-a1': null }, vieja), 'desde otra pantalla');
  await falla('ni si cuenta con un archivo que ya quitó', async () => { const v = await suVersion(id); await corregir(id, buena, { 'receta-a1': null }); await corregir(id, buena, arch, v); }, 'desde otra pantalla');
  await falla('ni sin decir cuál tenía', () => corregir(id, DATOS, null, null), 'desde otra pantalla');
  const abierta = await suVersion(id); await receta(id, 'devolver', 'La talla no coincide'); const r = await corregir(id, { ...buena, calzado: 'Botas' }, null, abierta);
  esperar(r.falta === 'leer_nota' && r.pedido.nota === 'La talla no coincide' && (await fila(id)).receta_estado === 'devuelta' && (await fila(id)).datos.actividad.calzado === 'Tenis', r);
  const s = await corregir(id, { ...buena, calzado: 'Botas' }, null, r.pedido.version); esperar(s.receta_estado === 'por_revisar' && s.calzado === 'Botas' && s.nota === null, s);
  await receta(id, 'devolver', 'Confírmala'); const t = await corregir(id, { ...buena, calzado: 'Botas' }, null); esperar(t.receta_estado === 'por_revisar', 'guardar sin cambios después de leer la nota también cuenta');
  await receta(id, 'devolver', 'Otra vez'); await falla('un reenvío del pedido nuevo tampoco se salta la nota', () => crear(id, { ...buena, talla: '31' }, arch), 'ya no se puede cambiar');
  await q('delete from pedidos where id = $1', [id]);
});
await ok('un pedido nuevo que se reenvía desde la pantalla vieja no borra lo que después corrigió en otra', async () => {
  const id = nuevoId(); await crear(id); await receta(id, 'devolver', 'La cuña va en el otro pie'); const buena = { ...DATOS, talla: '28', receta: { ...DATOS.receta, indicaciones: 'CORREGIDA: cuña en el pie izquierdo' } }; await corregir(id, buena);
  await falla('lo dice en vez de pisarlo', () => crear(id), 'desde otra pantalla'); await falla('también si la página no dice de qué pantalla salió', () => crear(id, { ...DATOS, pantalla: null }), 'desde otra pantalla');
  esperar((await fila(id)).datos.medidas.talla_mx === '28' && (await fila(id)).datos.receta.indicaciones.startsWith('CORREGIDA'), 'lo pisó'); await q('delete from pedidos where id = $1', [id]);
});
await ok('si se cortó al guardar cambios y agrega algo más en la misma pantalla, se guarda', async () => {
  const id = nuevoId(), misma = { ...DATOS, pantalla: 'bbbbbbbbbbbb' }; await crear(id); const v0 = await suVersion(id); await corregir(id, { ...misma, talla: '27' }, { 'receta-a1': await subir(id, 'receta-a1.jpg') }, v0);   // se guardó, no llegó la respuesta
  let r = await corregir(id, { ...misma, talla: '27', calzado: 'Botas' }, {}, v0); esperar(r.calzado === 'Botas' && r.archivos.length === 0 && r.receta_estado === 'por_revisar', r);
  await receta(id, 'devolver', 'Falta la firma'); r = await corregir(id, { ...misma, talla: '27', calzado: 'Zapato' }, {}, v0); esperar(r.falta === 'leer_nota' && r.pedido.nota === 'Falta la firma', r);
  r = await corregir(id, { ...misma, talla: '27', calzado: 'Zapato' }, {}, r.pedido.version); esperar(r.calzado === 'Zapato', r); await receta(id, 'aceptar');
  r = await corregir(id, { ...misma, talla: '27', calzado: 'Zapato' }, {}, v0); esperar(r.receta_estado === 'aceptada' && !r.falta, 'ya aceptada, repetir lo mismo que sí se guardó contesta bien');
  await falla('pero ya no se cambia', () => corregir(id, { ...misma, talla: '29' }, {}, v0), 'Ya aceptamos la receta'); await q('delete from pedidos where id = $1', [id]);
});
await ok('nadie acepta una receta distinta de la que leyó', async () => {
  const id = nuevoId(); await crear(id); const leida = await version(id); await corregir(id, { ...DATOS, talla: '29' });
  await falla('si el doctor la cambió mientras tanto, no se acepta', () => receta(id, 'aceptar', null, leida), 'cambió mientras lo revisabas');
  await falla('sin versión tampoco', () => receta(id, 'aceptar', null, null), 'cambió mientras lo revisabas');
  await receta(id, 'aceptar'); esperar((await fila(id)).receta_estado === 'aceptada', 'no aceptó la buena');
  await falla('ya aceptada, el doctor no la cambia', () => corregir(id), 'Ya aceptamos la receta');
  await receta(id, 'devolver', 'Pidió cambiar la talla'); esperar((await corregir(id, { ...DATOS, talla: '30' })).talla === '30', 'regresada no se puede corregir');
  await q('delete from pedidos where id = $1', [id]);
});
await ok('aceptada sin pagar: NO entra a diseño; al pagar, sí', async () => {
  await receta(P1, 'aceptar'); esperar(await estado(P1) === 'esperando_receta', 'entró sin pagar');
  esperar(!(await q(`select id from pedidos where estado = 'nuevo'`)).some((p) => p.id === P1), 'el programa de fichas lo tomaría');
  await srv(`select marcar_pagado($1, 'transferencia', 'x')`, [await folio(P1)]); esperar(await estado(P1) === 'nuevo', await estado(P1));
  esperar((await inicio()).pedidos.find((p) => p.id === P1).etapa === 'en_diseno', 'etapa');
});
await ok('pagada sin aceptar: NO entra a diseño; al aceptar, sí', async () => {
  const id = nuevoId(); await crear(id); await srv(`select marcar_pagado($1)`, [await folio(id)]); esperar(await estado(id) === 'esperando_receta', 'entró sin revisar');
  esperar((await inicio()).pedidos.find((p) => p.id === id).etapa === 'revisando_receta', 'etapa'); await receta(id, 'aceptar'); esperar(await estado(id) === 'nuevo', await estado(id));
});
await falla('ya en diseño, el doctor no la cambia', () => corregir(P1), 'ya entró a diseño');
await falla('ni la cancela', () => pag('select doctor_cancelar_pedido($1, $2)', [token, P1]), 'ya tiene un pago');
await falla('ni se devuelve', () => receta(P1, 'devolver', 'x'), 'ya entró a diseño');
await ok('un pedido sin pagar sí se cancela', async () => {
  const id = nuevoId(); await crear(id); const r = await pag('select doctor_cancelar_pedido($1, $2)', [token, id]); esperar(r.etapa === 'cancelado' && r.liga_pago === null, r);
});
await falla('con un cobro en camino (OXXO) no se cancela', async () => {
  const id = nuevoId(); await crear(id); await q(`insert into pagos (pedido, proveedor, prueba, monto_mxn, estado) values ($1, 'mercadopago', false, 999, 'pendiente')`, [id]);
  await pag('select doctor_cancelar_pedido($1, $2)', [token, id]);
}, 'ya tiene un pago');
await ok('con una liga de pago abierta no se cancela; si ya venció, sí', async () => {
  const id = nuevoId(); await crear(id); await q(`insert into pagos (pedido, proveedor, prueba, monto_mxn, estado, vence) values ($1, 'paypal', false, 999, 'creado', now() + interval '1 hour')`, [id]);
  esperar(!(await inicio()).pedidos.find((p) => p.id === id).se_puede_cancelar, 'ofrece cancelar');
  await falla('ni a la fuerza', () => pag('select doctor_cancelar_pedido($1, $2)', [token, id]), 'ya tiene un pago');
  await q(`update pagos set vence = now() - interval '1 minute' where pedido = $1`, [id]); esperar((await pag('select doctor_cancelar_pedido($1, $2)', [token, id])).etapa === 'cancelado', 'no canceló');
});
await ok('con la liga de Mercado Pago todavía viva no se cancela: ni con la tarjeta rechazada, ni vencida antes de 6 días', async () => {
  const id = nuevoId(), puede = async () => (await inicio()).pedidos.find((p) => p.id === id).se_puede_cancelar; await crear(id);
  await q(`insert into pagos (pedido, proveedor, prueba, monto_mxn, estado, orden, vence) values ($1, 'mercadopago', false, 999, 'fallido', 'ORD-P', now() + interval '71 hours')`, [id]); esperar(!(await puede()), 'tarjeta rechazada');
  for (const e of ['creado', 'vencido']) { await q(`update pagos set estado = $2, vence = now() - interval '1 day', creado = now() - interval '4 days' where pedido = $1`, [id, e]); esperar(!(await puede()), e); }
  await q(`update pagos set creado = now() - interval '7 days', vence = now() - interval '4 days' where pedido = $1`, [id]); esperar(await puede(), 'ya no cobra y no deja');
  await q(`update pagos set estado = 'fallido', vence = now() + interval '71 hours' where pedido = $1`, [id]); esperar(!(await puede()), 'la liga se abrió hoy, aunque el primer intento sea de hace 7 días');
  await q(`update pagos set creado = now(), orden = null, estado = 'fallido' where pedido = $1`, [id]); esperar(await puede(), 'nunca se abrió la liga y no deja'); await q('delete from pagos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
const enPanel = async (id) => (await srv('select doctores_panel()')).pedidos.find((p) => p.id === id), suyo = async (id) => (await inicio()).pedidos.find((p) => p.id === id);
const cobro = async (id, orden) => { const r = await srv(`select pago_abrir($1, 'mercadopago', false)`, [id]); await srv(`select pago_guardar_liga($1, $2, 'https://mp.ejemplo/checkout/x', now() + interval '71 hours')`, [r.intento, orden]); };
const aplicar = async (orden, e, id, pago) => srv(`select pago_aplicar($1, $2, $3, 'MXN', 999, $4, 'oxxo')`, [orden, e, await folio(id), pago]);
await ok('el doctor y el panel ven si su pago está en proceso o por revisar', async () => {
  const id = nuevoId(), ve = async () => { const a = (await suyo(id)).pago, b = (await enPanel(id)).pago; esperar(a === b, { a, b }); return a; }; await crear(id); esperar(await ve() === null, 'sin cobro');
  await cobro(id, 'ORD-VE'); esperar(await ve() === null, 'abrir la liga no es pagar'); await aplicar('ORD-VE', 'pendiente', id, 0); esperar(await ve() === 'en_proceso' && (await suyo(id)).etapa === 'por_pagar', 'ficha de OXXO');
  await q(`update pagos set estado = 'revisar' where orden = 'ORD-VE'`); esperar(await ve() === 'en_revision', 'por revisar'); await q(`insert into pagos (pedido, proveedor, prueba, monto_mxn, estado, orden) values ($1, 'paypal', false, 999, 'pendiente', 'PP-VE')`, [id]); esperar(await ve() === 'en_revision', 'por revisar cuenta más que otro en proceso');
  await q(`update pagos set estado = 'vencido' where pedido = $1`, [id]); esperar(await ve() === null, 'la ficha venció'); await q(`update pagos set estado = 'pendiente' where orden = 'ORD-VE'`); await aplicar('ORD-VE', 'pagado', id, 999); esperar(await ve() === null && (await suyo(id)).pagado, 'ya pagado');
  await q('delete from pagos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
await ok('el dueño cancela un pedido que no ha entrado a diseño; con una ficha de OXXO viva ya no se puede pagar, y si la pagan queda por revisar', async () => {
  const id = nuevoId(); await crear(id); await cobro(id, 'ORD-CAN'); await aplicar('ORD-CAN', 'pendiente', id, 0); esperar(!(await suyo(id)).se_puede_cancelar, 'el doctor no lo cancela solo'); const leida = await version(id); await corregir(id, { ...DATOS, talla: '27' });
  await falla('si el pedido cambió mientras lo leía, no lo cancela', () => receta(id, 'cancelar', null, leida), 'cambió mientras lo revisabas'); await falla('ni sin decir qué leyó', () => receta(id, 'cancelar', null, null), 'cambió mientras lo revisabas');
  const r = await receta(id, 'cancelar'); esperar(r.estado === 'cancelado' && r.pagado === false, r); const s = await suyo(id); esperar(s.etapa === 'cancelado' && s.liga_pago === null && !(await enPanel(id)), s);
  await falla('dos veces no', () => receta(id, 'cancelar', null, leida), 'está cancelado');
  esperar((await srv('select pago_ver($1, false)', [id])).situacion === 'cancelado', 'la página de pago lo cobraría'); const cuantos = await uno('select count(*)::int from pagos where pedido = $1', [id]);
  for (const p of ['mercadopago', 'paypal']) esperar((await srv(`select pago_abrir($1, $2, false)`, [id, p])).situacion === 'cancelado', p + ' abrió un cobro'); esperar(await uno('select count(*)::int from pagos where pedido = $1', [id]) === cuantos, 'abrió otro cobro');
  const x = await aplicar('ORD-CAN', 'pagado', id, 999), p = await fila(id); esperar(x.estado === 'revisar' && /pagó un pedido cancelado/.test(x.aviso) && p.estado === 'cancelado' && !p.pagado, { x, e: p.estado });
  esperar((await uno(`select pago from panel_pagos where folio = $1`, [p.folio])).startsWith('REVISAR: '), 'panel_pagos no lo dice'); await q('delete from pagos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
await ok('también ya pagado o con la receta aceptada; el dinero queda por devolver y devolverlo no lo reactiva', async () => {
  const id = nuevoId(); await crear(id); await cobro(id, 'ORD-PAG'); await aplicar('ORD-PAG', 'pagado', id, 999); await receta(id, 'devolver', 'Falta la firma'); const r = await receta(id, 'cancelar'); esperar(r.estado === 'cancelado' && r.pagado === true, r);
  esperar(/^REVISAR: .*este cobro no se ha devuelto/.test(await uno(`select pago from panel_pagos where folio = $1`, [r.folio])), 'no recuerda devolverlo'); await aplicar('ORD-PAG', 'devuelto', id, 0);
  const p = await fila(id); esperar(p.estado === 'cancelado' && !p.pagado && await uno(`select pago from panel_pagos where folio = $1`, [r.folio]) === 'cancelado', p.estado); await q('delete from pagos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
  const b = nuevoId(); await crear(b); await receta(b, 'aceptar'); esperar((await receta(b, 'cancelar')).estado === 'cancelado', 'aceptada sin pagar'); await q('delete from pedidos where id = $1', [b]);
});
await ok('cuando ya entró a diseño no se cancela desde ahí', async () => {
  const id = nuevoId(); await crear(id); await srv('select marcar_pagado($1)', [await folio(id)]); await receta(id, 'aceptar'); await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ($1, 1, 'en_cola_diseno', false, '[]', '{}')`, [id]);
  for (const e of ['nuevo', 'ficha_lista', 'requiere_revision', 'error_ficha', 'stl_listo']) { await q('update pedidos set estado = $2 where id = $1', [id, e]); await falla('en ' + e, () => receta(id, 'cancelar'), 'ya entró a diseño'); }
  await q('delete from disenos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
await ok('reactivar uno cancelado, o ponerlo en «nuevo» a mano, no se salta la revisión ni el pago', async () => {
  const id = nuevoId(); await crear(id); await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]);
  await q(`update pedidos set estado = 'nuevo' where id = $1`, [id]); esperar(await estado(id) === 'esperando_receta', 'entró sin receta ni pago');
  await srv('select marcar_pagado($1)', [await folio(id)]); await q(`update pedidos set estado = 'nuevo' where id = $1`, [id]); esperar(await estado(id) === 'esperando_receta', 'entró sin aceptar');
  await receta(id, 'aceptar'); esperar(await estado(id) === 'nuevo', 'aceptada y pagada no entró');
  await q(`update pedidos set pagado = false where id = $1`, [id]); esperar(await estado(id) === 'esperando_receta', 'le devolvieron el dinero y se quedó en la fila de diseño');
  await srv('select marcar_pagado($1)', [await folio(id)]); esperar(await estado(id) === 'nuevo', 'pagado otra vez no volvió');
  await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]);
});

// ---------- La liga de pago cobra el precio de doctor ----------
await ok('la liga de pago es la del pedido y el servicio de pagos cobra el precio de doctor', async () => {
  await q(`update ajustes set valor = 'https://pagos.ejemplo.mx/' where clave = 'pagos_url'`);
  const id = nuevoId(), r = await crear(id); esperar(r.liga_pago === 'https://pagos.ejemplo.mx/pagar/' + id, r.liga_pago);
  const v = await srv('select pago_ver($1, false)', [id]); esperar(JSON.stringify(v).includes('999') && !JSON.stringify(v).includes('1598') && v.canal === 'doctor', v);
  esperar((await srv(`select pago_ver('10000000-0000-4000-8000-000000000001', false)`)).canal === 'pagina', 'canal de uno de la página');
  await srv(`select pago_abrir($1, 'mercadopago', false)`, [id]); esperar(await uno('select monto_mxn from pagos where pedido = $1', [id]) === 999, 'cobraría otro monto');
});
await ok('cambiar el precio después no cambia los pedidos ya hechos', async () => {
  await q(`update ajustes set valor = '1100' where clave = 'doctor_precio_clasica'`); esperar((await fila(P1)).total_mxn === 999, 'cambió');
  const id = nuevoId(); esperar((await crear(id)).total === 1100, 'el nuevo no lo usa');
});
await ok('un código de cortesía no aplica a un pedido de doctor, y no se gasta', async () => {
  await q(`select crear_cortesia('MANZANAVERDE', 5, null, 'general')`); const id = nuevoId(); await crear(id); let m = '';
  try { await pag(`select crear_pedido($1, 'clasica', '{"nombre":"X","whatsapp":"5512345678"}', '{}', 'MANZANAVERDE')`, [id]); } catch (e) { m = e.message; }
  const p = await fila(id); esperar(!p.gratis && p.cupon === null && p.total_mxn === 1100 && m.includes('códigos no aplican'), { m, g: p.gratis, c: p.cupon });
});

// ---------- Candado: el diseño debe llevar la receta ----------
const FOLIO = await folio(P1);
await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ($1, 1, 'en_cola_diseno', false, '[]', '{}')`, [P1]);
await falla('sin diseño terminado no se confirma la receta', () => receta(P1, 'aplicada'), 'todavía no está terminado');
await srv(`select registrar_stl($1, 1, '{"L":"a_L.stl","R":"a_R.stl"}'::jsonb)`, [P1]);
await falla('logística no puede revisarlo sin la receta confirmada', () => srv(`select logistica_revisar($1, 'Lupita', null)`, [FOLIO]), 'ya lleva la receta');
await falla('ni pasar a fabricación a mano', () => q(`update pedidos set estado = 'en_produccion' where id = $1`, [P1]), 'ya lleva la receta');
await falla('ni enviarlo a mano', () => q(`update pedidos set estado = 'enviado' where id = $1`, [P1]), 'ya lleva la receta');
const enLogistica = async (f) => Object.values(await srv('select logistica_pedidos(false)')).flat().find((x) => x && x.folio === f);
await ok('logística ve si falta confirmar la receta y en qué está, sin lo que pagó el doctor; los de la página quedan igual', async () => {
  let f = await enLogistica(FOLIO); esperar(f.seccion === 'por_revisar' && f.falta_receta === true && f.receta_estado === 'aceptada' && 'total_mxn' in f && f.total_mxn === null && f.pagado === true && !JSON.stringify(f).includes('999'), f);
  await receta(P1, 'aplicada'); f = await enLogistica(FOLIO); esperar(f.falta_receta === false, f); await q('update pedidos set receta_aplicada_en = null where id = $1', [P1]);
  const id = nuevoId(); await crear(id); await srv('select marcar_pagado($1)', [await folio(id)]); f = await enLogistica(await folio(id)); esperar(f.seccion === 'en_diseno' && f.receta_estado === 'por_revisar' && f.falta_receta === false && f.total_mxn === null, f);
  await receta(id, 'devolver', 'La foto está borrosa'); esperar((await enLogistica(await folio(id))).receta_estado === 'devuelta', 'devuelta'); await q('delete from pedidos where id = $1', [id]);
  const g = nuevoId(); await q(`select crear_pedido($1, 'clasica', '{"nombre":"CARLA NORMAL","whatsapp":"5511113333"}', '{}')`, [g]); await q('update pedidos set pagado = true where id = $1', [g]); f = await enLogistica(await folio(g)); esperar(f.total_mxn > 0 && !('receta_estado' in f) && !('falta_receta' in f), f); await q('delete from pedidos where id = $1', [g]);
  esperar((await srv('select amazon_salud()')).ok, 'amazon_salud');
});
await ok('si la diseñadora cambia los archivos, hay que confirmar otra vez', async () => {
  await receta(P1, 'aplicada'); await srv(`select logistica_revisar($1, 'Lupita', null)`, [FOLIO]); await srv(`select registrar_stl($1, 1, '{"L":"b_L.stl","R":"b_R.stl"}'::jsonb)`, [P1]);
  const p = await fila(P1); esperar(p.receta_aplicada_en === null && p.envio_revisado_en === null, p);
});
await ok('con la receta confirmada pasa por logística y se envía; el doctor ve la guía', async () => {
  await receta(P1, 'aplicada'); await srv(`select logistica_revisar($1, 'Lupita', null)`, [FOLIO]); await srv(`select logistica_enviado($1, 'DHL', 'JD0146000062', null, 'Lupita')`, [FOLIO]);
  const r = (await inicio()).pedidos.find((p) => p.id === P1); esperar(r.etapa === 'enviado' && r.guia === 'JD0146000062' && r.paqueteria === 'DHL' && r.liga_rastreo.startsWith('https://ortostep.com.mx/rastreo/'), r);
  let p = await enPanel(P1); esperar(p.paso === 'en_curso' && p.estado === 'enviado' && p.paqueteria === 'DHL' && p.guia === 'JD0146000062' && p.doctor_estado === 'aprobado', p);
  await q(`update doctores set estado = 'suspendido' where id = $1`, [LAURA]); p = await enPanel(P1); await q(`update doctores set estado = 'aprobado' where id = $1`, [LAURA]); esperar(p.doctor_estado === 'suspendido', p);
  esperar((await srv('select doctores_panel()')).pedidos.filter((x) => x.estado !== 'enviado').every((x) => x.guia === null && x.paqueteria === null), 'guía de uno que no se ha enviado');
});
await ok('volver a validar los mismos archivos también pide confirmar otra vez', async () => {
  const id = nuevoId(); await crear(id); await receta(id, 'aceptar'); await srv('select marcar_pagado($1)', [await folio(id)]);
  await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ($1, 1, 'en_cola_diseno', false, '[]', '{}')`, [id]);
  await srv(`select registrar_stl($1, 1, '{"L":"m_L.stl","R":"m_R.stl"}'::jsonb)`, [id]); const leida = await version(id); await receta(id, 'aplicada');
  await srv(`select registrar_stl($1, 1, '{"L":"m_L.stl","R":"m_R.stl"}'::jsonb)`, [id]); esperar((await fila(id)).receta_aplicada_en === null, 'siguió confirmada');
  await falla('y no se confirma con lo que se leyó antes', () => receta(id, 'aplicada', null, leida), 'cambió mientras lo revisabas');
  await receta(id, 'aplicada'); await srv(`select logistica_revisar($1, 'Lupita', null)`, [await folio(id)]);
  const va = (p, cambio) => q(`update pedidos set datos = jsonb_set(datos, '{entrega}', datos->'entrega' || $2::jsonb) where id = $1`, [p, cambio]), P1_ENTREGA = (await fila(P1)).datos.entrega;
  const enviar = (g = 'jd0146000062') => folio(id).then((f) => srv(`select logistica_enviado($1, 'DHL', $2, null, 'Lupita')`, [f, g]));
  await va(P1, { para: 'cliente', calle: 'Calle Uno 1' }); await va(id, { para: 'cliente', calle: 'Calle Dos 200' });
  await falla('la guía del pedido de otro cliente del mismo doctor no pasa, aunque compartan teléfono y código postal', () => enviar(), 'va a otra dirección');
  await va(P1, { para: 'cliente', recibe: 'Ana', telefono: '3311110000', calle: 'Domicilio conocido S/N', colonia: 'San Juan' }); await va(id, { para: 'cliente', recibe: 'Beto', telefono: '3322220000', calle: 'Domicilio conocido S/N', colonia: 'San Pedro' });
  await falla('ni si las dos calles dicen lo mismo en colonias distintas', () => enviar(), 'va a otra dirección');
  for (const [a, b] of [['Av. Juárez 120', 'Avenida Juárez 120'], ['Morelos 12', 'Calle Morelos No. 12, interior 3']]) {
    const p = { para: 'cliente', recibe: 'Rosa Pérez', telefono: '3311110000', colonia: 'Centro' }; esperar(await uno('select doctor_mismo_lugar($1, $2)', [{ ...p, cp: '06000', calle: a }, { ...p, cp: '06000', recibe: 'ROSA PEREZ', calle: b }]), 'la misma casa escrita distinto: ' + b); }
  const J = { para: 'cliente', recibe: 'Rosa Pérez', telefono: '3311110000', colonia: 'Centro', cp: '06000', calle: 'Av. Juárez 120' }, OTRO = { ...J, recibe: 'Rosa Pérez López' }, SN = { ...J, calle: 'Domicilio conocido, junto al molino' };
  for (const [que, a, b, va] of [['con el nombre y la calle escritos distinto es la misma casa', J, { ...OTRO, calle: 'Juárez 120' }, true], ['otro número es otra casa', J, { ...OTRO, calle: 'Juárez 122' }, false],
    ['el mismo número en otra calle, con otra persona, es otra casa', J, { ...J, recibe: 'Luis Gómez', calle: 'Hidalgo 120', colonia: 'Americana' }, false],
    ['con otro teléfono no', J, { ...OTRO, calle: 'Juárez 120', telefono: '3399990000' }, false], ['con otro código postal no', J, { ...OTRO, calle: 'Juárez 120', cp: '06001' }, false],
    ['«5 de Mayo 120» y «5 de Mayo 33» son dos casas', { ...J, calle: '5 de Mayo 120' }, { ...OTRO, calle: 'Calle 5 de Mayo 33' }, false],
    ['sin número en la calle, con otro nombre no', SN, { ...J, recibe: 'Beto Ruiz', calle: 'Domicilio conocido', colonia: 'San Pedro' }, false], ['sin número, con el mismo nombre sí', SN, { ...J, calle: 'Domicilio conocido', colonia: 'San Pedro' }, true]])
    for (const [x, y] of [[a, b], [b, a]]) esperar(await uno('select doctor_mismo_lugar($1, $2)', [x, y]) === va, que);
  esperar(!(await uno(`select doctor_mismo_lugar('{}', '{}')`)) && !(await uno(`select doctor_mismo_lugar('{"cp":"1"}', null)`)), 'sin datos no es el mismo lugar');
  await va(P1, P1_ENTREGA); await va(id, { ...P1_ENTREGA, para: 'cliente', recibe: 'Beto', calle: 'Calle Dos 200' }); await falla('ni la de su consultorio para la casa de un cliente', () => enviar(), 'va a otra dirección');
  await va(id, { ...P1_ENTREGA, cp: '99999' }); await falla('ni con otro código postal', () => enviar(), 'va a otra dirección');
  await va(id, { ...P1_ENTREGA, calle: 'AV JUAREZ, 120', telefono: '3300001111' });
  await enviar('JD0146000062'); esperar(await estado(id) === 'enviado', 'dos pedidos al mismo lugar sí van en una caja, aunque reciba otra persona');
  await q(`update pedidos set guia = null where id = $1`, [id]); await q('delete from avisos where pedido = $1', [id]); await q('delete from disenos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
await ok('si la diseñadora rechaza el diseño, el panel lo avisa con el motivo y se le puede regresar al doctor', async () => {
  const id = nuevoId(), enPanel = async () => (await srv('select doctores_panel()')).pedidos.find((p) => p.id === id); await crear(id); await receta(id, 'aceptar'); await srv('select marcar_pagado($1)', [await folio(id)]);
  await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ($1, 1, 'en_cola_diseno', false, '[]', '{}')`, [id]); await q(`update pedidos set estado = 'ficha_lista' where id = $1`, [id]);
  await falla('mientras se diseña no se regresa', () => receta(id, 'devolver', 'x'), 'ya entró a diseño');
  await srv(`select marcar_diseno_rechazado($1, 1, 'La receta no se entiende')`, [id]); let p = await enPanel(); esperar(p.paso === 'diseno_detenido' && p.diseno_nota === 'La receta no se entiende', p);
  await falla('detenido no se acepta: se regresa', () => receta(id, 'aceptar'), 'ya entró a diseño');
  await receta(id, 'devolver', 'Aclara la cuña'); p = await enPanel(); esperar(p.paso === 'devuelta' && p.estado === 'esperando_receta' && p.pagado, p); const d = (await inicio()).pedidos.find((x) => x.id === id); esperar(d.etapa === 'corregir_receta' && d.se_puede_corregir && !d.se_puede_cancelar, d);
  await corregir(id, { ...DATOS, talla: '27' }); await receta(id, 'aceptar'); esperar(await estado(id) === 'nuevo', 'no volvió a la fila de diseño');
  await falla('no se reintenta lo que no falló', () => receta(id, 'reintentar'), 'no necesita otro intento');
  await q(`update pedidos set estado = 'error_ficha' where id = $1`, [id]); p = await enPanel(); esperar(p.paso === 'diseno_detenido' && p.estado === 'error_ficha' && p.diseno_nota === null, p);
  esperar((await receta(id, 'reintentar')).estado === 'nuevo', 'no volvió a la fila'); await q('delete from disenos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
await ok('regresado al doctor, un diseño con la receta vieja no lo deja trabado', async () => {
  const id = nuevoId(), dr = async () => (await inicio()).pedidos.find((x) => x.id === id); await crear(id); await receta(id, 'aceptar'); await srv('select marcar_pagado($1)', [await folio(id)]);
  await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ($1, 1, 'en_cola_diseno', false, '[]', '{}')`, [id]); await q(`update pedidos set estado = 'ficha_lista' where id = $1`, [id]);
  await srv(`select marcar_diseno_rechazado($1, 1, 'No se entiende')`, [id]); await receta(id, 'devolver', 'Aclara la cuña'); await srv(`select marcar_diseno_rechazado($1, 1, 'No se entiende')`, [id]);   // el rechazo llega dos veces
  esperar(await estado(id) === 'esperando_receta' && (await dr()).se_puede_corregir, 'el segundo rechazo lo trabó');
  await srv(`select liberar_ficha($1, 1, 'Equipo')`, [id]); await q(`update disenos set estado = 'en_cola_diseno' where pedido = $1`, [id]); await srv(`select registrar_stl($1, 1, '{"L":"v_L.stl","R":"v_R.stl"}'::jsonb)`, [id]);
  esperar(await estado(id) === 'esperando_receta' && (await dr()).se_puede_corregir && (await dr()).etapa === 'corregir_receta', await fila(id));
  await corregir(id, { ...DATOS, talla: '27' }); await receta(id, 'aceptar'); esperar(await estado(id) === 'nuevo', 'corregida y aceptada no entró a diseño'); await q('delete from disenos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
await ok('el asistente sabe si falta corregir o revisar la receta', async () => {
  const id = nuevoId(); await crear(id); const f = await folio(id), ve = async () => (await srv(`select pedidos_por_whatsapp_v5('+5215512345678')`)).find((p) => p.folio === f);
  let r = await ve(); esperar(r.canal === 'doctor' && r.receta_estado === 'por_revisar' && r.etapa === 'esperando_pago', r);
  await srv('select marcar_pagado($1)', [f]); await receta(id, 'devolver', 'x'); r = await ve(); esperar(r.receta_estado === 'devuelta' && r.etapa === 'por_entrar_a_diseno', r);
  await corregir(id); await receta(id, 'aceptar'); r = await ve(); esperar(r.receta_estado === null, r); await q(`update pedidos set estado = 'cancelado' where id = $1`, [id]);
  esperar((await srv(`select pedidos_por_whatsapp_v5('+5215511112222')`)).every((p) => p.receta_estado === null), 'los de la página no llevan receta');
});
await ok('el asistente dice la misma etapa que el doctor ve en su página', async () => {
  // Con los nombres que ya conoce el asistente. Cuando falta la receta, conocimiento.py la dice según receta_estado.
  const IGUAL = { por_pagar: 'esperando_pago', revisando_receta: 'por_entrar_a_diseno', en_diseno: 'en_diseno', en_fabricacion: 'en_fabricacion', enviado: 'enviado', entregado: 'entregado', cancelado: 'cancelado' };
  const id = nuevoId(); await crear(id); const f = await folio(id), ve = async () => (await srv(`select pedidos_por_whatsapp_v5('+5215512345678')`)).find((p) => p.folio === f).etapa, vistas = [];
  const igual = async (que) => { const suya = (await suyo(id)).etapa, etapa = await ve(); vistas.push(suya); esperar(etapa === IGUAL[suya], { que, suya, etapa }); }, pasa = async (e) => { await q('update pedidos set estado = $2 where id = $1', [id, e]); await igual(e); };
  await igual('sin pagar'); await srv('select marcar_pagado($1)', [f]); await igual('pagado'); await receta(id, 'aceptar'); await igual('aceptada');
  await q(`insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ($1, 1, 'en_cola_diseno', false, '[]', '{}')`, [id]); await pasa('ficha_lista'); await srv(`select marcar_diseno_rechazado($1, 1, 'No se entiende')`, [id]); await igual('rechazado por la diseñadora');
  await q(`update disenos set estado = 'en_cola_diseno' where pedido = $1`, [id]); await srv(`select registrar_stl($1, 1, '{"L":"e_L.stl","R":"e_R.stl"}'::jsonb)`, [id]); esperar(await estado(id) === 'stl_listo' && await ve() === 'en_diseno', 'diseño terminado sin confirmar que lleva la receta'); await igual('sin confirmar');
  await receta(id, 'aplicada'); await igual('confirmada'); for (const e of ['en_produccion', 'enviado', 'entregado', 'cancelado']) await pasa(e);
  esperar(Object.keys(IGUAL).every((e) => vistas.includes(e)), vistas); await q('delete from avisos where pedido = $1', [id]); await q('delete from disenos where pedido = $1', [id]); await q('delete from pedidos where id = $1', [id]);
});
await ok('el asistente ve hasta 20 pedidos de quien escribe', async () => {
  const mas = Array.from({ length: 22 }, () => nuevoId()); for (const id of mas) await q(`select crear_pedido($1, 'clasica', '{"nombre":"DANI MUCHOS","whatsapp":"5511114444"}', '{}')`, [id]);
  await q(`update pedidos set creado = now() - interval '9 days' where id = $1`, [mas[0]]); const primero = await folio(mas[0]);
  const r = await srv(`select pedidos_por_whatsapp_v5('+5215511114444')`); esperar(r.length === 20 && !r.some((p) => p.folio === primero), r.length); await q('delete from pedidos where id = any($1)', [mas.slice(20)]); esperar((await srv(`select pedidos_por_whatsapp_v5('+5215511114444')`)).some((p) => p.folio === primero), 'no ve el más viejo de 20');
  await q('delete from pedidos where id = any($1)', [mas]);
});
await ok('el aviso de envío es para el doctor, nunca para su cliente', async () => {
  const a = await q('select telefono::text t, a::text todo from avisos a where pedido = $1', [P1]); esperar(a.every((x) => x.todo.includes('5512345678') && !x.todo.includes('Cliente De Prueba')), a);
});
await ok('los pedidos de la página siguen sin candado', async () => {
  const id = nuevoId(); await q(`select crear_pedido($1, 'clasica', '{"nombre":"BETO NORMAL","whatsapp":"5511112222"}', '{}')`, [id]); await q(`update pedidos set pagado = true, estado = 'enviado' where id = $1`, [id]);
  esperar(await estado(id) === 'enviado', 'candado de más');
});

// ---------- Panel y permisos ----------
await ok('corregir el WhatsApp mal escrito de un doctor cambia también sus pedidos sin entregar', async () => {
  await falla('no acepta un número incompleto', () => decidir(LAURA, 'whatsapp', '551234'), 'a 10 números');
  const id = nuevoId(); await crear(id); const r = await decidir(LAURA, 'whatsapp', '+52 1 55 7777 8888'); esperar(r.whatsapp === '5577778888' && r.liga === null && r.estado === 'aprobado', r);
  esperar((await fila(id)).whatsapp === '5577778888' && (await fila(id)).datos.entrega.telefono === '5512345678', 'pedido'); await decidir(LAURA, 'whatsapp', '5512345678'); await q('delete from pedidos where id = $1', [id]);
  await falla('el mismo número no hace nada (no anula su liga)', () => decidir(LAURA, 'whatsapp', '5512345678'), 'ya es el WhatsApp');
});
await ok('cambiar el WhatsApp anula la liga que se mandó al número equivocado y da otra', async () => {
  const correo = 'numero@ejemplo.mx', act = (r) => pag('select doctor_activar($1, $2)', [r.liga.split('=')[1], CLAVE]); await registrar({ ...REG, correo, whatsapp: '5511111111' }); const { id } = await ficha(correo);
  esperar((await decidir(id, 'whatsapp', '5533333333')).liga === null, 'sin aprobar no lleva liga'); const mala = await decidir(id, 'aprobar'), buena = await decidir(id, 'whatsapp', '5544444444');
  esperar(buena.whatsapp === '5544444444' && buena.liga && buena.liga !== mala.liga, buena); await falla('si no vio la liga nueva y repite, le dice cómo hacer otra', () => decidir(id, 'whatsapp', '5544444444'), '«Hacer otra liga»'); await falla('la del número equivocado ya no sirve', () => act(mala), 'ya se usó o venció'); esperar((await act(buena)).ok, 'la nueva no sirve');
  const olvido = await decidir(id, 'liga'), otra = await decidir(id, 'whatsapp', '5566666666'); await falla('tampoco la de «olvidó su contraseña»', () => act(olvido), 'ya se usó o venció'); esperar((await act(otra)).ok, 'no dio otra');
  esperar((await decidir(id, 'whatsapp', '5577777777')).liga === null, 'dio una liga que nadie pidió'); await q('delete from doctores where id = $1', [id]);
});
await ok('el panel ve doctores y pedidos por paso, sin contraseñas ni huellas', async () => {
  const r = await srv('select doctores_panel()'), t = JSON.stringify(r); esperar(r.doctores.length === 2 && r.precios.clasica === 1100 && !t.includes('hash') && !t.includes('$2a$'), t.slice(0, 300));
  const pasos = new Set(r.pedidos.map((p) => p.paso)); esperar(pasos.has('por_revisar') && pasos.has('en_curso'), [...pasos]); const l = r.doctores.find((d) => d.id === LAURA); esperar(l.comprado === 999 * 2 && l.tiene_clave, l);
});
for (const sql of ['select * from doctores', 'select * from doctor_sesiones', 'select doctores_panel()', `select doctor_decidir('${LAURA}', 'aprobar')`, `select doctor_receta('${P1}', 'aceptar', null, 'x')`, `select pedidos_por_whatsapp_v5('5512345678')`, `select doctor_version(p) from pedidos p`, `select doctor_version_leida(p) from pedidos p`, `select doctor_plano('x')`, `select doctor_mismo_lugar('{}', '{}')`, `select doctor_mismos_datos('{}', '{}')`, `select doctor_ficha_version(d) from doctores d`, `select doctor_pago_abierto('${P1}')`, `select doctor_pago('${P1}')`, `select doctor_archivo('${P1}', 'receta-a1')`,
  `select doctor_precio('clasica')`, `select doctor_abrir_sesion('${LAURA}', true)`, `select * from doctor_de('x')`, `select doctor_secreto()`, `select doctor_archivos('${P1}', '{}')`, `select doctor_pedido(p) from pedidos p`])
  for (const rol of ['anon', 'authenticated']) await falla(`${rol} no puede: ${sql.slice(0, 45)}`, () => como(rol, () => q(sql)), 'permission denied');
await ok('ninguna función nueva quedó abierta de más', async () => {
  const f = await q(`select proname from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and (proname like 'doctor%' or proname like '%doctor_al_dia') and has_function_privilege('anon', p.oid, 'execute') order by 1`);
  esperar(f.map((x) => x.proname).join() === 'doctor_activar,doctor_cancelar_pedido,doctor_corregir_pedido,doctor_crear_pedido,doctor_entrar,doctor_inicio,doctor_registrar,doctor_salir', f);
});
await ok('tope de 60 solicitudes de registro por día', async () => {
  await q(`insert into doctores (nombre, cedula, correo, whatsapp) select 'Relleno ' || g, '1234567', 'r' || g || '@ejemplo.mx', '5512345678' from generate_series(1, 58) g`);
  let m = ''; try { await registrar({ ...REG, correo: 'uno-mas@ejemplo.mx' }); } catch (e) { m = e.message; } esperar(m.includes('muchas solicitudes'), m);
  await q(`update doctores set estado = 'rechazado' where nombre = 'Relleno 1'`); await registrar({ ...REG, correo: 'uno-mas@ejemplo.mx' }); esperar((await ficha('uno-mas@ejemplo.mx')).estado === 'pendiente', 'los rechazados siguen contando');
  await q(`delete from doctores where nombre like 'Relleno %' or correo = 'uno-mas@ejemplo.mx'`);
});
await ok('volver a ejecutar la v11, la v12, la v13 y al final la v14 no cambia precios, doctores ni candados', async () => {
  for (const f of ['schema_v11_logistica_avisos.sql', 'schema_v12_amazon.sql']) await db.exec(leer(f)); await db.exec(V13); await db.exec(V14);
  esperar(await uno(`select valor from ajustes where clave = 'doctor_precio_clasica'`) === '1100' && await uno('select count(*)::int from doctores') === 2, 'cambió');
  const id = nuevoId(); await crear(id); await receta(id, 'aceptar'); await srv('select marcar_pagado($1)', [await folio(id)]); await q(`update pedidos set estado = 'stl_listo' where id = $1`, [id]);
  let m = ''; try { await srv(`select logistica_revisar($1, 'Lupita', null)`, [await folio(id)]); } catch (e) { m = e.message; } esperar(m.includes('ya lleva la receta'), m);
});
console.log(`\n${pasos} correctas, ${fallos} con fallo`);
process.exit(fallos ? 1 : 0);
