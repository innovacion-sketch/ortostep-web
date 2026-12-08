/* Panel del WhatsApp de ORTOSTEP. Todo el texto de clientes se pinta con textContent, nunca como HTML. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const el = (tipo, clase, texto) => {
    const e = document.createElement(tipo);
    if (clase) e.className = clase;
    if (texto != null) e.textContent = texto;
    return e;
  };
  let actual = null, lista = [], huella = '', huellaLista = '', reloj = null, pendientesAntes = null;

  /* ---------- Conexión ---------- */
  async function api(ruta, metodo, cuerpo) {
    let r;
    try {
      r = await fetch('api/' + ruta, {
        method: metodo || 'GET',
        headers: Object.assign({ 'X-Panel': '1' }, cuerpo ? { 'Content-Type': 'application/json' } : {}),
        body: cuerpo ? JSON.stringify(cuerpo) : undefined
      });
    } catch (e) { throw new Error('No hay conexión con el servicio.'); }
    const datos = await r.json().catch(() => ({}));
    if (r.status === 401 && ruta !== 'entrar') { mostrarEntrada(); throw new Error(''); }
    if (!r.ok) throw new Error(typeof datos.detail === 'string' ? datos.detail : 'Revisa lo que escribiste: algo falta o es demasiado largo.');
    return datos;
  }
  let tiempoAviso;
  function aviso(texto, mal) {
    if (!texto) return;
    const a = $('aviso');
    a.textContent = texto; a.classList.toggle('mal', !!mal); a.hidden = false;
    clearTimeout(tiempoAviso);
    tiempoAviso = setTimeout(() => { a.hidden = true; }, mal ? 9000 : 3500);
  }
  const falla = (e) => aviso(e.message, true);
  async function ocupado(boton, tarea) {
    boton.disabled = true;
    try { return await tarea(); } catch (e) { falla(e); } finally { boton.disabled = false; }
  }

  /* ---------- Entrar y salir ---------- */
  function mostrarEntrada() { clearInterval(reloj); reloj = null; $('app').hidden = true; $('entrada').hidden = false; $('clave').focus(); }
  function mostrarApp() {
    $('entrada').hidden = true; $('app').hidden = false;
    if (!reloj) reloj = setInterval(refrescar, 10000);
  }
  $('formEntrar').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const b = ev.submitter || ev.target.querySelector('button'), err = $('errorEntrar');
    err.hidden = true; b.disabled = true;
    try {
      await api('entrar', 'POST', { clave: $('clave').value });
      $('clave').value = ''; mostrarApp(); await refrescar();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
    b.disabled = false;
  });
  $('salir').addEventListener('click', async () => { await api('salir', 'POST').catch(() => {}); mostrarEntrada(); });

  /* ---------- Secciones ---------- */
  const botones = Array.from(document.querySelectorAll('[data-seccion]'));
  botones.forEach((b) => b.addEventListener('click', () => {
    const s = b.dataset.seccion;
    botones.forEach((x) => x.toggleAttribute('aria-current', x === b));
    b.setAttribute('aria-current', 'page');
    ['chats', 'respuestas', 'datos', 'probar'].forEach((n) => { $('s-' + n).hidden = n !== s; });
    if (s === 'respuestas') cargarRespuestas().catch(falla);
    if (s === 'datos') cargarDatos().catch(falla);
    if (s === 'probar') $('pruebaTexto').focus();
  }));

  /* ---------- Chats ---------- */
  function telefonoBonito(t) {
    const m = /^\+521?(\d{2})(\d{4})(\d{4})$/.exec(t);
    return m ? `${m[1]} ${m[2]} ${m[3]}` : t;
  }
  function hora(iso) {
    const d = new Date(iso), hoy = new Date();
    return d.toDateString() === hoy.toDateString()
      ? d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString('es-MX', { day: 'numeric', month: 'short' });
  }
  const estadoDe = (c) => c.pendiente ? 'Espera a una persona' : c.modo === 'humano' ? 'Lo atiende el equipo' : 'Lo atiende el asistente';

  function pintarLista() {
    const b = $('buscar').value.trim().toLowerCase(), ul = $('lista');
    const digitos = b.replace(/\D/g, '');
    // Si nada cambió no se vuelve a pintar: así no se pierde el clic ni el foco de quien está usando la lista.
    const nueva = JSON.stringify([lista, b, actual]);
    if (nueva === huellaLista) return;
    huellaLista = nueva;
    ul.replaceChildren();
    lista.filter((c) => !b || c.nombre.toLowerCase().includes(b) || (digitos && c.telefono.includes(digitos))).forEach((c) => {
      const bt = el('button', c.pendiente ? 'espera' : ''), f = el('span', 'fila');
      f.append(el('strong', '', c.nombre || telefonoBonito(c.telefono)), el('small', '', hora(c.ultimo_mensaje)));
      bt.append(f, el('span', 'previa', ({ bot: 'Asistente: ', asesor: 'Equipo: ' }[c.ultimo_autor] || '') + (c.ultimo_texto || 'Archivo')), el('span', 'etiqueta', estadoDe(c)));
      if (c.telefono === actual) bt.setAttribute('aria-current', 'true');
      bt.addEventListener('click', () => abrir(c.telefono));
      const li = el('li'); li.append(bt); ul.append(li);
    });
    $('listaVacia').hidden = lista.length > 0;
    const n = lista.filter((c) => c.pendiente).length, g = $('globo');
    g.textContent = n; g.hidden = !n;
    document.title = (n ? `(${n}) ` : '') + 'WhatsApp · ORTOSTEP';
    if (pendientesAntes !== null && n > pendientesAntes) sonar();
    pendientesAntes = n;
  }
  function sonar() {
    try {
      const c = new (window.AudioContext || window.webkitAudioContext)(), o = c.createOscillator(), g = c.createGain();
      o.frequency.value = 740; g.gain.setValueAtTime(0.12, c.currentTime); g.gain.exponentialRampToValueAtTime(0.001, c.currentTime + 0.5);
      o.connect(g).connect(c.destination); o.start(); o.stop(c.currentTime + 0.5); o.onended = () => c.close();
    } catch (e) { /* el navegador no deja sonar hasta que alguien toque la página */ }
  }
  $('buscar').addEventListener('input', pintarLista);

  async function refrescar() {
    try {
      lista = await api('chats');
      pintarLista();
      if (actual && !$('s-chats').hidden) await pintarChat(false);
    } catch (e) { falla(e); }
  }
  async function abrir(tel) {
    actual = tel; huella = ''; $('texto').value = '';
    $('s-chats').classList.add('abierto');
    pintarLista();
    try { await pintarChat(true); } catch (e) { falla(e); }
  }
  function cerrarVista() {
    actual = null; $('chat').hidden = true; $('sinChat').hidden = false; $('s-chats').classList.remove('abierto'); pintarLista();
  }
  $('volver').addEventListener('click', cerrarVista);

  const ENVIOS = { queued: 'enviando', accepted: 'enviando', sending: 'enviando', sent: 'enviado', delivered: 'entregado', read: 'leído' };
  const ARCHIVOS = { imagen: 'Foto', video: 'Video', audio: 'Nota de voz', documento: 'Documento', contacto: 'Contacto', ubicacion: 'Ubicación', otro: 'Mensaje que no se puede mostrar' };
  function burbuja(m) {
    const d = el('div', 'm ' + m.autor);
    if (m.archivo) {
      const url = 'api/archivo/' + m.id;
      if (m.tipo === 'imagen') { const i = el('img'); i.src = url; i.alt = 'Foto del cliente'; i.loading = 'lazy'; d.append(i); }
      else if (m.tipo === 'audio') { const a = el('audio'); a.src = url; a.controls = true; a.preload = 'none'; d.append(a); }
      else if (m.tipo === 'video') { const v = el('video'); v.src = url; v.controls = true; v.preload = 'none'; d.append(v); }
      else { const a = el('a', '', 'Descargar ' + (ARCHIVOS[m.tipo] || 'archivo').toLowerCase()); a.href = url; d.append(a); }
    } else if (m.tipo && m.tipo !== 'texto') d.append(el('em', '', ARCHIVOS[m.tipo] || 'Archivo'), document.createTextNode(m.texto ? '\n' : ''));
    if (m.texto) d.append(document.createTextNode(m.texto));
    const quien = { bot: 'Asistente', asesor: 'Equipo' }[m.autor];
    if (m.creado) d.append(el('small', '', [quien, hora(m.creado), ENVIOS[m.envio]].filter(Boolean).join(' · ')));
    if (m.envio === 'failed') d.append(el('small', 'error', 'No se entregó. ' + (m.envio_error || '')));
    return d;
  }
  async function pintarChat(alFinal) {
    const tel = actual, r = await api('chats/' + encodeURIComponent(tel));
    if (tel !== actual) return;
    const c = r.chat, caja = $('mensajes'), nueva = JSON.stringify(r);
    if (nueva === huella) return;
    huella = nueva;
    $('sinChat').hidden = true; $('chat').hidden = false;
    $('cNombre').textContent = (c.nombre ? c.nombre + ' · ' : '') + telefonoBonito(c.telefono);
    $('cEstado').textContent = estadoDe(c) + (c.motivo && (c.pendiente || c.modo === 'humano') ? ': ' + c.motivo : '');
    $('cPedidos').textContent = r.pedidos.length ? 'Pedidos de este número: ' + r.pedidos.map((p) => `${p.folio} (${p.producto}, ${p.etapa.replace(/_/g, ' ')})`).join('; ') : 'Sin pedidos con este número';
    $('aBot').hidden = c.modo === 'bot' && !c.pendiente;
    $('formResponder').hidden = !c.ventana_abierta; $('cerrada').hidden = c.ventana_abierta;
    const abajo = alFinal || caja.scrollHeight - caja.scrollTop - caja.clientHeight < 80;
    caja.replaceChildren(...r.mensajes.map(burbuja));
    if (abajo) caja.scrollTop = caja.scrollHeight;
  }
  $('formResponder').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const t = $('texto'), texto = t.value.trim(), tel = actual;
    if (!texto) return;
    ocupado(ev.target.querySelector('button'), async () => {
      try { await api('chats/' + encodeURIComponent(tel) + '/responder', 'POST', { texto: texto }); if (tel === actual) t.value = ''; }
      finally { await refrescar(); }
    });
  });
  $('texto').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $('formResponder').requestSubmit(); }
  });
  const accion = (id, ruta, listo, pregunta) => $(id).addEventListener('click', (ev) => {
    if (pregunta && !window.confirm(pregunta)) return;
    const tel = actual;
    ocupado(ev.target, async () => {
      await api('chats/' + encodeURIComponent(tel) + '/' + ruta, 'POST');
      aviso(listo);
      if (ruta === 'borrar') cerrarVista();
      await refrescar();
    });
  });
  accion('aBot', 'bot', 'El asistente vuelve a contestar este chat.');
  accion('aCerrar', 'cerrar', 'Tema cerrado. Lo siguiente que escriba se atiende como consulta nueva.');
  accion('aBorrar', 'borrar', 'Chat borrado.', '¿Borrar este chat y todos sus mensajes? No se puede deshacer. Sus pedidos no se tocan.');

  /* ---------- Respuestas ---------- */
  let numero = 0;
  function campo(ficha, texto, control) {
    const id = 'c' + (++numero), l = el('label', '', texto);
    l.htmlFor = id; control.id = id; ficha.append(l, control);
    return control;
  }
  function fichaRespuesta(r) {
    const f = el('form', 'ficha' + (r.activa ? '' : ' apagada'));
    const p = campo(f, 'Pregunta', el('input')); p.value = r.pregunta; p.maxLength = 300; p.required = true;
    const t = campo(f, 'Respuesta', el('textarea')); t.value = r.respuesta; t.maxLength = 3000; t.required = true; t.rows = Math.min(9, Math.max(3, Math.ceil(r.respuesta.length / 95)));
    const tema = campo(f, 'Tema', el('input')); tema.value = r.tema; tema.maxLength = 60; tema.required = true;
    const pie = el('div', 'pie'), b = el('button', 'principal', r.clave ? 'Guardar' : 'Agregar'), cas = el('label', 'casilla'), ch = el('input');
    ch.type = 'checkbox'; ch.checked = r.activa; cas.append(ch, document.createTextNode('El asistente la usa'));
    b.type = 'submit'; pie.append(b, cas); f.append(pie);
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ocupado(b, async () => {
        const datos = { tema: tema.value, pregunta: p.value, respuesta: t.value, activa: ch.checked };
        await api('respuestas' + (r.clave ? '/' + encodeURIComponent(r.clave) : ''), r.clave ? 'PUT' : 'POST', datos);
        aviso(r.clave ? 'Guardado. El asistente ya usa el cambio.' : 'Agregada. El asistente ya la usa.');
        if (r.clave) f.classList.toggle('apagada', !ch.checked); else await cargarRespuestas();
      });
    });
    return f;
  }
  async function cargarRespuestas() { $('listaRespuestas').replaceChildren(...(await api('respuestas')).map(fichaRespuesta)); }
  $('nueva').addEventListener('click', () => {
    const f = fichaRespuesta({ pregunta: '', respuesta: '', tema: 'General', activa: true });
    $('listaRespuestas').prepend(f); f.querySelector('input').focus();
  });

  /* ---------- Datos ---------- */
  const NOMBRES = {
    tiempo_diseno: 'Tiempo de diseño y fabricación', tiempo_envio: 'Tiempo de envío', precio_clasica: 'Precio · Plantilla Clásica',
    precio_deportiva: 'Precio · Plantilla Deportiva', precio_sandalia: 'Precio · Sandalia', precio_bostoniana: 'Precio · Bostoniana',
    enlace_pagina: 'Liga de la página', correo: 'Correo', metodos_pago: 'Formas de pago', facturacion: 'Factura e IVA',
    devoluciones: 'Devoluciones de dinero', horario_asesores: 'Horario del equipo', horas_reactivar_bot: 'Horas para que el asistente retome'
  };
  function fichaDato(a) {
    const f = el('form', 'ficha'), largo = ['metodos_pago', 'facturacion', 'devoluciones'].includes(a.clave);
    const c = campo(f, NOMBRES[a.clave] || a.clave, el(largo ? 'textarea' : 'input')); c.value = a.valor; c.maxLength = 1500;
    f.append(el('p', 'desc', a.descripcion));
    const pie = el('div', 'pie'), b = el('button', 'principal', 'Guardar'), sin = el('span', 'sin', 'Sin definir');
    b.type = 'submit'; sin.hidden = !!a.valor;
    pie.append(b, el('code', '', '{' + a.clave + '}'));
    if (a.publico) pie.append(el('span', 'marca', 'página y WhatsApp'));
    pie.append(sin); f.append(pie);
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ocupado(b, async () => {
        const g = await api('ajustes/' + encodeURIComponent(a.clave), 'PUT', { valor: c.value });
        c.value = g.valor; sin.hidden = !!g.valor; aviso('Guardado.');
      });
    });
    return f;
  }
  async function cargarDatos() { $('listaDatos').replaceChildren(...(await api('ajustes')).map(fichaDato)); }

  /* ---------- Probar ---------- */
  let prueba = [], vuelta = 0;
  function pintarPrueba(extra) {
    const c = $('pruebaMensajes');
    c.replaceChildren(...prueba.map(burbuja)); if (extra) c.append(el('div', 'm sistema', extra));
    c.scrollTop = c.scrollHeight;
  }
  $('formProbar').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const i = $('pruebaTexto'), texto = i.value.trim(), esta = vuelta;
    if (!texto) return;
    prueba.push({ autor: 'cliente', tipo: 'texto', texto: texto }); i.value = ''; pintarPrueba('Escribiendo…');
    ocupado(ev.target.querySelector('button'), async () => {
      try {
        const r = await api('probar', 'POST', { mensajes: prueba.filter((m) => m.autor !== 'sistema').slice(-39).map((m) => ({ autor: m.autor, texto: m.texto })) });
        if (esta !== vuelta) return;
        prueba.push({ autor: 'bot', tipo: 'texto', texto: r.texto });
        if (r.motivo) prueba.push({ autor: 'sistema', tipo: 'texto', texto: 'Aquí el chat pasaría a una persona. Motivo: ' + r.motivo });
        pintarPrueba();
      } catch (e) { if (esta === vuelta) { prueba.pop(); i.value = texto; pintarPrueba(); } throw e; }
      i.focus();
    });
  });
  $('pruebaLimpiar').addEventListener('click', () => { vuelta++; prueba = []; pintarPrueba(); $('pruebaTexto').focus(); });

  /* ---------- Arranque ---------- */
  (async () => {
    try { lista = await api('chats'); mostrarApp(); pintarLista(); }
    catch (e) { if (e.message) { mostrarApp(); falla(e); } }
  })();
})();
