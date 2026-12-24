/* Página para doctores. Habla con la base por las funciones doctor_* de supabase/schema_v13_doctores.sql:
   ahí se revisa la sesión, el precio y cada dato; aquí solo se muestra y se manda. */
(() => {
  'use strict';
  const CFG = window.ORTOSTEP_CONFIG || {}, SB = CFG.supabaseUrl, $ = (id) => document.getElementById(id);
  const VISTAS = ['portada', 'entrar', 'activar', 'cuenta', 'pedido', 'listo'];
  const PRODUCTOS = { clasica: ['Plantilla Clásica', 'Para el uso de todos los días.'], deportiva: ['Plantilla Deportiva', 'Para correr y hacer deporte.'] };
  const ETAPAS = {
    por_pagar: ['Falta tu pago', true], corregir_receta: ['Falta corregir la receta', true], revisando_receta: ['Pagado. Estamos revisando la receta'], en_diseno: ['En diseño'],
    en_fabricacion: ['En fabricación'], enviado: ['En camino'], entregado: ['Entregado'], cancelado: ['Cancelado'] };
  const PAGOS = { en_proceso: 'Tu pago está en proceso', en_revision: 'Recibimos un pago y lo estamos revisando' };   // hay dinero en camino: no se le pide que pague
  const ESTADOS = ['Aguascalientes', 'Baja California', 'Baja California Sur', 'Campeche', 'Chiapas', 'Chihuahua', 'Ciudad de México', 'Coahuila', 'Colima', 'Durango', 'Estado de México', 'Guanajuato',
    'Guerrero', 'Hidalgo', 'Jalisco', 'Michoacán', 'Morelos', 'Nayarit', 'Nuevo León', 'Oaxaca', 'Puebla', 'Querétaro', 'Quintana Roo', 'San Luis Potosí', 'Sinaloa', 'Sonora', 'Tabasco', 'Tamaulipas',
    'Tlaxcala', 'Veracruz', 'Yucatán', 'Zacatecas'];
  const MAX_ARCHIVOS = 10, MAX_MB = CFG.maxUploadMB || 50, LLAVE = 'ortostep_doctor';

  let token = leerToken(), cuenta = null, ligaNueva = null;
  // El pedido que se está llenando: {id, pantalla (código de esta vez que se abrió), corrige, de (correo del doctor), archivos: [{clave, ext, tipo, blob, nombre, foto, subido, ya}],
  // preparando: {receta, pie} (fotos que aún no están listas), listas (promesa: termina cuando ya no falta ninguna), fallo}
  let borrador = null;
  let enviado = null;   // lo que se ve en la pantalla de «Recibimos tu pedido»: el pedido, y si se estaba corrigiendo

  /* ---------- Ayudas ---------- */
  function el(tipo, clase, texto) { const e = document.createElement(tipo); if (clase) e.className = clase; if (texto != null) e.textContent = texto; return e; }
  const pesos = (n) => '$' + Number(n).toLocaleString('es-MX') + ' MXN';
  const val = (id) => $(id).value.trim();
  const azar = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('');
  function nuevoId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
  }
  function almacenes() { return ['sessionStorage', 'localStorage'].map((n) => { try { return window[n]; } catch (e) { return null; } }).filter(Boolean); }
  function leerToken() { for (const a of almacenes()) { try { const t = a.getItem(LLAVE); if (t) return t; } catch (e) { /* sin almacén */ } } return null; }
  function guardarToken(t, recordar) {
    token = t;
    almacenes().forEach((a) => { try { a.removeItem(LLAVE); } catch (e) { /* sin almacén */ } });
    if (t) { try { (recordar ? localStorage : sessionStorage).setItem(LLAVE, t); } catch (e) { /* la sesión dura hasta cerrar la página */ } }
  }
  document.querySelectorAll('[data-wa]').forEach((a) => { a.href = 'https://wa.me/' + CFG.whatsapp + '?text=' + encodeURIComponent(a.dataset.wa); });

  // Un error que se le puede mostrar a la persona tal cual.
  class Aviso extends Error {}
  async function rpc(funcion, datos) {
    let r, j;
    const corte = new AbortController(), reloj = setTimeout(() => corte.abort(), 45000);   // si nadie contesta, la pantalla no se queda trabada
    try {
      r = await fetch(SB + '/rest/v1/rpc/' + funcion, { method: 'POST', cache: 'no-store', referrerPolicy: 'no-referrer', signal: corte.signal,
        headers: { apikey: CFG.supabaseAnonKey, 'Content-Type': 'application/json' }, body: JSON.stringify(datos) });
      j = await r.json().catch((e) => { if (corte.signal.aborted) throw e; return null; });
    } catch (e) { throw new Aviso('No hay conexión. Revisa tu internet e intenta de nuevo.'); } finally { clearTimeout(reloj); }
    if (r.ok) return j;
    const m = (j && j.message) || '';
    if (m.startsWith('SESION_VENCIDA')) { sesionVencida(); const e = new Aviso(''); e.vencida = true; throw e; }
    throw new Aviso(j && j.code === 'P0001' ? m : 'Algo falló de nuestro lado. Intenta de nuevo en un momento o escríbenos por WhatsApp.');
  }
  function sesionVencida() {
    guardarToken(null); cuenta = null; ver('entrar');
    $('entrarNota').textContent = borrador ? 'Tu sesión terminó. Entra otra vez y seguimos con tu pedido: no se borró nada.' : 'Tu sesión terminó. Entra otra vez.';
    $('entrarNota').hidden = false;
  }

  function ver(vista) {
    VISTAS.forEach((v) => { $('v-' + v).hidden = v !== vista; });
    $('irEntrar').hidden = !!token || vista === 'entrar' || vista === 'activar'; $('salir').hidden = !token || vista === 'activar';
    if (vista !== 'entrar') $('entrarNota').hidden = true;
    paso(vista); window.scrollTo(0, 0);
    const h = $('v-' + vista).querySelector('h1'); if (h) h.focus({ preventScroll: true });
  }
  // «Atrás» con un pedido abierto o recién enviado regresa a «Tus pedidos», no sale de la página. Para eso el pedido es un paso
  // más en el historial del navegador. Es uno solo: al salir del pedido con los botones, se quita. Si la sesión se vence, se queda.
  let quitando = false;
  function paso(vista) {
    const hay = history.state && history.state.pedido;
    if (vista === 'pedido' && !hay) { history.scrollRestoration = 'manual'; history.replaceState({ lista: 1 }, ''); history.pushState({ pedido: 1 }, ''); }
    else if (hay && !quitando && vista !== 'pedido' && vista !== 'listo' && !(vista === 'entrar' && borrador)) { quitando = true; history.back(); }
  }
  window.addEventListener('popstate', (ev) => {
    if (!ev.state || !ev.state.lista) return;
    if (quitando) { quitando = false; if (!$('v-pedido').hidden) paso('pedido'); return; }   // lo quitamos nosotros; si ya abrió otro pedido, se vuelve a poner
    if (!$('v-listo').hidden) return irACuenta();
    if (!borrador || ($('v-pedido').hidden && $('v-entrar').hidden)) return;
    // Mientras se envía no se puede salir, igual que con los botones.
    if ($('volver').disabled || (borrador.tocado && !confirm('Se borra lo que llevas. ¿Salir?'))) return paso('pedido');
    soltarBorrador(); $('fPedido').reset(); if (token) irACuenta(); else sesionVencida();
  });
  // Si se sabe en qué campo está el error, el mensaje se pasa junto a él: abajo, con el botón, no se alcanza a ver. Es el mismo
  // renglón, no una copia, para que el lector de pantalla lo diga una sola vez.
  function error(donde, texto, campo) {
    const a = donde.querySelector('.dr-aviso.mal'), caja = campo && campo.closest('.field, .dr-subir');
    a.casa = a.casa || a.nextElementSibling; a.hidden = true; a.textContent = texto || '';
    donde.querySelectorAll('[aria-invalid]').forEach((x) => x.removeAttribute('aria-invalid'));
    if (caja) caja.append(a); else (campo ? $('productos') : a.casa).before(a);
    if (!texto) return;
    a.hidden = false;
    if (campo) { campo.setAttribute('aria-invalid', 'true'); if (campo.type !== 'file') campo.focus({ preventScroll: true }); }   // un archivo puede fallar cuando ya está escribiendo en otro lado
    a.scrollIntoView({ block: 'center' });
  }
  // Mientras trabaja, el botón no se puede tocar otra vez.
  async function ocupado(boton, donde, hacer) {
    if (boton.disabled) return;
    const antes = boton.textContent; boton.disabled = true; boton.textContent = 'Un momento…'; error(donde, '');
    try { await hacer(); } catch (e) { if (!e.vencida) { error(donde, e instanceof Aviso ? e.message : 'Algo falló. Intenta de nuevo.', e.campo); if (!(e instanceof Aviso)) console.error(e); } }
    finally { boton.disabled = false; boton.textContent = antes; }
  }
  // Salir de un pedido a medio llenar pide un segundo toque: se borraría lo que lleva.
  // Un doble clic no cuenta como los dos toques: no alcanzaría a leer la pregunta.
  function conSeguro(b, hacer) {
    const texto = b.textContent; let reloj = null, desde = 0;
    const normal = () => { clearTimeout(reloj); reloj = null; b.textContent = texto; };
    b.addEventListener('click', () => {
      if (borrador && borrador.tocado && !reloj) { b.textContent = b.dataset.seguro; reloj = setTimeout(normal, 5000); desde = Date.now(); return; }
      if (reloj && Date.now() - desde < 500) return;
      normal(); hacer();
    });
  }
  // Los campos obligatorios que se ven y siguen vacíos.
  function exigir(form) {
    for (const c of form.querySelectorAll('[required]')) {
      if (c.value.trim() || c.closest('[hidden]')) continue;
      const e = new Aviso('Falta: ' + (form.querySelector(`label[for="${c.id}"]`) || c).textContent.replace(/[¿?]/g, '').trim() + '.'); e.campo = c; throw e;
    }
  }

  /* ---------- Dirección (en el registro y en el pedido) ---------- */
  document.querySelectorAll('[data-direccion]').forEach((c) => {
    const p = c.dataset.direccion;
    [['calle', 'Calle y número', 150, 'full'], ['colonia', 'Colonia', 100], ['cp', 'Código postal', 5], ['ciudad', 'Ciudad o municipio', 100], ['estado', 'Estado', 0], ['referencias', 'Referencias', 250, 'full', true]]
      .forEach(([k, nombre, max, clase, opcional]) => {
        const d = el('div', 'field ' + (clase || '')), l = el('label', '', nombre), i = el(k === 'estado' ? 'select' : 'input');
        i.id = p + '-dir-' + k; l.htmlFor = i.id; i.required = !opcional; i.autocomplete = 'off';
        if (opcional) l.append(' ', el('small', '', '(opcional)'));
        if (k === 'estado') i.append(new Option('Selecciona', ''), ...ESTADOS.map((x) => new Option(x, x))); else i.maxLength = max;
        if (k === 'cp') i.inputMode = 'numeric';
        d.append(l, i); c.append(d);
      });
  });
  const leerDir = (p) => Object.fromEntries(['calle', 'colonia', 'cp', 'ciudad', 'estado', 'referencias'].map((k) => [k, val(`${p}-dir-${k}`)]));
  function ponerDir(p, d) {
    Object.keys(leerDir(p)).forEach((k) => {
      const c = $(`${p}-dir-${k}`), v = (d && d[k]) || '';
      if (k === 'estado' && v && !ESTADOS.includes(v) && ![...c.options].some((o) => o.value === v)) c.append(new Option(v, v));
      c.value = v;
    });
  }

  /* ---------- Registro, entrar y contraseña ---------- */
  $('registro').addEventListener('submit', (ev) => {
    ev.preventDefault(); const f = ev.target;
    ocupado(f.querySelector('[type=submit]'), f, async () => {
      exigir(f);
      if (!$('r-acepto').checked) throw new Aviso('Falta aceptar el aviso de privacidad y los términos.');
      await rpc('doctor_registrar', { p_datos: { nombre: val('r-nombre'), cedula: val('r-cedula'), especialidad: val('r-especialidad'), consultorio: val('r-consultorio'), correo: val('r-correo'),
        whatsapp: val('r-whatsapp'), direccion: leerDir('r'), acepto: true } });
      f.hidden = true; f.reset(); $('registroListo').hidden = false; $('registroListo').scrollIntoView({ block: 'center' }); $('registroListo').querySelector('h2').focus({ preventScroll: true });
    });
  });
  document.querySelector('a[href="#registro"]').addEventListener('click', () => { $('registro').hidden = false; $('registroListo').hidden = true; });
  $('fEntrar').addEventListener('submit', (ev) => {
    ev.preventDefault(); const f = ev.target;
    ocupado(f.querySelector('[type=submit]'), f, async () => {
      exigir(f);
      const recordar = $('e-recordar').checked, r = await rpc('doctor_entrar', { p_correo: val('e-correo'), p_clave: $('e-clave').value, p_recordar: recordar });
      // Siempre el mismo texto: la base no dice si el correo existe ni si hay que esperar.
      if (!r.ok) throw new Aviso('El correo o la contraseña no coinciden. Si ya lo intentaste varias veces, espera 15 minutos o pídenos una liga nueva. Si apenas te registraste, espera tu acceso por WhatsApp.');
      $('e-clave').value = ''; guardarToken(r.token, recordar);
      await cargar();
      if (borrador && borrador.de !== cuenta.doctor.correo) { soltarBorrador(); $('fPedido').reset(); }   // entró otra persona: no ve lo que dejó la anterior
      ver(borrador ? 'pedido' : 'cuenta');
    });
  });
  $('fActivar').addEventListener('submit', (ev) => {
    ev.preventDefault(); const f = ev.target;
    ocupado(f.querySelector('[type=submit]'), f, async () => {
      exigir(f);
      if ($('a-clave').value !== $('a-clave2').value) throw new Aviso('Las dos contraseñas no son iguales.');
      const r = await rpc('doctor_activar', { p_liga: ligaNueva, p_clave: $('a-clave').value });
      f.reset(); ligaNueva = null; guardarToken(r.token, false); soltarBorrador(); $('fPedido').reset(); await cargar(); ver('cuenta');
    });
  });
  conSeguro($('salir'), () => {
    if (token) rpc('doctor_salir', { p_token: token }).catch(() => {});
    guardarToken(null); cuenta = null; soltarBorrador(); $('fPedido').reset(); ver('portada');
  });
  $('irEntrar').addEventListener('click', () => ver('entrar'));
  $('yaTengo').addEventListener('click', () => { ligaNueva = null; $('fActivar').reset(); if (token) abrir(); else ver('entrar'); });
  document.querySelectorAll('[data-ir]').forEach((b) => b.addEventListener('click', () => ver(b.dataset.ir)));

  /* ---------- Mis pedidos ---------- */
  async function cargar() {
    cuenta = await rpc('doctor_inicio', { p_token: token });
    $('cuentaError').hidden = true;   // si antes no hubo conexión, ya la hay
    const d = cuenta.doctor, hay = Object.values(cuenta.precios).some((x) => x != null);
    $('saludo').textContent = d.nombre + (d.consultorio ? ' · ' + d.consultorio : '');
    $('sinPrecio').hidden = hay; $('nuevo').hidden = !hay;
    $('precios').replaceChildren(...Object.keys(PRODUCTOS).filter((k) => cuenta.precios[k] != null).map((k) => {
      const s = el('span', '', PRODUCTOS[k][0] + ': '); s.append(el('b', '', pesos(cuenta.precios[k]))); if (cuenta.publico[k]) s.append(` (al público, ${pesos(cuenta.publico[k])})`); return s;
    }));
    $('pedidos').replaceChildren(...(cuenta.pedidos.length ? cuenta.pedidos.map(tarjeta) : [el('p', 'dr-vacio', hay ? 'Aún no tienes pedidos. Haz el primero con «Nuevo pedido».' : 'Aquí vas a ver tus pedidos.')]));
  }
  function liga(texto, url, clase) { const a = el('a', 'btn btn-sm ' + clase, texto); a.href = url; a.target = '_blank'; a.rel = 'noopener'; return a; }
  function tarjeta(p) {
    const enPago = PAGOS[p.pago], t = el('article', 'dr-pedido'), [etapa, pendiente] = p.etapa === 'por_pagar' && enPago ? [enPago] : ETAPAS[p.etapa] || [p.etapa], acc = el('div', 'dr-acciones');
    t.append(el('h2', '', p.cliente.nombre), el('p', 'etapa' + (pendiente ? ' pendiente' : ''), etapa + (p.etapa === 'corregir_receta' && !p.pagado ? '. ' + (enPago || 'También falta tu pago') : '')),
      el('p', '', `${PRODUCTOS[p.producto][0]}, talla ${p.talla} · ${pesos(p.total)}`),
      el('p', '', `${p.folio} · ${new Date(p.creado).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' })} · Va a ${p.entrega.para === 'cliente' ? 'la casa de tu cliente' : 'tu consultorio'}`));
    if (p.nota) t.append(el('p', 'dr-aviso ojo', 'Qué corregir: ' + p.nota));
    if (p.guia) t.append(el('p', '', `${p.paqueteria}, guía ${p.guia}`));
    if (p.liga_pago) acc.append(liga(enPago ? 'Ver mi pago' : 'Pagar', p.liga_pago, enPago || p.etapa === 'corregir_receta' ? 'btn-outline' : 'btn-teal'));
    else if (p.etapa === 'por_pagar') t.append(el('p', '', 'Te escribimos por WhatsApp para coordinar tu pago.'));
    if (p.se_puede_corregir) { const b = el('button', 'btn btn-sm ' + (p.etapa === 'corregir_receta' ? 'btn-teal' : 'btn-ghost'), p.etapa === 'corregir_receta' ? 'Corregir' : 'Cambiar datos'); b.type = 'button'; b.onclick = () => ocupado(b, $('v-cuenta'), () => reabrir(p.id)); acc.append(b); }
    if (p.liga_rastreo) acc.append(liga('Rastrear', p.liga_rastreo, 'btn-outline'));
    if (p.se_puede_cancelar) {
      const b = el('button', 'btn btn-sm btn-ghost', 'Cancelar'); b.type = 'button'; let seguro = 0;
      b.onclick = () => {
        if (seguro && Date.now() - seguro < 500) return;   // un doble clic no cancela
        if (!seguro) { seguro = Date.now(); b.textContent = 'Sí, cancelar el pedido'; setTimeout(() => { if (!b.disabled) { seguro = 0; b.textContent = 'Cancelar'; } }, 5000); return; }
        ocupado(b, $('v-cuenta'), async () => { await rpc('doctor_cancelar_pedido', { p_token: token, p_id: p.id }); await cargar(); });
      };
      acc.append(b);
    }
    if (p.etapa === 'por_pagar' && !p.se_puede_cancelar) t.append(el('p', '', (enPago ? '' : 'Ya abriste un pago. ') + 'Si quieres cancelar el pedido, escríbenos por WhatsApp.'));
    if (acc.childElementCount) t.append(acc);
    return t;
  }
  $('nuevo').addEventListener('click', () => abrirPedido(null));
  // Se abre como está ahora en la base, no como estaba cuando se cargó la lista: pudo cambiar en otra pantalla.
  async function reabrir(id) {
    const t = token; await cargar();
    if (token !== t || $('v-cuenta').hidden) return;   // mientras contestaba, ya se fue a otra pantalla o salió de su cuenta
    const p = cuenta.pedidos.find((x) => x.id === id);
    if (!p || !p.se_puede_corregir) throw new Aviso('Este pedido ya no se puede cambiar aquí. Si necesitas cambiar algo, escríbenos por WhatsApp.');
    abrirPedido(p);
  }
  // Al volver de pagar en otra pestaña se actualiza lo que se está viendo.
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || !token || ($('v-cuenta').hidden && $('v-listo').hidden)) return;
    try { await cargar(); } catch (e) { return; }
    const p = enviado && !$('v-listo').hidden && cuenta.pedidos.find((x) => x.id === enviado.id);
    if (p && ['pagado', 'pago', 'etapa', 'nota'].some((k) => p[k] !== enviado[k])) listo(p, enviado.corrige);
  });

  /* ---------- El formulario del pedido ---------- */
  for (let t = 15; t <= 34; t += 0.5) $('p-talla').append(new Option(String(t), String(t)));
  $('p-talla').prepend(new Option('Selecciona', '')); $('p-talla').value = '';
  const PIES = { derecho: 'Pie derecho', izquierdo: 'Pie izquierdo' };
  Object.keys(PIES).forEach((lado) => {
    const c = el('div', 'dr-pie'); c.dataset.pie = lado; c.append(el('h3', '', PIES[lado]));
    c.firstChild.id = `p-${lado}-titulo`; c.setAttribute('role', 'group'); c.setAttribute('aria-labelledby', c.firstChild.id);   // los campos se llaman igual en los dos pies
    const campo = (k, nombre, control) => { const d = el('div', 'field'), l = el('label', '', nombre); control.id = `p-${lado}-${k}`; l.htmlFor = control.id; d.append(l, control); c.append(d); return d; };
    const lista = (k, nombre, ops) => { const s = el('select'); s.append(...ops.map(([v, t]) => new Option(t, v))); return campo(k, nombre, s); };
    const mm = (k, nombre) => { const i = el('input'); i.inputMode = 'decimal'; i.maxLength = 5; i.autocomplete = 'off'; return campo(k, nombre, i); };
    const casilla = (k, nombre) => { const l = el('label', 'dr-casilla'), i = el('input'); i.type = 'checkbox'; i.id = `p-${lado}-${k}`; l.append(i, nombre); c.append(l); };
    lista('arco', 'Arco', [['', 'Sin indicar'], ['bajo', 'Bajo'], ['medio', 'Medio'], ['alto', 'Alto']]);
    const cuna = lista('cuna', 'Cuña', [['', 'Ninguna'], ['interna', 'Interna'], ['externa', 'Externa']]);
    const extra = [lista('cuna_largo', 'Largo de la cuña', [['talon', 'Solo en el talón'], ['corrida', 'Corrida, de talón a punta']]), mm('cuna_mm', 'Altura de la cuña (mm)')];
    const ver1 = () => extra.forEach((x) => { x.hidden = !cuna.querySelector('select').value; }); cuna.addEventListener('change', ver1); ver1();
    lista('descarga', 'Descarga', [['', 'Ninguna'], ['antepie', 'En el antepié'], ['talon', 'En el talón']]);
    mm('alza_mm', 'Alza del talón (mm)');
    casilla('barra', 'Barra metatarsal'); casilla('herradura', 'Herradura');
    $('pies').append(c);
  });
  const CAMPOS_PIE = ['arco', 'cuna', 'cuna_largo', 'cuna_mm', 'descarga', 'alza_mm', 'barra', 'herradura'];
  function leerPie(lado) { return Object.fromEntries(CAMPOS_PIE.map((k) => { const c = $(`p-${lado}-${k}`); return [k, c.type === 'checkbox' ? c.checked : c.value.trim().replace(',', '.')]; })); }
  function ponerPie(lado, d) {
    CAMPOS_PIE.forEach((k) => { const c = $(`p-${lado}-${k}`), v = d && d[k]; if (c.type === 'checkbox') c.checked = !!v; else c.value = v != null ? String(v) : k === 'cuna_largo' ? 'talon' : ''; });
    $(`p-${lado}-cuna`).dispatchEvent(new Event('change', { bubbles: true }));
  }
  // Los mismos límites que revisa la base; aquí se puede señalar el campo.
  function revisarMedidas() {
    const igual = $('p-igual').checked;
    for (const lado of igual ? ['derecho'] : Object.keys(PIES)) for (const [k, nombre, max] of [['cuna_mm', 'Altura de la cuña', 12], ['alza_mm', 'Alza del talón', 20]]) {
      const c = $(`p-${lado}-${k}`), v = leerPie(lado)[k];
      if (!v || c.closest('[hidden]') || (v >= 1 && v <= max)) continue;
      const e = new Aviso(`${igual ? 'Los dos pies' : PIES[lado]}. ${nombre} en mm: escribe un número entre 1 y ${max}.`); e.campo = c; throw e;
    }
  }
  function verPies() {
    const igual = $('p-igual').checked; $('pies').classList.toggle('uno', igual);
    document.querySelector('[data-pie=izquierdo]').hidden = igual; document.querySelector('[data-pie=derecho] h3').textContent = igual ? 'Los dos pies' : PIES.derecho;
  }
  // Al desmarcar «lo mismo en los dos pies», el izquierdo empieza como el derecho. Pero si solo fue un toque de más, vuelve a lo que decía.
  let antesDeIgualar = null;
  $('p-igual').addEventListener('change', () => {
    const der = leerPie('derecho');
    if ($('p-igual').checked) antesDeIgualar = { der: JSON.stringify(der), izq: leerPie('izquierdo') };
    else ponerPie('izquierdo', antesDeIgualar && antesDeIgualar.der === JSON.stringify(der) ? antesDeIgualar.izq : der);
    verPies();
  });

  const envio = () => document.querySelector('[name=envio]:checked').value;
  function notaEnvio() { $('envioNota').textContent = envio() === 'cliente' ? 'Tu cliente recibe el paquete sin precios. A él no le escribimos: los avisos del envío te llegan a ti.' : 'Los avisos del envío te llegan por WhatsApp.'; }
  let direcciones = {};   // lo que lleva escrito para cada destino, para no perderlo al cambiar
  let destino = 'consultorio';
  function ponerEnvio(d) { $('p-recibe').value = (d && d.recibe) || ''; $('p-telefono').value = (d && d.telefono) || ''; ponerDir('p', d); }
  document.querySelectorAll('[name=envio]').forEach((r) => r.addEventListener('change', () => {
    direcciones[destino] = { ...leerDir('p'), recibe: val('p-recibe'), telefono: val('p-telefono') }; destino = envio(); ponerEnvio(direcciones[destino]); notaEnvio();
  }));

  const producto = () => (document.querySelector('[name=producto]:checked') || {}).value;
  // El precio que se ve en la pantalla, que es el que se manda: la cuenta se pudo volver a leer con otro.
  const precioVisto = () => { const i = document.querySelector('[name=producto]:checked'); return i ? Number(i.dataset.precio) : null; };
  function verTotal() { const t = borrador && borrador.corrige ? borrador.corrige.total : precioVisto(); $('total').textContent = t ? `Total: ${pesos(t)}, envío incluido` : ''; }

  function verProductos() {
    const ops = Object.keys(PRODUCTOS).filter((k) => cuenta.precios[k] != null), elegido = producto();
    $('productos').replaceChildren(...ops.map((k) => {
      const l = el('label', 'opt-card'), i = el('input'); i.type = 'radio'; i.name = 'producto'; i.value = k; i.dataset.precio = cuenta.precios[k]; i.onchange = verTotal; i.checked = ops.length === 1 || k === elegido;
      l.append(i, el('strong', '', PRODUCTOS[k][0]), el('span', '', PRODUCTOS[k][1]), el('strong', '', pesos(cuenta.precios[k]))); return l;
    }));
    verTotal();
  }
  function verNota(nota) { $('pedidoNota').hidden = !nota; $('pedidoNota').textContent = nota ? 'Qué corregir: ' + nota : ''; }

  function soltarBorrador() { if (borrador) borrador.archivos.forEach((a) => a.foto && URL.revokeObjectURL(a.foto)); borrador = null; }
  // p: el pedido que se corrige, o null si es nuevo.
  function abrirPedido(p) {
    const f = $('fPedido'); soltarBorrador(); f.reset(); error(f, ''); antesDeIgualar = null;
    borrador = { id: p ? p.id : nuevoId(), pantalla: azar(), corrige: p, de: cuenta.doctor.correo, preparando: { receta: 0, pie: 0 }, listas: Promise.resolve(), fallo: null,
      archivos: (p ? p.archivos : []).map((a, i, todos) => {
        const tipo = a.clave.split('-')[0], n = todos.slice(0, i + 1).filter((x) => x.clave.startsWith(tipo + '-')).length;
        return { clave: a.clave, ya: true, subido: true, nombre: `${tipo === 'receta' ? 'Receta' : 'Foto de sus pies'} ${n}${a.pdf ? ' (PDF)' : ''}, ya la tenemos` };
      }) };
    $('pedidoTitulo').textContent = p ? 'Pedido de ' + p.cliente.nombre : 'Nuevo pedido'; $('enviar').textContent = p ? 'Guardar cambios' : 'Enviar pedido';
    verNota(p && p.nota); $('cajaProducto').hidden = !!p; verProductos();
    const d = cuenta.doctor;
    direcciones = { consultorio: { ...d.direccion, recibe: d.nombre, telefono: d.whatsapp } }; destino = 'consultorio';
    if (p) {
      const c = p.cliente, r = p.receta;
      $('p-nombre').value = c.nombre; $('p-edad').value = c.edad; $('p-sexo').value = c.sexo || ''; $('p-peso').value = c.peso_kg; $('p-estatura').value = c.estatura_cm || ''; $('p-talla').value = p.talla;
      if (p.uso) { if (![...$('p-uso').options].some((o) => o.value === p.uso)) $('p-uso').append(new Option(p.uso, p.uso)); $('p-uso').value = p.uso; }
      $('p-calzado').value = p.calzado || '';
      $('p-densidad').value = r.densidad || ''; $('p-indicaciones').value = r.indicaciones || '';
      ponerPie('derecho', r.derecho); ponerPie('izquierdo', r.izquierdo); $('p-igual').checked = JSON.stringify(leerPie('derecho')) === JSON.stringify(leerPie('izquierdo'));
      destino = p.entrega.para; direcciones[destino] = p.entrega; document.querySelector(`[name=envio][value=${destino}]`).checked = true;
    } else { ponerPie('derecho', null); ponerPie('izquierdo', null); }
    ponerEnvio(direcciones[destino]); notaEnvio(); verPies(); verTotal(); pintarArchivos(); ver('pedido');
  }
  conSeguro($('volver'), () => { soltarBorrador(); $('fPedido').reset(); irACuenta(); });
  // Muestra «Tus pedidos» y los vuelve a leer. Si no se puede, lo dice: que no parezca que un pago se perdió.
  function irACuenta() { ver('cuenta'); cargar().catch((e) => { if (!e.vencida) error($('v-cuenta'), e.message); }); }
  $('fPedido').addEventListener('input', () => { if (borrador) borrador.tocado = true; });
  window.addEventListener('beforeunload', (ev) => { if (borrador && borrador.tocado) { ev.preventDefault(); ev.returnValue = ''; } });

  /* ---------- Fotos y PDF ---------- */
  // Las fotos se mandan en JPG y a un tamaño razonable: suben más rápido y se pueden ver en cualquier computadora.
  async function acomodar(archivo) {
    if (archivo.size && (archivo.type === 'application/pdf' || /\.pdf$/i.test(archivo.name))) return { blob: archivo, ext: 'pdf', tipo: 'application/pdf' };
    try {
      const img = await createImageBitmap(archivo, { imageOrientation: 'from-image' }), k = Math.min(1, 2600 / Math.max(img.width, img.height)), c = el('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);   // sin esto, el fondo transparente queda negro
      g.drawImage(img, 0, 0, c.width, c.height); img.close();
      const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.88)); if (blob) return { blob, ext: 'jpg', tipo: 'image/jpeg' };
    } catch (e) { /* no se pudo achicar: se manda como está si es una foto que abre, o una HEIC, que muchos navegadores no saben abrir */ }
    const ext = (archivo.name.split('.').pop() || '').toLowerCase();
    if ((['heic', 'heif'].includes(ext) && archivo.size) || (['jpg', 'jpeg', 'png', 'webp'].includes(ext) && await abre(archivo))) return { blob: archivo, ext, tipo: archivo.type || 'image/' + ext.replace('jpg', 'jpeg') };
    throw new Aviso(`«${archivo.name}» no se pudo abrir: no es una foto ni un PDF, o está dañado.`);
  }
  function abre(foto) {
    return new Promise((bien) => { const im = el('img'), u = URL.createObjectURL(foto), fin = (si) => { URL.revokeObjectURL(u); bien(si); }; im.onload = () => fin(true); im.onerror = () => fin(false); im.src = u; });
  }
  document.querySelectorAll('[data-subir]').forEach((i) => i.addEventListener('change', () => {
    const b = borrador, tipo = i.dataset.subir, elegidos = [...i.files]; i.value = ''; error($('fPedido'), ''); if (!elegidos.length) return;
    b.preparando[tipo] += elegidos.length; b.tocado = true; pintarArchivos();
    b.listas = b.listas.then(() => preparar(b, i, elegidos));   // de una en una: varias fotos grandes a la vez traban un celular
  }));
  async function preparar(b, campo, elegidos) {
    const tipo = campo.dataset.subir, malos = new Set();
    for (const a of elegidos) {
      try {
        if (b.archivos.length >= MAX_ARCHIVOS) throw new Aviso(`Puedes subir hasta ${MAX_ARCHIVOS} archivos por pedido. Quita uno para agregar otro.`);
        const x = await acomodar(a);
        if (x.blob.size > MAX_MB * 1048576) throw new Aviso(`«${a.name}» pesa más de ${MAX_MB} MB.`);
        if (b === borrador) b.archivos.push({ ...x, clave: tipo + '-' + (Date.now() + b.archivos.length).toString(36) + azar().slice(0, 6), nombre: a.name, foto: x.tipo === 'application/pdf' ? null : URL.createObjectURL(x.blob) });
      } catch (e) { malos.add(e instanceof Aviso ? e.message : `No se pudo abrir «${a.name}».`); }
      b.preparando[tipo]--; if (b === borrador) pintarArchivos();
    }
    if (!malos.size) return;
    b.fallo = new Aviso([...malos].join('\n')); b.fallo.campo = campo;
    if (b === borrador && !$('enviar').disabled) error($('fPedido'), b.fallo.message, campo);   // si ya tocó «Enviar», lo muestra el envío
  }
  let quitado = 0;   // cuándo se quitó el último: el segundo toque de un doble toque caería en el archivo que sube a su lugar
  function pintarArchivos() {
    document.querySelectorAll('[data-archivos]').forEach((ul) => {
      const tipo = ul.dataset.archivos, n = borrador.preparando[tipo];
      ul.replaceChildren(...borrador.archivos.filter((a) => a.clave.startsWith(tipo + '-')).map((a, i) => {
        const li = el('li'), q = el('button', '', 'Quitar'); q.type = 'button'; q.setAttribute('aria-label', 'Quitar ' + a.nombre);
        if (a.foto) { const im = el('img'); im.src = a.foto; im.alt = ''; im.onerror = () => im.remove(); li.append(im); }
        li.append(el('span', '', a.nombre), q); q.onclick = () => { if (Date.now() - quitado < 500) return; quitado = Date.now(); if (a.foto) URL.revokeObjectURL(a.foto); borrador.archivos.splice(borrador.archivos.indexOf(a), 1); borrador.tocado = true; pintarArchivos();
          (ul.querySelectorAll('button')[i] || document.querySelector(`[data-subir=${tipo}]`)).focus(); };   // si no, con el teclado habría que empezar desde arriba
        return li;
      }), ...(n ? [el('li', '', n === 1 ? 'Preparando 1 archivo…' : `Preparando ${n} archivos…`)] : []));
    });
  }
  const rutaDe = (b, a) => `doctores/${b.id}/${a.clave}.${a.ext}`;
  function subirUno(a, ruta, avance) {
    return new Promise((bien, mal) => {
      const x = new XMLHttpRequest(); let reloj;
      const vivo = () => { clearTimeout(reloj); reloj = setTimeout(() => x.abort(), 45000); };   // se corta si deja de avanzar, no por tardada
      const falla = () => { clearTimeout(reloj); mal(new Aviso('Se cortó la subida de «' + a.nombre + '». Revisa tu internet y toca el botón otra vez: lo demás no se pierde.')); };
      x.open('POST', `${SB}/storage/v1/object/${CFG.bucket}/${ruta}`);
      Object.entries({ apikey: CFG.supabaseAnonKey, 'Content-Type': a.tipo, 'x-upsert': 'false' }).forEach(([k, v]) => x.setRequestHeader(k, v));
      x.upload.onprogress = (e) => { vivo(); if (e.lengthComputable) avance(e.loaded / e.total); };
      x.onload = () => { clearTimeout(reloj); if ((x.status >= 200 && x.status < 300) || /Duplicate|already exists/i.test(x.responseText)) bien(); else falla(); };
      x.onerror = x.onabort = falla; vivo(); x.send(a.blob);
    });
  }

  // Mientras se envía no se puede cambiar nada: lo que se ve en la pantalla es lo que se manda.
  function bloquear(si) { [...$('fPedido').querySelectorAll('fieldset'), $('p-permiso'), $('volver'), $('salir')].forEach((x) => { x.disabled = si; }); }
  $('fPedido').addEventListener('submit', (ev) => {
    ev.preventDefault(); const f = ev.target, b = borrador, av = $('avance');
    ocupado($('enviar'), f, async () => {
      bloquear(true); b.fallo = null;
      try {
        if (b.preparando.receta + b.preparando.pie) { av.hidden = false; av.textContent = 'Preparando tus archivos…'; await b.listas; if (b.fallo) throw b.fallo; }
        if (!b.corrige && !producto()) { const e = new Aviso('Elige la plantilla.'); e.campo = document.querySelector('[name=producto]'); throw e; }
        exigir(f); revisarMedidas();
        const der = leerPie('derecho'), izq = $('p-igual').checked ? der : leerPie('izquierdo'), algo = (p) => p.arco || p.cuna || p.descarga || p.alza_mm || p.barra || p.herradura;
        if (!b.archivos.some((a) => a.clave.startsWith('receta-')) && !algo(der) && !algo(izq) && val('p-indicaciones').length < 10) throw new Aviso('Falta la receta: sube una foto o un PDF, o escribe qué necesita tu cliente.');
        if (!$('p-permiso').checked) throw new Aviso('Falta confirmar que tu cliente te dio permiso de compartir sus datos.');
        const datos = { cliente: { nombre: val('p-nombre'), edad: val('p-edad'), sexo: val('p-sexo'), peso_kg: val('p-peso').replace(',', '.'), estatura_cm: val('p-estatura') }, talla: val('p-talla'), uso: val('p-uso'), calzado: val('p-calzado'),
          permiso: true, pantalla: b.pantalla, total: b.corrige ? null : precioVisto(), receta: { derecho: der, izquierdo: izq, densidad: val('p-densidad'), indicaciones: val('p-indicaciones') },
          envio: { a: envio(), recibe: val('p-recibe'), telefono: val('p-telefono'), direccion: leerDir('p') } };
        const faltan = b.archivos.filter((a) => !a.subido);
        for (const [i, a] of faltan.entries()) {
          av.hidden = false; av.textContent = `Subiendo archivo ${i + 1} de ${faltan.length}…`;
          await subirUno(a, rutaDe(b, a), (x) => { av.textContent = `Subiendo archivo ${i + 1} de ${faltan.length}… ${Math.round(x * 100)} %`; });
          a.subido = true;
        }
        av.hidden = false; av.textContent = 'Guardando tu pedido…';
        // Va la lista completa: los que ya estaban, solo con su clave; los que se quitaron, no van.
        const archivos = Object.fromEntries(b.archivos.map((a) => [a.clave, a.ya ? null : rutaDe(b, a)]));
        const r = b.corrige ? await rpc('doctor_corregir_pedido', { p_token: token, p_id: b.id, p_datos: datos, p_archivos: archivos, p_version: b.corrige.version })
          : await rpc('doctor_crear_pedido', { p_token: token, p_id: b.id, p_producto: producto(), p_datos: datos, p_archivos: archivos });
        if (r.falta === 'precio') {   // el dueño lo cambió con esta página abierta: que lo vea antes de pedir
          cuenta.precios[producto()] = r.precio; verProductos();
          throw new Aviso(`El precio cambió: ahora es ${pesos(r.precio)}. Todavía no se registra tu pedido. Si estás de acuerdo, toca otra vez «Enviar pedido».`);
        }
        if (r.falta === 'leer_nota') {   // le pedimos corregir algo mientras tenía abierta esta pantalla
          b.corrige = r.pedido; verNota(r.pedido.nota);
          throw new Aviso(`Mientras hacías cambios, te pedimos corregir esto: «${r.pedido.nota.replace(/\.$/, '')}». Revísalo y toca otra vez «Guardar cambios».`);
        }
        const corrige = !!b.corrige; soltarBorrador(); f.reset(); listo(r, corrige); cargar().catch(() => {});
      } finally { bloquear(false); av.hidden = true; }
    });
  });
  function listo(p, corrige) {
    const recien = p.pagado && enviado && enviado.id === p.id && !enviado.pagado && !$('v-listo').hidden;   // acaba de volver de pagar
    enviado = { ...p, corrige };
    $('listoTitulo').textContent = p.etapa === 'cancelado' ? 'Tu pedido está cancelado' : recien ? 'Recibimos tu pago' : corrige ? 'Guardamos tus cambios' : 'Recibimos tu pedido';
    const enPago = PAGOS[p.pago];
    $('listoTexto').textContent = p.etapa === 'corregir_receta' ? `Falta corregir la receta: «${p.nota.replace(/\.$/, '')}». Toca «Ver mis pedidos» y después «Corregir».` + (p.pagado ? '' : ` ${enPago || 'También falta tu pago'}.`)
      : p.etapa === 'revisando_receta' ? `Vamos a revisar la receta${corrige && !recien ? ' otra vez' : ''}. Si falta algo, te avisamos aquí y por WhatsApp.`
      : p.etapa === 'en_diseno' ? 'Ya aceptamos la receta: tu pedido pasa a diseño.'
      : p.etapa !== 'por_pagar' ? `Tu pedido ${p.folio}: ${(ETAPAS[p.etapa] || [p.etapa])[0].toLowerCase()}.`
      : `Tu número de pedido es ${p.folio}. ` + (enPago ? enPago + '.' : p.liga_pago ? `Paga ${pesos(p.total)} para que empecemos: sin el pago no se fabrica.` : 'Te escribimos por WhatsApp para coordinar tu pago.');
    const b = el('button', 'btn btn-outline', 'Ver mis pedidos'); b.type = 'button'; b.onclick = irACuenta;
    $('listoBotones').replaceChildren(...(p.liga_pago && !p.pagado ? [enPago ? liga('Ver mi pago', p.liga_pago, 'btn-outline') : liga('Pagar ' + pesos(p.total), p.liga_pago, 'btn-teal')] : []), b); ver('listo');
  }

  /* ---------- Al abrir ---------- */
  async function abrir() {
    const m = location.hash.match(/^#liga=([0-9a-f]{64})$/);
    if (m) { ligaNueva = m[1]; history.replaceState(null, '', location.pathname); return ver('activar'); }
    if (!token) { ver('portada'); if (location.hash === '#registro') $('registro').scrollIntoView(); return; }
    try { await cargar(); ver('cuenta'); }
    catch (e) { if (!e.vencida) { ver('cuenta'); $('nuevo').hidden = true; $('cuentaError').textContent = e.message; $('cuentaError').hidden = false; } }
  }
  window.addEventListener('hashchange', () => { if (/^#liga=/.test(location.hash)) abrir(); });
  abrir();
})();
