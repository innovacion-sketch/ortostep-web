// Supabase de mentira para probar en tu computadora: Postgres embebido (PGlite) con los SQL reales
// y la parte de la API REST que usan la página y el WhatsApp. No toca tu Supabase.
// Uso:  cd supabase/pruebas && npm install && node servidor_local.mjs 54399
import http from 'node:http';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';

const RAIZ = fileURLToPath(new URL('../', import.meta.url));
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects (id uuid default gen_random_uuid(), bucket_id text, name text);
  alter table storage.objects enable row level security;`);
for (const f of ['schema.sql', 'schema_v3_integracion.sql', 'schema_v4_whatsapp.sql', 'schema_v5_diseno_automatico.sql', 'schema_v6_pagos.sql', 'schema_v7_cortesia.sql', 'schema_v8_textos.sql', 'schema_v9_tablero.sql', 'schema_v10_2x1_apertura.sql', 'schema_v11_logistica_avisos.sql', 'schema_v12_amazon.sql', 'schema_v13_doctores.sql', 'schema_v14_doctores_ajustes.sql']) await db.exec(fs.readFileSync(RAIZ + f, 'utf8'));

const id = (s) => { if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw Object.assign(new Error('nombre no válido: ' + s), { http: 400 }); return '"' + s + '"'; };
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };
function filtros(params, vals) {
  const w = [];
  for (const [k, v] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
    const i = v.indexOf('.'), op = v.slice(0, i), val = v.slice(i + 1);
    if (op === 'is' && ['null', 'true', 'false'].includes(val)) w.push(`${id(k)} is ${val}`);
    else if (op === 'in') w.push(`${id(k)} in (${val.slice(1, -1).split(',').map((x) => '$' + vals.push(x)).join(',')})`);
    else if (OPS[op]) w.push(`${id(k)} ${OPS[op]} $${vals.push(val)}`);
    else throw Object.assign(new Error('filtro no soportado: ' + v), { http: 400 });
  }
  return w.length ? ' where ' + w.join(' and ') : '';
}
const columnas = (s) => !s || s === '*' ? '*' : s.split(',').map(id).join(',');

async function atender(tx, metodo, ruta, params, cuerpo, devolver) {
  const vals = [], json = async (sql) => (await tx.query(`select coalesce(json_agg(t), '[]'::json) as j from (${sql}) t`, vals)).rows[0].j;
  if (ruta.startsWith('rpc/')) {
    const fn = ruta.slice(4), d = (await tx.query(`select proretset s, prorettype::regtype::text t from pg_proc where proname = $1`, [fn])).rows[0];
    if (!d) throw Object.assign(new Error('Could not find the function'), { http: 404 });
    const args = Object.entries(cuerpo || {}).map(([k, v]) => `${id(k)} := $${vals.push(v)}`).join(', ');
    if (d.t === 'void') { await tx.query(`select ${id(fn)}(${args})`, vals); return null; }
    return d.s ? json(`select * from ${id(fn)}(${args})`) : (await tx.query(`select to_json(${id(fn)}(${args})) as j`, vals)).rows[0].j;
  }
  if (!(await tx.query(`select to_regclass('public.' || $1) is not null as hay`, [ruta])).rows[0].hay) throw Object.assign(new Error('Could not find the table'), { http: 404 });
  const t = id(ruta);
  if (metodo === 'GET') {
    let sql = `select ${columnas(params.get('select'))} from ${t}` + filtros(params, vals);
    if (params.get('order')) sql += ' order by ' + params.get('order').split(',').map((o) => { const [c, d] = o.split('.'); return id(c) + (d === 'desc' ? ' desc' : ' asc'); }).join(', ');
    if (params.get('limit')) sql += ' limit ' + Number(params.get('limit'));
    return json(sql);
  }
  let sql;
  if (metodo === 'POST') { const k = Object.keys(cuerpo); sql = `insert into ${t} (${k.map(id).join(',')}) values (${k.map((c) => '$' + vals.push(cuerpo[c])).join(',')})`; }
  else if (metodo === 'PATCH') { const set = Object.entries(cuerpo).map(([c, v]) => `${id(c)} = $${vals.push(v)}`).join(', '); sql = `update ${t} set ${set}` + filtros(params, vals); }
  else if (metodo === 'DELETE') sql = `delete from ${t}` + filtros(params, vals);
  else throw Object.assign(new Error('método'), { http: 405 });
  if (!devolver) { await tx.query(sql, vals); return null; }
  const filas = (await tx.query(`with x as (${sql} returning *) select coalesce(json_agg(x), '[]'::json) as j from x`, vals)).rows[0].j;
  return filas;
}

const archivos = new Map();
const puerto = Number(process.argv[2] || 54399);
http.createServer(async (req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
  const partes = []; for await (const c of req) partes.push(c);
  const bytes = Buffer.concat(partes), cuerpo = req.url.startsWith('/storage/') ? '' : bytes.toString('utf8');
  const responder = (n, j) => { res.writeHead(n, { ...cors, 'Content-Type': 'application/json' }); res.end(j === null ? '' : JSON.stringify(j)); };
  try {
    const u = new URL(req.url, 'http://x'), clave = req.headers.apikey || '';
    if (u.pathname === '/sql' && clave.startsWith('sb_secret_')) return responder(200, (await db.query(JSON.parse(cuerpo).sql)).rows);   // solo para las pruebas
    const rol = clave.startsWith('sb_secret_') ? 'service_role' : clave.startsWith('sb_publishable_') ? 'anon' : null;
    if (!rol) return responder(401, { message: 'Invalid API key' });
    // El almacén: subir (la página) y bajar (solo el servidor). Los archivos viven en la memoria.
    const alm = u.pathname.match(/^\/storage\/v1\/object\/(?:authenticated\/)?([^/]+)\/(.+)$/);
    if (alm) {
      const [, cubo, nombre] = alm.map(decodeURIComponent), tipo = (req.headers['content-type'] || '').split(';')[0];
      if (req.method === 'GET') {
        const a = rol === 'service_role' && archivos.get(cubo + '/' + nombre);
        if (!a) return responder(400, { statusCode: '404', error: 'not_found', message: 'Object not found' });
        res.writeHead(200, { ...cors, 'Content-Type': a.tipo }); res.end(a.bytes); return;
      }
      const b = (await db.query('select * from storage.buckets where id = $1', [cubo])).rows[0];
      if (!b) return responder(400, { statusCode: '404', message: 'Bucket not found' });
      if (bytes.length > b.file_size_limit) return responder(400, { statusCode: '413', message: 'The object exceeded the maximum allowed size' });
      if (!b.allowed_mime_types.some((m) => m === tipo || (m.endsWith('/*') && tipo.startsWith(m.slice(0, -1))))) return responder(400, { statusCode: '415', message: `mime type ${tipo} is not supported` });
      if (archivos.has(cubo + '/' + nombre)) return responder(400, { statusCode: '409', error: 'Duplicate', message: 'The resource already exists' });
      archivos.set(cubo + '/' + nombre, { tipo, bytes });
      await db.query('insert into storage.objects (bucket_id, name) values ($1, $2)', [cubo, nombre]);
      return responder(200, { Key: cubo + '/' + nombre });
    }
    const devolver = /return=representation/.test(req.headers.prefer || '');
    const r = await db.transaction(async (tx) => {
      await tx.exec('set local role ' + rol);
      return atender(tx, req.method, u.pathname.replace('/rest/v1/', ''), u.searchParams, cuerpo ? JSON.parse(cuerpo) : null, devolver);
    });
    responder(r === null ? 204 : req.method === 'POST' && !u.pathname.includes('/rpc/') ? 201 : 200, r);
  } catch (e) {
    // Como PostgREST: sin permiso → 403; llave repetida o que no existe (por ejemplo, un atajo repetido) → 409.
    responder(e.http || (e.code === '42501' ? 403 : ['23505', '23503'].includes(e.code) ? 409 : 400), { code: e.code, message: e.message });
  }
}).listen(puerto, '127.0.0.1', () => console.log('Supabase de mentira en http://127.0.0.1:' + puerto));
