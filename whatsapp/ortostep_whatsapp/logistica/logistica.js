/* Página de logística de ORTOSTEP: revisar los datos, capturar la guía y marcar enviado y entregado.
   Todo lo que escribió el cliente (nombre, dirección, notas) se pinta con textContent, nunca como HTML. */
(function () {
  'use strict';

  /* ---------- Ligas de rastreo de cada paquetería (para proponer la liga al capturar la guía) ----------
     {guia} se cambia por el número de guía. Vacío: no hay una liga directa y se pega a mano (o se deja vacía:
     el cliente verá la paquetería y la guía). Revisadas el 21 de diciembre de 2026; Estafeta y 99minutos solo con
     guías inventadas. Si una deja de funcionar, cámbiala o déjala vacía aquí. */
  const LIGAS_DE_RASTREO = {
    DHL: 'https://www.dhl.com/mx-es/home/rastreo.html?submit=1&tracking-id={guia}',
    FedEx: 'https://www.fedex.com/fedextrack/?trknbr={guia}&locale=es_MX',
    Estafeta: 'https://cs.estafeta.com/es/Tracking/searchByGet?wayBill={guia}&wayBillType=1&isShipmentDetail=False',
    UPS: 'https://www.ups.com/track?loc=es_MX&tracknum={guia}&requester=ST/trackdetails',
    Paquetexpress: 'https://www.paquetexpress.com.mx/rastreo/{guia}',
    Redpack: '',   // su página pide un código de seguridad: no hay liga directa
    '99minutos': 'https://tracking.99minutos.com/search/{guia}'
  };
  const PAQUETERIAS = ['DHL', 'FedEx', 'Estafeta', 'UPS', 'Paquetexpress', 'Redpack', '99minutos'];
  const DONDE_HACER_GUIAS = 'https://enviosinternacionales.com/';

  /* Lo que le llega al cliente: el mismo texto de las plantillas de Twilio (whatsapp/plantillas_twilio.md y avisos.py). */
  const PLANTILLAS = {
    pedido_enviado: 'Hola {{1}}, tu pedido {{2}} de ORTOSTEP ya va en camino con {{3}}. Tu número de guía es {{4}}. ' +
      'Puedes seguir tu envío con el botón de abajo. Si tienes alguna duda, responde a este mensaje.',
    pedido_entregado: 'Hola {{1}}, tu pedido {{2}} de ORTOSTEP aparece como entregado. Gracias por tu compra. ' +
      'En este video te mostramos cómo usar y cuidar tus plantillas. Si notas presión o incomodidad, ' +
      'o algo no llegó bien, responde a este mensaje y te ayudamos.'
  };

  const SECCIONES = [
    ['por_revisar', 'Por revisar', 'Diseño terminado. Revisa que los datos estén completos y correctos antes de hacer la guía.'],
    ['listos_para_guia', 'Listos para guía', 'Datos revisados. Haz la guía en Envíos Internacionales y captúrala aquí.'],
    ['en_camino', 'En camino', 'Ya salieron. Cuando la paquetería lo entregue, márcalo como entregado.'],
    ['entregados', 'Entregados', 'Entregados en los últimos 30 días.'],
    ['en_diseno', 'En diseño', 'Pagados que todavía se diseñan. Solo para que veas lo que viene: aún no se envían.']
  ];
  const ESTADOS = {
    nuevo: 'por entrar a diseño', ficha_lista: 'por entrar a diseño', pagado: 'por entrar a diseño', en_revision: 'en revisión',
    requiere_revision: 'el equipo revisa algo del pedido', error_ficha: 'el equipo revisa algo del pedido',
    disenado: 'diseñado, falta que lo autorice la diseñadora', stl_listo: 'diseño terminado', en_produccion: 'en fabricación',
    enviado: 'enviado', entregado: 'entregado', cancelado: 'cancelado'
  };
  const GUIA = /^[A-Za-z0-9][A-Za-z0-9-]{2,38}[A-Za-z0-9]$/;
  const MENSAJE_GUIA = 'El número de guía debe tener de 4 a 40 caracteres: solo letras sin acento, números y guiones (sin puntos ni diagonales).';
  const PAQUETERIA = /^[\p{L}\p{N} &-]+$/u;   // sin puntos, diagonales ni ligas (igual que la base)
  const RECUERDO = { nombre: 'ortostep-logistica-nombre', seccion: 'ortostep-logistica-seccion', pruebas: 'ortostep-logistica-pruebas' };

  const $ = (id) => document.getElementById(id);
  const el = (tipo, clase, texto) => {
    const e = document.createElement(tipo);
    if (clase) e.className = clase;
    if (texto != null) e.textContent = texto;
    return e;
  };
  let datos = null, seccion = null, sucio = false, reloj = null;

  /* ---------- Lo que se recuerda en este celular ---------- */
  function leer(clave) { try { return localStorage.getItem(clave) || ''; } catch (e) { return ''; } }
  function guardar(clave, valor) { try { localStorage.setItem(clave, valor); } catch (e) { /* modo privado: no se recuerda */ } }
  const limpiarNombre = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const quien = () => limpiarNombre(leer(RECUERDO.nombre));

  /* ---------- Conexión ---------- */
  const ESPERA_MAXIMA = 20000;   // con señal mala, mejor un mensaje claro que una pantalla que no avanza
  async function api(ruta, metodo, cuerpo) {
    let r, texto = '';
    const corte = typeof AbortController === 'function' ? new AbortController() : null;
    const reloj = corte ? setTimeout(() => corte.abort(), ESPERA_MAXIMA) : null;
    try {
      r = await fetch('api/' + ruta, {
        method: metodo || 'GET',
        headers: Object.assign({ 'X-Logistica': '1' }, cuerpo ? { 'Content-Type': 'application/json' } : {}),
        body: cuerpo ? JSON.stringify(cuerpo) : undefined,
        signal: corte ? corte.signal : undefined
      });
      texto = await r.text();
    } catch (e) {
      throw new Error(e && e.name === 'AbortError' ? 'La conexión está lenta. Revisa tu internet e intenta de nuevo.'
        : 'No hay conexión. Revisa tu internet e intenta de nuevo.');
    } finally { clearTimeout(reloj); }
    let d = null;
    try { d = texto ? JSON.parse(texto) : {}; } catch (e) { d = null; }   // null: no contestó la página (por ejemplo, un error del servidor)
    if (r.status === 401 && ruta !== 'entrar') { mostrarEntrada(); throw new Error(''); }
    if (!r.ok || d === null || typeof d !== 'object') {
      const e = new Error(d && typeof d.detail === 'string' ? d.detail
        : r.status === 422 ? 'Revisa lo que escribiste: algo falta o es demasiado largo.'
        : 'El servidor no respondió bien. Espera un momento e intenta de nuevo.');
      e.estado = r.status;
      throw e;
    }
    return d;
  }
  let tiempoAviso;
  function aviso(texto, mal) {
    if (!texto) return;
    const a = $('aviso');
    a.textContent = texto; a.classList.toggle('mal', !!mal); a.hidden = false;
    clearTimeout(tiempoAviso);
    tiempoAviso = setTimeout(() => { a.hidden = true; }, mal ? 9000 : 5000);
  }
  $('aviso').addEventListener('click', () => { clearTimeout(tiempoAviso); $('aviso').hidden = true; });
  // Mientras trabaja, el botón dice «Un momento…» (con señal mala se nota que sí se tocó).
  async function ocupado(boton, tarea, textoOcupado) {
    const antes = boton.textContent;
    boton.disabled = true; boton.textContent = textoOcupado || 'Un momento…';
    try { return await tarea(); } catch (e) { aviso(e.message, true); } finally { boton.disabled = false; boton.textContent = antes; }
  }

  /* ---------- Formatos ---------- */
  const MX = { timeZone: 'America/Mexico_City' };
  function fecha(iso, conHora) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const o = Object.assign({ day: 'numeric', month: 'short' }, MX, conHora === false ? {} : { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return d.toLocaleString('es-MX', o).replace('.', '');
  }
  function hora(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleTimeString('es-MX', Object.assign({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, MX));
  }
  // «hoy a las 10:05», «mañana a las 9:00» o «el 23 dic a las 9:00».
  function diaYHora(iso) {
    const dia = fecha(iso, false), hoy = fecha(new Date().toISOString(), false), manana = fecha(new Date(Date.now() + 86400000).toISOString(), false);
    return `${dia === hoy ? 'hoy' : dia === manana ? 'mañana' : 'el ' + dia} a las ${hora(iso)}`;
  }
  // Los avisos automáticos solo salen de 9:00 a 20:00 (centro de México). '' si a esa hora sí salen; si no, cuándo.
  function siguienteHorario(d) {
    const o = {};
    new Intl.DateTimeFormat('en-US', Object.assign({ hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }, MX)).formatToParts(d)
      .forEach((x) => { o[x.type] = x.value; });
    const h = Number(o.hour) % 24, m = Number(o.minute);
    if (h >= 9 && (h < 20 || (h === 20 && m === 0))) return '';
    return h < 9 && fecha(d.toISOString(), false) === fecha(new Date().toISOString(), false) ? 'hoy a las 9:00' : 'mañana a las 9:00';
  }
  // Cuándo le llega al cliente un aviso que se crea ahora y sale en «minutos».
  function cuandoLlega(minutos) {
    const fuera = siguienteHorario(new Date(Date.now() + minutos * 60000));
    return fuera ? `${fuera} (de noche no se mandan: salen de 9:00 a 20:00)` : `unos ${minutos} minutos después`;
  }
  function telefono(t) {
    const d = String(t || '').replace(/\D/g, '');
    return d.length === 10 ? `${d.slice(0, 2)} ${d.slice(2, 6)} ${d.slice(6)}` : String(t || '');
  }
  const folios = (p) => p.segundo ? `${p.folio} y ${p.segundo.folio}` : p.folio;
  const esLiga = (u) => /^https:\/\/[^/\s<>"]+[^\s<>"]*$/.test(String(u || ''));

  // La dirección como se escribe en una guía. Si la página agrega datos nuevos, también salen.
  const CONOCIDOS = ['calle', 'colonia', 'cp', 'ciudad', 'estado', 'referencias'];
  function direccionLineas(d) {
    if (!d || typeof d !== 'object') return [];
    const v = (k) => limpiarNombre(d[k]);
    const L = [];
    if (v('calle')) L.push(v('calle'));
    if (v('colonia')) L.push('Col. ' + v('colonia'));
    const ciudad = [v('cp') ? 'CP ' + v('cp') : '', v('ciudad'), v('estado')].filter(Boolean).join(', ');
    if (ciudad) L.push(ciudad);
    Object.keys(d).forEach((k) => {
      if (!CONOCIDOS.includes(k) && d[k] != null && typeof d[k] !== 'object' && limpiarNombre(d[k])) L.push(k.replace(/_/g, ' ') + ': ' + limpiarNombre(d[k]));
    });
    if (v('referencias')) L.push('Referencias: ' + v('referencias'));
    return L;
  }
  // Lo que conviene revisar con calma antes de hacer la guía.
  function faltantes(p) {
    const d = p.direccion || {}, f = [];
    const nombres = { calle: 'calle y número', colonia: 'colonia', cp: 'código postal', ciudad: 'ciudad', estado: 'estado' };
    Object.keys(nombres).forEach((k) => { if (!limpiarNombre(d[k])) f.push(nombres[k]); });
    if (limpiarNombre(d.cp) && !/^\d{5}$/.test(limpiarNombre(d.cp))) f.push('el código postal no tiene 5 números');
    if (limpiarNombre(d.calle) && !/\d/.test(d.calle)) f.push('la calle no trae número');
    if (!limpiarNombre(p.nombre)) f.push('nombre');
    if (String(p.whatsapp || '').replace(/\D/g, '').length !== 10) f.push('el teléfono no tiene 10 números');
    return f;
  }

  /* ---------- El mensaje que recibirá el cliente (igual que en la base: schema_v11) ---------- */
  // La primera palabra con letras que no sea abreviatura («Ma.», «J.»), de menos de 3 letras («Ma», «Ja») ni título
  // («Sra», «Lic»…); si no hay, la primera con letras; si no, «cliente».
  const TITULOS = ['sra', 'srta', 'lic', 'ing', 'mtro', 'mtra', 'prof', 'profa', 'arq'];
  function primerNombre(nombre) {
    const palabras = String(nombre || '').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').split(/\s+/).filter((w) => /\p{L}/u.test(w));
    const limpia = (w) => w.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
    const buena = palabras.find((w) => !/\.$/.test(w) && limpia(w).replace(/[^\p{L}]/gu, '').length >= 3 && !TITULOS.includes(limpia(w).toLowerCase()));
    const w = buena || palabras[0];
    if (!w) return 'cliente';
    return limpia(w).toLowerCase().replace(/(^|[^\p{L}\p{N}])(\p{L})/gu, (m, a, b) => a + b.toUpperCase()).slice(0, 30);
  }
  const folioTexto = (p) => p.segundo ? `${p.folio} y ${p.segundo.folio} (2 pares)` : p.folio;
  const llenar = (plantilla, v) => plantilla.replace(/\{\{(\d+)\}\}/g, (m, n) => (v[n] != null ? v[n] : m));
  function mensajeCliente(tipo, p, paqueteria, guia) {
    const caja = el('div', 'mensaje-cliente');
    if (tipo === 'pedido_entregado') caja.append(el('span', 'video', '▶ Video de usos y cuidados'));
    caja.append(document.createTextNode(llenar(PLANTILLAS[tipo], { 1: primerNombre(p.nombre), 2: folioTexto(p), 3: paqueteria, 4: guia })));
    if (tipo === 'pedido_enviado') caja.append(el('span', 'boton-wa', 'Rastrear envío'));
    return caja;
  }
  // ¿Le llegará al cliente este aviso? (interruptor y plantilla en la pestaña Datos del panel)
  function avisoApagado(tipo) {
    const a = (datos && datos.avisos) || {};
    if (!a.encendidos) return 'Los mensajes automáticos aún no están encendidos: el cliente no recibirá WhatsApp.';
    if (!a['plantilla_' + tipo]) return 'Este mensaje automático aún no está encendido (falta su plantilla): el cliente no recibirá este WhatsApp.';
    return '';
  }
  function estadoAviso(a, tipo) {
    const nombre = tipo === 'pedido_enviado' ? 'El aviso «va en camino»' : 'El aviso de gracias';
    if (!a) return [tipo === 'pedido_enviado' ? '' : 'Sin aviso por WhatsApp.', ''];
    switch (a.estado) {
      case 'pendiente': {
        const apagado = avisoApagado(tipo);
        if (apagado) return [`${nombre} por WhatsApp espera: los mensajes automáticos están apagados.`, 'pendiente'];
        if (new Date(a.enviar_desde) > new Date()) return [`${nombre} por WhatsApp sale ${diaYHora(a.enviar_desde)}.`, 'pendiente'];
        const fuera = siguienteHorario(new Date());
        return [fuera ? `${nombre} por WhatsApp sale ${fuera} (de noche no se mandan).` : `${nombre} por WhatsApp está por salir.`, 'pendiente'];
      }
      case 'enviando': return [`${nombre} por WhatsApp se está mandando.`, 'enviando'];
      case 'enviado': return [`${nombre} por WhatsApp se mandó el ${fecha(a.enviado_en)}.`, 'enviado'];
      case 'fallido': return [`${nombre} por WhatsApp no se pudo mandar${a.error ? ': ' + a.error : '.'} Avísale al cliente por otro medio.`, 'fallido'];
      case 'cancelado': return [`${nombre} por WhatsApp se canceló${a.error ? ': ' + a.error : '.'}`, ''];
      case 'caducado': return [`${nombre} por WhatsApp no se mandó: los mensajes automáticos estaban apagados.`, ''];
      default: return ['', ''];
    }
  }

  /* ---------- Entrar ---------- */
  function mostrarEntrada(mensaje) {
    clearInterval(reloj); reloj = null;
    $('cargando').hidden = true; $('app').hidden = true; $('entrada').hidden = false;
    $('nombreEntrar').value = quien();
    const err = $('errorEntrar');
    err.textContent = mensaje || ''; err.hidden = !mensaje;
    ($('nombreEntrar').value ? $('clave') : $('nombreEntrar')).focus();
  }
  function mostrarApp() {
    $('cargando').hidden = true; $('entrada').hidden = true; $('app').hidden = false;
    $('quien').textContent = (quien() || 'Tu nombre') + ' ✎';
    if (!reloj) reloj = setInterval(refrescarSolo, 60000);
  }
  $('formEntrar').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const b = ev.submitter || ev.target.querySelector('button'), err = $('errorEntrar'), nombre = limpiarNombre($('nombreEntrar').value);
    err.hidden = true;
    if (!nombre) { err.textContent = 'Escribe tu nombre.'; err.hidden = false; return; }
    const antes = b.textContent;
    b.disabled = true; b.textContent = 'Entrando…';
    let entro = false;
    try {
      await api('entrar', 'POST', { clave: $('clave').value });
      entro = true;
      guardar(RECUERDO.nombre, nombre);
      $('clave').value = '';
      mostrarApp();
      await cargar(true);
    } catch (e) {
      // Si ya entró pero la lista no cargó, el error va en la lista (la entrada ya no se ve).
      if (entro) errorDeCarga(e.message);
      else { err.textContent = e.message; err.hidden = !e.message; }
    }
    b.disabled = false; b.textContent = antes;
  });
  function errorDeCarga(mensaje) {
    if (!mensaje) return;
    const estado = $('estado');
    estado.className = 'estado error';
    estado.textContent = mensaje + ' Toca «Actualizar» para intentar de nuevo.';
    estado.hidden = false;
    aviso(mensaje, true);
  }
  $('salir').addEventListener('click', async () => { await api('salir', 'POST').catch(() => {}); datos = null; mostrarEntrada(); });

  // Cambiar el nombre (o pedirlo si falta antes de un paso).
  function pedirNombre() {
    const d = $('dNombre'), i = $('nombreNuevo'), err = $('errorNombre');
    i.value = quien(); err.hidden = true;
    if (typeof d.showModal !== 'function') {
      const n = limpiarNombre(window.prompt('¿Cómo te llamas?', quien()) || '');
      if (n) { guardar(RECUERDO.nombre, n.slice(0, 60)); $('quien').textContent = n + ' ✎'; }
      return Promise.resolve(quien());
    }
    return new Promise((listo) => {
      d.returnValue = '';
      d.addEventListener('close', () => listo(quien()), { once: true });
      d.showModal(); i.focus();
    });
  }
  $('formNombre').addEventListener('submit', (ev) => {
    if (!ev.submitter || ev.submitter.value !== 'si') return;   // Cancelar: solo cierra
    const n = limpiarNombre($('nombreNuevo').value);
    if (!n) { ev.preventDefault(); $('errorNombre').textContent = 'Escribe tu nombre.'; $('errorNombre').hidden = false; return; }
    guardar(RECUERDO.nombre, n.slice(0, 60));
    $('quien').textContent = n + ' ✎';
  });
  $('quien').addEventListener('click', () => { pedirNombre(); });
  async function nombreParaPaso() {
    return quien() || (await pedirNombre());
  }

  /* ---------- Confirmar ---------- */
  function confirmar(titulo, nodos, textoBoton) {
    const d = $('confirmar');
    $('cTitulo').textContent = titulo;
    $('cCuerpo').replaceChildren(...nodos);
    $('cSi').textContent = textoBoton || 'Sí';
    if (typeof d.showModal !== 'function') return Promise.resolve(window.confirm(titulo));
    return new Promise((listo) => {
      d.returnValue = '';
      d.addEventListener('close', () => listo(d.returnValue === 'si'), { once: true });
      d.showModal();
    });
  }

  /* ---------- Cargar y pintar ---------- */
  async function cargar(saltar) {
    const pruebas = $('pruebas').checked;
    datos = await api('pedidos' + (pruebas ? '?pruebas=1' : ''));
    sucio = false;
    if (saltar) seccion = null;
    pintar();
  }
  async function refrescarSolo() {
    // No se vuelve a pintar mientras alguien escribe o tiene una ventana abierta: se perdería lo que lleva.
    const activo = document.activeElement;
    if (document.hidden || sucio || $('confirmar').open || $('dNombre').open || (activo && /INPUT|TEXTAREA|SELECT/.test(activo.tagName))) return;
    try { await cargar(false); } catch (e) { if (e.message) aviso(e.message, true); }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && datos) refrescarSolo(); });

  function elegirSeccion(s) {
    seccion = s; guardar(RECUERDO.seccion, s);
    pintar();
    window.scrollTo(0, 0);   // cada pestaña empieza desde arriba
    const b = document.querySelector(`[data-seccion="${s}"]`);
    if (b && b.scrollIntoView) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function seccionInicial() {
    const guardada = leer(RECUERDO.seccion);
    if (SECCIONES.some((x) => x[0] === guardada)) return guardada;
    const con = SECCIONES.find((x) => (datos[x[0]] || []).length && x[0] !== 'entregados' && x[0] !== 'en_diseno');
    return con ? con[0] : 'por_revisar';
  }
  function coincide(p, q) {
    if (!q) return true;
    const texto = [p.folio, p.segundo && p.segundo.folio, p.nombre, p.whatsapp, p.guia].filter(Boolean).join(' ').toLowerCase();
    const digitos = q.replace(/\D/g, '');
    return texto.includes(q) || (digitos.length >= 4 && String(p.whatsapp || '').includes(digitos));
  }
  function pintar() {
    if (!datos) return;
    if (!seccion) seccion = seccionInicial();
    const nav = $('pestanas');
    nav.replaceChildren(...SECCIONES.map(([clave, nombre]) => {
      const b = el('button'), n = (datos[clave] || []).length;
      b.type = 'button'; b.dataset.seccion = clave;
      b.append(document.createTextNode(nombre), el('span', 'n' + (n && (clave === 'por_revisar' || clave === 'listos_para_guia') ? ' hay' : ''), String(n)));
      if (clave === seccion) b.setAttribute('aria-current', 'page');
      b.addEventListener('click', () => elegirSeccion(clave));
      return b;
    }));
    const apagados = avisoApagado('pedido_enviado') || avisoApagado('pedido_entregado');
    const a = $('avisosApagados');
    a.textContent = !datos.avisos || !datos.avisos.encendidos ? 'Los mensajes automáticos aún no están encendidos: el cliente no recibirá WhatsApp.'
      : apagados ? 'Un mensaje automático aún no está encendido (falta su plantilla en el panel): ' +
        [!datos.avisos.plantilla_pedido_enviado && '«va en camino»', !datos.avisos.plantilla_pedido_entregado && '«se entregó»'].filter(Boolean).join(' y ') +
        '. El cliente no recibirá ese WhatsApp.' : '';
    a.hidden = !a.textContent;
    $('ayudaSeccion').textContent = (SECCIONES.find((x) => x[0] === seccion) || [])[2] || '';

    const q = $('buscar').value.trim().toLowerCase();
    const todos = datos[seccion] || [], visibles = todos.filter((p) => coincide(p, q));
    const estado = $('estado');
    estado.className = 'estado';
    estado.textContent = !todos.length ? 'No hay pedidos aquí por ahora.' : !visibles.length ? 'Ningún pedido coincide con la búsqueda.' : '';
    estado.hidden = !estado.textContent;
    $('lista').replaceChildren(...visibles.map((p) => tarjeta(p, seccion)));
  }
  $('buscar').addEventListener('input', pintar);
  $('pruebas').checked = leer(RECUERDO.pruebas) === '1';
  $('pruebas').addEventListener('change', () => {
    guardar(RECUERDO.pruebas, $('pruebas').checked ? '1' : '');
    cargar(false).catch((e) => aviso(e.message, true));
  });
  $('actualizar').addEventListener('click', (ev) => ocupado(ev.currentTarget, async () => {
    try { await cargar(false); } catch (e) { errorDeCarga(e.message); return; }
    aviso('Lista al día.');
  }, 'Actualizando…'));
  $('lista').addEventListener('input', () => { sucio = true; });

  /* ---------- Una tarjeta ---------- */
  function dato(dl, titulo, valor, clase, ancho) {
    const d = el('div', ancho ? 'ancho' : '');
    const dd = el('dd', clase || '');
    if (valor instanceof Node) dd.append(valor); else dd.textContent = valor;
    d.append(el('dt', '', titulo), dd);
    dl.append(d);
    return dd;
  }
  async function copiar(texto) {
    try { await navigator.clipboard.writeText(texto); return true; } catch (e) {
      const t = el('textarea'); t.value = texto; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.append(t); t.select();
      let ok = false;
      try { ok = document.execCommand('copy'); } catch (x) { ok = false; }
      t.remove();
      return ok;
    }
  }
  function tarjeta(p, sec) {
    const t = el('article', 'pedido' + (p.de_prueba ? ' prueba' : ''));
    t.dataset.folio = p.folio;

    const cab = el('div', 'cabeza'), pildoras = el('div', 'pildoras');
    cab.append(el('h2', 'folios', folios(p)));
    if (p.pares === 2) pildoras.append(el('span', 'pildora dos', '2 pares'));
    pildoras.append(el('span', 'pildora ' + p.pago, { pagado: 'Pagado', cortesia: 'Cortesía', pendiente: 'Sin pagar' }[p.pago] || p.pago));
    if (p.de_prueba) pildoras.append(el('span', 'pildora prueba', 'Prueba'));
    cab.append(pildoras);
    t.append(cab);

    const dl = el('dl', 'datos');
    dato(dl, 'Nombre', limpiarNombre(p.nombre) || 'Sin nombre', 'fuerte');
    const tel = String(p.whatsapp || '').replace(/\D/g, '');
    if (tel.length === 10) {
      const a = el('a', '', telefono(tel)); a.href = 'tel:+52' + tel;
      dato(dl, 'WhatsApp', a);
    } else dato(dl, 'WhatsApp', p.whatsapp || 'Sin teléfono');

    const lineas = direccionLineas(p.direccion);
    const caja = el('div', 'direccion');
    caja.append(el('div', 'lineas', lineas.length ? lineas.join('\n') : 'El pedido no trae dirección.'));
    if (lineas.length) {
      const b = el('button', '', 'Copiar dirección'); b.type = 'button';
      b.addEventListener('click', async () => {
        const texto = [limpiarNombre(p.nombre), ...lineas, tel.length === 10 ? 'Tel. ' + telefono(tel) : ''].filter(Boolean).join('\n');
        aviso((await copiar(texto)) ? 'Dirección copiada.' : 'No se pudo copiar: mantén presionado el texto para copiarlo.', false);
      });
      caja.append(b);
    }
    dato(dl, 'Dirección de entrega', caja, '', true);

    // Productos, talla y el diseño de cada par
    const pares = el('ul', 'pares');
    const par = (texto, listo) => {
      const li = el('li');
      li.append(el('span', 'marca ' + (listo ? 'listo' : 'espera'), listo ? '✓' : '…'), el('span', '', texto));
      pares.append(li);
    };
    const estadoPar = (estado, terminado) => terminado && estado === 'stl_listo' ? 'diseño terminado' : ESTADOS[estado] || String(estado || '').replace(/_/g, ' ');
    if (p.segundo) {
      par(`1.er par (${p.folio}): ${p.producto_nombre}, ${estadoPar(p.estado, p.diseno_terminado)}`, p.diseno_terminado);
      par(`2.º par (${p.segundo.folio}): ${p.segundo.producto_nombre}, ${estadoPar(p.segundo.estado, p.segundo.diseno_terminado)}`, p.segundo.diseno_terminado);
    } else {
      par(`${p.producto_nombre}, ${estadoPar(p.estado, p.diseno_terminado)}`, p.diseno_terminado);
    }
    dato(dl, p.segundo ? 'Productos (2 pares)' : 'Producto', pares, '', true);
    const extra = [p.talla ? 'Talla ' + p.talla + (p.segundo ? ' (los 2 pares)' : '') : 'Sin talla', p.color ? 'Color: ' + p.color : ''].filter(Boolean).join(' · ');
    dato(dl, 'Talla', extra);
    dato(dl, 'Pago', p.pago === 'cortesia' ? 'Cortesía (sin costo)' : p.pago === 'pagado' ? 'Pagado' + (p.pagado_en ? ' el ' + fecha(p.pagado_en, false) : '') : 'Sin pagar');
    t.append(dl);

    if (p.envio_revisado_en) {
      t.append(el('p', 'revisado', `Datos revisados por ${p.envio_revisado_por || 'alguien'} el ${fecha(p.envio_revisado_en)}.`));
    }
    if (p.envio_nota) t.append(el('p', 'nota-envio', 'Nota: ' + p.envio_nota));

    if (sec === 'por_revisar') t.append(pasoRevisar(p));
    else if (sec === 'listos_para_guia') t.append(pasoGuia(p, false));
    else if (sec === 'en_camino') t.append(pasoEnCamino(p));
    else if (sec === 'entregados') t.append(pasoEntregado(p));
    return t;
  }

  /* ---------- Por revisar ---------- */
  function pasoRevisar(p) {
    const f = el('form', 'paso');
    f.append(el('h3', '', 'Antes de hacer la guía, revisa:'));
    const faltan = faltantes(p);
    if (faltan.length) f.append(el('p', 'falta', 'Ojo, revisa: ' + faltan.join(', ') + '. Si algo falta, pídeselo al cliente antes de hacer la guía.'));
    const puntos = ['El nombre está completo.', 'La dirección está completa: calle y número, colonia, código postal, ciudad y estado.',
      'El teléfono tiene 10 números.', 'El producto y la talla son correctos.',
      p.pares === 2 ? 'Son 2 pares y los dos tienen su diseño terminado: van juntos en el mismo paquete.' : 'Es 1 par.'];
    const ul = el('ul', 'revision'), casillas = [];
    puntos.forEach((texto) => {
      const li = el('li'), l = el('label'), c = el('input');
      c.type = 'checkbox'; casillas.push(c);
      l.append(c, el('span', '', texto)); li.append(l); ul.append(li);
    });
    f.append(ul);
    const campo = el('div', 'campo'), nota = el('textarea'), id = 'nota-' + p.id;
    const l = el('label', '', 'Nota (opcional)'); l.htmlFor = id; nota.id = id; nota.maxLength = 500; nota.rows = 2;
    nota.placeholder = 'Por ejemplo: confirmé el código postal con el cliente';
    campo.append(l, nota);
    f.append(campo);
    const b = el('button', 'principal', 'Datos revisados'); b.type = 'submit'; b.disabled = true;
    const pistaCasillas = el('p', 'pista', `Marca las ${casillas.length} casillas para continuar.`);
    const listo = () => { b.disabled = !casillas.every((c) => c.checked); pistaCasillas.hidden = !b.disabled; };
    casillas.forEach((c) => c.addEventListener('change', listo));
    f.append(b, pistaCasillas);
    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      ocupado(b, async () => {
        const nombre = await nombreParaPaso();
        if (!nombre) throw new Error('Escribe tu nombre para continuar.');
        await api('revisar', 'POST', { folio: p.folio, quien: nombre, nota: nota.value.trim() || null });
        aviso(`Listo: ${folios(p)} pasó a «Listos para guía».`);
        await cargar(false);
      });
    });
    return f;
  }

  /* ---------- Capturar la guía (o corregirla) ---------- */
  function ligaPropuesta(paqueteria, guia) {
    const patron = LIGAS_DE_RASTREO[paqueteria];
    return patron && GUIA.test(guia) ? patron.replace('{guia}', encodeURIComponent(guia)) : '';
  }
  function pasoGuia(p, corregir) {
    const f = el('form', 'paso');
    f.noValidate = true;
    if (!corregir) {
      f.append(el('h3', '', 'Haz la guía y captúrala'));
      const ir = el('a', 'boton-liga', 'Abrir Envíos Internacionales ↗');
      ir.href = DONDE_HACER_GUIAS; ir.target = '_blank'; ir.rel = 'noopener noreferrer';
      f.append(ir);
    } else f.append(el('h3', '', 'Corregir la guía'));

    const campos = el('div', 'campos');
    const crear = (texto, control, clase) => {
      const c = el('div', 'campo' + (clase ? ' ' + clase : '')), l = el('label', '', texto), id = 'c' + Math.random().toString(36).slice(2, 9);
      l.htmlFor = id; control.id = id; c.append(l, control); campos.append(c);
      return c;
    };
    const sel = el('select');
    sel.append(new Option('Elige la paquetería', ''));
    PAQUETERIAS.forEach((x) => sel.append(new Option(x, x)));
    sel.append(new Option('Otra', 'Otra'));
    crear('Paquetería', sel);
    const otra = el('input'); otra.maxLength = 40; otra.placeholder = 'Nombre de la paquetería'; otra.autocomplete = 'off';
    const cOtra = crear('¿Cuál paquetería?', otra);
    const guia = el('input'); guia.maxLength = 60; guia.autocomplete = 'off'; guia.spellcheck = false;
    guia.setAttribute('autocapitalize', 'characters'); guia.placeholder = 'Como viene en la guía';
    crear('Número de guía', guia);
    const liga = el('input'); liga.type = 'url'; liga.maxLength = 500; liga.autocomplete = 'off'; liga.spellcheck = false;
    liga.placeholder = 'https://… (opcional)';
    const cLiga = crear('Liga de rastreo de la paquetería (opcional)', liga, 'ancho');
    const pista = el('p', 'pista');
    cLiga.append(pista);
    f.append(campos);

    if (corregir) {
      const conocida = PAQUETERIAS.includes(p.paqueteria);
      sel.value = conocida ? p.paqueteria : 'Otra';
      otra.value = conocida ? '' : (p.paqueteria || '');
      guia.value = p.guia || '';
      liga.value = p.rastreo_url || '';
    }
    const paqueteria = () => sel.value === 'Otra' ? limpiarNombre(otra.value) : sel.value;
    const guiaLimpia = () => guia.value.replace(/\s+/g, '');
    let propuesta = ligaPropuesta(paqueteria(), guiaLimpia());
    // Al corregir un pedido que se envió sin liga, la liga no se llena sola (quizá se dejó vacía a propósito): se ofrece.
    const rellenar = !(corregir && !p.rastreo_url);
    function alCambiar() {
      cOtra.hidden = sel.value !== 'Otra';
      const nueva = ligaPropuesta(paqueteria(), guiaLimpia());
      if (rellenar && (!liga.value.trim() || liga.value.trim() === propuesta)) liga.value = nueva;
      propuesta = nueva;
      pista.replaceChildren();
      if (liga.value && liga.value === propuesta) {
        const prueba = el('a', '', 'Ábrela para revisarla ↗');
        prueba.href = liga.value; prueba.target = '_blank'; prueba.rel = 'noopener noreferrer';
        pista.append(document.createTextNode(`Liga propuesta con la página de ${paqueteria()}. `), prueba);
      } else if (!rellenar && !liga.value.trim() && nueva) {
        const usar = el('button', 'chico', `Poner la liga de ${paqueteria()}`); usar.type = 'button';
        usar.addEventListener('click', () => { liga.value = propuesta; alCambiar(); });
        pista.append(document.createTextNode('Se envió sin liga de rastreo. '), usar);
      } else if (sel.value && !LIGAS_DE_RASTREO[paqueteria()]) {
        pista.textContent = 'Si tienes la liga de rastreo, pégala aquí. Si no, déjala vacía: el cliente verá la paquetería y el número de guía.';
      }
    }
    liga.addEventListener('input', () => { if (!rellenar) alCambiar(); });   // solo para quitar o poner la oferta de la liga
    sel.addEventListener('change', alCambiar);
    otra.addEventListener('input', alCambiar);
    guia.addEventListener('input', alCambiar);
    alCambiar();

    const acciones = el('div', 'acciones');
    const b = el('button', 'principal', corregir ? 'Guardar la guía corregida' : 'Marcar enviado'); b.type = 'submit';
    acciones.append(b);
    if (corregir) {
      const cancelar = el('button', '', 'Cancelar'); cancelar.type = 'button';
      cancelar.addEventListener('click', () => { f.remove(); sucio = false; });
      acciones.append(cancelar);
    }
    f.append(acciones);

    f.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const paq = paqueteria(), g = guiaLimpia(), url = liga.value.trim();
      if (!paq) { aviso(sel.value === 'Otra' ? 'Escribe el nombre de la paquetería.' : 'Elige la paquetería.', true); (sel.value === 'Otra' ? otra : sel).focus(); return; }
      if (paq.length < 2 || paq.length > 40 || !/\p{L}/u.test(paq)) { aviso('Escribe la paquetería (de 2 a 40 letras).', true); otra.focus(); return; }
      if (!PAQUETERIA.test(paq)) { aviso('La paquetería solo lleva letras, números, espacios, & o guiones (sin puntos, diagonales ni ligas).', true); otra.focus(); return; }
      if (!GUIA.test(g)) { aviso(MENSAJE_GUIA, true); guia.focus(); return; }
      if (url && !esLiga(url)) { aviso('La liga de rastreo debe empezar con https:// (o déjala vacía).', true); liga.focus(); return; }
      ocupado(b, async () => {
        const nombre = await nombreParaPaso();
        if (!nombre) throw new Error('Escribe tu nombre para continuar.');
        const partes = [];
        const resumen = el('dl', 'datos');
        dato(resumen, 'Paquetería', paq, 'fuerte');
        dato(resumen, 'Número de guía', g, 'guia');
        dato(resumen, 'Liga de rastreo', url || 'Sin liga: el cliente verá la paquetería y el número de guía.', '', true);
        partes.push(resumen);
        const apagado = avisoApagado('pedido_enviado');
        const anterior = p.avisos && p.avisos.pedido_enviado;
        const mandados = (p.avisos && p.avisos.va_en_camino_mandados) || 0;
        let saleWhatsApp = false;
        if (p.de_prueba) {
          partes.push(el('p', 'ayuda', 'Pedido de prueba: no se manda WhatsApp.'));
        } else if (corregir && g.toUpperCase() !== String(p.guia || '').toUpperCase() && mandados >= 2) {
          partes.push(el('p', 'advertencia', `Al cliente ya le llegaron ${mandados} WhatsApp «va en camino»: esta corrección ya no se le manda. Avísale por el chat.`));
        } else if (corregir && g === p.guia) {
          // Misma guía: no sale otro aviso. Si el de antes aún no salía, se actualiza con la paquetería nueva.
          partes.push(el('p', 'ayuda', anterior && anterior.estado === 'pendiente' && paq !== p.paqueteria
            ? 'El WhatsApp que aún no sale se actualiza con la paquetería corregida.'
            : 'El número de guía es el mismo: el cliente no recibe otro WhatsApp.'));
        } else if (apagado) {
          partes.push(el('p', 'advertencia', apagado));
        } else {
          saleWhatsApp = true;
          partes.push(el('p', '', corregir && anterior && anterior.estado === 'enviado'
            ? `El cliente ya recibió la guía anterior. Le llegará este otro WhatsApp con la guía corregida ${cuandoLlega(5)}:`
            : `Esto le llegará al cliente por WhatsApp ${cuandoLlega(5)}:`));
          partes.push(mensajeCliente('pedido_enviado', p, paq, g));
        }
        const si = await confirmar(corregir ? `¿Corregir la guía de ${folios(p)}?` : `¿Marcar enviado ${folios(p)}?`, partes,
          corregir ? 'Sí, corregir' : 'Sí, marcar enviado');
        if (!si) return;
        const r = await api('enviado', 'POST', { folio: p.folio, paqueteria: paq, guia: g, rastreo_url: url || null, quien: nombre, corregir: !!corregir });
        const av = r.avisos && r.avisos.pedido_enviado;
        aviso(`Listo: ${folios(p)} quedó ${corregir ? 'con la guía corregida' : 'como enviado'}.` +
          (saleWhatsApp && av && av.estado === 'pendiente' && av.guia === r.guia
            ? ` El WhatsApp al cliente sale ${new Date(av.enviar_desde) > new Date() ? diaYHora(av.enviar_desde) : siguienteHorario(new Date()) || 'en un momento'}.` : ''));
        await cargar(false);
      });
    });
    return f;
  }

  /* ---------- En camino ---------- */
  function datosDeEnvio(p) {
    const caja = el('div', 'envio-datos'), dl = el('dl', 'datos');
    dato(dl, 'Paquetería', p.paqueteria || '—', 'fuerte');
    dato(dl, 'Número de guía', p.guia || '—', 'guia');
    if (esLiga(p.rastreo_url)) {
      const a = el('a', '', 'Abrir el rastreo ↗'); a.href = p.rastreo_url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      dato(dl, 'Liga de la paquetería', a);
    } else dato(dl, 'Liga de la paquetería', 'Sin liga');
    if (esLiga(p.liga_rastreo)) {
      const a = el('a', '', p.liga_rastreo); a.href = p.liga_rastreo; a.target = '_blank'; a.rel = 'noopener noreferrer';
      dato(dl, 'Liga que recibe el cliente', a, '', true);
    }
    caja.append(dl);
    if (p.enviado_en) caja.append(el('p', 'revisado', `Enviado el ${fecha(p.enviado_en)}${p.enviado_por ? ' por ' + p.enviado_por : ''}.`));
    return caja;
  }
  function lineaAviso(a, tipo) {
    const [texto, clase] = estadoAviso(a, tipo);
    return texto ? el('p', 'aviso-wa ' + clase, texto) : null;
  }
  function pasoEnCamino(p) {
    const caja = el('div', 'paso');
    caja.append(datosDeEnvio(p));
    const l = lineaAviso(p.avisos && p.avisos.pedido_enviado, 'pedido_enviado');
    if (l) caja.append(l);
    const acciones = el('div', 'acciones');
    const corregir = el('button', '', 'Corregir guía'); corregir.type = 'button';
    const entregado = el('button', 'principal', 'Marcar entregado'); entregado.type = 'button';
    acciones.append(entregado, corregir);
    caja.append(acciones);
    corregir.addEventListener('click', () => {
      const abierto = caja.querySelector('form');
      if (abierto) { abierto.remove(); return; }
      const f = pasoGuia(p, true);
      caja.append(f);
      f.querySelector('select').focus();
    });
    entregado.addEventListener('click', () => ocupado(entregado, async () => {
      const nombre = await nombreParaPaso();
      if (!nombre) throw new Error('Escribe tu nombre para continuar.');
      const partes = [el('p', '', `Márcalo solo si la paquetería ya lo muestra como entregado (guía ${p.guia || '—'}).`)];
      const apagado = avisoApagado('pedido_entregado');
      if (p.de_prueba) partes.push(el('p', 'ayuda', 'Pedido de prueba: no se manda WhatsApp.'));
      else if (apagado) partes.push(el('p', 'advertencia', apagado));
      else partes.push(el('p', '', `Esto le llegará al cliente por WhatsApp ${cuandoLlega(30)}:`), mensajeCliente('pedido_entregado', p));
      if (!(await confirmar(`¿Marcar entregado ${folios(p)}?`, partes, 'Sí, marcar entregado'))) return;
      await api('entregado', 'POST', { folio: p.folio, quien: nombre });
      aviso(`Listo: ${folios(p)} quedó como entregado.`);
      await cargar(false);
    }));
    return caja;
  }

  /* ---------- Entregados ---------- */
  function pasoEntregado(p) {
    const caja = el('div', 'paso');
    caja.append(el('p', 'fuerte', `Entregado el ${fecha(p.entregado_en) || '—'}${p.entregado_por ? ' (lo marcó ' + p.entregado_por + ')' : ''}.`));
    caja.append(datosDeEnvio(p));
    [['pedido_enviado', p.avisos && p.avisos.pedido_enviado], ['pedido_entregado', p.avisos && p.avisos.pedido_entregado]].forEach(([tipo, a]) => {
      const l = lineaAviso(a, tipo);
      if (l) caja.append(l);
    });
    return caja;
  }

  /* ---------- Arranque: si la sesión sigue abierta, entra directo ---------- */
  (async () => {
    try {
      await cargar(true);
      mostrarApp();
      if (!quien()) pedirNombre();
    } catch (e) {
      if (!$('app').hidden || !$('entrada').hidden) return;   // ya se mostró algo (por ejemplo, la entrada por un 401)
      mostrarEntrada(e.estado === 401 ? '' : e.message);
    }
  })();
})();
