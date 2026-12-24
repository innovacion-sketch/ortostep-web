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

  /* ---------- Números y fechas ---------- */
  const cifra = (n) => Number(n || 0).toLocaleString('es-MX');
  const pesos = (n) => n == null ? '—' : '$' + Math.round(n).toLocaleString('es-MX');
  const plural = (n, uno, varios) => cifra(n) + ' ' + (n === 1 ? uno : varios);
  const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  function aFecha(iso) {   // 'AAAA-MM-DD' → mediodía de ese día, para que la zona horaria no lo mueva
    const [a, m, d] = String(iso).split('-').map(Number);
    return new Date(a, m - 1, d, 12);
  }
  const fechaCorta = (iso) => aFecha(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'short' }).replace('.', '');
  const fechaLarga = (iso, extra) => aFecha(iso).toLocaleDateString('es-MX', Object.assign({ day: 'numeric', month: 'long' }, extra));
  const horaCorta = (d) => d.toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  function duracion(min) {
    if (min == null) return '—';
    if (min < 1) return 'menos de 1 min';
    const total = Math.round(min);   // se redondea antes de elegir la unidad: 59.6 min es «1 h», no «60 min»
    if (total < 60) return total + ' min';
    if (total < 1440) {
      const h = Math.floor(total / 60), m = total % 60;
      return m ? `${h} h ${m} min` : `${h} h`;
    }
    const d = Math.round(total / 144) / 10;
    return (d === 1 ? '1 día' : d.toLocaleString('es-MX') + ' días');
  }

  /* ---------- Entrar y salir ---------- */
  function mostrarEntrada() { clearInterval(reloj); reloj = null; $('app').hidden = true; $('entrada').hidden = false; $('clave').focus(); }
  function mostrarApp() {
    $('entrada').hidden = true; $('app').hidden = false;
    if (!reloj) reloj = setInterval(refrescar, 10000);
    abrirSeccion(seccionGuardada());
    cargarRapidas().catch(() => {});   // si falla, la lista de ⚡ dice por qué
    if (seccionGuardada() !== 'doctores') cargarDoctores().catch(() => {});   // para el número rojo de la pestaña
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
  const SECCIONES = ['resumen', 'chats', 'doctores', 'rapidas', 'respuestas', 'datos', 'probar'], RECUERDO = 'ortostep-panel-seccion';
  const botones = Array.from(document.querySelectorAll('[data-seccion]'));
  function seccionGuardada() {
    try {
      const s = localStorage.getItem(RECUERDO);
      return SECCIONES.includes(s) ? s : 'resumen';
    } catch (e) { return 'resumen'; }
  }
  function abrirSeccion(s) {
    if (!SECCIONES.includes(s)) s = 'resumen';
    botones.forEach((x) => { if (x.dataset.seccion === s) x.setAttribute('aria-current', 'page'); else x.removeAttribute('aria-current'); });
    SECCIONES.forEach((n) => { $('s-' + n).hidden = n !== s; });
    try { localStorage.setItem(RECUERDO, s); } catch (e) { /* navegador en modo privado: no se recuerda, y ya */ }
    const b = botones.find((x) => x.dataset.seccion === s);
    if (b && b.scrollIntoView) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });   // en celular la barra se desliza
    if (s === 'resumen') cargarResumen();
    if (s === 'doctores') cargarDoctores().catch(falla); else $('doctoresAviso').hidden = true;
    if (s === 'rapidas') abrirRapidas();
    if (s === 'respuestas') cargarRespuestas().catch(falla);
    if (s === 'datos') cargarDatos().catch(falla);
    if (s === 'probar') $('pruebaTexto').focus();
  }
  botones.forEach((b) => b.addEventListener('click', () => abrirSeccion(b.dataset.seccion)));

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
  // Mismas reglas que estadoDe.
  const FILTROS = {
    todos: () => true,
    espera: (c) => !!c.pendiente,
    equipo: (c) => !c.pendiente && c.modo === 'humano',
    asistente: (c) => !c.pendiente && c.modo !== 'humano'
  };
  let filtroChats = 'todos';
  const botonesFiltro = Array.from(document.querySelectorAll('[data-filtro]'));
  function elegirFiltro(f) {
    filtroChats = FILTROS[f] ? f : 'todos';
    botonesFiltro.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filtro === filtroChats)));
    pintarLista();
  }
  botonesFiltro.forEach((b) => b.addEventListener('click', () => elegirFiltro(b.dataset.filtro)));

  function pintarLista() {
    const b = $('buscar').value.trim().toLowerCase(), ul = $('lista');
    const digitos = b.replace(/\D/g, '');
    // Si nada cambió no se vuelve a pintar: así no se pierde el clic ni el foco de quien está usando la lista.
    const nueva = JSON.stringify([lista, b, actual, filtroChats]);
    if (nueva === huellaLista) return;
    huellaLista = nueva;
    ul.replaceChildren();
    const visibles = lista.filter(FILTROS[filtroChats])
      .filter((c) => !b || c.nombre.toLowerCase().includes(b) || (digitos && c.telefono.includes(digitos)));
    visibles.forEach((c) => {
      const bt = el('button', c.pendiente ? 'espera' : ''), f = el('span', 'fila');
      f.append(el('strong', '', c.nombre || telefonoBonito(c.telefono)), el('small', '', hora(c.ultimo_mensaje)));
      bt.append(f, el('span', 'previa', ({ bot: 'Asistente: ', asesor: 'Equipo: ', sistema: 'Aviso automático: ' }[c.ultimo_autor] || '') + (c.ultimo_texto || 'Archivo')), el('span', 'etiqueta', estadoDe(c)));
      if (c.telefono === actual) bt.setAttribute('aria-current', 'true');
      bt.addEventListener('click', () => abrir(c.telefono));
      const li = el('li'); li.append(bt); ul.append(li);
    });
    $('listaVacia').hidden = lista.length > 0;
    $('sinCoincidencias').hidden = !lista.length || visibles.length > 0;
    botonesFiltro.forEach((x) => { x.querySelector('.n').textContent = '(' + lista.filter(FILTROS[x.dataset.filtro]).length + ')'; });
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

  let vueltasChats = 0;
  async function refrescar() {
    if (++vueltasChats % 6 === 0) cargarDoctores(true).catch(() => {});   // cada minuto: ¿hay recetas o doctores nuevos?
    try {
      lista = await api('chats');
      pintarLista();
      if (actual && !$('s-chats').hidden) await pintarChat(false);
    } catch (e) { falla(e); }
  }
  async function abrir(tel) {
    actual = tel; huella = ''; $('texto').value = ''; cerrarMenu();
    $('s-chats').classList.add('abierto');
    pintarLista();
    try { await pintarChat(true); } catch (e) { falla(e); }
  }
  function cerrarVista() {
    actual = null; $('chat').hidden = true; $('sinChat').hidden = false; $('s-chats').classList.remove('abierto'); cerrarMenu(); pintarLista();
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
    // «sistema»: los avisos automáticos de logística (pedido enviado o entregado), con el texto que recibió el cliente.
    const quien = { bot: 'Asistente', asesor: 'Equipo', sistema: 'Aviso automático' }[m.autor];
    if (m.creado) d.append(el('small', '', [quien, hora(m.creado), ENVIOS[m.envio]].filter(Boolean).join(' · ')));
    if (m.envio === 'failed') d.append(el('small', 'error', 'No se entregó. ' + (m.envio_error || '')));
    return d;
  }
  // «OS-… (Plantilla Clásica, en diseño)». En un 2x1 también va su 2.º par, que tiene su propio folio y su propia etapa.
  function pedidoTexto(p) {
    const etapa = (e) => (ETAPAS[e] || String(e || '').replace(/_/g, ' ')).toLowerCase();
    let t = `${p.folio} (${p.producto}, ${etapa(p.etapa)})`;
    if (p.segundo) t += ` y su 2.º par ${p.segundo.folio} (${p.segundo.producto}, ${etapa(p.segundo.etapa)})`;
    return t;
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
    $('cPedidos').textContent = r.pedidos.length ? 'Pedidos de este número: ' + r.pedidos.map(pedidoTexto).join('; ') : 'Sin pedidos con este número';
    $('aBot').hidden = c.modo === 'bot' && !c.pendiente;
    $('formResponder').hidden = !c.ventana_abierta; $('cerrada').hidden = c.ventana_abierta;
    const abajo = alFinal || caja.scrollHeight - caja.scrollTop - caja.clientHeight < 80;
    caja.replaceChildren(...r.mensajes.map(burbuja));
    if (abajo) caja.scrollTop = caja.scrollHeight;
  }
  $('formResponder').addEventListener('submit', (ev) => {
    ev.preventDefault();
    cerrarMenu();
    const t = $('texto'), texto = t.value.trim(), tel = actual;
    if (!texto) return;
    ocupado(ev.target.querySelector('button[type=submit]'), async () => {
      try { await api('chats/' + encodeURIComponent(tel) + '/responder', 'POST', { texto: texto }); if (tel === actual) t.value = ''; }
      finally { await refrescar(); }
    });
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

  /* ---------- Respuestas rápidas dentro del chat ----------
     Con "/" o con ⚡ se abre una lista. Elegir una solo la pone en el cuadro de texto: nunca se envía sola. */
  let rapidas = [], rapidasError = '', menu = null, descartada = -1;
  const sinAcentos = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  async function cargarRapidas() {
    try { rapidas = await api('rapidas'); rapidasError = ''; }
    catch (e) { rapidasError = e.message; throw e; }
    if (menu) { menu.opciones = buscarRapidas(menu.tk.q); menu.activa = menu.opciones.length ? 0 : -1; pintarMenu(); }
    return rapidas;
  }
  function buscarRapidas(q) {
    q = sinAcentos(q);
    if (!q) return rapidas.slice();
    const lugar = (r) => r.atajo.startsWith(q) ? 0 : r.atajo.includes(q) ? 1 : sinAcentos(r.texto_listo + ' ' + r.texto).includes(q) ? 2 : 3;
    return rapidas.map((r) => [lugar(r), r]).filter((x) => x[0] < 3).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  }
  // El "/algo" que se está escribiendo justo antes del cursor, al inicio o después de un espacio.
  // Se busca con lo escrito antes del cursor, pero al elegir se cambia la palabra completa (si el cursor quedó a la mitad).
  function barraEscrita(t) {
    if (t.selectionStart !== t.selectionEnd) return null;
    const antes = t.value.slice(0, t.selectionStart), m = /(^|\s)\/([^\s/]*)$/.exec(antes);
    if (!m) return null;
    const despues = /^[^\s/]*/.exec(t.value.slice(t.selectionStart))[0];
    return { inicio: antes.length - m[2].length - 1, fin: antes.length + despues.length, q: m[2] };
  }
  function abrirMenu(modo, tk) {
    const opciones = buscarRapidas(tk.q);
    menu = { modo: modo, tk: tk, opciones: opciones, activa: opciones.length ? 0 : -1 };
    pintarMenu();
  }
  function cerrarMenu() { if (menu) { menu = null; pintarMenu(); } }
  function pintarMenu() {
    const ul = $('rapidasMenu'), t = $('texto');
    ul.replaceChildren();
    $('bRapidas').setAttribute('aria-expanded', String(!!menu));
    t.setAttribute('aria-expanded', String(!!menu));
    t.removeAttribute('aria-activedescendant');
    ul.hidden = !menu;
    if (!menu) return;
    if (!menu.opciones.length) {
      const nada = el('li', 'nada', rapidasError || (rapidas.length
        ? 'Ninguna respuesta rápida coincide con «' + menu.tk.q + '».'
        : 'Aún no hay respuestas rápidas. Agrégalas en la pestaña Respuestas rápidas.'));
      nada.setAttribute('role', 'option'); nada.setAttribute('aria-disabled', 'true');
      ul.append(nada);
      return;
    }
    menu.opciones.forEach((r, i) => {
      const li = el('li');
      li.id = 'rapida-' + i;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === menu.activa));
      li.append(el('strong', '', '/' + r.atajo), el('span', '', r.texto_listo));
      li.addEventListener('mousedown', (ev) => ev.preventDefault());   // que el cuadro de texto no pierda el foco
      li.addEventListener('click', () => usarRapida(i));
      ul.append(li);
    });
    if (menu.activa >= 0) {
      t.setAttribute('aria-activedescendant', 'rapida-' + menu.activa);
      const activa = ul.children[menu.activa];
      if (activa.scrollIntoView) activa.scrollIntoView({ block: 'nearest' });
    }
  }
  function usarRapida(i) {
    const r = menu && menu.opciones[i], t = $('texto');
    if (!r) return;
    const { inicio, fin } = menu.tk;
    t.value = t.value.slice(0, inicio) + r.texto_listo + t.value.slice(fin);
    const pos = inicio + r.texto_listo.length;
    descartada = -1; cerrarMenu();
    t.focus(); t.setSelectionRange(pos, pos);
  }
  function revisarBarra() {
    const tk = barraEscrita($('texto'));
    if (!tk) { descartada = -1; cerrarMenu(); return; }
    if (tk.inicio === descartada) return;   // ya la cerró con Esc
    abrirMenu('barra', tk);
  }
  $('texto').addEventListener('input', revisarBarra);
  $('texto').addEventListener('click', () => { if (menu) revisarBarra(); });
  $('texto').addEventListener('keyup', (ev) => { if (menu && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) revisarBarra(); });
  $('texto').addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== $('texto')) cerrarMenu(); }, 150));
  $('texto').addEventListener('keydown', (ev) => {
    if (menu && !ev.isComposing) {
      const n = menu.opciones.length;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (n) { menu.activa = (menu.activa + (ev.key === 'ArrowDown' ? 1 : -1) + n) % n; pintarMenu(); }
        return;
      }
      if (ev.key === 'Enter') {
        ev.preventDefault();   // con la lista abierta, Enter elige; nunca envía
        if (menu.activa >= 0) usarRapida(menu.activa);
        else { descartada = menu.modo === 'barra' ? menu.tk.inicio : -1; cerrarMenu(); }
        return;
      }
      if (ev.key === 'Escape') {
        ev.preventDefault();
        descartada = menu.modo === 'barra' ? menu.tk.inicio : -1;
        cerrarMenu();
        return;
      }
    }
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); $('formResponder').requestSubmit(); }
  });
  $('bRapidas').addEventListener('mousedown', (ev) => ev.preventDefault());
  $('bRapidas').addEventListener('click', () => {
    const t = $('texto');
    if (menu) { cerrarMenu(); t.focus(); return; }
    abrirMenu('boton', { inicio: t.selectionStart, fin: t.selectionEnd, q: '' });
    t.focus();
    if (rapidasError) cargarRapidas().catch(() => {});   // quizá ya se arregló
  });

  /* ---------- Sección Respuestas rápidas ---------- */
  let numero = 0;
  function campo(ficha, texto, control) {
    const id = 'c' + (++numero), l = el('label', '', texto);
    l.htmlFor = id; control.id = id; ficha.append(l, control);
    return control;
  }
  function vacioRapidas() {
    $('rapidasVacio').hidden = !!rapidasError || $('listaRapidas').children.length > 0;
  }
  async function abrirRapidas() {
    const est = $('rapidasEstado');
    est.className = 'estado'; est.textContent = 'Cargando…'; est.hidden = false; $('rapidasVacio').hidden = true;
    try {
      await cargarRapidas();
      est.hidden = true;
      $('listaRapidas').replaceChildren(...rapidas.map(fichaRapida));
    } catch (e) {
      est.className = 'estado error'; est.textContent = e.message; est.hidden = !e.message;
      $('listaRapidas').replaceChildren();
    }
    vacioRapidas();
  }
  function fichaRapida(r) {
    const f = el('form', 'ficha rapida');
    const id = 'c' + (++numero), etiqueta = el('label', '', 'Atajo'), caja = el('div', 'atajo'), a = el('input');
    etiqueta.htmlFor = id; a.id = id; a.value = r.atajo || ''; a.maxLength = 31; a.required = true; a.placeholder = 'saludo';
    a.autocomplete = 'off'; a.spellcheck = false; a.setAttribute('autocapitalize', 'none');
    caja.append(el('span', '', '/'), a);
    f.append(etiqueta, caja);
    const t = campo(f, 'Texto', el('textarea'));
    t.value = r.texto || ''; t.maxLength = 2000; t.required = true;
    t.rows = Math.min(8, Math.max(3, Math.ceil((r.texto || '').length / 90)));
    const titulo = el('p', 'desc', 'Así queda al ponerla en un chat:'), listo = el('p', 'listo', r.texto_listo || '');
    titulo.hidden = listo.hidden = !r.id;
    const pie = el('div', 'pie'), b = el('button', 'principal', r.id ? 'Guardar' : 'Agregar'), quitar = el('button', 'peligro', r.id ? 'Borrar' : 'Cancelar');
    b.type = 'submit'; quitar.type = 'button';
    pie.append(b, quitar);
    f.append(titulo, listo, pie);
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ocupado(b, async () => {
        const g = await api('rapidas' + (r.id ? '/' + encodeURIComponent(r.id) : ''), r.id ? 'PUT' : 'POST', { atajo: a.value, texto: t.value });
        if (r.id) {
          Object.assign(r, g);
          a.value = g.atajo; t.value = g.texto; listo.textContent = g.texto_listo;
          aviso('Guardada. Ya la puedes usar en los chats.');
        } else {
          f.replaceWith(fichaRapida(g));
          aviso('Agregada. En un chat escribe /' + g.atajo + ' para usarla.');
        }
        cargarRapidas().catch(() => {});
      });
    });
    quitar.addEventListener('click', () => {
      if (!r.id) { f.remove(); vacioRapidas(); return; }
      if (!window.confirm('¿Borrar la respuesta rápida /' + r.atajo + '? No se puede deshacer.')) return;
      ocupado(quitar, async () => {
        await api('rapidas/' + encodeURIComponent(r.id), 'DELETE');
        f.remove(); vacioRapidas();
        aviso('Respuesta rápida borrada.');
        cargarRapidas().catch(() => {});
      });
    });
    return f;
  }
  $('nuevaRapida').addEventListener('click', () => {
    const f = fichaRapida({ atajo: '', texto: '' });
    $('listaRapidas').prepend(f); vacioRapidas();
    f.querySelector('input').focus();
  });

  /* ---------- Respuestas del asistente ---------- */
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
    devoluciones: 'Devoluciones de dinero', horario_asesores: 'Horario del equipo', horas_reactivar_bot: 'Horas para que el asistente retome',
    promo_2x1_hasta: 'Último día del 2x1 de apertura (AAAA-MM-DD)',
    avisos_whatsapp: 'Avisos automáticos por WhatsApp (si / no)',
    plantilla_pedido_enviado: 'Plantilla «tu pedido va en camino» (Content SID de Twilio, HX…)',
    plantilla_pedido_entregado: 'Plantilla «tu pedido se entregó» (Content SID de Twilio, HX…)',
    dominios_rastreo: 'Páginas de paquetería que se aceptan como liga de rastreo (separadas por comas)',
    amazon_codigos_por_dia: 'Tope de códigos de Amazon por día (0 = nadie puede crear)'
  };
  // Datos que solo usa el servicio (no tiene caso escribirlos como {dato} en una respuesta).
  const INTERNOS = ['avisos_whatsapp', 'plantilla_pedido_enviado', 'plantilla_pedido_entregado', 'dominios_rastreo', 'amazon_codigos_por_dia'];
  function fichaDato(a) {
    const f = el('form', 'ficha'), largo = ['metodos_pago', 'facturacion', 'devoluciones', 'dominios_rastreo'].includes(a.clave);
    let control = el(largo ? 'textarea' : 'input');
    if (a.clave === 'avisos_whatsapp') {   // el interruptor: solo si o no
      control = el('select');
      control.append(new Option('No: apagados (no se manda nada)', 'no'), new Option('Sí: encendidos', 'si'));
    } else control.maxLength = 1500;
    const c = campo(f, NOMBRES[a.clave] || a.clave, control); c.value = a.valor;
    f.append(el('p', 'desc', a.descripcion));
    const pie = el('div', 'pie'), b = el('button', 'principal', 'Guardar'), sin = el('span', 'sin', 'Sin definir');
    b.type = 'submit'; sin.hidden = !!a.valor;
    pie.append(b);
    if (!INTERNOS.includes(a.clave)) pie.append(el('code', '', '{' + a.clave + '}'));
    if (a.publico) pie.append(el('span', 'marca', 'página y WhatsApp'));
    pie.append(sin); f.append(pie);
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ocupado(b, async () => {
        const g = await api('ajustes/' + encodeURIComponent(a.clave), 'PUT', { valor: c.value });
        c.value = g.valor; sin.hidden = !!g.valor; aviso('Guardado.');
        cargarRapidas().catch(() => {});   // las respuestas rápidas usan estos datos
      });
    });
    return f;
  }
  // Los precios de doctor se cambian en su pestaña.
  async function cargarDatos() { $('listaDatos').replaceChildren(...(await api('ajustes')).filter((a) => !a.clave.startsWith('doctor_')).map(fichaDato)); }

  /* ---------- Doctores (schema_v13_doctores.sql) ---------- */
  const PLANTILLA = { clasica: 'Plantilla Clásica', deportiva: 'Plantilla Deportiva' };
  const dia = (iso) => new Date(iso).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' });
  function externa(texto, url) { const a = el('a', 'boton', texto); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
  const waDoctor = (tel, texto) => externa('Escribirle por WhatsApp', 'https://wa.me/52' + tel + '?text=' + encodeURIComponent(texto));
  function renglon(caja, titulo, valor) {
    if (valor == null || valor === '') return;
    const p = el('p', 'renglon'); p.append(el('strong', '', titulo + ': '), document.createTextNode(valor)); caja.append(p);
  }
  function botonDe(texto, clase, hacer) {
    const b = el('button', clase, texto); b.type = 'button'; b.addEventListener('click', () => ocupado(b, hacer)); return b;
  }
  // Para lo que no conviene tocar sin querer: pide un segundo toque (un doble clic no cuenta como los dos).
  function conSeguro(texto, seguro, hacer) {
    const b = el('button', 'peligro', texto); b.type = 'button'; let listo = 0;
    b.addEventListener('click', () => {
      if (listo) { if (Date.now() - listo > 500) ocupado(b, hacer); return; }
      listo = Date.now(); b.textContent = seguro; setTimeout(() => { listo = 0; b.textContent = texto; }, 5000);
    });
    return b;
  }
  const enLinea = (d) => [d.calle, d.colonia && 'Col. ' + d.colonia, d.cp && 'CP ' + d.cp, d.ciudad, d.estado].filter(Boolean).join(', ') + (d.referencias ? '. Referencias: ' + d.referencias : '');

  // Lo decidido ya quedó en la base. Si solo falla volver a leer la lista, se dice así: que nadie lo repita creyendo que no se guardó.
  async function yaGuardado(texto) {
    $('aviso').hidden = true;   // si antes hubo un error, ya se corrigió
    try { await cargarDoctores(); if (texto) aviso(texto); }
    catch (e) { if (e.message) aviso((texto || 'Se guardó.') + ' Pero no se pudo actualizar la lista: abre otra vez la pestaña Doctores.', true); }
  }
  // Lo que se estaba escribiendo se conserva al volver a pintar la lista (solo lo que cambió la persona: ver cargarDoctores).
  function conserva(control, clave, valor) { control.dataset.guarda = clave; control.value = control.defaultValue = valor; return control; }

  // Lo que sigue después de decidir: el mensaje listo para mandárselo al doctor.
  function avisarAlDoctor(titulo, tel, texto, doctor) {
    const c = $('doctoresAviso'), pie = el('div', 'pie');
    pie.append(waDoctor(tel, texto), botonDe('Copiar mensaje', '', async () => {
      try { await navigator.clipboard.writeText(texto); aviso('Mensaje copiado.'); } catch (e) { throw new Error('No se pudo copiar: selecciona el texto y cópialo.'); }
    }), botonDe('Listo', 'discreto', async () => { c.hidden = true; }));
    c.replaceChildren(el('h2', '', titulo), el('p', 'desc', 'Se manda desde tu WhatsApp, no desde el del asistente.'), el('p', 'listo', texto), pie);
    c.dataset.doctor = doctor || ''; c.dataset.tel = tel; c.hidden = false; $('s-doctores').scrollTop = 0; c.focus({ preventScroll: true });
  }

  function fichaPrecios(d) {
    const f = el('form', 'ficha'), campos = {}, b = el('button', 'principal', 'Guardar precios'), pie = el('div', 'pie');
    f.append(el('h2', '', 'Precio para doctores'), el('p', 'desc', 'Lo que te paga el doctor por cada par, con envío incluido. Si lo dejas vacío, nadie puede pedir esa plantilla. Los pedidos ya hechos no cambian.'));
    Object.keys(PLANTILLA).forEach((k) => {
      const i = campos[k] = campo(f, `${PLANTILLA[k]} (al público, ${pesos(d.publico[k])})`, el('input'));
      i.inputMode = 'numeric'; i.maxLength = 12; i.placeholder = 'Sin precio'; conserva(i, 'precio-' + k, d.precios[k] == null ? '' : String(d.precios[k]));
      i.addEventListener('input', () => { delete b.dataset.seguro; b.textContent = 'Guardar precios'; });   // otro precio: se vuelve a preguntar si es muy caro
    });
    b.type = 'submit'; pie.append(b);
    if (!Object.values(d.precios).some((x) => x != null)) pie.append(el('span', 'sin', 'Sin precio: los doctores no pueden pedir'));
    if (!d.pagos_listos) f.append(el('p', 'desc', 'Los pagos en línea no están conectados: los doctores no ven el botón para pagar. Se conectan en la pestaña Datos, en la dirección de pagos.'));
    f.append(pie);
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ocupado(b, async () => {
        // Solo lo que cambió la persona: el otro precio pudo cambiar en otro lado mientras esta pantalla estaba abierta.
        const nuevos = Object.keys(PLANTILLA).filter((k) => campos[k].value !== campos[k].defaultValue).map((k) => [k, campos[k].value.replace(/[$,\s]/g, '')]);
        const mal = nuevos.find(([, v]) => v && !/^[1-9]\d{2,5}$/.test(v));
        if (mal) { campos[mal[0]].focus(); throw new Error(`El precio de la ${PLANTILLA[mal[0]]} va en pesos completos, sin centavos, de 100 en adelante. Por ejemplo: 1199`); }
        const caro = nuevos.find(([k, v]) => v && d.publico[k] && Number(v) >= d.publico[k]);
        if (caro && b.dataset.seguro !== '1') { b.dataset.seguro = '1'; b.textContent = 'Guardar de todos modos'; throw new Error(`El precio de doctor de la ${PLANTILLA[caro[0]]} es igual o mayor que el del público. Si así lo quieres, toca otra vez.`); }
        for (const [k, v] of nuevos) await api('ajustes/doctor_precio_' + k, 'PUT', { valor: v });
        Object.values(campos).forEach((i) => { i.defaultValue = i.value; }); await yaGuardado('Precios guardados.');
      });
    });
    return f;
  }

  const dineroDe = (p) => p.pagado ? 'Pagado' : { en_proceso: 'Pago en proceso', en_revision: 'Pago por revisar' }[p.pago] || 'Sin pagar';
  // En qué va un pedido en curso, como lo ve el doctor en su página.
  function vaEn(p) {
    if (p.estado === 'enviado') return 'enviado' + (p.paqueteria ? ' por ' + p.paqueteria : '') + (p.guia ? ', guía ' + p.guia : '');
    return ['stl_listo', 'en_produccion'].includes(p.estado) ? 'en fabricación' : 'en diseño';
  }
  let aceptada = 0;   // cuándo se acomodó la lista después de aceptar una receta
  function fichaPedidoDoctor(p) {
    const c = el('article', 'ficha'), pie = el('div', 'pie'), r = p.receta, k = p.cliente, base = 'doctores/pedidos/' + p.id;
    const fuera = p.doctor_estado && p.doctor_estado !== 'aprobado';   // suspendido o rechazado: no puede entrar a su cuenta
    const cab = el('div', 'pie'); cab.append(el('h2', '', `${k.nombre} · ${p.folio}`), el('span', p.pagado ? 'marca' : 'sin', dineroDe(p))); if (p.de_prueba) cab.append(el('span', 'sin', 'Prueba')); c.append(cab);
    renglon(c, 'Doctor', p.doctor + (fuera ? ` (${p.doctor_estado}: no puede entrar a su cuenta hasta que lo apruebes de nuevo)` : ''));
    renglon(c, 'Pidió', `${PLANTILLA[p.producto]}, talla ${p.talla}, ${pesos(p.total)}, el ${dia(p.creado)}`);
    renglon(c, 'Cliente', [k.edad + ' años', k.sexo, k.peso_kg + ' kg', k.estatura_cm && k.estatura_cm + ' cm'].filter(Boolean).join(', '));
    renglon(c, 'Uso', [p.uso, p.calzado].filter(Boolean).join(', '));
    c.append(el('p', 'listo', r.texto));
    if (p.archivos.length) {
      const g = el('div', 'galeria');
      p.archivos.forEach((a, i) => {
        const l = el('a'), tipo = a.clave.split('-')[0], nombre = (tipo === 'receta' ? 'Receta' : 'Foto de sus pies') + ' ' + p.archivos.slice(0, i + 1).filter((x) => x.clave.startsWith(tipo + '-')).length; l.href = 'api/' + base + '/archivo/' + a.clave; l.target = '_blank'; l.rel = 'noopener';
        if (a.pdf) l.append(el('span', 'pdf', 'PDF')); else { const im = el('img'); im.src = l.href; im.alt = ''; im.loading = 'lazy'; im.onerror = () => im.replaceWith(el('span', 'pdf', 'Descargar')); l.append(im); }   // las fotos HEIC no se ven en todas las computadoras
        l.append(el('small', '', nombre)); g.append(l);
      });
      c.append(g);
    }
    renglon(c, 'Se manda a', (p.entrega.para === 'cliente' ? 'la casa del cliente' : 'el consultorio') + `, recibe ${p.entrega.recibe}, ${telefonoBonito('+52' + p.entrega.telefono)}. ${enLinea(p.entrega)}`);
    if (p.paso === 'devuelta') renglon(c, 'Le pediste corregir', p.nota);
    if (p.paso === 'en_curso') renglon(c, 'En qué va', vaEn(p));
    // Con la versión de lo que se está leyendo: si el doctor lo cambió mientras tanto, la base no lo acepta y aquí se vuelve a cargar.
    const decidir = async (accion, nota) => {
      try { return await api(base + '/receta', 'POST', { accion, nota, version: p.version }); }
      catch (e) { if (e.message) await cargarDoctores().catch(() => {}); throw e; }
    };
    const PEDIR = { por_revisar: 'Si algo falta o no se entiende, escribe qué debe corregir', falta_pago: 'Ya aceptaste la receta. Si el doctor necesita cambiar algo, escribe qué y regrésasela',
      diseno_detenido: 'Si es por la receta, escribe qué debe corregir el doctor y regrésasela. Cuando la corrija y la aceptes, se diseña otra vez' };
    if (p.paso === 'diseno_detenido') {
      const fallo = p.estado === 'error_ficha';   // no llegó al sistema de diseño
      renglon(c, 'Por qué se detuvo', fallo ? 'el programa no pudo preparar los datos para el diseño' : p.diseno_nota || 'en el sistema de diseño no se escribió el motivo');
      c.append(el('p', 'desc', fallo ? 'Toca «Intentar otra vez». Si vuelve a salir aquí, avísale a quien lleva el sistema.' : 'Si no es por la receta, resuélvelo en el sistema de diseño.'));
      if (fallo) pie.append(botonDe('Intentar otra vez', 'principal', async () => { await decidir('reintentar'); await yaGuardado('El pedido volvió a la fila de diseño.'); }));
    }
    if (PEDIR[p.paso]) {
      const nota = conserva(campo(c, PEDIR[p.paso], el('textarea')), 'nota-' + p.id, '');
      nota.rows = 2; nota.maxLength = 600;
      if (p.paso === 'por_revisar') pie.append(botonDe('Aceptar receta', 'principal', async () => {
        if (Date.now() - aceptada < 1000) return;   // al aceptar una, la siguiente queda bajo el dedo: un doble toque no la acepta
        if (nota.value.trim()) { nota.focus(); throw new Error('Escribiste algo por corregir. Toca «Regresar al doctor», o borra la nota para aceptar la receta.'); }
        try {
          const x = await decidir('aceptar');
          await yaGuardado(x.pagado ? 'Receta aceptada. El pedido ya pasó a diseño.' : 'Receta aceptada. Pasa a diseño en cuanto el doctor pague.');
        } finally { aceptada = Date.now(); }
      }));
      pie.append(botonDe('Regresar al doctor', '', async () => {
        const texto = nota.value.trim(); if (!texto) { nota.focus(); throw new Error('Escribe qué debe corregir el doctor.'); }
        await decidir('devolver', texto); nota.value = ''; await yaGuardado();
        avisarAlDoctor(fuera ? `Primero aprueba de nuevo a este doctor: está ${p.doctor_estado} y no puede entrar a corregir la receta` : 'Avísale que falta corregir la receta', p.whatsapp, `Hola. Revisamos el pedido ${p.folio} y falta corregir algo de la receta: ${texto}\nPuedes corregirlo aquí: https://ortostep.com.mx/doctores/`);
      }));
    } else if (p.paso === 'falta_aplicar') {
      c.append(el('p', 'desc', 'El diseño ya está terminado. El programa que diseña solo toma la talla y la densidad: revisa en el sistema de diseño que las plantillas ya llevan lo demás de la receta. Sin esto no se puede hacer la guía.'));
      pie.append(conSeguro('El diseño ya lleva la receta', 'Sí, ya lo revisé', async () => { await decidir('aplicada'); await yaGuardado('Listo. Ya se puede fabricar y enviar.'); }));
      pie.lastChild.className = 'principal';
    }
    if (['devuelta', 'falta_pago', 'en_curso'].includes(p.paso)) pie.append(waDoctor(p.whatsapp, `Hola. Sobre tu pedido ${p.folio}: `));
    if (p.estado === 'esperando_receta') {   // después ya entró a diseño y la base no deja cancelarlo aquí
      const hayDinero = p.pagado || p.pago === 'en_revision';
      pie.append(conSeguro('Cancelar pedido', hayDinero ? 'Sí, cancelar (el dinero se devuelve aparte)' : 'Sí, cancelar', async () => {
        const dinero = (await decidir('cancelar')).pagado || hayDinero;   // pudo pagar mientras tanto
        await yaGuardado();
        avisarAlDoctor(dinero ? 'Pedido cancelado. Falta que devuelvas el dinero: aquí no se devuelve solo' : 'Pedido cancelado. Avísale al doctor', p.whatsapp,
          `Hola. Cancelamos tu pedido ${p.folio}. ` + (dinero ? 'Te vamos a devolver tu pago.' : 'Si tienes una ficha para pagarlo, ya no la pagues.'));
      }));
    }
    if (pie.childElementCount) c.append(pie);
    return c;
  }

  // El último WhatsApp que escribió al registrarse otra vez, si ya no se le podían cambiar sus datos (la base lo deja en su nota).
  const otroRegistro = (d) => (/[^]*se registró otra vez con el WhatsApp (\d{10})/.exec(d.nota || '') || [])[1];
  const pideAcceso = (d) => d.estado === 'aprobado' && !d.tiene_clave && !!otroRegistro(d);
  const ESTADO_DOCTOR = { pendiente: 'Por aprobar', aprobado: 'Aprobado', rechazado: 'Rechazado', suspendido: 'Suspendido' };
  function fichaDoctor(d) {
    const c = el('article', 'ficha' + (d.estado === 'rechazado' || d.estado === 'suspendido' ? ' apagada' : '')), cab = el('div', 'pie'), pie = el('div', 'pie');
    cab.append(el('h2', '', d.nombre), el('span', d.estado === 'pendiente' ? 'sin' : 'marca', ESTADO_DOCTOR[d.estado])); c.append(cab);
    renglon(c, 'Cédula', d.cedula); renglon(c, 'Especialidad', d.especialidad); renglon(c, 'Consultorio', d.consultorio); renglon(c, 'Dirección', enLinea(d.direccion));
    renglon(c, 'WhatsApp', telefonoBonito('+52' + d.whatsapp)); renglon(c, 'Correo', d.correo); renglon(c, 'Se registró', dia(d.creado));
    if (d.estado === 'aprobado' || d.pedidos) renglon(c, 'Pedidos', d.pedidos ? `${cifra(d.pedidos)}, ha pagado ${pesos(d.comprado)}` : 'Ninguno todavía');
    if (d.nota && (d.estado !== 'aprobado' || pideAcceso(d))) {
      const otro = otroRegistro(d);
      renglon(c, 'Nota', d.nota);
      if (d.estado === 'pendiente') c.append(el('p', 'desc', 'Mandó sus datos más de una vez. Antes de aprobarlo, confirma que el WhatsApp de arriba sí es suyo.'));
      else if (otro && otro !== d.whatsapp) c.append(el('p', 'desc', `Se registró otra vez con otro WhatsApp: ${telefonoBonito('+52' + otro)}. Quizá el de arriba está mal escrito. Cualquiera puede registrarse con un correo ajeno: antes de cambiarlo, confirma que el número nuevo sí es del doctor (por ejemplo, llama a su consultorio).`));
      else if (pideAcceso(d)) c.append(el('p', 'desc', 'Se registró otra vez con el mismo WhatsApp de arriba. Si no le llegó su acceso, toca «Hacer otra liga» y mándasela.'));
    }
    if (d.estado === 'aprobado' && !d.tiene_clave) c.append(el('p', 'desc', 'Todavía no crea su contraseña. La liga vale 7 días: si se venció, mándale otra.'));
    // Con la versión de lo que se está leyendo: si el doctor se registró otra vez mientras tanto, la base no lo aprueba y aquí se vuelve a cargar.
    const decidir = async (accion, nota) => {
      try { return await api('doctores/' + d.id + '/decidir', 'POST', { accion, nota, version: d.version }); }
      catch (e) { if (e.message) await cargarDoctores().catch(() => {}); throw e; }
    };
    // La liga se ve una sola vez: el mensaje sale aunque no se pueda actualizar la lista.
    const mandarLiga = async (r, titulo, texto) => { await yaGuardado(); avisarAlDoctor(titulo, r.whatsapp, `${texto}${r.liga}\nLa liga sirve una sola vez y vence en 7 días.\nPara entrar, usa este correo: ${d.correo}`, d.id); };
    const conLiga = async (a, titulo, texto) => mandarLiga(await decidir(a), titulo, texto);
    if (d.estado !== 'aprobado') pie.append(externa('Buscar su cédula en la SEP', 'https://cedulaprofesional.sep.gob.mx/'), botonDe(d.estado === 'pendiente' ? 'Aprobar' : 'Aprobar de nuevo', 'principal',
      () => conLiga('aprobar', 'Aprobado. Mándale su acceso', 'Hola, ya aprobamos tu cuenta de doctor en ORTOSTEP. Crea tu contraseña aquí: ')));
    if (d.estado === 'pendiente') pie.append(conSeguro('Rechazar', 'Sí, rechazar', async () => {
      await decidir('rechazar'); await yaGuardado();
      avisarAlDoctor('Rechazado. Si quieres, avísale', d.whatsapp, 'Hola. Revisamos tu registro de doctor en ORTOSTEP y no pudimos confirmar tus datos. Si hay un error, regístrate otra vez aquí: https://ortostep.com.mx/doctores/', d.id);
    }));
    if (d.estado === 'pendiente' || d.estado === 'rechazado') pie.append(waDoctor(d.whatsapp, 'Hola. Te escribimos de ORTOSTEP por tu registro de doctor: '));
    if (d.estado === 'aprobado') pie.append(botonDe(d.tiene_clave ? 'Olvidó su contraseña' : 'Hacer otra liga', '', () => conLiga('liga', 'Mándale su liga nueva', 'Hola, aquí puedes crear tu contraseña de ORTOSTEP: ')),
      conSeguro('Suspender', 'Sí, suspender', async () => { await decidir('suspender'); await yaGuardado('Suspendido: ya no puede entrar. Sus pedidos siguen.'); }));
    // Si lo escribió mal al registrarse, su acceso y sus avisos le llegarían a otra persona.
    const f = el('form', 'pie'), tel = conserva(campo(f, 'WhatsApp correcto', el('input')), 'wa-' + d.id, ''), g = el('button', 'principal', 'Guardar');
    f.hidden = true; tel.inputMode = 'tel'; tel.maxLength = 20; tel.placeholder = '10 números'; g.type = 'submit'; f.append(g);
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ocupado(g, async () => {
        const r = await decidir('whatsapp', tel.value); tel.value = '';
        const m = $('doctoresAviso'); if (m.dataset.tel === d.whatsapp && (!m.dataset.doctor || m.dataset.doctor === d.id)) m.hidden = true;   // ese mensaje era para el número equivocado
        if (r.liga) await mandarLiga(r, 'WhatsApp cambiado. Mándale su acceso: la liga anterior ya no sirve', 'Hola, aquí puedes crear tu contraseña de ORTOSTEP: ');
        else await yaGuardado('WhatsApp cambiado.');
      });
    });
    pie.append(botonDe('Cambiar WhatsApp', '', async () => { f.hidden = !f.hidden; if (!f.hidden) tel.focus(); }));
    c.append(pie, f);
    return c;
  }

  let pintados = [];   // los pendientes de cuando se pintó la lista
  // soloContar: actualiza el número rojo de la pestaña sin volver a pintar lo que alguien está leyendo o escribiendo.
  async function cargarDoctores(soloContar) {
    let d;
    try { d = await api('doctores'); }
    catch (e) {   // sin conexión no se borra lo que ya se estaba viendo (ni lo que se estaba escribiendo)
      if (e.message && !soloContar && !$('doctoresTodo').querySelector('.ficha')) $('doctoresTodo').replaceChildren(el('p', 'estado error', e.message));
      throw e;
    }
    const de = (...pasos) => d.pedidos.filter((p) => pasos.includes(p.paso)), pend = d.doctores.filter((x) => x.estado === 'pendiente'), otraVez = d.doctores.filter(pideAcceso), resto = d.doctores.filter((x) => x.estado !== 'pendiente' && !pideAcceso(x));
    const pendientes = [...pend.map((x) => x.id), ...otraVez.map((x) => x.id + x.nota), ...de('por_revisar', 'diseno_detenido', 'falta_aplicar').map((p) => p.id + p.paso)], n = pendientes.length, g = $('globoDoctores'); g.textContent = n; g.hidden = !n;
    if (soloContar) { if (pendientes.some((x) => !pintados.includes(x)) && !$('s-doctores').hidden) $('doctoresNuevo').hidden = false; return; }
    const escrito = new Map(Array.from(document.querySelectorAll('[data-guarda]')).filter((x) => x.value !== x.defaultValue && !x.closest('form[hidden]')).map((x) => [x.dataset.guarda, x.value]));   // lo que se estaba escribiendo no se pierde
    const grupo = (titulo, filas, hacer, vacio) => filas.length || vacio ? [el('h2', 'grupo', titulo + (filas.length ? ` (${filas.length})` : '')), ...(filas.length ? filas.map(hacer) : [el('p', 'estado', vacio)])] : [];
    $('doctoresTodo').replaceChildren(
      ...grupo('Doctores por aprobar', pend, fichaDoctor), ...grupo('Se registraron otra vez: revisa su WhatsApp', otraVez, fichaDoctor), ...grupo('Recetas por revisar', de('por_revisar'), fichaPedidoDoctor), ...grupo('Diseño detenido', de('diseno_detenido'), fichaPedidoDoctor), ...grupo('Diseño terminado: falta confirmar la receta', de('falta_aplicar'), fichaPedidoDoctor),
      fichaPrecios(d), ...grupo('Esperando al doctor', de('devuelta', 'falta_pago'), fichaPedidoDoctor), ...grupo('En curso', de('en_curso'), fichaPedidoDoctor),
      ...grupo('Todos los doctores', resto, fichaDoctor, pend.length || otraVez.length ? '' : 'Todavía no se registra ningún doctor.'));
    pintados = pendientes; $('doctoresNuevo').hidden = true;
    document.querySelectorAll('[data-guarda]').forEach((x) => {
      if (!escrito.has(x.dataset.guarda)) return;
      x.value = escrito.get(x.dataset.guarda); if (x.dataset.guarda.startsWith('wa-')) x.closest('form').hidden = false;
    });
  }
  $('doctoresNuevo').addEventListener('click', (ev) => ocupado(ev.target, async () => { await cargarDoctores(); $('s-doctores').scrollTop = 0; }));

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

  /* ---------- Gráficas ----------
     SVG hecho aquí mismo: la política de seguridad del panel no deja cargar librerías de fuera.
     Los colores salen de panel.css (clases serie-1 y serie-2), así se ven bien en modo claro y oscuro. */
  const SVG = 'http://www.w3.org/2000/svg';
  function trazo(tipo, atributos, clase) {
    const e = document.createElementNS(SVG, tipo);
    Object.keys(atributos).forEach((k) => e.setAttribute(k, atributos[k]));
    if (clase) e.setAttribute('class', clase);
    return e;
  }
  function escalaBonita(maximo) {   // tope redondo y 3 a 5 rayas
    if (maximo <= 4) return { tope: 4, paso: 1 };
    const bruto = maximo / 4, potencia = Math.pow(10, Math.floor(Math.log10(bruto))), f = bruto / potencia;
    const paso = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * potencia;
    return { tope: Math.ceil(maximo / paso) * paso, paso: paso };
  }
  function columna(x, y, ancho, alto) {   // esquinas redondas arriba, rectas en la base
    const r = Math.min(4, ancho / 2, alto);
    return `M${x},${y + alto}V${y + r}Q${x},${y} ${x + r},${y}H${x + ancho - r}Q${x + ancho},${y} ${x + ancho},${y + r}V${y + alto}Z`;
  }
  // cfg: { etiquetas, titulos, series: [{ nombre, clase, valores }], cada(ranura) → cada cuántas barras va un letrero, lleva(i, cada), descripcion }
  // La escala (los números de la izquierda) va aparte y fija; las barras van en otra parte que se desliza de lado si no caben.
  function dibujarBarras(caja, cfg) {
    const lienzo = caja.querySelector('.lienzo'), globo = caja.querySelector('.globo-dato');
    const n = cfg.etiquetas.length, k = cfg.series.length;
    const EJE = 44, IZQ = 4, DER = 12, ARRIBA = 12, ABAJO = 28, ALTO = 210;
    const maximo = Math.max(0, ...cfg.series.map((s) => Math.max(0, ...s.valores.map(Number))));
    // clientWidth redondea hacia arriba y saldría una barra de desplazamiento de más.
    const disponible = Math.max(120, (Math.floor(lienzo.getBoundingClientRect().width) || 600) - EJE);
    // Si no caben, las barras se hacen más anchas y se deslizan de lado (en celular, con 90 días). Sin datos no hace falta.
    const ancho = maximo ? Math.max(disponible, IZQ + DER + n * (k * 3 + 3)) : disponible;
    const ranura = (ancho - IZQ - DER) / Math.max(1, n);
    const grueso = Math.max(1.5, Math.min(24, (ranura * 0.72 - (k - 1) * 2) / k)), grupo = grueso * k + (k - 1) * 2;
    const escala = escalaBonita(maximo), base = ALTO - ABAJO, alturaDe = (v) => (v / escala.tope) * (base - ARRIBA);

    const eje = trazo('svg', { width: EJE, height: ALTO, viewBox: `0 0 ${EJE} ${ALTO}`, 'aria-hidden': 'true' }, 'grafica eje-fijo');
    const s = trazo('svg', { width: ancho, height: ALTO, viewBox: `0 0 ${ancho} ${ALTO}`, role: 'img', tabindex: '0', 'aria-label': cfg.descripcion }, 'grafica');
    const resalte = trazo('rect', { x: IZQ, y: ARRIBA - 6, width: ranura, height: base - ARRIBA + 6, rx: 4 }, 'resalte');
    s.append(resalte);
    for (let v = 0; v <= escala.tope; v += escala.paso) {
      const y = Math.round(base - alturaDe(v)) + 0.5;
      if (v > 0) s.append(trazo('line', { x1: 0, x2: ancho - DER, y1: y, y2: y }, 'rejilla'));
      const t = trazo('text', { x: EJE - 8, y: y + 4, 'text-anchor': 'end' }, 'marca');
      t.textContent = cifra(v); eje.append(t);
    }
    cfg.series.forEach((serie, j) => serie.valores.forEach((v, i) => {
      if (!(v > 0)) return;
      const x = IZQ + i * ranura + (ranura - grupo) / 2 + j * (grueso + 2), h = Math.max(1, alturaDe(v));
      s.append(trazo('path', { d: columna(x, base - h, grueso, h) }, 'columna ' + serie.clase));
    }));
    s.append(trazo('line', { x1: 0, x2: ancho - DER, y1: base + 0.5, y2: base + 0.5 }, 'eje'));
    const cada = cfg.cada(ranura);
    cfg.etiquetas.forEach((texto, i) => {
      if (!cfg.lleva(i, cada)) return;
      const centro = IZQ + (i + 0.5) * ranura, mitad = texto.length * 3.3;
      let x = centro, ancla = 'middle';
      if (centro + mitad > ancho - 2) { x = ancho - 2; ancla = 'end'; }
      else if (centro - mitad < 2) { x = 2; ancla = 'start'; }
      const t = trazo('text', { x: x, y: base + 18, 'text-anchor': ancla }, 'marca');
      t.textContent = texto; s.append(t);
    });
    if (!maximo) {
      const t = trazo('text', { x: ancho / 2, y: ARRIBA + (base - ARRIBA) / 2, 'text-anchor': 'middle' }, 'sin-datos');
      t.textContent = 'Sin datos en este periodo'; s.append(t);
    }
    const desliza = el('div', 'desliza');
    desliza.append(s);

    // Al pasar el dedo o el ratón (o con las flechas del teclado) se ven los números de esa barra.
    let activa = -1;
    function ver(i) {
      activa = Math.max(0, Math.min(n - 1, i));
      resalte.setAttribute('x', IZQ + activa * ranura); resalte.classList.add('ver');
      globo.replaceChildren(el('strong', '', cfg.titulos[activa]));
      cfg.series.forEach((serie) => {
        const fila = el('span', 'fila');
        fila.append(el('span', 'clave ' + serie.clase), el('b', '', cifra(serie.valores[activa])), document.createTextNode(' ' + serie.nombre));
        globo.append(fila);
      });
      globo.hidden = false;
      const centro = lienzo.offsetLeft + EJE + IZQ + (activa + 0.5) * ranura - desliza.scrollLeft, w = globo.offsetWidth;
      let izq = centro + 14;
      if (izq + w > caja.clientWidth) izq = centro - 14 - w;
      globo.style.left = Math.max(0, izq) + 'px';
      globo.style.top = (lienzo.offsetTop + 6) + 'px';
    }
    function esconder() { activa = -1; resalte.classList.remove('ver'); globo.hidden = true; }
    function bajoElPuntero(ev) {
      const i = Math.floor((ev.clientX - s.getBoundingClientRect().left - IZQ) / ranura);
      if (i >= 0 && i < n) ver(i); else esconder();
    }
    s.addEventListener('pointermove', bajoElPuntero);
    s.addEventListener('pointerdown', bajoElPuntero);
    s.addEventListener('pointerleave', (ev) => { if (ev.pointerType === 'mouse') esconder(); });
    s.addEventListener('blur', esconder);
    desliza.addEventListener('scroll', () => { if (activa >= 0) ver(activa); });
    s.addEventListener('keydown', (ev) => {
      const paso = { ArrowRight: 1, ArrowLeft: -1 }[ev.key];
      if (paso) { ev.preventDefault(); ver(activa < 0 ? (paso > 0 ? 0 : n - 1) : activa + paso); }
      else if (ev.key === 'Home') { ev.preventDefault(); ver(0); }
      else if (ev.key === 'End') { ev.preventDefault(); ver(n - 1); }
      else if (ev.key === 'Escape') esconder();
      else return;
      if (activa >= 0) {   // que la barra elegida se vea si la gráfica está deslizada
        const x = IZQ + activa * ranura;
        if (x < desliza.scrollLeft || x + ranura > desliza.scrollLeft + desliza.clientWidth) desliza.scrollLeft = x - desliza.clientWidth / 2;
      }
    });
    globo.hidden = true;
    lienzo.replaceChildren(eje, desliza);
    if (desliza.scrollWidth > desliza.clientWidth) desliza.scrollLeft = desliza.scrollWidth;   // lo más reciente a la vista
  }
  function dibujarGraficas(d) {
    const dias = d.por_dia || [], horas = d.por_hora || [];
    const cortas = dias.map((x) => fechaCorta(x.dia)), largas = dias.map((x) => capital(fechaLarga(x.dia, { weekday: 'long' })));
    const cadaDia = (r) => Math.max(1, Math.ceil(56 / r)), llevaDia = (i, c) => (dias.length - 1 - i) % c === 0;
    dibujarBarras($('gMensajes'), {
      etiquetas: cortas, titulos: largas, cada: cadaDia, lleva: llevaDia,
      descripcion: 'Gráfica de mensajes recibidos y respondidos por día. Los números están en «Ver los datos por día».',
      series: [{ nombre: 'recibidos', clase: 'serie-1', valores: dias.map((x) => x.recibidos) },
        { nombre: 'respondidos', clase: 'serie-2', valores: dias.map((x) => x.respondidos) }]
    });
    dibujarBarras($('gPedidos'), {
      etiquetas: cortas, titulos: largas, cada: cadaDia, lleva: llevaDia,
      descripcion: 'Gráfica de pedidos nuevos por día. Los números están en «Ver los datos por día».',
      series: [{ nombre: 'pedidos', clase: 'serie-1', valores: dias.map((x) => x.pedidos) }]
    });
    dibujarBarras($('gHoras'), {
      etiquetas: horas.map((_, h) => h + ':00'), titulos: horas.map((_, h) => `De ${h}:00 a ${h}:59`),
      cada: (r) => [1, 2, 3, 4, 6, 12].find((c) => c * r >= 42) || 12, lleva: (i, c) => i % c === 0,
      descripcion: 'Gráfica de mensajes de clientes según la hora del día. Los números están en «Ver los datos por hora».',
      series: [{ nombre: 'mensajes', clase: 'serie-1', valores: horas }]
    });
  }
  let anchoVisto = window.innerWidth, tiempoRedibujo;
  window.addEventListener('resize', () => {
    if (window.innerWidth === anchoVisto) return;   // en celular, la barra del navegador cambia el alto al desplazarse
    anchoVisto = window.innerWidth;
    clearTimeout(tiempoRedibujo);
    tiempoRedibujo = setTimeout(() => { if (resumen && !$('s-resumen').hidden) dibujarGraficas(resumen); }, 200);
  });

  /* ---------- Resumen ---------- */
  const PRODUCTOS = { clasica: 'Plantilla Clásica', deportiva: 'Plantilla Deportiva', sandalia: 'Sandalia', bostoniana: 'Bostoniana' };
  const ETAPAS = {
    esperando_pago: 'Esperando pago', por_entrar_a_diseno: 'Por entrar a diseño', en_diseno: 'En diseño', revision: 'En revisión',
    diseno_terminado: 'Diseño terminado', en_fabricacion: 'En fabricación', enviado: 'Enviado', entregado: 'Entregado', cancelado: 'Cancelado'
  };
  const PAGOS = { cortesia: 'Cortesía', pagado: 'Pagado', cancelado: 'Cancelado', pendiente: 'Pendiente', amazon: 'Pagado en Amazon' };
  const PROMOS = { '2x1_apertura': '2x1' };
  let resumen = null, vueltaResumen = 0;

  // «Plantilla Clásica», o «Plantilla Deportiva + Plantilla Clásica» si el pedido es 2x1. Una clave que no se conoce va tal cual.
  function productosDe(x) {
    const nombre = (c) => PRODUCTOS[c] || c;
    return x.producto2 ? nombre(x.producto) + ' + ' + nombre(x.producto2) : nombre(x.producto);
  }
  function celdaProducto(x) {
    const td = el('td', '', productosDe(x));
    if (x.promo) {
      const p = el('span', 'pildora promo', PROMOS[x.promo] || x.promo);
      p.title = x.promo === '2x1_apertura' ? '2x1 de apertura' : x.promo;
      td.append(' ', p);
    }
    return td;
  }

  function indicador(nombre, valor, nota, alerta, boton) {
    const t = el(boton ? 'button' : 'div', 'indicador' + (alerta ? ' alerta' : ''));
    if (boton) t.type = 'button';
    t.append(el('span', 'nombre', nombre), el('strong', 'valor', valor));
    if (nota) t.append(el('span', 'nota', nota));
    return t;
  }
  const celda = (texto, clase) => el('td', clase || '', texto);
  function barrita(valor, maximo) {
    const td = el('td', 'barrita'), b = el('span');
    td.setAttribute('aria-hidden', 'true');
    b.style.width = (maximo > 0 ? Math.round((valor / maximo) * 100) : 0) + '%';
    td.append(b);
    return td;
  }
  function llenar(id, filas, vacio, columnas) {
    const tb = $(id);
    if (!filas.length) {
      const tr = el('tr'), td = el('td', 'vacio-tabla', vacio);
      td.colSpan = columnas; tr.append(td); tb.replaceChildren(tr);
      return;
    }
    tb.replaceChildren(...filas.map((celdas) => { const tr = el('tr'); tr.append(...celdas); return tr; }));
  }
  function periodoTexto(d) {
    const otroAno = String(d.desde).slice(0, 4) !== String(d.hasta).slice(0, 4), ano = otroAno ? { year: 'numeric' } : {};
    return d.dias === 1
      ? 'Hoy, ' + fechaLarga(d.hasta) + ', en hora del centro de México.'
      : 'Del ' + fechaLarga(d.desde, ano) + ' al ' + fechaLarga(d.hasta, ano) + ', en hora del centro de México.';
  }

  // «REVISAR: mercadopago ORD…: pagó dos veces…» → «Mercado Pago, orden ORD…: pagó dos veces…»
  const queRevisar = (pago) => pago.replace(/^REVISAR: /, '').replace(/^mercadopago /, 'Mercado Pago, orden ').replace(/^paypal /, 'PayPal, orden ');
  // Va aparte del resto del Resumen: si no se puede leer, lo demás se ve igual.
  async function cargarPagosPorRevisar() {
    const c = $('pagosRevisar');
    let pagos;
    try { pagos = await api('pagos-por-revisar'); }
    catch (e) {
      if (e.message) { c.replaceChildren(el('p', 'error', 'No se pudo ver si hay pagos por revisar. Toca «Actualizar».')); c.hidden = false; }
      return;
    }
    c.replaceChildren(el('h2', '', `Pagos por revisar (${pagos.length})`),
      el('p', 'desc', `Busca la orden en Mercado Pago o PayPal. Si el dinero está de más o el pedido está cancelado, devuélvelo ahí. Si el pago es bueno, confírmalo en Supabase, SQL Editor: select marcar_pagado('folio', 'mercadopago', 'orden'); (o 'paypal'). Cuando queda resuelto, se quita solo de esta lista.`));
    pagos.forEach((p) => renglon(c, [p.folio, p.nombre].filter(Boolean).join(' · '), queRevisar(p.pago)));
    c.hidden = !pagos.length;
  }

  async function cargarResumen() {
    cargarPagosPorRevisar();
    const esta = ++vueltaResumen, estado = $('resumenEstado'), datos = $('resumenDatos');
    estado.className = 'estado'; estado.textContent = 'Cargando…'; estado.hidden = false;
    datos.classList.add('recargando');
    $('actualizar').disabled = true;
    try {
      const d = await api('tablero?dias=' + encodeURIComponent($('periodo').value));
      if (esta !== vueltaResumen) return;
      resumen = d;
      estado.hidden = true; datos.hidden = false;   // visible antes de dibujar, para medir el ancho
      pintarResumen(d);
      $('actualizado').textContent = 'Actualizado a las ' + horaCorta(new Date());
    } catch (e) {
      if (esta !== vueltaResumen) return;
      estado.className = 'estado error';
      estado.textContent = e.message;
      estado.hidden = !e.message;
      datos.hidden = true;
    } finally {
      if (esta === vueltaResumen) { datos.classList.remove('recargando'); $('actualizar').disabled = false; }
    }
  }
  $('periodo').addEventListener('change', cargarResumen);
  $('actualizar').addEventListener('click', cargarResumen);

  function pintarResumen(d) {
    const w = d.whatsapp, p = d.pedidos;
    $('resumenPeriodo').textContent = periodoTexto(d);

    const esperan = indicador('Esperan a una persona ahora', cifra(w.esperando_ahora),
      w.esperando_ahora > 0 ? 'Toca para ver esos chats' : 'Nadie espera en este momento', w.esperando_ahora > 0, true);
    // Que se vea la lista de quienes esperan: sin el chat que quedó abierto (en celular la tapa) ni lo escrito en «Buscar».
    esperan.addEventListener('click', () => {
      $('buscar').value = '';
      if (actual) cerrarVista();
      elegirFiltro('espera');
      abrirSeccion('chats');
    });
    $('tarjetasWhatsapp').replaceChildren(
      indicador('Personas que escribieron', cifra(w.personas), plural(w.personas_nuevas, 'nueva', 'nuevas')),
      indicador('Mensajes recibidos', cifra(w.recibidos)),
      indicador('Contestados por el asistente', cifra(w.del_asistente),
        w.personas ? `Solo con el asistente: ${cifra(w.solo_asistente)} de ${plural(w.personas, 'persona', 'personas')}` : ''),
      indicador('Contestados por el equipo', cifra(w.del_equipo)),
      indicador('Pasaron a una persona', cifra(w.pases),
        w.pases_sin_respuesta ? `${cifra(w.pases_sin_respuesta)} sin respuesta del equipo` : (w.pases ? 'Todas con respuesta del equipo' : '')),
      esperan,
      indicador('Tiempo de respuesta del equipo', duracion(w.respuesta_equipo_min),
        w.respuesta_equipo_min == null ? 'Todavía no hay respuestas del equipo en este periodo' : 'La mitad se contestó en menos tiempo'),
      indicador('Mensajes que no se entregaron', cifra(w.no_entregados),
        w.no_entregados > 0 ? 'WhatsApp no los pudo entregar' : '', w.no_entregados > 0)
    );
    // Las claves del 2x1 llegan con schema_v10. Si alguien volvió a ejecutar la v9 sin la v10, no vienen y no se muestran.
    const con2x1 = p.pedidos_2x1 != null;
    $('tarjetasPedidos').replaceChildren(...[
      indicador('Pedidos nuevos', cifra(p.nuevos), p.cancelados ? plural(p.cancelados, 'cancelado', 'cancelados') : ''),
      con2x1 ? indicador('2x1 de apertura', cifra(p.pedidos_2x1),
        p.pares != null ? plural(p.pares, 'par', 'pares') + ' en los pedidos nuevos, sin cancelados' : 'Pedidos nuevos con 2 pares') : null,
      indicador('Pagados', cifra(p.pagados), 'Pagos recibidos en el periodo'),
      indicador('Ventas', pesos(p.ventas_mxn || 0)),
      indicador('Ticket promedio', pesos(p.ticket_promedio_mxn), con2x1 ? 'Por pedido pagado (un 2x1 cuenta como 1)' : 'Por pedido pagado'),
      indicador('Cortesías', cifra(p.cortesias), 'Pedidos sin costo'),
      // Con schema_v12 (wa_tablero_amazon): los pedidos de Amazon van aparte, no como cortesías. Sus ventas se ven en Seller Central.
      p.amazon != null ? indicador('Pedidos de Amazon', cifra(p.amazon), 'Pagados en Amazon (sus ventas se ven en Seller Central)') : null,
      indicador('Pedidos de personas que antes escribieron al WhatsApp', cifra(p.desde_whatsapp),
        p.nuevos ? Math.round((100 * p.desde_whatsapp) / p.nuevos) + '% de los pedidos nuevos' : '')
    ].filter(Boolean));

    dibujarGraficas(d);
    const dias = d.por_dia || [];
    llenar('tMensajesDia', dias.map((x) => [celda(capital(fechaLarga(x.dia, { weekday: 'long' }))), celda(cifra(x.recibidos), 'num'), celda(cifra(x.respondidos), 'num')]), 'Sin datos.', 3);
    llenar('tPedidosDia', dias.map((x) => [celda(capital(fechaLarga(x.dia, { weekday: 'long' }))), celda(cifra(x.pedidos), 'num')]), 'Sin datos.', 2);
    llenar('tHoras', (d.por_hora || []).map((v, h) => [celda(`De ${h}:00 a ${h}:59`), celda(cifra(v), 'num')]), 'Sin datos.', 2);

    const motivos = d.motivos || [], masVeces = Math.max(0, ...motivos.map((m) => m.veces));
    llenar('tMotivos', motivos.map((m) => [celda(m.motivo || 'Sin motivo', 'texto'), celda(cifra(m.veces), 'num'), barrita(m.veces, masVeces)]),
      'Ningún chat pasó a una persona en este periodo.', 3);
    llenar('tProductos', (p.por_producto || []).map((x) => [celda(PRODUCTOS[x.producto] || x.producto), celda(cifra(x.pedidos), 'num'),
      celda(x.pares == null ? '—' : cifra(x.pares), 'num'), celda(cifra(x.pagados), 'num'), celda(pesos(x.ventas_mxn || 0), 'num')]), 'Sin datos.', 5);
    const etapas = p.por_etapa || [], masPedidos = Math.max(0, ...etapas.map((x) => x.pedidos));
    llenar('tEtapas', etapas.map((x) => [celda(ETAPAS[x.etapa] || x.etapa), celda(cifra(x.pedidos), 'num'), barrita(x.pedidos, masPedidos)]), 'Sin datos.', 3);
    llenar('tUltimos', (d.ultimos_pedidos || []).map((x) => {
      const pago = el('td'); pago.append(el('span', 'pildora ' + x.pago, PAGOS[x.pago] || x.pago));
      return [celda(x.folio), celda(fechaCorta(x.fecha)), celdaProducto(x), celda(pesos(x.total_mxn || 0), 'num'),
        pago, celda(ETAPAS[x.etapa] || x.etapa)];
    }), 'Sin pedidos en este periodo.', 6);
  }

  /* ---------- Arranque ---------- */
  (async () => {
    try { lista = await api('chats'); mostrarApp(); pintarLista(); }
    catch (e) { if (e.message) { mostrarApp(); falla(e); } }
  })();
})();
