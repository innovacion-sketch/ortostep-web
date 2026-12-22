/* ==========================================================
   ORTOSTEP — lógica de la página
   - Revisión real de cada captura (duración, luz, nitidez, resolución)
   - Guardado del avance en el celular (localStorage + IndexedDB)
   - Envío del expediente a Supabase, o por WhatsApp si no está configurado
   - Códigos de promoción validados en el servidor (nunca en la página)
   ========================================================== */
(function () {
  'use strict';

  var C = window.ORTOSTEP_CONFIG || {};
  var ONLINE = !!(C.supabaseUrl && C.supabaseAnonKey);
  var SB_URL = (C.supabaseUrl || '').replace(/\/+$/, '');
  var WA = String(C.whatsapp || '').replace(/\D/g, '');
  var PAGOS = /^https?:\/\//.test(C.pagosUrl || '') ? C.pagosUrl.replace(/\/+$/, '') : ''; // vacío: sin pago en línea
  var EMAIL = C.email || 'hola@ortostep.com.mx';
  var MAX_MB = C.maxUploadMB || 50;
  var BUCKET = C.bucket || 'expedientes';

  var $ = function (id) { return document.getElementById(id); };
  var qsa = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* Este programa necesita la página con la que se publicó. Si el celular mostró su copia anterior de la página,
     se pide la nueva y se recarga una sola vez; seguir a medias borraría el avance guardado. */
  if (!$('dolorDibujo') || !$('par2Box')) {
    var yaSeRecargo = true;
    try { yaSeRecargo = sessionStorage.getItem('ortostep-mezcla') === '1'; sessionStorage.setItem('ortostep-mezcla', '1'); } catch (e) { /* sin memoria no se arriesga un ciclo */ }
    if (!yaSeRecargo && window.fetch) fetch(location.pathname, { cache: 'reload' }).then(function () { location.reload(); }, function () { /* sin conexión */ });
    return;
  }
  try { sessionStorage.removeItem('ortostep-mezcla'); } catch (e) { /* nada */ }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) { return '$' + Number(n).toLocaleString('es-MX'); }
  function mb(bytes) { return (bytes / 1048576).toFixed(1) + ' MB'; }
  function waLink(text) { return 'https://wa.me/' + WA + (text ? '?text=' + encodeURIComponent(text) : ''); }
  function debounce(fn, ms) { var t; return function () { clearTimeout(t); t = setTimeout(fn, ms); }; }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  // Igual que codigo_limpio() en la base: no importan espacios, acentos, el punto que pone el teclado ni los asteriscos de WhatsApp.
  function limpiarCodigo(s) { return String(s == null ? '' : s).toUpperCase().normalize('NFD').replace(/N\u0303/g, 'Ñ').replace(/[^A-Z0-9Ñ-]/g, ''); }

  /* ---------- Código en la liga (?codigo=…) ----------
     El comprador de Amazon recibe, por los mensajes de Amazon, https://ortostep.com.mx/?codigo=… (ver
     supabase/schema_v12_amazon.sql). Se lee una sola vez y se quita de la barra de direcciones, para que no se comparta
     sin querer al copiar la dirección. Cuando ya se leyó el avance guardado, se pone en el campo del código y se revisa
     (ponerCodigoLiga, al final). Mientras no se revisa, se recuerda en esta pestaña: si la página se recarga antes
     (por ejemplo, porque se publicó una versión nueva), no se pierde. */
  var LIGA_KEY = 'ortostep-codigo-liga';
  function olvidarCodigoLiga() { try { sessionStorage.removeItem(LIGA_KEY); } catch (e) { /* nada */ } }
  var codigoLiga = (function () {
    var m = /[?&]codigo=([^&#]*)/i.exec(location.search), c = '';
    if (!m) { try { return sessionStorage.getItem(LIGA_KEY) || ''; } catch (e) { return ''; } }
    try {
      var resto = location.search.slice(1).split('&').filter(function (x) { return !/^codigo=/i.test(x); }).join('&');
      window.history.replaceState(window.history.state, '', location.pathname + (resto ? '?' + resto : '') + location.hash);
    } catch (e) { /* sin historial: la dirección se queda como llegó */ }
    try { c = limpiarCodigo(decodeURIComponent(m[1].replace(/\+/g, ' '))); } catch (e) { c = limpiarCodigo(m[1]); }
    try { if (c) sessionStorage.setItem(LIGA_KEY, c); else sessionStorage.removeItem(LIGA_KEY); } catch (e) { /* nada */ }
    return c;
  })();

  /* ---------- Generales ---------- */
  var yearEl = $('year'); if (yearEl) yearEl.textContent = new Date().getFullYear();
  qsa('[data-wa-link]').forEach(function (a) {
    if (!WA) { a.style.display = 'none'; return; }
    a.href = waLink('Hola, quiero información de las plantillas personalizadas ORTOSTEP.');
    a.target = '_blank'; a.rel = 'noopener';
  });

  /* Menú móvil */
  (function () {
    var btn = $('menuBtn'), nav = $('mobileNav');
    function set(open) {
      nav.classList.toggle('open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.setAttribute('aria-label', open ? 'Cerrar menú' : 'Abrir menú');
    }
    btn.addEventListener('click', function () { set(!nav.classList.contains('open')); });
    nav.addEventListener('click', function (e) { if (e.target.closest('a')) set(false); });
  })();

  /* Carrete de productos */
  var scrollToProduct = (function () {
    var track = $('carTrack'); if (!track) return function () {};
    var cards = track.children, dotsBox = $('carDots'), dots = [];
    function step() { return cards[0].getBoundingClientRect().width + 18; }
    function current() { return Math.round(track.scrollLeft / step()); }
    function go(i) { track.scrollTo({ left: i * step(), behavior: reduceMotion ? 'auto' : 'smooth' }); }
    Array.prototype.forEach.call(cards, function (card, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('aria-label', 'Ver ' + (card.getAttribute('aria-label') || 'producto ' + (i + 1)));
      b.addEventListener('click', function () { go(i); });
      dotsBox.appendChild(b); dots.push(b);
    });
    function paint() {
      var c = Math.min(cards.length - 1, Math.max(0, current()));
      dots.forEach(function (d, i) { d.classList.toggle('on', i === c); d.setAttribute('aria-current', i === c ? 'true' : 'false'); });
    }
    $('carPrev').addEventListener('click', function () { go(Math.max(0, current() - 1)); });
    $('carNext').addEventListener('click', function () { go(Math.min(cards.length - 1, current() + 1)); });
    track.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowRight') { e.preventDefault(); go(Math.min(cards.length - 1, current() + 1)); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(Math.max(0, current() - 1)); }
    });
    track.addEventListener('scroll', paint, { passive: true });
    window.addEventListener('resize', paint);
    paint();
    return go;
  })();
  qsa('a[data-car]').forEach(function (a) {
    a.addEventListener('click', function (e) {
      e.preventDefault();
      $('productos').scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth' });
      var i = +a.getAttribute('data-car');
      setTimeout(function () { scrollToProduct(i); }, reduceMotion ? 0 : 450);
    });
  });
  qsa('a[data-open-faq]').forEach(function (a) {
    a.addEventListener('click', function () { var d = $(a.getAttribute('data-open-faq')); if (d) d.open = true; });
  });

  /* ---------- Diálogos accesibles ---------- */
  var activeDialog = null, lastFocus = null;
  function openDialog(el, focusEl) {
    lastFocus = document.activeElement;
    el.hidden = false;
    document.body.classList.add('flow-open');
    activeDialog = el;
    setTimeout(function () { (focusEl || el).focus({ preventScroll: true }); }, 30);
  }
  function closeDialog(el) {
    el.hidden = true;
    if (activeDialog === el) activeDialog = null;
    if (!document.querySelector('.overlay:not([hidden])')) document.body.classList.remove('flow-open');
    if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
  }
  document.addEventListener('keydown', function (e) {
    if (!activeDialog) return;
    var G = window.OrtostepGrabadora, enGrabadora = !!(G && G.abierta());
    if (e.key === 'Escape') {
      if (enGrabadora) G.cerrar();
      else if (activeDialog === gate) closeDialog(gate);
      else if (!S.sending) closeFlow();
    }
    if (e.key === 'Tab') {
      var f = qsa('a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex="0"]', enGrabadora ? $('grabador') : activeDialog)
        .filter(function (el) { return el.offsetParent !== null || el === document.activeElement; });
      if (!f.length) return;
      var first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });

  /* ---------- Aviso para computadora + QR ---------- */
  var gate = $('mobileGate');
  function isDesktop() {
    var ua = navigator.userAgent || '';
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;
    if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return false;
    if (window.matchMedia('(pointer: coarse)').matches && navigator.maxTouchPoints > 0) return false;
    return true;
  }
  function siteUrl() {
    return /^https?:$/.test(location.protocol) && !/^(localhost|127\.)/.test(location.hostname)
      ? location.origin + location.pathname
      : 'https://ortostep.com.mx/';
  }
  // La dirección para seguir en el celular o en otro navegador. Con el código de un pedido de Amazon lo lleva: allá no
  // está el avance guardado y el comprador no tiene por qué saberse el código.
  function ligaParaSeguir() {
    return siteUrl() + (esAmazon() ? '?codigo=' + encodeURIComponent(S.cupon.code) : '');
  }
  // Instagram, Facebook, TikTok… abren los enlaces en su propio navegador, donde la cámara suele fallar
  // y el avance no pasa a Safari o Chrome. Se avisa desde el primer paso, no hasta que toca grabar.
  function navegadorInterno() {
    var ua = navigator.userAgent || '';
    var n = /Instagram/i.test(ua) ? 'Instagram' : /FBAN|FBAV|FB_IAB|FBIOS/i.test(ua) ? 'Facebook'
      : /TikTok|musical_ly|Bytedance/i.test(ua) ? 'TikTok' : /Snapchat/i.test(ua) ? 'Snapchat' : /Pinterest/i.test(ua) ? 'Pinterest'
      : /LinkedInApp/i.test(ua) ? 'LinkedIn' : /WhatsApp/i.test(ua) ? 'WhatsApp' : '';
    if (n) return n;
    // Vistas web sin nombre: en Android se anuncian con «wv»; en iPhone les falta «Safari» (salvo la página puesta en la pantalla de inicio).
    var ios = /iPhone|iPad|iPod/i.test(ua) && !/Safari\//i.test(ua) && !window.navigator.standalone;
    return ios || (/Android/i.test(ua) && /; wv\)/.test(ua)) ? 'esta aplicación' : '';
  }
  function navegadorBueno() { return /iPhone|iPad|iPod/i.test(navigator.userAgent || '') ? 'Safari' : 'Chrome'; }
  function pintarNavegador() {
    var dentro = navegadorInterno(), G = window.OrtostepGrabadora, graba = !!(G && G.disponible());
    var ver = !!dentro || (!graba && !isDesktop());
    $('navAviso').hidden = !ver;
    if (!ver) return;
    $('navNombre').textContent = navegadorBueno();
    $('navTexto').textContent = (dentro ? 'Estás dentro de ' + dentro + ' y ahí la cámara puede fallar al grabar tus videos. Toca el menú (⋯) y elige «Abrir en el navegador», o copia el enlace y pégalo en ' + navegadorBueno() + '.'
      : 'Este navegador no puede grabar tus videos. Copia el enlace y pégalo en ' + navegadorBueno() + '.') + ' Hazlo antes de empezar: tu avance no se pasa de un navegador a otro.';
    if (/Android/i.test(navigator.userAgent)) {
      $('navChrome').href = 'intent://' + ligaParaSeguir().replace(/^https?:\/\//, '') + '#Intent;scheme=https;package=com.android.chrome;end';
      $('navChrome').hidden = false;
    }
  }
  $('navCopiar').addEventListener('click', function () {
    var b = this, url = ligaParaSeguir() + '#empezar-escaneo';
    function listo() { b.textContent = 'Enlace copiado'; setTimeout(function () { b.textContent = 'Copiar el enlace'; }, 3000); }
    function aMano() { window.prompt('Copia este enlace:', url); }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(listo, aMano); else aMano();
  });
  var qrUrl = '', qrPedido = false, QR_RESPALDO = $('qrBox').innerHTML;
  function pintarQR() {
    if (!window.QRCode) return;
    try {
      var box = $('qrBox'); box.innerHTML = '';
      new window.QRCode(box, { text: qrUrl, width: 190, height: 190, colorDark: '#1E2033', colorLight: '#ffffff', correctLevel: window.QRCode.CorrectLevel.M });
      var img = box.querySelector('img'); if (img) img.alt = 'Código QR para abrir ORTOSTEP en tu celular';
    } catch (e) { /* se queda el QR de respaldo */ }
  }
  // Se vuelve a dibujar si cambia la dirección (el código de Amazon se revisó después de abrir este aviso).
  function makeQR() {
    var url = ligaParaSeguir();
    if (url === qrUrl) return;
    qrUrl = url;
    $('gateUrl').textContent = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
    // El QR de respaldo (assets/img/qr.png) no lleva el código: con código no se muestra, queda la dirección escrita.
    if (!window.QRCode) $('qrBox').innerHTML = url === siteUrl() ? QR_RESPALDO : '';
    else { pintarQR(); return; }
    if (qrPedido) return; // el programa del QR ya viene en camino y dibuja la dirección de ese momento
    qrPedido = true;
    var s = document.createElement('script');
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
    s.onload = pintarQR;
    document.head.appendChild(s);
  }
  $('gateClose').addEventListener('click', function () { closeDialog(gate); });
  $('gateContinue').addEventListener('click', function () {
    closeDialog(gate);
    flow.classList.add('is-desktop');
    openFlow(pendingProduct, true);
  });
  gate.addEventListener('click', function (e) { if (e.target === gate) closeDialog(gate); });

  /* ==========================================================
     FLUJO DE COMPRA Y CAPTURA
     ========================================================== */
  var flow = $('flujoCompra');
  var PRODUCTS = {
    clasica:    { name: 'Plantilla Clásica',   price: 1598, img: 'assets/img/producto-clasica.webp' },
    deportiva:  { name: 'Plantilla Deportiva', price: 1798, img: 'assets/img/producto-deportiva.webp' },
    sandalia:   { name: 'Sandalia',            price: 2498, img: 'assets/img/producto-sandalia.webp' },
    bostoniana: { name: 'Bostoniana',          price: 2858, img: 'assets/img/producto-bostoniana.webp' }
  };
  // Precios editados en Supabase (assets/js/ajustes.js). Los de arriba son el respaldo si no hay conexión.
  // De ahí también sale si el 2x1 de apertura sigue vigente (ver «2x1 de apertura» más abajo).
  (window.ORTOSTEP_AJUSTES || Promise.resolve({})).then(function (a) {
    a = a || {};
    Object.keys(PRODUCTS).forEach(function (k) {
      var v = Number(a['precio_' + k]);
      if (v > 0) PRODUCTS[k].price = v;
    });
    leerPromoServidor(a);
    pintarPromo(); // nombre y precio de la cabecera, 2.º par, totales y resumen
    programarFinPromo();
  });
  function priceText(p) { return money(PRODUCTS[p].price) + ' MXN · el par'; }
  function esCalzado(p) { return p === 'sandalia' || p === 'bostoniana'; }
  // Productos que todavía no se venden (config.js → proximamente): se ven en gris, con su precio, y no se pueden elegir.
  var PRONTO = (Array.isArray(C.proximamente) ? C.proximamente : []).filter(function (k) { return PRODUCTS[k]; });
  function sePuedePedir(p) { return !!PRODUCTS[p] && PRONTO.indexOf(p) < 0; }
  function primeroQueSePuede() { return Object.keys(PRODUCTS).filter(sePuedePedir)[0] || 'clasica'; }
  PRONTO.forEach(function (k) {
    var card = $('prod-' + k);
    if (card && !card.classList.contains('is-soon')) {
      card.classList.add('is-soon');
      var aviso = document.createElement('span');
      aviso.className = 'soon-badge';
      aviso.textContent = 'Próximamente';
      card.insertBefore(aviso, card.firstChild);
    }
    qsa('[data-flow-open][data-product="' + k + '"]').forEach(function (b) {
      b.disabled = true;
      b.textContent = 'Próximamente';
      b.setAttribute('aria-label', PRODUCTS[k].name + ': próximamente');
    });
    qsa('.prod-switch button[data-prod="' + k + '"]', flow).forEach(function (b) {
      b.disabled = true;
      b.textContent = PRODUCTS[k].name + ' · Próximamente';
    });
  });

  /* ---------- 2x1 de apertura ----------
     La misma persona, con un solo escaneo, se lleva 2 pares de Plantilla Clásica y/o Deportiva y paga el más caro.
     - Quien decide si está vigente es la base: ajustes_publicos() trae promo_2x1 = 'si' | 'no' (con la hora del
       servidor) y promo_2x1_hasta (último día, AAAA-MM-DD). Si la página no pudo leer los ajustes, usa config.js → promo2x1Hasta.
     - crear_pedido lo revisa otra vez al registrar: si ya terminó responde PROMO_2X1_TERMINO y no registra nada.
     - La Sandalia y la Bostoniana nunca entran (la lista es fija). Con código de cortesía es 1 par.
     - Todo lo de la promo en index.html lleva data-promo y empieza oculto: sin este programa no se ve.
     - El 2.º par se elige con los radios name="par2" (se guardan con el avance); el que de verdad va en el pedido
       sale siempre de par2(), nunca del radio solo. */
  var PROMO = ['clasica', 'deportiva'].filter(sePuedePedir);
  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var promoServidor = null;   // true / false según ajustes_publicos().promo_2x1; null si no se pudieron leer los ajustes
  var promoFinServidor = NaN; // fin según ajustes_publicos().promo_2x1_hasta (ms, sin incluirlo)
  var promoFinConfig = Date.parse(C.promo2x1Hasta || ''); // NaN si está vacío: apagada
  var promoRelojOk = false;   // el servidor dijo 'si' cuando el reloj del celular iba antes del fin: con ese reloj se apaga sola
  var promoLista = false;     // ya se leyeron (o fallaron) los ajustes
  var par2Prometido = '';     // el 2.º par que la persona ya vio en su pedido; si lo pierde porque la promo terminó, se le avisa
  var avisoFinPromo = false, timerPromo = 0;
  var avisoPendiente = false; // se quitó el 2.º par por el fin y todavía no se le pidió revisar al enviar
  // 'AAAA-MM-DD' (último día) → fin en ms, sin incluirlo: el día siguiente a las 00:00 del centro de México (UTC-6, sin horario de verano).
  function finDeFecha(f) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(f == null ? '' : f).trim());
    if (!m) return NaN;
    var y = +m[1], mes = +m[2] - 1, d = +m[3], dia = new Date(Date.UTC(y, mes, d));
    if (dia.getUTCFullYear() !== y || dia.getUTCMonth() !== mes || dia.getUTCDate() !== d) return NaN;
    return Date.UTC(y, mes, d + 1, 6, 0, 0);
  }
  // Fin (ms) → «31 de diciembre»: el último día que vale, en la hora del centro.
  function fechaFin(fin) {
    if (!isFinite(fin)) return '';
    var d = new Date(fin - 1 - 6 * 3600000);
    return d.getUTCDate() + ' de ' + MESES[d.getUTCMonth()];
  }
  function promoFin() { return isFinite(promoFinServidor) ? promoFinServidor : promoFinConfig; }
  // e = { hay, servidor, fin, relojOk }. Si el servidor dijo que sí, manda él; solo se apaga en vivo con un reloj que iba bien.
  function vigenteCon(e, ahora) {
    if (!e.hay || e.servidor === false) return false;
    if (e.servidor === true) return !(e.relojOk && isFinite(e.fin) && ahora >= e.fin);
    return isFinite(e.fin) && ahora < e.fin;
  }
  function promoVigente() {
    return vigenteCon({ hay: PROMO.length > 0, servidor: promoServidor, fin: promoFin(), relojOk: promoRelojOk }, Date.now());
  }
  function leerPromoServidor(a) {
    if (a.promo_2x1 === 'si' || a.promo_2x1 === 'no') promoServidor = a.promo_2x1 === 'si';
    // Llegaron los ajustes pero sin promo_2x1: la base todavía no tiene la v10 y no registraría el 2.º par.
    else if (Object.keys(a).length) promoServidor = false;
    promoFinServidor = finDeFecha(a.promo_2x1_hasta);
    promoRelojOk = promoServidor === true && isFinite(promoFin()) && Date.now() < promoFin();
    promoLista = true;
  }
  // Se apaga sola a la hora exacta aunque la página siga abierta. setTimeout no aguanta más de ~24.8 días:
  // si falta más, se revisa al cargar, al volver a la pestaña y al enviar.
  function programarFinPromo() {
    clearTimeout(timerPromo);
    var falta = promoFin() - Date.now();
    if (promoVigente() && falta > 0 && falta < 2147000000) timerPromo = setTimeout(function () { pintarPromo(); }, falta + 1000);
  }
  function cortesiaValida() { return !!(S.cupon && S.cupon.valid === true); }
  // Código de un pedido de Amazon (schema_v12): ya se pagó en Amazon. Es de 1 par, sin 2x1, sin pago y sin WhatsApp.
  function esAmazon() { return cortesiaValida() && S.cupon.amazon === true; }
  // Llegó por la liga de un pedido de Amazon: la página sigue en modo Amazon (sin 2x1, sin pago y sin WhatsApp) aunque
  // el código todavía se esté revisando, no se haya podido revisar, ya no sirva (se usó o se apagó) o se vuelva a abrir
  // la liga ya usada. Solo sale de ahí si la persona toca «Quitar» a propósito. Así, un segundo toque en «Enviar»
  // nunca convierte la compra de Amazon en un pedido de la página con precio normal.
  function modoAmazon() {
    if (esAmazon()) return true;
    if (S.cupon && (S.cupon.amazon === true || S.cupon.liga === true)) return true;
    return !!codigoLiga && !cortesiaValida();
  }
  // La plantilla para la que sirve el código ('' si sirve para cualquiera): el pedido queda fijo en ella.
  function productoDelCodigo() { var p = cortesiaValida() && S.cupon.producto; return p && PRODUCTS[p] ? p : ''; }
  function promoAplica() { return promoVigente() && PROMO.indexOf(S.product) >= 0 && !cortesiaValida() && !modoAmazon(); }
  function par2Marcado() { return checkedVal('par2'); }
  // Un envío anterior quedó en duda (se perdió la respuesta) y llevaba 2.º par: ese par, si el producto no cambió.
  var dudosoVisto = null, dudosoPares = null;
  function par2DelDudoso() {
    if (S.dudoso !== dudosoVisto) {
      dudosoVisto = S.dudoso; dudosoPares = null;
      try {
        var h = JSON.parse(S.dudoso), sp = h[2] && h[2].segundo_par;
        if (sp && PROMO.indexOf(sp.producto) >= 0) dudosoPares = { p1: h[0], p2: sp.producto };
      } catch (e) { /* sin envío en duda */ }
    }
    return dudosoPares && dudosoPares.p1 === S.product ? dudosoPares.p2 : '';
  }
  // El 2.º par que va en el pedido: '' si la promo no aplica o eligió «Solo quiero 1 par». Si el 2x1 terminó después de
  // un envío en duda que lo llevaba, se conserva ese 2.º par: el servidor contesta lo que registró entonces, o
  // PROMO_2X1_TERMINO si aquel envío no llegó (y ahí se quita y se avisa).
  function par2() {
    var v = par2Marcado();
    if (promoAplica() && PROMO.indexOf(v) >= 0) return v;
    return !promoVigente() && !cortesiaValida() && !modoAmazon() ? par2DelDudoso() : '';
  }
  // Con código de cortesía el pedido es de 1 par, pero al enviar va también el 2.º par que tenía elegido: si al registrar
  // el código ya no sirve (se agotó o venció mientras subían los videos), el servidor hace el 2x1 en lugar de cobrar 1 par
  // a precio completo. Si el código sí se usa, el servidor no hace el 2x1 (lo anota en segundo_par_descartado).
  // Con el código de un pedido de Amazon nunca va: si ya no sirviera, el comprador no debe terminar con un 2x1 por pagar.
  function par2ConCortesia() {
    var v = par2Marcado();
    if (!cortesiaValida() || esAmazon() || !promoVigente() || PROMO.indexOf(S.product) < 0 || PROMO.indexOf(v) < 0) return '';
    return v === S.product || !erroresPar2(v).length ? v : ''; // una mezcla sin sus respuestas no se manda
  }
  // 0 con cortesía; con 2.º par, el precio del más caro; si no, el del primero.
  function totalCon(precio1, precio2, gratis) { return gratis ? 0 : Math.max(precio1, precio2 || 0); }
  function totalPedido(p2) {
    if (p2 === undefined) p2 = par2();
    return totalCon(PRODUCTS[S.product].price, p2 ? PRODUCTS[p2].price : 0, cortesiaValida());
  }
  // «2 pares de Plantilla Clásica» o «Plantilla Clásica + Plantilla Deportiva» (el primero es el que eligió primero).
  function nombrePares(p1, p2) { return p2 === p1 ? '2 pares de ' + PRODUCTS[p1].name : PRODUCTS[p1].name + ' + ' + PRODUCTS[p2].name; }
  function pintarPromo() {
    var vig = promoVigente(), enPromo = PROMO.indexOf(S.product) >= 0, gratis = cortesiaValida(), avisoNuevo = false;
    var p1 = PRODUCTS[S.product], fin = fechaFin(promoFin());
    // Al comprador de Amazon no se le ofrece el 2x1 (ya compró en Amazon), tampoco mientras se revisa el código de su liga
    // ni si su código ya no sirve: modoAmazon().
    var amz = esAmazon(), modo = modoAmazon(), verPromo = vig && !modo;
    // Portada, Productos, tarjetas, pregunta frecuente y la nota junto al código
    qsa('[data-promo]').forEach(function (el) {
      var k = el.getAttribute('data-promo-producto');
      el.hidden = !verPromo || (!!k && PROMO.indexOf(k) < 0);
    });
    if (fin) qsa('[data-promo-fin]').forEach(function (el) { el.textContent = fin; });
    qsa('[data-promo-precio]').forEach(function (el) {
      var k = el.getAttribute('data-promo-precio');
      el.textContent = money(k === 'mezcla' ? Math.max(PRODUCTS.clasica.price, PRODUCTS.deportiva.price) : PRODUCTS[k].price);
    });
    // En modo Amazon los accesos a WhatsApp se ocultan (data-amazon="no"): nunca se arma un mensaje sobre un pedido de Amazon.
    if (WA) qsa('[data-wa-link]').forEach(function (a) {
      a.href = waLink('Hola, quiero información de las plantillas personalizadas ORTOSTEP' + (verPromo ? ' y del 2x1 de apertura.' : '.'));
    });

    // Bloque del 2.º par, junto al producto. Con cortesía queda deshabilitado sin borrar la elección; con el código de
    // Amazon no se muestra.
    var box = $('par2Box'), radios = qsa('input[name="par2"]', flow);
    box.hidden = !(verPromo && enPromo);
    box.classList.toggle('is-off', gratis);
    radios.forEach(function (r) {
      if (r.value !== 'no') r.closest('label').hidden = PROMO.indexOf(r.value) < 0;
      r.disabled = gratis;
    });
    var marcado = par2Marcado();
    if (marcado && marcado !== 'no' && PROMO.indexOf(marcado) < 0) radios.forEach(function (r) { r.checked = false; });
    if (vig && enPromo && !gratis && !par2Marcado() && !S.sending) { // de entrada, igual al primero: no sube el precio
      var igual = flow.querySelector('input[name="par2"][value="' + S.product + '"]');
      if (igual) igual.checked = true;
    }
    var p2 = par2(), mix = !!p2 && p2 !== S.product;
    qsa('[data-par2-total]', box).forEach(function (el) {
      var k = el.getAttribute('data-par2-total');
      el.textContent = k === 'no' ? money(p1.price) : PRODUCTS[k] ? '2 pares por ' + money(Math.max(p1.price, PRODUCTS[k].price)) : '';
    });
    $('par2Nota').textContent = gratis ? 'Con código de cortesía es 1 par: el 2x1 no se combina. Si quitas el código, vuelves a elegir tu segundo par.'
      : p2 ? 'Pagas ' + money(totalPedido(p2)) + ' MXN por los 2 pares.' + (fin ? ' Válido en pedidos registrados hasta el ' + fin + '.' : '')
      : 'Pedido de 1 par por ' + money(p1.price) + ' MXN.';

    // Si la persona ya tenía su 2.º par y la promo terminó (en vivo, al volver o lo dijo el servidor), se quita y se le avisa.
    // Solo cuenta lo que vio (flujo abierto) o lo de un pedido empezado: la elección automática de quien solo vio la portada no.
    if (p2) { if (!flow.hidden || (promoLista && hasProgress())) par2Prometido = p2; }
    else if (par2Prometido && !S.sending) {
      if (vig || modo) par2Prometido = ''; // lo quitó ella (1 par, cortesía, código de Amazon u otro producto)
      else if (promoLista) {
        radios.forEach(function (r) { r.checked = false; });
        par2Prometido = ''; avisoFinPromo = true; avisoNuevo = true;
        avisoPendiente = true; // al tocar «Enviar» se le pide revisar una vez, aunque el aviso de arriba ya no se vea
        saveSoon();
      }
    }
    if (vig || modo) avisoFinPromo = avisoPendiente = false;
    var porDudoso = !vig && !!p2; // solo con un envío en duda que llevaba 2.º par (par2DelDudoso)
    if (porDudoso) avisoFinPromo = avisoPendiente = false;
    $('promoFin').hidden = !avisoFinPromo && !porDudoso;
    if (porDudoso) $('promoFin').textContent = 'El 2x1 de apertura ya terminó. Tu envío anterior llevaba tus 2 pares y no supimos si quedó registrado: al enviar otra vez te confirmamos cómo quedó.';
    else if (avisoFinPromo) $('promoFin').textContent = 'El 2x1 de apertura ya terminó: tu pedido queda con 1 par (' + p1.name + ') por ' + money(totalPedido('')) + ' MXN.';

    // Cabecera, vista previa del paso 2 y paso 7
    $('fpName').textContent = p2 ? nombrePares(S.product, p2) : p1.name;
    $('fpPrice').textContent = amz ? 'Pagado en Amazon · 1 par' : modo ? 'Compra de Amazon · 1 par' : p2 ? money(totalPedido(p2)) + ' MXN por los 2 pares · 2x1 de apertura' : priceText(S.product);
    $('spVerbo').textContent = !p2 ? 'se diseña tu' : mix ? 'se diseñan tus 2 pares:' : 'se diseñan tus';
    $('spProduct').textContent = !p2 ? p1.name : mix ? p1.name + ' y ' + PRODUCTS[p2].name : nombrePares(S.product, p2);
    $('h-step7').textContent = mix ? '¿Para qué vas a usar tu ' + p1.name + '?' : p2 ? '¿Para qué las vas a usar?' : '¿Para qué la vas a usar?';
    $('par2Igual').hidden = !p2 || mix;
    $('par2Igual').textContent = p2 && !mix ? 'Tus 2 pares de ' + p1.name + ' se diseñan con estas mismas respuestas.' : '';
    $('par2Actividad').hidden = !mix;
    if (mix) $('par2Nombre').textContent = PRODUCTS[p2].name;
    qsa('[data-para]', $('par2Actividad')).forEach(function (el) { el.hidden = el.getAttribute('data-para') !== p2; });
    syncUso();

    pintarCodigo();
    paintTotals();
    if (S.step === 8) buildSummary();
    pintarPasos();
    return avisoNuevo;
  }
  /* Lo que cambia con el código de un pedido de Amazon o con un código de una sola plantilla. Sin código, o con un código
     de cortesía para cualquier plantilla, la página queda igual que siempre. Lo llama pintarPromo. */
  var ligaEstado = ''; // código de la liga: '' (no hay), 'revisando', 'ok', 'no' (no sirve) o 'error' (no se pudo revisar)
  function pintarCodigo() {
    var amz = esAmazon(), modo = modoAmazon(), fijo = productoDelCodigo();
    // Textos con data-amazon="si" / "no" (portada, preguntas frecuentes, paso 1, entrega, WhatsApp y campo del código):
    // siguen modoAmazon(). Los que dicen «tu compra ya está pagada» (data-amazon-valido) solo salen con el código válido.
    qsa('[data-amazon]').forEach(function (el) {
      el.hidden = el.getAttribute('data-amazon') === 'si' ? !(el.hasAttribute('data-amazon-valido') ? amz : modo) : modo;
    });
    pintarAvisoFlujo();
    // La plantilla del código queda fija: sin los botones para cambiar de producto.
    flow.querySelector('.prod-switch').hidden = !!fijo;
    $('prodFijo').hidden = !fijo;
    // El código de Amazon no se escribe: se quita a propósito con «Quitar» (si no, una tecla lo borraría sin querer).
    // En modo Amazon, aunque el código ya no sirva: borrarlo sacaría a la persona del modo Amazon sin darse cuenta.
    var btn = $('btnCupon'), quitar = modo && !!codigoEscrito();
    $('f-cupon').readOnly = quitar;
    if (!btn.disabled) btn.textContent = quitar ? 'Quitar' : 'Aplicar';
    // Portada: el código de la liga ya no sirve o no se pudo revisar.
    // (También al volver a abrir la página con un código de Amazon que ya no sirve.)
    var malo = cortesiaValida() ? '' : ligaEstado === 'error' ? 'error'
      : ligaEstado === 'no' || (modo && S.cupon && S.cupon.valid === false) ? 'no' : '';
    $('ligaAviso').hidden = !malo;
    if (malo) {
      $('ligaAvisoTitulo').textContent = malo === 'no' ? 'El código de tu liga ya se usó o no está activo.' : 'No pudimos revisar el código de tu liga.';
      $('ligaAvisoTexto').textContent = malo === 'no'
        ? 'Si ya enviaste tu escaneo con ese código, tu pedido quedó registrado y no tienes que hacer nada más. Si compraste en Amazon y todavía no lo haces, escríbenos por los mensajes de tu pedido en Amazon.'
        : 'Revisa tu conexión a internet: lo intentamos otra vez en cuanto vuelva, o al empezar tu escaneo.';
    }
    // La dirección del QR y la de «Abrir en Chrome» llevan el código de Amazon.
    if (!gate.hidden) makeQR();
    if (!$('navAviso').hidden) pintarNavegador();
  }
  // El aviso «Tu compra de Amazon ya está pagada» dentro del pedido: solo en el paso 1 (en el celular ocupaba media pantalla en cada paso).
  function pintarAvisoFlujo() { $('codigoAvisoFlujo').hidden = !(esAmazon() && S.step === 1); }
  var STEP_NAMES = ['Tus datos', 'Tu escaneo', 'Tus fotos', 'Tu marcha en video', 'Zonas de presión', 'Datos para tu comodidad', 'Tu actividad y tu calzado', 'Tu objetivo y envío'];
  /* Zonas de presión o incomodidad (en los datos se llaman «dolor»). zona = nombre general con el que trabaja el programa de extracción (worker/…/ficha.py);
     nombre = la parte exacta, la que ven el cliente y la diseñadora. El dibujo y la forma de cada zona
     están en assets/img/pies y assets/js/zonas-dolor.js. */
  var VISTAS = [
    { id: 'planta', tab: 'Planta', pies: ['der', 'izq'], nota: 'Así se ven tus plantas de frente: tu pie derecho queda a la izquierda.' },
    { id: 'dorso', tab: 'Por arriba', pies: ['izq', 'der'], nota: 'Así ves tus pies cuando miras hacia abajo.' },
    { id: 'atras', tab: 'Por detrás', pies: ['izq', 'der'], nota: 'Así ve tus talones y tobillos alguien que está detrás de ti.' }
  ];
  var ZONES = {
    'p-gordo': { vista: 'planta', zona: 'Dedos (planta)', nombre: 'Dedo gordo (planta)' },
    'p-dedos': { vista: 'planta', zona: 'Dedos (planta)', nombre: 'Los otros dedos (planta)' },
    'p-met1': { vista: 'planta', zona: 'Parte delantera de la planta', nombre: 'Planta, en la base del dedo gordo' },
    'p-metatarso': { vista: 'planta', zona: 'Parte delantera de la planta', nombre: 'Planta, al centro de la parte delantera' },
    'p-met5': { vista: 'planta', zona: 'Parte delantera de la planta', nombre: 'Planta, en la base del dedo chico' },
    'p-arco': { vista: 'planta', zona: 'Arco', nombre: 'Arco' },
    'p-borde': { vista: 'planta', zona: 'Borde externo', nombre: 'Borde de afuera' },
    'p-talon': { vista: 'planta', zona: 'Talón', nombre: 'Talón' },
    'd-dedos': { vista: 'dorso', zona: 'Dedos (dorso)', nombre: 'Dedos, por arriba' },
    'd-juanete': { vista: 'dorso', zona: 'Dedos (dorso)', nombre: 'Juanete (hueso del dedo gordo)' },
    'd-empeine': { vista: 'dorso', zona: 'Empeine', nombre: 'Empeine' },
    'd-tobillo': { vista: 'dorso', zona: 'Tobillo', nombre: 'Tobillo, por delante' },
    'a-aquiles': { vista: 'atras', zona: 'Tobillo', nombre: 'Tendón de Aquiles' },
    'a-interno': { vista: 'atras', zona: 'Tobillo', nombre: 'Tobillo, lado de adentro' },
    'a-externo': { vista: 'atras', zona: 'Tobillo', nombre: 'Tobillo, lado de afuera' },
    'a-talon': { vista: 'atras', zona: 'Tobillo', nombre: 'Talón, por detrás' }
  };
  var PIES = { der: 'derecho', izq: 'izquierdo' };
  var CUANDO = ['Al despertar', 'Al caminar', 'Al correr', 'Al estar de pie mucho tiempo', 'Al final del día'];
  var PHOTOS = [
    { key: 'planta', guia: 'foto-planta', title: '1. La planta de tu pie', label: 'planta', text: 'Siéntate, cruza un pie sobre la rodilla contraria y fotografía su planta completa, del talón a los dedos, llenando la pantalla. Una sola foto: del pie que más te molesta o el que salga más claro.' },
    { key: 'talon-der', guia: 'foto-talon', title: '2. Talón derecho, desde atrás', label: 'talón derecho', text: 'De pie, con el peso repartido en ambos pies, fotografía tu talón derecho desde atrás, con el celular a la altura del piso. Así vemos la alineación de tu tobillo.' },
    { key: 'talon-izq', guia: 'foto-talon', espejo: true, title: '3. Talón izquierdo, desde atrás', label: 'talón izquierdo', text: 'Igual que la anterior, ahora con tu talón izquierdo: de pie, desde atrás y con el celular a la altura del piso.' },
    { key: 'lateral-der', guia: 'foto-lateral', espejo: true, title: '4. Lado interno del pie derecho', label: 'lateral derecho', text: 'De pie, fotografía el lado interno de tu pie derecho (donde está el arco) con el celular a la altura del piso. Así medimos tu arco con tu peso encima.' },
    { key: 'lateral-izq', guia: 'foto-lateral', title: '5. Lado interno del pie izquierdo', label: 'lateral izquierdo', text: 'Igual que la anterior, ahora con el lado interno de tu pie izquierdo.' },
    { key: 'desgaste-der', guia: 'foto-suela', title: '6. Suela de tu zapato derecho', label: 'suela derecha', text: 'Voltea el zapato derecho que más usas y fotografía su suela completa. El desgaste nos dice cómo cargas tu peso al caminar.' },
    { key: 'desgaste-izq', guia: 'foto-suela', espejo: true, title: '7. Suela de tu zapato izquierdo', label: 'suela izquierda', text: 'Igual que la anterior, con el zapato izquierdo del mismo par.' }
  ];
  var RULES = {
    'scan-derecho':   { type: 'video', min: 10, max: 90,  label: 'Escaneo del pie derecho' },
    'scan-izquierdo': { type: 'video', min: 10, max: 90,  label: 'Escaneo del pie izquierdo' },
    'medida-der':     { type: 'measure', side: 'derecho',   label: 'Foto de medida del pie derecho' },
    'medida-izq':     { type: 'measure', side: 'izquierdo', label: 'Foto de medida del pie izquierdo' },
    marcha:           { type: 'video', min: 6,  max: 90,  label: 'Video caminando de frente', pose: 'frente' },
    'marcha-lateral': { type: 'video', min: 6,  max: 90,  label: 'Video caminando de lado', pose: 'lado' },
    sentadilla:       { type: 'video', min: 6,  max: 120, label: 'Prueba de movimiento, versión fácil', pose: 'sentadilla' },
    'sentadilla-der': { type: 'video', min: 5,  max: 90,  label: 'Prueba de movimiento, pierna derecha', pose: 'sentadilla', pierna: 'derecha' },
    'sentadilla-izq': { type: 'video', min: 5,  max: 90,  label: 'Prueba de movimiento, pierna izquierda', pose: 'sentadilla', pierna: 'izquierda' }
  };
  PHOTOS.forEach(function (p) { RULES[p.key] = { type: 'image', label: 'Foto: ' + p.label }; });
  var FILE_ORDER = ['scan-derecho', 'scan-izquierdo', 'medida-der', 'medida-izq'].concat(PHOTOS.map(function (p) { return p.key; }), ['marcha', 'marcha-lateral', 'sentadilla', 'sentadilla-der', 'sentadilla-izq']);
  var MEDIDAS = { derecho: 'medida-der', izquierdo: 'medida-izq' };

  var S = {
    product: 'clasica', step: 1, maxStep: 1, files: {}, pain: {}, dolor: '', prueba: '',
    cupon: null, orderId: null, uploaded: {}, dudoso: '', sending: false, restored: false
  };
  // S.dolor = 'si' (marca zonas), 'no' (no siente ninguna) o '' (sin contestar).
  // S.maxStep = la sección más lejana a la que ha llegado: a todas esas puede regresar.
  var FILES = {};      // key -> File/Blob aceptado
  var PREVIO = {};     // key -> captura anterior, mientras se revisa la nueva
  var AVISOS = {};     // key -> por qué no sirvió la captura nueva (se conserva la anterior)
  var SIN_LEER = {};   // key -> datos de una captura guardada que todavía no se ha podido leer del celular
  var DANADOS = {};    // key -> veces seguidas que el video grabado no se pudo abrir
  var TURNO = {};      // key -> número de revisión: si se repite una captura, solo cuenta la última
  var urls = {};       // key -> objectURL de la vista previa
  var pendingProduct = 'clasica';

  var flowMain = $('flowMain'), alertBox = $('flowAlert');
  var steps = qsa('.fstep', flow);

  function val(id) { var el = $(id); return el ? String(el.value || '').trim() : ''; }
  function checkedVal(name) { var el = flow.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : ''; }
  // Mientras se revisa una captura nueva ('busy') no cuenta como lista, aunque exista la anterior: si no, se enviaría la vieja.
  function accepted(key) { var m = S.files[key]; return !!(m && m.level !== 'err' && m.level !== 'busy' && FILES[key]); }
  // Prueba de movimiento (opcional): S.prueba = 'facil' (1 video con los dos pies en el piso),
  // 'completa' (1 video por pierna) o 'no' (no la puede hacer). Solo se envían los videos de la
  // versión elegida, aunque el celular guarde los de la otra.
  var PRUEBA_KEYS = { facil: ['sentadilla'], completa: ['sentadilla-der', 'sentadilla-izq'], no: [] };
  function esDePrueba(k) { return k === 'sentadilla' || k === 'sentadilla-der' || k === 'sentadilla-izq'; }
  function seUsa(k) { return !esDePrueba(k) || (PRUEBA_KEYS[S.prueba] || []).indexOf(k) >= 0; }
  function enviables() { return FILE_ORDER.filter(function (k) { return accepted(k) && seUsa(k); }); }
  function mismoArchivo(a, b) { var x = FILES[a], y = FILES[b]; return !!(x && y && x.size === y.size && S.files[a].name === S.files[b].name); }

  /* Tarjetas de fotos */
  $('photoGrid').innerHTML = PHOTOS.map(function (p) {
    return '<div class="upload-card" data-key="' + p.key + '">' +
      '<h3>' + p.title + ' <span class="ucheck" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg></span></h3>' +
      '<img class="guia-img' + (p.espejo ? ' espejo' : '') + '" src="assets/img/guias/' + p.guia + '.svg?v=20261220" width="240" height="150" loading="lazy" alt="" aria-hidden="true" />' +
      '<p>' + p.text + '</p>' +
      '<img class="uprev" alt="Vista previa: ' + p.label + '" />' +
      '<div class="foto-botones" data-foto="' + p.key + '"></div>' +
      '<span class="fname"></span><p class="qstatus" aria-live="polite"></p></div>';
  }).join('');
  /* Botones de cada foto. «capture» abre directo la cámara del celular. Sin él, los Android recientes solo
     muestran la galería, sin opción de cámara; por eso elegir una foto que ya se tiene va en su propio botón. */
  qsa('.foto-botones', flow).forEach(function (caja) {
    var k = caja.getAttribute('data-foto');
    caja.innerHTML = '<label class="upload-btn"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg> <span class="solo-cel foto-txt">Tomar foto</span><span class="solo-pc">Elegir foto</span><input type="file" accept="image/*" capture="environment" data-file="' + k + '" /></label>' +
      '<label class="foto-galeria solo-cel">o elegir una que ya tengo<input type="file" accept="image/*" data-file="' + k + '" /></label>';
  });

  function cardFor(key) {
    if (key.indexOf('scan-') === 0) return $('scanCard-' + key.slice(5));
    return flow.querySelector('.upload-card[data-key="' + key + '"]');
  }

  /* ---------- Guardado del avance ---------- */
  var LS_KEY = 'ortostep-expediente-v1';
  // Respuestas del paso 6 hasta el 17 de diciembre de 2026 → las de ahora, para quien dejó un pedido a medias.
  var SALUD_ANTES = { 'Fascitis plantar': ['Molestia en la planta del pie', 'Molestia en el talón'], 'Espolón calcáneo': 'Molestia en el talón', 'Tendinitis': 'Molestia en el tobillo o en la pierna',
    'Pie plano': 'Arco muy bajo', 'Pie cavo': 'Arco muy alto', 'Dolor en la parte delantera del pie': 'Incomodidad en la parte delantera del pie' };
  function saludDeAhora(lista) {
    var v = [].concat.apply([], lista.map(function (x) { return SALUD_ANTES[x] || x; }));
    return qsa('input[name="salud"]', flow).map(function (el) { return el.value; }).filter(function (x) { return v.indexOf(x) > -1; });
  }
  var idb = (function () {
    var dbp = null;
    function open() {
      if (!dbp) dbp = new Promise(function (res, rej) {
        if (!('indexedDB' in window)) return rej(new Error('sin IndexedDB'));
        var r = indexedDB.open('ortostep', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('files'); };
        r.onsuccess = function () { r.result.onclose = function () { dbp = null; }; res(r.result); };
        r.onerror = function () { rej(r.error); };
      });
      return dbp;
    }
    // Si el celular cerró la conexión mientras la página estaba en segundo plano, se abre otra vez.
    function tx(mode, fn) {
      return unaVez(mode, fn).catch(function () { dbp = null; return unaVez(mode, fn); });
    }
    function unaVez(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (res, rej) {
          var t = db.transaction('files', mode), req = fn(t.objectStore('files'));
          t.oncomplete = function () { res(req && req.result); };
          t.onerror = function () { rej(t.error); };
          t.onabort = function () { rej(t.error); };
        });
      });
    }
    return {
      put: function (k, v) { return tx('readwrite', function (s) { return s.put(v, k); }); },
      get: function (k) { return tx('readonly', function (s) { return s.get(k); }); },
      del: function (k) { return tx('readwrite', function (s) { return s.delete(k); }); },
      clear: function () { return tx('readwrite', function (s) { return s.clear(); }); }
    };
  })();

  function collectForm() {
    var fields = {}, radios = {};
    qsa('input[id], select[id], textarea[id]', flow).forEach(function (el) {
      if (el.type === 'file' || el.type === 'checkbox' || el.type === 'radio') return;
      fields[el.id] = el.value;
    });
    qsa('input[type=radio]:checked', flow).forEach(function (el) { radios[el.name] = el.value; });
    var salud = qsa('input[name="salud"]:checked', flow).map(function (el) { return el.value; });
    return { fields: fields, radios: radios, salud: salud, consent: $('f-consent').checked };
  }
  // Una captura a medio revisar no se guarda: si la página se recarga, sigue la anterior.
  function filesParaGuardar() {
    var o = {};
    Object.keys(SIN_LEER).forEach(function (k) { o[k] = SIN_LEER[k]; });
    Object.keys(S.files).forEach(function (k) {
      var m = S.files[k].level === 'busy' ? (PREVIO[k] && PREVIO[k].meta) : S.files[k];
      if (m) o[k] = m;
    });
    return o;
  }
  var guardando = 0; // capturas que se están escribiendo en el celular
  var miGuardado = 0; // fecha del último avance que guardó o leyó esta pestaña
  function save() {
    if (S.done) return; // pedido ya enviado: guardar otra vez haría que el siguiente pedido usara el mismo número
    pintarPasos();
    try {
      var f = collectForm();
      localStorage.setItem(LS_KEY, JSON.stringify({
        v: 1, updated: (miGuardado = Date.now()), product: S.product, step: S.step, maxStep: S.maxStep,
        fields: f.fields, radios: f.radios, salud: f.salud, consent: f.consent,
        pain: S.pain, dolor: S.dolor, prueba: S.prueba, files: filesParaGuardar(), cupon: S.cupon,
        orderId: S.orderId, uploaded: S.uploaded, dudoso: S.dudoso,
        par2: par2(), // el 2.º par que ve en su pedido (el radio va en radios); si la promo termina antes de volver, se le avisa
        auto: { largo: $('f-largo').dataset.auto || '', talla: $('f-talla').dataset.auto || '' }
      }));
    } catch (e) { /* almacenamiento no disponible */ }
  }
  var saveSoon = debounce(save, 400);
  flow.addEventListener('input', saveSoon);
  flow.addEventListener('change', saveSoon);

  function clearSaved() {
    try { localStorage.removeItem(LS_KEY); } catch (e) {}
    return idb.clear().catch(function () {});
  }

  function restore() {
    var saved = null;
    // Los avisos de cada captura se guardan ya escritos; los de antes decían «el ortesista».
    try { saved = JSON.parse((localStorage.getItem(LS_KEY) || 'null').replace(/el ortesista l([ao]) revisará/g, 'nuestro equipo l$1 revisará')); } catch (e) {}
    if (!saved || saved.v !== 1) return Promise.resolve(false);
    miGuardado = saved.updated || 0;
    Object.keys(saved.fields || {}).forEach(function (id) { var el = $(id); if (el) el.value = saved.fields[id]; });
    // 2x1: el 2.º par que tenía. Los avances de antes no lo traen: se quita el que se marcó al cargar y,
    // al terminar, setProduct lo marca igual al primero (sin cambiar el precio ni pedir nada nuevo en el paso 7).
    qsa('input[name="par2"]', flow).forEach(function (r) { r.checked = false; });
    // Solo de un pedido empezado: al cargar la página se guarda también el de quien solo vio la portada.
    var empezado = (saved.step || 1) > 1 || !!(saved.fields && saved.fields['f-nombre']) || Object.keys(saved.files || {}).length > 0;
    par2Prometido = empezado && typeof saved.par2 === 'string' ? saved.par2 : '';
    Object.keys(saved.radios || {}).forEach(function (name) {
      var el = flow.querySelector('input[name="' + name + '"][value="' + String(saved.radios[name]).replace(/"/g, '\\"') + '"]');
      if (el) el.checked = true;
    });
    var salud = saludDeAhora(saved.salud || []);
    qsa('input[name="salud"]', flow).forEach(function (el) { if (salud.indexOf(el.value) > -1) el.checked = true; });
    $('f-consent').checked = !!saved.consent;
    S.pain = {};
    Object.keys(saved.pain || {}).forEach(function (k) {
      if (!ZONES[k]) return;
      var z = S.pain[k] = saved.pain[k];
      // De la versión anterior: no dice el pie (se pregunta) y estas zonas abarcaban más; conservan su nombre general hasta tocar el dibujo.
      if (!z.pies && /^(p-dedos|p-metatarso|d-dedos|d-tobillo)$/.test(k)) z.nombre = ZONES[k].zona;
    });
    S.dolor = saved.dolor || (saved.sinDolor ? 'no' : Object.keys(S.pain).length ? 'si' : '');
    S.prueba = PRUEBA_KEYS[saved.prueba] ? saved.prueba : saved.sinSentadilla ? 'no' : (saved.files && saved.files.sentadilla ? 'facil' : '');
    S.cupon = saved.cupon || null; S.orderId = saved.orderId || null; S.uploaded = saved.uploaded || {}; S.dudoso = saved.dudoso || '';
    // Si no, el cambio de nombres parecería un cambio que hizo la persona.
    if (S.dudoso) try { var h = JSON.parse(S.dudoso); h[2].salud = saludDeAhora(h[2].salud); S.dudoso = JSON.stringify(h); } catch (e) {}
    S.step = Math.min(8, Math.max(1, saved.step || 1));
    S.maxStep = Math.min(8, Math.max(S.step, saved.maxStep || 1));
    if (PRODUCTS[saved.product]) S.product = saved.product;
    Object.keys(ZONES).forEach(syncZoneUI);
    pintarDolor();
    pintarPrueba();
    renderPainDetails(); syncUso(); suggestTalla();
    if (S.cupon) { $('f-cupon').value = S.cupon.code; paintCupon(); }
    var meta = saved.files || {};
    // Avances de la versión anterior: sin «rev», una captura repetida llevaría el mismo nombre que la ya subida.
    if (S.orderId) Object.keys(meta).forEach(function (k) { if (!meta[k].rev && !S.uploaded[k]) meta[k].rev = Date.now().toString(36); });
    var jobs = Object.keys(meta).map(function (key) {
      if (!RULES[key] || meta[key].level === 'err' || meta[key].level === 'busy') return null;
      SIN_LEER[key] = meta[key];
      return idb.get(key).then(function (blob) {
        delete SIN_LEER[key];
        if (S.files[key]) return; // mientras se leía, la persona hizo otra
        // Si el tamaño no coincide, lo guardado es una toma anterior: mejor pedirla otra vez que enviar la equivocada.
        if (blob && blob.size === meta[key].size) { FILES[key] = blob; S.files[key] = meta[key]; }
        paintCard(key);
      }).catch(function () { paintCard(key); });
    });
    S.restored = true;
    // Recuerda si el largo y la talla los puso la página, para corregirlos si se repite la foto.
    if (saved.auto) { $('f-largo').dataset.auto = saved.auto.largo; $('f-talla').dataset.auto = saved.auto.talla; }
    return Promise.all(jobs).then(function () {
      if (saved.auto) return true;
      var mx = largoMedido(); // avances de la versión anterior, que no traen la marca
      if (mx && val('f-largo') === mx) {
        $('f-largo').dataset.auto = '1';
        if (val('f-talla') && val('f-talla') === $('tallaSuggest').dataset.talla) $('f-talla').dataset.auto = '1';
      }
      return true;
    });
  }

  /* ---------- Abrir / cerrar ---------- */
  function setProduct(p) {
    var fijo = productoDelCodigo();
    if (fijo) p = fijo; // el código es de una sola plantilla (la que se compró en Amazon): cualquier botón abre esa
    else if (!sePuedePedir(p)) p = primeroQueSePuede(); // un avance guardado o un botón viejo no abren uno que no se vende
    var antes = S.product, m2 = par2Marcado();
    S.product = p;
    // 2x1: si tenía dos pares iguales, siguen iguales con el producto nuevo.
    if (antes !== p && m2 === antes && PROMO.indexOf(p) >= 0) {
      var igual = flow.querySelector('input[name="par2"][value="' + p + '"]');
      if (igual) igual.checked = true;
    } else if (antes !== p && m2 === p && PROMO.indexOf(antes) >= 0 && PROMO.indexOf(p) >= 0 && promoVigente()) {
      // Tenía 1 de cada uno y el 1.er par pasa a ser el del 2.º: se intercambian (sigue la mezcla), con sus respuestas.
      // (También con cortesía: la elección se conserva para cuando quite el código.)
      intercambiarPares(antes, p);
    }
    $('spImg').src = PRODUCTS[p].img;
    $('colorPicker').hidden = !esCalzado(p);
    $('calzadoField').hidden = esCalzado(p);
    qsa('.prod-switch button', flow).forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-prod') === p ? 'true' : 'false');
    });
    pintarPromo(); // nombre y precio de la cabecera, 2.º par, vista previa, paso 7, totales y resumen
    saveSoon();
  }
  // 2x1 de 1 Clásica y 1 Deportiva: el 1.er par (viejo1) pasa a ser el 2.º y el 2.º (viejo2) el 1.º. Las respuestas del
  // paso 7 se mueven con su par, para que cada uno se diseñe con lo que se contestó para él. La Clásica como 2.º par
  // es de trabajo o de diario, y la Deportiva de deporte: lo que no cabe ahí se vuelve a preguntar.
  function intercambiarPares(viejo1, viejo2) {
    function fijar(id, v) { var el = $(id); if (el) el.value = v || ''; }
    function marcar(name, v) { qsa('input[name="' + name + '"]', flow).forEach(function (r) { r.checked = !!v && r.value === v; }); }
    var uno = { uso: checkedVal('uso'), deporte: val('f-deporte'), frec: val('f-deporte-frec'), horas: val('f-horas-pie'),
      calzado: val('f-calzado-tipo'), marca: val('f-marca-modelo') };
    var dos = viejo2 === 'deportiva'
      ? { uso: 'Deporte', deporte: val('f-deporte-2'), frec: val('f-deporte-frec-2'), horas: '' }
      : { uso: checkedVal('uso2'), deporte: '', frec: '', horas: val('f-horas-pie-2') };
    dos.calzado = val('f-calzado-tipo-2'); dos.marca = val('f-marca-modelo-2');
    marcar('uso', dos.uso); fijar('f-deporte', dos.deporte); fijar('f-deporte-frec', dos.frec); fijar('f-horas-pie', dos.horas);
    fijar('f-calzado-tipo', dos.calzado); fijar('f-marca-modelo', dos.marca);
    if (viejo1 === 'deportiva') {
      fijar('f-deporte-2', uno.uso === 'Deporte' ? uno.deporte : ''); fijar('f-deporte-frec-2', uno.uso === 'Deporte' ? uno.frec : '');
    } else {
      marcar('uso2', uno.uso === 'Trabajo' || uno.uso === 'Día a día' ? uno.uso : ''); fijar('f-horas-pie-2', uno.uso === 'Trabajo' ? uno.horas : '');
    }
    fijar('f-calzado-tipo-2', uno.calzado); fijar('f-marca-modelo-2', uno.marca);
    marcar('par2', viejo1);
  }
  function hasProgress() {
    return S.step > 1 || !!val('f-nombre') || Object.keys(FILES).length > 0;
  }
  function openFlow(product, force) {
    pendingProduct = product || pendingProduct;
    reintentarLiga();
    if (!force && isDesktop() && !flow.classList.contains('is-desktop')) {
      makeQR();
      openDialog(gate, $('gateTitle'));
      return;
    }
    precargarEjemplos();
    if (product && PRODUCTS[product]) setProduct(product);
    if (S.restored && hasProgress()) {
      $('resumeText').textContent = 'Retomamos tu pedido donde lo dejaste (paso ' + S.step + ' de 8).';
      $('resumeBanner').hidden = false;
    }
    if (S.sending) { openDialog(flow, $('sendTitle')); return; }
    ['flowSend', 'flowDone', 'flowManual'].forEach(function (p) { $(p).classList.remove('show'); });
    flowMain.style.display = '';
    openDialog(flow, flow.querySelector('.fstep[data-step="' + S.step + '"] h2'));
    pintarNavegador();
    goTo(S.step, 'inicio');
    medirBarras();
    histAbrir();
    flow.scrollTop = 0;
  }
  // Lo que tapan las barras fijas de arriba, para que nada a lo que se desplace la página quede debajo.
  function altoBarras() { return flow.querySelector('.flow-top').offsetHeight + $('pasos').offsetHeight; }
  function medirBarras() {
    flow.style.setProperty('--alto-top', flow.querySelector('.flow-top').offsetHeight + 'px');
    flow.style.scrollPaddingTop = (altoBarras() + 8) + 'px';
  }
  window.addEventListener('resize', function () { if (!flow.hidden) medirBarras(); });
  function closeFlow(despues) {
    if (S.sending) return; // a medio envío no se cierra: la persona no se enteraría de si llegó
    if (S.done && !despues) { terminarPedido(); return; }
    histSalir(despues);
    if (window.OrtostepGrabadora) window.OrtostepGrabadora.cerrar(true);
    save();
    closeDialog(flow);
  }
  qsa('[data-flow-open]').forEach(function (b) {
    b.addEventListener('click', function () { openFlow(b.getAttribute('data-product')); });
  });
  $('flowClose').addEventListener('click', function () { closeFlow(); });
  qsa('.prod-switch button', flow).forEach(function (b) {
    b.addEventListener('click', function () { setProduct(b.getAttribute('data-prod')); });
  });
  qsa('input[name="par2"]', flow).forEach(function (r) {
    r.addEventListener('change', function () { pintarPromo(); }); // el guardado lo hace el «change» del flujo
  });
  $('resetFlow').addEventListener('click', function () {
    if (!window.confirm('¿Borrar todo tu avance y empezar de nuevo? Se eliminarán tus respuestas, videos y fotos guardados en este celular.')) return;
    // El código de un pedido de Amazon se conserva: el comprador no tiene por qué volver a abrir su liga.
    if (esAmazon()) try { sessionStorage.setItem(LIGA_KEY, S.cupon.code); } catch (e) { /* nada */ }
    S.done = true; // que un guardado pendiente no reviva el avance borrado
    clearSaved().then(function () {
      histSalir(function () { sinAncla(); S.step = 1; histPoner(true); location.reload(); });
    });
  });

  /* ---------- Ejemplos animados, paso a paso ----------
     Cada ejemplo es una serie de escenas (animaciones SVG) con su texto, que avanzan solas como un
     video corto. El dibujo, el texto y la barra usan el mismo reloj (e.t): una escena empieza hasta
     que su dibujo ya está listo y se queda en su último cuadro hasta que entra la siguiente. */
  var EJEMPLOS = {
    escaneo: [
      { img: 'ej-hoja', ms: 5000, texto: 'Pon una hoja blanca en el piso, lejos de la pared.' },
      { img: 'ej-pisar', ms: 5000, texto: 'Párate descalzo con un pie sobre la hoja, con tu peso normal.' },
      { img: 'escaneo', ms: 7000, texto: 'Quien te ayuda le da una vuelta completa a tu pie con el celular, despacio y a la altura de tu rodilla. Tu pie no se mueve.' },
      { img: 'ej-pisar', espejo: true, ms: 5000, texto: 'Repite con el otro pie, en otro video.' }
    ],
    fotos: [
      { img: 'ej-foto-planta', ms: 5000, texto: 'Foto 1: siéntate, cruza un pie sobre la otra rodilla y fotografía su planta completa.' },
      { img: 'ej-foto-talon', ms: 5000, texto: 'Fotos 2 y 3: de pie, quien te ayuda fotografía cada talón desde atrás, con el celular a la altura del piso.' },
      { img: 'foto-lateral', ms: 4800, texto: 'Fotos 4 y 5: de pie, el lado interno de cada pie (donde está el arco), con el celular a la altura del piso.' },
      { img: 'ej-foto-suela', ms: 5000, texto: 'Fotos 6 y 7: voltea los zapatos que más usas y fotografía cada suela completa, desde arriba.' }
    ],
    marcha: [
      { img: 'camara-lejos', ms: 4800, texto: 'Pon el celular fijo en un mueble, a la altura de tu cadera, y aléjate unos 6 metros.' },
      { img: 'marcha-frente', ms: 9000, texto: 'Camina hacia el celular a tu paso normal, da la vuelta y regresa dándole la espalda.' },
      { img: 'ej-marcha-vista', ms: 9000, texto: 'Así te ve la cámara: todo tu cuerpo, de la cabeza a los pies, todo el tiempo.' }
    ],
    sentadilla: [
      { img: 'ej-silla', ms: 5000, texto: 'Descalzo y de frente al celular, agárrate del respaldo de una silla firme puesta a tu lado.' },
      { img: 'sentadilla-facil', ms: 6000, texto: 'Versión fácil: con los dos pies en el piso, baja despacio como para sentarte y sube. 3 veces.' },
      { img: 'sentadilla-pierna', ms: 6000, texto: 'Versión completa: levanta un pie, baja despacio sobre la otra pierna y sube. 3 veces.' },
      { img: 'sentadilla-pierna', espejo: true, ms: 6000, texto: 'Luego, en otro video, haz lo mismo sobre la otra pierna.' }
    ]
  };
  var ICO_PAUSA = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 4h4v16H6zM14 4h4v16h-4z" fill="currentColor"/></svg>';
  var ICO_SEGUIR = '<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg>';
  var svgGuias = {};
  function guiaUrl(n) { return 'assets/img/guias/' + n + '.svg?v=20261220'; }
  // Da el dibujo ya leído, o null si no se pudo bajar (y lo vuelve a intentar la próxima vez).
  function svgGuia(n) {
    if (!svgGuias[n]) {
      svgGuias[n] = fetch(guiaUrl(n)).then(function (r) { return r.ok ? r.text() : ''; }).then(function (t) {
        var s = t ? new DOMParser().parseFromString(t, 'image/svg+xml').documentElement : null;
        return s && s.nodeName === 'svg' && s.setCurrentTime ? s : null;
      }).catch(function () { return null; }).then(function (s) {
        if (!s) delete svgGuias[n];
        return s;
      });
    }
    return svgGuias[n];
  }
  function precargarEjemplos() {
    Object.keys(EJEMPLOS).forEach(function (k) { EJEMPLOS[k].forEach(function (p) { svgGuia(p.img); }); });
  }
  function ejTexto(e, k) {
    e.texto.innerHTML = '<b>Paso ' + (k + 1) + ' de ' + e.pasos.length + '.</b> ' + e.pasos[k].texto;
    e.botones.forEach(function (b, j) { if (j === k) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
  }
  // El dibujo va en un shadow root para que sus estilos e ids no se mezclen con los de la página.
  function ejMontar(e, svg) {
    var p = e.pasos[e.i], raiz = e.raiz || e.lienzo;
    e.svg = null;
    e.lienzo.classList.toggle('espejo', !!p.espejo);
    raiz.innerHTML = '';
    var pieza = svg && e.raiz ? document.importNode(svg, true) : document.createElement('img');
    pieza.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain';
    if (svg && e.raiz) e.svg = pieza;
    else { pieza.alt = ''; pieza.src = guiaUrl(p.img); }
    raiz.appendChild(pieza);
    if (e.svg) e.svg.pauseAnimations();
  }
  function ejPintar(e, ms) {
    // Nunca llega a la duración exacta: ahí la animación del SVG volvería a empezar.
    if (e.svg) e.svg.setCurrentTime(Math.min(ms, e.pasos[e.i].ms - 30) / 1000);
    e.barra.style.transform = 'scaleX(' + Math.min(1, e.t / e.pasos[e.i].ms) + ')';
  }
  function ejCorrer(e) {
    cancelAnimationFrame(e.raf);
    if (e.pausado || !e.visible || !e.listo) return;
    var antes = 0;
    e.raf = requestAnimationFrame(function cuadro(ahora) {
      if (antes) e.t += Math.min(100, ahora - antes);
      antes = ahora;
      ejPintar(e, e.t);
      if (e.t >= e.pasos[e.i].ms) { ejPaso(e, (e.i + 1) % e.pasos.length); return; }
      e.raf = requestAnimationFrame(cuadro);
    });
  }
  function ejPaso(e, k) {
    var turno = ++e.turno;
    cancelAnimationFrame(e.raf);
    e.listo = false;
    var limite = new Promise(function (r) { setTimeout(function () { r(null); }, 8000); });
    Promise.race([svgGuia(e.pasos[k].img), limite]).then(function (svg) {
      if (turno !== e.turno) return;
      e.i = k; e.t = 0; e.listo = true;
      ejTexto(e, k);
      ejMontar(e, svg);
      // En pausa se muestra un cuadro representativo de la escena, no el primero.
      ejPintar(e, e.pausado ? e.pasos[k].ms * 0.6 : 0);
      ejCorrer(e);
    });
  }
  function ejPintarPausa(e) {
    e.pausa.innerHTML = e.pausado ? ICO_SEGUIR + ' Seguir' : ICO_PAUSA + ' Pausa';
    e.pausa.setAttribute('aria-label', e.pausado ? 'Seguir con el ejemplo' : 'Pausar el ejemplo en este paso');
  }
  function crearEjemplo(fig) {
    var pasos = EJEMPLOS[fig.getAttribute('data-ejemplo')];
    if (!pasos) { fig.hidden = true; return; }
    fig.setAttribute('aria-label', 'Ejemplo animado, paso a paso');
    fig.innerHTML = '<p class="ej-tit">Así se hace, paso a paso</p>' +
      '<div class="ej-cuadro"><div class="ej-lienzo" aria-hidden="true"></div><span class="ej-barra" aria-hidden="true"><i></i></span></div>' +
      '<figcaption class="ej-texto"></figcaption>' +
      '<div class="ej-ctrl"><div class="ej-pasos" role="group" aria-label="Pasos del ejemplo">' +
      pasos.map(function (p, k) { return '<button type="button" aria-label="Ver el paso ' + (k + 1) + '">' + (k + 1) + '</button>'; }).join('') +
      '</div><button type="button" class="ej-pausa"></button></div>';
    var e = {
      pasos: pasos, i: 0, t: 0, turno: 0, raf: 0, svg: null, listo: false, visible: false, pausado: reduceMotion,
      lienzo: fig.querySelector('.ej-lienzo'), barra: fig.querySelector('.ej-barra i'), texto: fig.querySelector('.ej-texto'),
      botones: qsa('.ej-pasos button', fig), pausa: fig.querySelector('.ej-pausa')
    };
    e.raiz = e.lienzo.attachShadow ? e.lienzo.attachShadow({ mode: 'open' }) : null;
    e.botones.forEach(function (b, k) { b.addEventListener('click', function () { ejPaso(e, k); }); });
    e.pausa.addEventListener('click', function () {
      e.pausado = !e.pausado;
      ejCorrer(e);
      ejPintarPausa(e);
    });
    ejPintarPausa(e);
    ejTexto(e, 0);
    if (!('IntersectionObserver' in window)) { e.visible = true; ejPaso(e, 0); return; }
    // Solo corre mientras se ve en pantalla; al volver a verse, la escena empieza de nuevo.
    new IntersectionObserver(function (ents) {
      var v = ents[ents.length - 1].isIntersecting;
      if (v === e.visible) return;
      e.visible = v;
      if (v && (!e.pausado || !e.listo)) ejPaso(e, e.i); else ejCorrer(e);
    }, { threshold: 0.35 }).observe(fig);
  }
  qsa('[data-ejemplo]', flow).forEach(crearEjemplo);

  /* ---------- Botón «atrás» del celular ----------
     Cada sección es una entrada del historial del navegador: el botón o gesto de regresar lleva a la
     sección anterior en vez de sacar a la persona de la página. Cada entrada guarda cuántas lleva el
     flujo (i), para quitarlas todas al salir. */
  var saliendo = false;
  function histEstado() { var s = window.history.state; return s && s.ortostep ? s : null; }
  function histPoner(nuevo, datos) {
    try {
      var s = histEstado();
      if (s && s.i >= 40 && !(datos && datos.camara)) nuevo = false; // el navegador guarda unas 50: con más, «Salir» no podría quitarlas
      var o = { ortostep: 1, i: s ? s.i + (nuevo ? 1 : 0) : 1, paso: S.step };
      Object.keys(datos || {}).forEach(function (k) { o[k] = datos[k]; });
      if (!nuevo) delete o.antes;
      window.history[nuevo || !s ? 'pushState' : 'replaceState'](o, '');
    } catch (e) { /* sin historial (vista previa, archivo local): los botones de la página siguen sirviendo */ }
  }
  function histAbrir() {
    var s = histEstado();
    if (s && s.camara) window.history.back(); // recargó con la grabadora abierta: la entrada de abajo ya es esta sección
    else if (!s || s.paso !== S.step) histPoner(false); // si ya es de esta sección, conserva «antes»
  }
  function sinAncla() { try { window.history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* nada */ } }
  function histSalir(despues) {
    var s = histEstado(), listo = false;
    function fin() {
      if (listo) return; listo = true; saliendo = false;
      window.removeEventListener('popstate', fin);
      if (despues) despues();
    }
    if (!s) { fin(); return; }
    saliendo = true;
    window.addEventListener('popstate', fin);
    setTimeout(fin, 700);
    window.history.go(-s.i);
  }
  var regresando = 0; // dos toques seguidos en «Regresar» no deben retroceder dos veces
  window.addEventListener('popstate', function () {
    regresando = 0;
    if (saliendo) return;
    var s = histEstado(), G = window.OrtostepGrabadora;
    if (G && G.abierta()) { G.cerrar(); return; }
    if (flow.hidden) {
      if (s && !s.fin) { S.step = Math.min(s.paso, S.maxStep); openFlow(S.product, true); }
      return;
    }
    if (S.sending) { histPoner(true); return; } // a media subida no se cambia de pantalla
    if (S.done) { terminarPedido(); return; }
    if (!s) { closeFlow(); return; }
    if ($('flowManual').classList.contains('show') || $('flowSend').classList.contains('show')) showPanel(null);
    if (s.paso !== S.step) goTo(Math.min(s.paso, S.maxStep), 'historial');
  });

  /* ---------- Navegación ---------- */
  var CORTOS = ['Datos', 'Escaneo', 'Fotos', 'Marcha', 'Presión', 'Comodidad', 'Actividad', 'Envío'];
  $('pasosLista').innerHTML = STEP_NAMES.map(function (_, i) {
    return '<li><button type="button" data-paso="' + (i + 1) + '"><span>' + (i + 1) + '</span><small aria-hidden="true">' + CORTOS[i] + '</small></button></li>';
  }).join('');
  var pasos = qsa('#pasosLista button');
  function pintarPasos() {
    pasos.forEach(function (b, i) {
      var n = i + 1, actual = n === S.step, abierto = n <= S.maxStep;
      var listo = abierto && n < 8 && !validate(n).length;
      b.disabled = !abierto;
      b.className = (listo ? 'listo' : abierto && !actual && n < 8 ? 'falta' : '') + (actual ? ' actual' : '');
      if (actual) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
      b.setAttribute('aria-label', 'Sección ' + n + ': ' + STEP_NAMES[i] +
        (actual ? ' (estás aquí)' : listo ? ', completa' : abierto ? (n < 8 ? ', falta algo' : '') : ', todavía no llegas'));
    });
  }
  // modo: 'inicio' al abrir el flujo, 'historial' si llegó con el botón «atrás» del celular.
  // 'atras' con el botón «Regresar»: cambia la entrada en lugar de agregar otra, para que «atrás» no dé vueltas.
  function goTo(n, modo) {
    var antes = S.step;
    S.step = n;
    S.maxStep = Math.max(S.maxStep, n);
    steps.forEach(function (s) { s.classList.toggle('active', +s.getAttribute('data-step') === n); });
    $('progStepName').textContent = STEP_NAMES[n - 1];
    $('progStepCount').textContent = 'Paso ' + n + ' de 8';
    $('btnBack').style.visibility = n === 1 ? 'hidden' : 'visible';
    $('btnAtras').hidden = n === 1;
    $('btnNext').style.display = n === 8 ? 'none' : '';
    $('btnResumen').hidden = !(S.maxStep === 8 && n < 7);
    $('pasosAyuda').hidden = S.maxStep < 2;
    pintarAvisoFlujo();
    hideAlert();
    if (n === 8) buildSummary();
    if (!modo && n !== antes) histPoner(true, { antes: antes });
    if (modo === 'atras') histPoner(false);
    var lista = $('pasosLista'), aqui = pasos[n - 1].parentNode;
    lista.scrollLeft = aqui.offsetLeft - lista.offsetLeft - (lista.clientWidth - aqui.offsetWidth) / 2;
    if (modo !== 'inicio') {
      // Al inicio de la sección, no de la página: en celulares chicos el título quedaba fuera de la pantalla.
      var sec = flow.querySelector('.fstep.active'), h = sec.querySelector('h2');
      var y = flow.scrollTop + sec.getBoundingClientRect().top - flow.getBoundingClientRect().top - altoBarras();
      flow.scrollTo({ top: Math.max(0, y), behavior: reduceMotion ? 'auto' : 'smooth' });
      if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
    }
    save();
  }
  function regresar() {
    if (S.step < 2 || performance.now() < regresando) return;
    var s = histEstado();
    if (s && s.antes === S.step - 1) { regresando = performance.now() + 700; window.history.back(); } else goTo(S.step - 1, 'atras');
  }
  $('btnBack').addEventListener('click', regresar);
  $('btnAtras').addEventListener('click', regresar);
  $('pasosLista').addEventListener('click', function (e) {
    var b = e.target.closest('[data-paso]'), n = b && !b.disabled && +b.getAttribute('data-paso');
    if (n && n <= S.maxStep && n !== S.step) goTo(n);
  });
  $('btnResumen').addEventListener('click', function () {
    var errs = validate(S.step);
    if (errs.length) { showAlert(errs); return; }
    goTo(8);
  });
  $('btnNext').addEventListener('click', function () {
    var errs = validate(S.step);
    if (errs.length) { showAlert(errs); return; }
    if (S.step < 8) goTo(S.step + 1);
  });
  // errs: textos, o { texto, paso } para los que se corrigen en otra sección (llevan un botón para ir).
  function showAlert(errs, titulo) {
    alertBox.innerHTML = '<strong>' + esc(titulo || 'Para continuar, completa:') + '</strong><ul>' +
      errs.map(function (e) {
        return '<li>' + esc(e.texto || e) + (e.paso ? ' <button type="button" data-goto="' + e.paso + '">Ir a la sección ' + e.paso + '</button>' : '') + '</li>';
      }).join('') + '</ul>';
    alertBox.classList.add('show');
    alertBox.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    alertBox.focus({ preventScroll: true });
  }
  alertBox.addEventListener('click', function (e) {
    var b = e.target.closest('[data-goto]'); if (b) goTo(+b.getAttribute('data-goto'));
  });
  function hideAlert() { alertBox.classList.remove('show'); alertBox.innerHTML = ''; }

  /* ---------- Validación ---------- */
  function phone10() {
    var d = val('f-whatsapp').replace(/\D/g, '');
    if (d.length === 13 && d.indexOf('521') === 0) d = d.slice(3);
    else if (d.length === 12 && d.indexOf('52') === 0) d = d.slice(2);
    return d.length === 10 ? d : '';
  }
  function fileErr(key, text) {
    var m = S.files[key];
    var video = RULES[key].type === 'video';
    if (m && m.level === 'busy') return text + (video ? ' (todavía lo estamos revisando; espera un momento)' : ' (todavía la estamos revisando; espera un momento)');
    if (m && m.level === 'err') return text + (video ? ' (el último no se pudo usar; repítelo)' : ' (la última no se pudo usar; repítela)');
    return text;
  }
  function validate(step) {
    var errs = [];
    if (step === 1) {
      var nom = val('f-nombre').replace(/\s+/g, ' ');
      if (nom.length < 5 || nom.indexOf(' ') < 1) errs.push('Tu nombre completo, con nombre y apellido');
      var edad = parseFloat(val('f-edad'));
      if (!(edad >= 4 && edad <= 100)) errs.push('Tu edad (de 4 a 100 años)');
      if (!val('f-sexo')) errs.push('Tu sexo');
      var peso = parseFloat(val('f-peso'));
      if (!(peso >= 15 && peso <= 250)) errs.push('Tu peso en kg');
      var est = parseFloat(val('f-estatura'));
      if (!(est >= 80 && est <= 230)) errs.push('Tu estatura en cm');
      // Compra de Amazon: el correo y el celular son opcionales (le escribimos por los mensajes de Amazon).
      var amzDatos = modoAmazon();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val('f-correo')) && !(amzDatos && !val('f-correo'))) errs.push(amzDatos ? 'Un correo electrónico válido (o déjalo vacío)' : 'Un correo electrónico válido');
      if (!phone10() && !(amzDatos && !val('f-whatsapp'))) errs.push(amzDatos ? 'Tu celular a 10 dígitos (o déjalo vacío)' : 'Tu WhatsApp a 10 dígitos');
    }
    if (step === 2) {
      if (!accepted('scan-derecho')) errs.push(fileErr('scan-derecho', 'El video de tu pie derecho'));
      if (!accepted('scan-izquierdo')) errs.push(fileErr('scan-izquierdo', 'El video de tu pie izquierdo'));
      if (!accepted('medida-der')) errs.push(fileErr('medida-der', 'La foto de medida de tu pie derecho'));
      if (!accepted('medida-izq')) errs.push(fileErr('medida-izq', 'La foto de medida de tu pie izquierdo'));
      var algunaMedida = medidaDe('derecho') || medidaDe('izquierdo');
      var largoManual = parseFloat(val('f-largo'));
      if (!algunaMedida && !(largoManual >= 12 && largoManual <= 35)) errs.push('El largo de tu pie en cm (no pudimos medirlo en tus fotos)');
      if (!val('f-talla')) errs.push('Tu talla de calzado');
      if (!checkedVal('arco')) errs.push('Cómo es tu arco (puedes elegir «No sé»)');
    }
    if (step === 3) {
      PHOTOS.forEach(function (p) { if (!accepted(p.key)) errs.push(fileErr(p.key, 'La foto: ' + p.title.replace(/^\d+\.\s*/, ''))); });
    }
    if (step === 4) {
      if (!accepted('marcha')) errs.push(fileErr('marcha', 'Tu video caminando de frente'));
      if (!accepted('marcha-lateral')) errs.push(fileErr('marcha-lateral', 'Tu video caminando de lado'));
      if (!S.prueba) errs.push('Elige cómo harás la prueba de movimiento: «Fácil», «Completa» o «No puedo hacer esta prueba»');
      else if (S.prueba === 'facil' && !accepted('sentadilla')) errs.push(fileErr('sentadilla', 'Tu video de la prueba de movimiento (versión fácil), o toca «No puedo hacer esta prueba»'));
      else if (S.prueba === 'completa') {
        if (!accepted('sentadilla-der')) errs.push(fileErr('sentadilla-der', 'Tu video parado en la pierna derecha (o elige la versión fácil)'));
        if (!accepted('sentadilla-izq')) errs.push(fileErr('sentadilla-izq', 'Tu video parado en la pierna izquierda (o elige la versión fácil)'));
        if (accepted('sentadilla-der') && accepted('sentadilla-izq') && mismoArchivo('sentadilla-der', 'sentadilla-izq')) errs.push('Es el mismo video en las dos piernas: graba uno parado en tu pierna derecha y otro parado en la izquierda');
      }
    }
    if (step === 5) {
      if (!S.dolor) errs.push('Dinos si sientes presión o incomodidad en los pies: «Sí, en alguna zona» o «No, ninguna»');
      else if (S.dolor === 'si' && !Object.keys(S.pain).length) errs.push('Marca al menos una zona del dibujo, o elige «No, ninguna»');
      else if (S.dolor === 'si') Object.keys(S.pain).forEach(function (k) { if (!piesDe(k)) errs.push('Dinos en qué pie lo sientes: ' + nombreDe(k)); });
    }
    if (step === 6) {
      if (!qsa('input[name="salud"]:checked', flow).length) errs.push('Marca cómo se sienten tus pies, o elige «Ninguna de las anteriores»');
    }
    if (step === 7) {
      var uso = checkedVal('uso');
      if (!uso) errs.push('Para qué vas a usar tus plantillas');
      if (uso === 'Deporte' && !val('f-deporte')) errs.push('Qué deporte practicas');
      if (uso === 'Trabajo' && !val('f-horas-pie')) errs.push('Cuántas horas pasas de pie al día');
      if (!esCalzado(S.product) && !val('f-calzado-tipo')) errs.push('El calzado donde las usarás');
      if (!checkedVal('ancho')) errs.push('El ancho de tu pie (puedes elegir «No sé»)');
      errs = errs.concat(erroresPar2());
    }
    return errs;
  }
  // 2x1 con pares distintos: lo que falta del 2.º par (con dos pares iguales se usan las mismas respuestas).
  function erroresPar2(p2) {
    if (p2 === undefined) p2 = par2();
    var errs = [];
    if (!p2 || p2 === S.product) return errs;
    var n = PRODUCTS[p2].name;
    if (p2 === 'deportiva') {
      if (!val('f-deporte-2')) errs.push('Qué deporte practicas con tu segundo par (' + n + ')');
      if (!val('f-deporte-frec-2')) errs.push('Cuántas veces por semana usarás tu segundo par (' + n + ')');
    } else {
      var uso2 = checkedVal('uso2');
      if (!uso2) errs.push('Para qué vas a usar tu segundo par (' + n + ')');
      if (uso2 === 'Trabajo' && !val('f-horas-pie-2')) errs.push('Cuántas horas pasas de pie al día, para tu segundo par (' + n + ')');
    }
    if (!val('f-calzado-tipo-2')) errs.push('El calzado donde usarás tu segundo par (' + n + ')');
    return errs;
  }
  var avisoCodigo = false;
  function validateFinal() {
    var errs = [];
    // El 2x1 pudo terminar con la página abierta (en vivo, al despertar el celular o aquí mismo). Si se quitó el 2.º par,
    // se frena una vez para que lo revise: el aviso de arriba no se ve desde el botón de enviar.
    pintarPromo();
    if (avisoPendiente) { avisoPendiente = false; errs.push('Revisar tu pedido: el 2x1 de apertura terminó y queda con 1 par por ' + money(totalPedido()) + ' MXN (mira el aviso de arriba). Si estás de acuerdo, toca enviar otra vez.'); }
    if (promoAplica() && !par2Marcado()) errs.push('Elegir tu segundo par del 2x1 (arriba, junto al producto) o «Solo quiero 1 par»');
    if (esCalzado(S.product) && !checkedVal('upper-color')) errs.push('El color de tu ' + PRODUCTS[S.product].name.toLowerCase() + ' (arriba, junto al producto)');
    if (val('f-objetivo').length < 5) errs.push('Tu objetivo, en tus palabras');
    if (!modoAmazon()) { // con Amazon se envía a la dirección de la compra en Amazon: aquí no se pide
      if (val('f-dir-calle').length < 5) errs.push('Tu calle y número');
      if (!val('f-dir-colonia')) errs.push('Tu colonia');
      if (!/^\d{5}$/.test(val('f-dir-cp'))) errs.push('Tu código postal (5 dígitos)');
      if (!val('f-dir-ciudad')) errs.push('Tu ciudad o municipio');
      if (!val('f-dir-estado')) errs.push('Tu estado');
    }
    // Un código escrito sin aplicar no cuenta: se enviaría con el precio normal sin que la persona lo note.
    // En modo Amazon, el código de la liga que no se pudo revisar (sin conexión) se revisa al tocar «Enviar».
    avisoCodigo = $('btnCupon').disabled || (codigoEscrito() !== (S.cupon ? S.cupon.code : '') && !(modoAmazon() && codigoEscrito() === codigoLiga));
    if (avisoCodigo) errs.push($('btnCupon').disabled ? 'Esperar un momento: estamos revisando tu código' : 'Tocar «Aplicar» junto a tu código, o borrarlo si no lo vas a usar');
    if (!$('f-consent').checked) errs.push('Aceptar el aviso de privacidad y los términos');
    [1, 2, 3, 4, 5, 6, 7].forEach(function (n) {
      validate(n).forEach(function (e) { errs.push({ texto: e, paso: n }); });
    });
    return errs;
  }

  /* ==========================================================
     REVISIÓN DE CAPTURAS (se hace en el celular, al momento)
     ========================================================== */
  function loadImage(url) {
    return new Promise(function (res, rej) {
      var img = new Image();
      img.onload = function () { res(img); };
      img.onerror = rej;
      img.src = url;
    });
  }
  function analyzeImage(file) {
    var url = URL.createObjectURL(file);
    return loadImage(url).then(function (img) {
      var w = img.naturalWidth, h = img.naturalHeight;
      var sc = Math.min(1, 360 / Math.max(w, h));
      var cw = Math.max(3, Math.round(w * sc)), ch = Math.max(3, Math.round(h * sc));
      var cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
      var ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, cw, ch);
      var d = ctx.getImageData(0, 0, cw, ch).data, n = cw * ch, g = new Float32Array(n), sum = 0, i;
      for (i = 0; i < n; i++) { g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; sum += g[i]; }
      var ls = 0, lq = 0, c = 0;
      for (var y = 1; y < ch - 1; y++) for (var x = 1; x < cw - 1; x++) {
        i = y * cw + x;
        var v = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - cw] - g[i + cw];
        ls += v; lq += v * v; c++;
      }
      var mean = sum / n, sharp = c ? lq / c - Math.pow(ls / c, 2) : 0;
      return { w: w, h: h, mean: mean, sharp: sharp };
    }).catch(function () { return { decodeError: true }; })
      .then(function (r) { URL.revokeObjectURL(url); return r; });
  }
  function frameMean(video) {
    try {
      var cv = document.createElement('canvas'); cv.width = 96; cv.height = 96;
      var ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, 96, 96);
      var d = ctx.getImageData(0, 0, 96, 96).data, s = 0;
      for (var i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      return s / (d.length / 4);
    } catch (e) { return null; }
  }
  function analyzeVideo(blob, known) {
    return new Promise(function (resolve) {
      var v = document.createElement('video'), url = URL.createObjectURL(blob), done = false;
      v.muted = true; v.playsInline = true; v.setAttribute('playsinline', ''); v.preload = 'auto';
      function finish(r) {
        if (done) return; done = true; clearTimeout(t);
        v.removeAttribute('src'); try { v.load(); } catch (e) {}
        URL.revokeObjectURL(url); resolve(r);
      }
      var vistos = [], base = null; // luz en varios momentos del video: uno solo no descubre un tramo en negro
      var t = setTimeout(function () {
        if (vistos.length) finish(resultado()); else finish({ timeout: true, duration: known || null });
      }, 12000);
      v.onerror = function () { finish({ decodeError: true, duration: known || null }); };
      function resultado() {
        var claros = vistos.filter(function (m) { return m > 0.5; }), negros = vistos.length - claros.length;
        return { duration: base.d, w: base.w, h: base.h,
          mean: claros.length ? claros.reduce(function (s, m) { return s + m; }, 0) / claros.length : null,
          enNegro: !vistos.length || !negros ? '' : claros.length ? 'parte' : 'todo' };
      }
      function measure(d) {
        base = { d: d, w: v.videoWidth, h: v.videoHeight };
        var momentos = [0.15, 0.4, 0.65, 0.9], i = 0;
        function sigue() {
          if (done) return;
          if (i >= momentos.length) { finish(resultado()); return; }
          v.onseeked = function () {
            v.onseeked = null;
            setTimeout(function () { var m = frameMean(v); if (m !== null) vistos.push(m); sigue(); }, 60);
          };
          try { v.currentTime = Math.max(0.1, Math.min(d * momentos[i++], d - 0.2)); } catch (e) { finish(resultado()); }
        }
        sigue();
      }
      v.onloadedmetadata = function () {
        var d = v.duration;
        if (isFinite(d) && d > 0) return measure(d);
        if (known) return measure(known);
        // Videos .webm grabados en el navegador no traen duración: se fuerza a calcularla.
        v.ondurationchange = function () {
          if (isFinite(v.duration) && v.duration > 0) { v.ondurationchange = null; measure(v.duration); }
        };
        try { v.currentTime = 1e7; } catch (e) { finish({ duration: null }); }
      };
      v.src = url;
    });
  }

  function checkImage(file) {
    if (!/^image\//.test(file.type || '') && !/\.(jpe?g|png|heic|heif|webp)$/i.test(file.name || '')) {
      return Promise.resolve({ level: 'err', msgs: ['Ese archivo no es una foto. Elige una imagen.'] });
    }
    return analyzeImage(file).then(function (r) {
      if (r.decodeError) return { level: 'warn', msgs: ['No pudimos revisarla en este navegador (formato HEIC o similar). La recibimos y nuestro equipo la revisará.'] };
      var errs = [], warns = [];
      if (Math.min(r.w, r.h) < 600) errs.push('La resolución es muy baja (' + r.w + '×' + r.h + '). Tómala con la cámara de tu celular, no uses capturas de pantalla.');
      if (r.mean < 45) warns.push('Se ve oscura. Busca más luz, de preferencia natural.');
      if (r.mean > 238) warns.push('Se ve demasiado clara (sobreexpuesta). Evita el sol directo o el flash.');
      if (r.sharp < 30) warns.push('Parece borrosa o movida. Sostén el celular firme y toca la pantalla para enfocar.');
      var info = r.w + '×' + r.h + ' px';
      if (errs.length) return { level: 'err', msgs: errs.concat(warns), info: info };
      if (warns.length) return { level: 'warn', msgs: warns, info: info };
      return { level: 'ok', msgs: ['Buena luz, nitidez y resolución.'], info: info };
    });
  }
  // grabado = se grabó con la grabadora de la página: si ni este navegador lo abre, está dañado.
  function checkVideo(file, rule, known, grabado, clave) {
    if (!/^video\//.test(file.type || '') && !/\.(mp4|mov|webm|m4v|3gp|avi|mkv)$/i.test(file.name || '')) {
      return Promise.resolve({ level: 'err', msgs: ['Eso no es un video. Grábalo otra vez.'] });
    }
    var sizeMB = file.size / 1048576;
    if (ONLINE && sizeMB > MAX_MB) {
      return Promise.resolve({ level: 'err', msgs: ['Pesa ' + sizeMB.toFixed(0) + ' MB y el máximo es ' + MAX_MB + ' MB. Grábalo en calidad 1080p (no 4K) o más corto.'] });
    }
    return analyzeVideo(file, known).then(function (r) {
      var errs = [], warns = [], d = r.duration;
      if (!r.decodeError) delete DANADOS[clave];
      else if (grabado && !DANADOS[clave]) { // a la segunda se acepta con aviso, para no dejar a nadie sin poder pedir
        DANADOS[clave] = 1;
        return { level: 'err', msgs: ['El video no se guardó bien. Grábalo otra vez.'] };
      }
      if (r.decodeError || r.timeout) {
        if (d && d < rule.min) errs.push('Dura ' + Math.round(d) + ' s y necesitamos al menos ' + rule.min + ' s.');
        if (errs.length) return { level: 'err', msgs: errs };
        return { level: 'warn', msgs: ['No pudimos reproducirlo en este navegador para revisarlo (algunos formatos de iPhone pasan esto). Lo recibimos y nuestro equipo lo revisará.'], info: mb(file.size) };
      }
      // Medio segundo de margen: el archivo puede durar unas milésimas menos que el reloj de la grabadora.
      if (d && d < rule.min - (grabado ? 0.5 : 0)) errs.push('Dura ' + Math.round(d) + ' s y necesitamos al menos ' + rule.min + ' s' + (rule.min === 10 ? ' para dar la vuelta completa al pie.' : '.'));
      if (r.w && r.h && Math.min(r.w, r.h) < 360) errs.push('La resolución es muy baja (' + r.w + '×' + r.h + ').');
      if (d && d > rule.max) warns.push('Es largo (' + Math.round(d) + ' s). Sirve, pero tardará más en enviarse.');
      if (r.enNegro === 'parte') errs.push('Una parte del video salió en negro. Grábalo otra vez.');
      if (r.enNegro === 'todo') warns.push('No pudimos ver la imagen. Reprodúcelo: si sale en negro, grábalo otra vez.');
      if (r.mean != null && r.mean < 40) warns.push('Se ve oscuro. Graba con más luz.');
      var info = (d ? Math.round(d) + ' s · ' : '') + (r.w ? r.w + '×' + r.h + ' · ' : '') + mb(file.size);
      if (errs.length) return { level: 'err', msgs: errs.concat(warns), info: info, duracion: d };
      if (warns.length) return { level: 'warn', msgs: warns, info: info, duracion: d };
      return { level: 'ok', msgs: ['Duración, luz y resolución correctas.'], info: info, duracion: d };
    });
  }

  function handleFile(key, file, opts) {
    opts = opts || {};
    var rule = RULES[key]; if (!rule || !file) return;
    if (esDePrueba(key)) { var op = key === 'sentadilla' ? 'facil' : 'completa'; if (S.prueba !== op) { S.prueba = op; pintarPrueba(); } }
    if (!PREVIO[key] && accepted(key)) PREVIO[key] = { meta: S.files[key], file: FILES[key] };
    var turno = TURNO[key] = (TURNO[key] || 0) + 1;
    delete AVISOS[key];
    S.files[key] = { level: 'busy', name: file.name };
    paintCard(key);
    var check = rule.type === 'image' ? checkImage(file)
      : rule.type === 'measure' ? checkMeasure(file, rule.side)
      : checkVideo(file, rule, opts.duration, !!opts.duration, key).then(function (res) { return rule.pose ? checkPose(key, file, rule, res, opts.duration, turno) : res; });
    // Una captura en revisión detiene el envío, así que la revisión siempre debe terminar: si falla o se
    // atora, se recibe con aviso. Los videos con análisis de postura llevan su propio límite (checkPose).
    var tope, sinRevisar = { level: 'warn', msgs: ['No pudimos revisarla en este celular. La recibimos y nuestro equipo la revisará.'], info: mb(file.size) };
    var limite = new Promise(function (r) { if (!rule.pose) tope = setTimeout(function () { r(sinRevisar); }, 40000); });
    return Promise.race([check.catch(function (e) {
      if (window.console) console.warn('Revisión no disponible:', e && e.message);
      return sinRevisar;
    }), limite]).then(function (res) {
      clearTimeout(tope);
      if (TURNO[key] !== turno) return; // mientras se revisaba, la repitió o la quitó
      var previo = PREVIO[key]; delete PREVIO[key];
      if (res.level === 'err' && previo) {
        S.files[key] = previo.meta; FILES[key] = previo.file; AVISOS[key] = res.msgs;
      } else {
        // rev hace único el nombre del archivo al enviarlo: una captura repetida nunca se confunde con la anterior.
        var meta = { name: file.name || key, type: file.type, size: file.size, level: res.level, msgs: res.msgs, info: res.info || '', recorded: !!opts.recorded, rev: Date.now().toString(36) };
        if (res.medida !== undefined) meta.medida = res.medida;
        if (res.postura !== undefined) meta.postura = res.postura;
        if (res.revision !== undefined) meta.revision = res.revision;
        S.files[key] = meta;
        if (res.level === 'err') {
          delete FILES[key];
          idb.del(key).catch(function () {});
        } else {
          FILES[key] = file;
          delete S.uploaded[key];
          guardando++;
          idb.put(key, file).catch(function () {
            meta.notSaved = true; paintCard(key);
          }).then(function () { guardando--; });
        }
      }
      paintCard(key);
      if (rule.type === 'measure') largoDesdeMedidas();
      hideAlert();
      if (S.step === 8) buildSummary();
      save();
    });
  }

  /* ---------- Medición del pie (foto sobre la hoja) ---------- */
  function medidaDe(lado) {
    var k = MEDIDAS[lado], m = S.files[k];
    return accepted(k) && m && m.medida && m.medida.ok ? m.medida : null;
  }
  function checkMeasure(file, lado) {
    return checkImage(file).then(function (base) {
      if (base.level === 'err') return base;
      if (!window.OrtostepMedicion) return { level: 'warn', msgs: ['No pudimos medir en este navegador; escribe el largo de tu pie abajo.'], info: base.info, medida: null };
      return window.OrtostepMedicion.medirPie(file, lado).then(function (m) {
        if (!m.ok) return { level: 'warn', msgs: [m.motivo, 'Repite la foto siguiendo la guía, o escribe el largo de tu pie abajo.'], info: base.info, medida: { ok: false, motivo: m.motivo } };
        var avisos = (m.avisos || []).concat(base.level === 'warn' ? base.msgs : []);
        return {
          level: avisos.length ? 'warn' : 'ok', msgs: avisos,
          info: 'Largo ' + (m.largo_mm / 10).toFixed(1) + ' cm · Ancho ' + (m.ancho_mm / 10).toFixed(1) + ' cm · Hoja ' + m.hoja,
          medida: m
        };
      }).catch(function () {
        return { level: 'warn', msgs: ['No pudimos analizar esta foto. Repítela o escribe el largo de tu pie abajo.'], info: base.info, medida: null };
      });
    });
  }
  function largoMedido() { // en cm, el mayor de los dos pies; '' si ninguna foto se pudo medir
    var d = medidaDe('derecho'), i = medidaDe('izquierdo'), mx = Math.max(d ? d.largo_mm : 0, i ? i.largo_mm : 0);
    return mx ? (mx / 10).toFixed(1) : '';
  }
  function largoDesdeMedidas() {
    var mx = largoMedido(), inp = $('f-largo'), talla = $('f-talla');
    if (!mx || (inp.value && inp.dataset.auto !== '1')) return;
    inp.value = mx; inp.dataset.auto = '1';
    suggestTalla();
    var sug = $('tallaSuggest').dataset.talla;
    if ((!talla.value || talla.dataset.auto === '1') && sug) { talla.value = sug === 'Otra' ? '' : sug; talla.dataset.auto = '1'; }
  }
  function pintarMedida(card, key, meta, blob) {
    var canvas = card.querySelector('.mcanvas'), dl = card.querySelector('.mres');
    if (!canvas) return;
    var m = meta && meta.medida;
    if (!m || !m.ok || !blob || meta.level === 'err') {
      canvas.hidden = true; dl.hidden = true; card.classList.remove('has-canvas'); return;
    }
    dl.innerHTML = '<dt>Largo</dt><dd>' + (m.largo_mm / 10).toFixed(1) + ' cm</dd>' +
      '<dt>Ancho</dt><dd>' + (m.ancho_mm / 10).toFixed(1) + ' cm</dd>' +
      '<dt>Hoja</dt><dd>' + esc(m.hoja) + '</dd>' +
      '<dt>Confianza</dt><dd>' + esc(m.confianza) + '</dd>';
    dl.hidden = false;
    window.OrtostepMedicion.dibujar(canvas, blob, m).then(function () {
      canvas.hidden = false; card.classList.add('has-canvas');
    }).catch(function () { canvas.hidden = true; card.classList.remove('has-canvas'); });
  }

  /* ---------- Revisión de postura en videos de movimiento ---------- */
  function pct(x) { return Math.round(x * 100) + ' %'; }

  // Traduce lo que detectó MediaPipe en instrucciones concretas para el cliente.
  // Devuelve errores (hay que repetir), advertencias (sirve, pero conviene repetir) y una
  // lista de comprobaciones ✓/✗ para mostrar en la tarjeta.
  function evaluarPostura(p, tipo, pierna) {
    var errs = [], warns = [], lista = [];
    function check(ok, texto) { lista.push({ ok: ok, texto: texto }); return ok; }
    if (!check(p.persona >= 0.6, 'Se te detecta en el video')) {
      errs.push('Casi no te detectamos (solo en ' + pct(p.persona) + ' del video). Graba con buena luz, sin una ventana detrás de ti y con todo tu cuerpo a la vista.');
      return { errs: errs, warns: warns, lista: lista };
    }
    if (!check(p.altura_media <= 0.92, 'Cabes completo en el cuadro')) {
      errs.push('Sales cortado. Aleja el celular para que quepas completo, con espacio arriba de tu cabeza y abajo de tus pies.');
    } else if (p.altura_media < (tipo === 'frente' ? 0.2 : 0.3)) { // de frente empieza lejos: en promedio se ve más pequeño
      warns.push(tipo === 'frente' ? 'Te ves muy pequeño en el video. Empieza a unos 6 metros y acércate a unos 2 metros del celular antes de dar la vuelta.'
        : 'Te ves muy pequeño en el video. Acércate a unos 3 metros de la cámara.');
    }
    if (!check(p.pies >= 0.8, 'Se ven tus pies')) {
      (p.pies < 0.6 ? errs : warns).push('No se ven bien tus pies en ' + pct(1 - p.pies) + ' del video. Pon el celular a la altura de tu cadera' + (tipo === 'frente' ? '' : ', a 3 o 4 metros,') + ' y que se vea el piso bajo tus pies. Usa ropa que no tape los tobillos.');
    }
    if (p.cuerpo < 0.6) warns.push('Que se vea todo tu cuerpo, de la cabeza a los pies, durante todo el video.');
    if (!check(p.otra <= 0.2, 'Solo apareces tú')) warns.push('Aparece otra persona en el video. Graba solo a quien hace el ejercicio.');

    if (tipo === 'lado') {
      if (!check(p.perfil >= 0.5, 'Caminas de perfil')) {
        errs.push('No caminaste de perfil. La cámara debe verte de lado mientras caminas de un extremo al otro, no caminando hacia ella.');
      }
      if (!check(p.desplazamiento >= 0.35, 'Cruzas el cuadro de lado a lado')) {
        errs.push('No cruzaste el cuadro. Empieza en un lado, camina hasta el otro extremo, da la vuelta y regresa.');
      }
      if (!check((p.pasos || 0) >= 6, 'Pasos detectados: ' + (p.pasos || 0) + ' (mínimo 6)')) {
        ((p.pasos || 0) < 4 ? errs : warns).push('Detectamos solo ' + (p.pasos || 0) + ' pasos y necesitamos al menos 6. Camina más: de un extremo al otro, ida y vuelta, a tu paso normal.');
      }
    } else if (tipo === 'frente') {
      if (!check(p.acercamiento >= 1.25, 'Caminas hacia la cámara y de regreso')) {
        errs.push('No vimos que caminaras hacia la cámara y de regreso. Empieza a unos 6 metros, camina hacia el celular y regresa dándole la espalda.');
      }
      if (p.de_frente < 0.4) warns.push('Camina de frente a la cámara (no de lado): la cámara debe verte de frente al venir y de espaldas al regresar.');
      if (!check((p.pasos || 0) >= 6, 'Pasos detectados: ' + (p.pasos || 0) + ' (mínimo 6)')) {
        ((p.pasos || 0) < 4 ? errs : warns).push('Detectamos solo ' + (p.pasos || 0) + ' pasos y necesitamos al menos 6. Camina unos 10 pasos hacia la cámara y regresa.');
      }
    } else if (tipo === 'sentadilla' && pierna) {
      // Versión completa, un video por pierna. No se exige que la pierna detectada sea la del
      // título: algunas cámaras frontales guardan el video en espejo. El servidor la asigna a la
      // pierna de la tarjeta.
      if (p.de_frente < 0.5) warns.push('Ponte de frente a la cámara.');
      var ap1 = p.apoyo_s || {}, fl1 = p.flexion_max || {}, reps1 = (p.dos_piernas || {}).repeticiones || 0;
      var apoyo1 = (ap1.izquierdo || 0) >= (ap1.derecho || 0) ? 'izquierdo' : 'derecho';
      var pieArriba = pierna === 'derecha' ? 'izquierdo' : 'derecho';
      var facil = ' Si te cuesta, elige arriba la versión «Fácil».';
      if ((ap1[apoyo1] || 0) >= 1) {
        check(true, 'Sentadilla sobre tu pierna ' + pierna);
        var flex1 = fl1[apoyo1] || 0;
        if (!check(flex1 >= 25, 'Flexionas la rodilla (' + flex1 + '°)')) {
          warns.push('Baja un poco más: flexiona la rodilla ' + pierna + ' hasta donde puedas con control (vimos ' + flex1 + '°).');
        }
      } else if (reps1 >= 1) {
        check(false, 'Un pie levantado');
        errs.push('Vimos la sentadilla con los dos pies en el piso. En la versión completa levanta el pie ' + pieArriba + ' y baja despacio sobre tu pierna ' + pierna + '.' + facil);
      } else {
        check(false, 'Se ve la sentadilla en una pierna');
        errs.push('No vimos la sentadilla. De frente a la cámara y agarrado de la silla, levanta el pie ' + pieArriba + ' y baja despacio sobre tu pierna ' + pierna + ', 3 veces.' + facil);
      }
    } else if (tipo === 'sentadilla') {
      // Versión fácil: media sentadilla con las dos piernas. También sirve si la hizo en una
      // pierna con cada pierna (así eran los videos antes de separarla por pierna).
      if (p.de_frente < 0.5) warns.push('Ponte de frente a la cámara para la sentadilla.');
      var ap = p.apoyo_s || {}, fl = p.flexion_max || {}, reps = (p.dos_piernas || {}).repeticiones || 0;
      var izq = (ap.izquierdo || 0) >= 1, der = (ap.derecho || 0) >= 1;
      var saltar = ' Si no puedes, toca «No puedo hacer esta prueba».';
      if (izq && der) {
        check(true, 'Sentadilla en una pierna, con cada pierna');
        ['izquierda', 'derecha'].forEach(function (nombre) {
          var flex = fl[nombre === 'izquierda' ? 'izquierdo' : 'derecho'] || 0;
          if (!check(flex >= 25, 'Flexionas la rodilla ' + nombre + ' (' + flex + '°)')) {
            warns.push('Baja un poco más sobre la pierna ' + nombre + ': flexiona la rodilla hasta donde puedas con control (vimos ' + flex + '°).');
          }
        });
      } else if (reps >= 1) {
        if (!check(reps >= 2, 'Sentadilla con las dos piernas: ' + reps + (reps === 1 ? ' vez' : ' veces'))) {
          warns.push('Solo vimos 1 sentadilla. Si puedes, graba otra vez haciendo 3, bajando y subiendo despacio. Si no, así está bien.');
        }
      } else if (izq || der) {
        check(false, 'Los dos pies en el piso');
        errs.push('En la versión fácil deja los dos pies en el piso y baja la cadera 3 veces. Si quieres hacerla en una pierna, elige arriba «Completa» y graba un video por pierna.' + saltar);
      } else {
        check(false, 'Se ve la sentadilla');
        errs.push('No vimos la sentadilla. De frente a la cámara, agárrate del respaldo de una silla y baja la cadera como si fueras a sentarte, hasta donde puedas, 3 veces.' + saltar);
      }
    }
    return { errs: errs, warns: warns, lista: lista };
  }
  function pintarPostura(card, meta) {
    var cont = card.querySelector('.pose-box');
    var p = meta && meta.postura;
    if (!p || meta.level === 'busy') { if (cont) cont.hidden = true; return; }
    if (!cont) {
      cont = document.createElement('div'); cont.className = 'pose-box';
      card.insertBefore(cont, card.querySelector('.qstatus'));
    }
    var html = '';
    if (p.vista) html += '<img src="' + p.vista + '" alt="Lo que detectó el sistema en tu video: tu esqueleto y tus pies" />';
    if (meta.revision && meta.revision.length) {
      html += '<ul>' + meta.revision.map(function (c) { return '<li class="' + (c.ok ? 'ok' : 'no') + '">' + (c.ok ? '✓ ' : '✗ ') + esc(c.texto) + '</li>'; }).join('') + '</ul>';
    }
    cont.innerHTML = html; cont.hidden = !html;
  }
  function checkPose(key, file, rule, res, known, turno) {
    if (res.level === 'err' || !window.OrtostepPostura) return Promise.resolve(res);
    var qs = cardFor(key).querySelector('.qstatus');
    qs.className = 'qstatus show busy'; qs.textContent = 'Analizando tu video para ver si sirve…';
    // Con mala señal el analizador puede no terminar de bajar. Si pasan 45 s sin avanzar, el video se acepta
    // sin este análisis (lo revisa el equipo) en vez de dejar a la persona esperando.
    // Solo cuentan los segundos con la página a la vista: si se va a otra aplicación, el análisis también se detiene.
    var vencio = false, quieto = 0, avisar;
    var limite = new Promise(function (_, rej) { avisar = function () { vencio = true; rej(new Error('sin avance en 45 s')); }; });
    var reloj = setInterval(function () { if (!document.hidden && ++quieto >= 45) { clearInterval(reloj); avisar(); } }, 1000);
    function progreso(f) {
      if (vencio) return;
      quieto = 0;
      if (TURNO[key] === turno) qs.textContent = 'Analizando tu video para ver si sirve… ' + Math.round(f * 100) + ' %';
    }
    return Promise.race([window.OrtostepPostura.revisar(file, res.duracion || known, rule.pose, progreso), limite]).then(function (p) {
      clearInterval(reloj);
      var ev = evaluarPostura(p, rule.pose, rule.pierna);
      var out = { level: res.level, msgs: (res.msgs || []).slice(), info: res.info, postura: p, revision: ev.lista };
      if (ev.errs.length) { out.level = 'err'; out.msgs = ev.errs.concat(ev.warns); }
      else if (ev.warns.length) { out.level = 'warn'; out.msgs = (res.level === 'warn' ? res.msgs : []).concat(ev.warns); }
      if (out.level === 'ok') out.info = (res.info ? res.info + ' · ' : '') + 'el video sirve para el análisis';
      return out;
    }).catch(function (e) {
      clearInterval(reloj);
      if (window.console) console.warn('Revisión de postura no disponible:', e && e.message);
      return { level: res.level, msgs: res.msgs, info: res.info, postura: null };
    });
  }

  function paintCard(key) {
    var card = cardFor(key); if (!card) return;
    var meta = S.files[key], blob = FILES[key];
    var qs = card.querySelector('.qstatus'), prev = card.querySelector('.uprev'), fn = card.querySelector('.fname');
    var recBtn = card.querySelector('[data-grabar] span'), alt = card.querySelector('.cam-alt'), foto = card.querySelector('.foto-txt');
    if (foto) foto.textContent = FILES[key] ? 'Tomar otra foto' : 'Tomar foto';
    if (alt) alt.remove();
    card.classList.remove('done', 'warn', 'error');
    if (urls[key]) { URL.revokeObjectURL(urls[key]); delete urls[key]; }
    prev.classList.remove('show'); prev.removeAttribute('src');
    if (fn) fn.textContent = '';
    if (!meta) { qs.className = 'qstatus'; qs.innerHTML = ''; if (recBtn) recBtn.textContent = 'Grabar video'; return; }
    if (meta.level === 'busy') { qs.className = 'qstatus show busy'; qs.textContent = 'Revisando ' + (RULES[key].type === 'video' ? 'tu video' : 'tu foto') + '…'; return; }
    card.classList.add(meta.level === 'ok' ? 'done' : meta.level === 'warn' ? 'warn' : 'error');
    var head = meta.level === 'ok' ? '✓ Captura válida' : meta.level === 'warn' ? 'Recibida, con observaciones. Te recomendamos repetirla:' : 'No la podemos usar. Repítela:';
    var html = '<span>' + head + (meta.info && meta.level === 'ok' ? ' · ' + esc(meta.info) : '') + '</span>';
    if (meta.level !== 'ok' && meta.msgs && meta.msgs.length) html += '<ul>' + meta.msgs.map(function (m) { return '<li>' + esc(m) + '</li>'; }).join('') + '</ul>';
    if (AVISOS[key]) html += '<p class="nueva-no">La nueva no se pudo usar y dejamos la anterior:</p><ul>' + AVISOS[key].map(function (m) { return '<li>' + esc(m) + '</li>'; }).join('') + '</ul>';
    if (meta.notSaved) html += '<ul><li>No se pudo guardar en este celular para retomarlo después: termina tu pedido en esta visita.</li></ul>';
    qs.className = 'qstatus show ' + meta.level; qs.innerHTML = html;
    if (blob && meta.level !== 'err') {
      urls[key] = URL.createObjectURL(blob);
      prev.src = urls[key]; prev.classList.add('show');
      if (fn) fn.textContent = (meta.recorded ? 'Grabado aquí' : meta.name) + ' · ' + mb(meta.size);
    }
    if (recBtn) recBtn.textContent = 'Grabar otra vez';
    if (RULES[key].type === 'measure') pintarMedida(card, key, meta, blob);
    if (RULES[key].pose) pintarPostura(card, meta);
  }

  /* Con poca memoria, el celular puede cerrar la página mientras está abierta la cámara: al volver se recarga
     y la foto no llega. Se anota qué foto se estaba tomando para explicarlo en su tarjeta. */
  var FOTO_KEY = 'ortostep-foto';
  function anotarFoto(k) { try { if (k) sessionStorage.setItem(FOTO_KEY, k); else sessionStorage.removeItem(FOTO_KEY); } catch (e) { /* no es indispensable */ } }
  function fotoPerdida() {
    var k = null;
    try { k = sessionStorage.getItem(FOTO_KEY); } catch (e) { return; }
    anotarFoto(null);
    var card = k && RULES[k] && cardFor(k);
    if (!card || flow.hidden) return;
    showCardMsg(card, 'err', RULES[k].type === 'video'
      ? 'Tu celular cerró la página mientras grababas y el video no llegó. Cierra otras aplicaciones y grábalo otra vez.'
      : 'Tu celular cerró la página mientras tomabas la foto y no llegó. Cierra otras aplicaciones y tómala otra vez. Si se repite, tómala con la cámara de tu celular y toca «o elegir una que ya tengo».');
    card.scrollIntoView({ block: 'center' });
  }
  flow.addEventListener('click', function (e) { if (!isDesktop() && e.target.matches('input[type=file][capture]')) anotarFoto(e.target.getAttribute('data-file')); });
  flow.addEventListener('cancel', function (e) { if (e.target.matches('input[type=file]')) anotarFoto(null); }, true);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) anotarFoto(null); }); // la página sigue viva
  flow.addEventListener('change', function (e) {
    var inp = e.target;
    if (!inp.matches('input[type=file][data-file]')) return;
    anotarFoto(null);
    var f = inp.files && inp.files[0], k = inp.getAttribute('data-file');
    if (f && RULES[k].type === 'video' && f.lastModified && Date.now() - f.lastModified > 15 * 60000) {
      showCardMsg(cardFor(k), 'err', 'Ese video es de antes. Necesitamos que lo grabes en este momento.');
    } else if (f) handleFile(k, f, { recorded: RULES[k].type === 'video' });
    inp.value = '';
  });

  /* ---------- Grabación de los videos (assets/js/grabadora.js) ----------
     Los videos no se eligen de la galería: se graban en el momento y se pueden repetir.
     min y max en segundos; espera = cuenta regresiva; fijo = el celular no se mueve. */
  var GUIA_ESCANEO = [
    [0, 'Empieza de frente a los dedos, con toda la hoja a la vista.'],
    [4, 'Avanza despacio hacia el lado interno del pie (el arco).'],
    [9, 'Sigue hasta el talón, por detrás.'],
    [14, 'Continúa por el lado externo del pie.'],
    [19, 'Cierra la vuelta otra vez en los dedos.'],
    [24, '¡Listo! Ya puedes terminar la grabación.']
  ];
  function tomaPierna(pierna, levanta) {
    return {
      titulo: 'Parado en tu pierna ' + pierna, archivo: 'sentadilla-pierna-' + pierna, min: 6, max: 30, espera: 10, fijo: true, bps: 3500000,
      antes: 'Deja el celular fijo. Ponte de frente, agarrado de la silla, con todo tu cuerpo a la vista.',
      guia: [[0, 'Levanta el pie ' + levanta + ' y baja despacio sobre tu pierna ' + pierna + '. 3 veces.'], [18, 'Cuando acabes, quédate quieto: la grabación termina sola.']],
      revisa: '¿Sales completo y se ve la pierna ' + pierna + ' apoyada? Si no, grábalo otra vez.'
    };
  }
  function tomaEscaneo(lado) {
    return {
      titulo: 'Vuelta a tu pie ' + lado, archivo: 'escaneo-pie-' + lado, min: 10, max: 40, espera: 3, bps: 2500000,
      antes: 'Apunta al pie ' + lado + ', con toda la hoja a la vista.', guia: GUIA_ESCANEO,
      revisa: '¿Se ve todo el pie y la hoja durante la vuelta? Si no, grábalo otra vez.'
    };
  }
  var TOMAS = {
    'scan-derecho': tomaEscaneo('derecho'),
    'scan-izquierdo': tomaEscaneo('izquierdo'),
    marcha: {
      titulo: 'Caminando de frente', archivo: 'marcha-de-frente', min: 10, max: 30, espera: 10, fijo: true, bps: 3500000,
      antes: 'Deja el celular fijo, a la altura de tu cadera, y colócate de frente, a unos 6 metros (o lo más lejos que puedas).',
      guia: [[0, 'Camina hacia el celular a tu paso normal, da la vuelta y regresa.'], [12, 'Sigue de ida y vuelta: la grabación termina sola.']],
      revisa: '¿Sales completo, de la cabeza a los pies, de ida y de regreso? Si no, grábalo otra vez.'
    },
    'marcha-lateral': {
      titulo: 'Caminando de lado', archivo: 'marcha-de-lado', min: 10, max: 30, espera: 10, fijo: true, horizontal: true, bps: 3500000,
      antes: 'Deja el celular fijo y acostado, a 3 o 4 metros. Colócate en un extremo, de perfil.',
      guia: [[0, 'Camina de un lado al otro a tu paso normal, da la vuelta y regresa.'], [12, 'Sigue de ida y vuelta: la grabación termina sola.']],
      revisa: '¿Sales completo y de perfil al cruzar? Si no, grábalo otra vez.'
    },
    sentadilla: {
      titulo: 'Prueba de movimiento, fácil', archivo: 'sentadilla-facil', min: 6, max: 30, espera: 10, fijo: true, bps: 3500000,
      antes: 'Deja el celular fijo. Ponte de frente, agarrado de la silla, con todo tu cuerpo a la vista.',
      guia: [[0, 'Baja la cadera como para sentarte y sube, despacio. 3 veces.'], [18, 'Cuando acabes, quédate quieto: la grabación termina sola.']],
      revisa: '¿Sales completo, con los dos pies en el piso? Si no, grábalo otra vez.'
    },
    'sentadilla-der': tomaPierna('derecha', 'izquierdo'),
    'sentadilla-izq': tomaPierna('izquierda', 'derecho')
  };
  function showCardMsg(card, level, text) {
    var qs = card.querySelector('.qstatus');
    qs.className = 'qstatus show ' + level; qs.textContent = text;
  }
  // La página no pudo grabar (permiso negado, navegador de Instagram o Facebook, cámara ocupada). Se
  // explica cómo arreglarlo y, en celular, queda la cámara del propio teléfono («capture»: abre la
  // cámara, no la galería).
  // Pasos para dar el permiso de la cámara después de un «no», según el navegador.
  function pasosPermiso() {
    var ua = navigator.userAgent || '', otra = 'Regresa aquí y toca otra vez «Grabar video».';
    if (isDesktop()) return ['Toca el ícono que está a la izquierda de la dirección de la página.', 'Activa «Cámara» y recarga la página.'];
    if (/iPhone|iPad|iPod|Macintosh/i.test(ua)) {
      var app = /CriOS/.test(ua) ? 'Chrome' : /EdgiOS/.test(ua) ? 'Edge' : /FxiOS/.test(ua) ? 'Firefox' : /GSA\//.test(ua) ? 'Google' : '';
      var ios = +((/OS (\d+)_/.exec(ua) || [])[1] || 0); // la sección «Apps» existe desde iOS 18
      return app ? ['Abre la Configuración de tu iPhone' + (ios && ios < 18 ? ', baja hasta la lista de aplicaciones y toca ' : ' y entra a Apps → ') + app + '.', 'Activa «Cámara».', otra]
        : ['Toca otra vez «Grabar video» y elige «Permitir».', 'Si ya no te pregunta: toca el botón de menú que está a la izquierda de la dirección (o «aA») y entra a «Configuración del sitio».', 'En «Cámara» elige «Permitir», recarga la página y toca «Grabar video».'];
    }
    var nav = /SamsungBrowser/i.test(ua) ? 'Samsung Internet' : /MiuiBrowser|HuaweiBrowser|EdgA|Firefox|OPR\//i.test(ua) ? 'tu navegador' : 'Chrome';
    return nav === 'Chrome'
      ? ['Toca los tres puntos (⋮) de Chrome y entra a «Controles de sitios» → «Permisos».', 'Activa «Cámara». No toques «Borrar datos»: se perdería tu avance.', otra,
        'Si no aparece ahí: Ajustes de tu celular → Apps → Chrome → Permisos → Cámara → «Permitir solo con la app en uso».']
      : ['Entra a los Ajustes de tu celular → Apps → ' + nav + ' → Permisos → Cámara y permítela.', otra, 'Si sigue igual, abre esta página en Chrome.'];
  }
  // Para que una captura de pantalla baste para saber qué pasó.
  function detalleTecnico(codigo, detalle) {
    var ua = navigator.userAgent || '';
    var so = /Android \d+|(?:iPhone )?OS \d+/.exec(ua), nav = '', dentro = navegadorInterno();
    // Del nombre más específico al más general: casi todos dicen también «Chrome» o «Version».
    ['EdgA', 'EdgiOS', 'OPR', 'SamsungBrowser', 'MiuiBrowser', 'HuaweiBrowser', 'FxiOS', 'Firefox', 'CriOS', 'GSA', 'Chrome', 'Version'].some(function (n) {
      var m = new RegExp(n + '\\/(\\d+)').exec(ua);
      if (m) nav = (n === 'Version' ? 'Safari' : n) + ' ' + m[1];
      return !!m;
    });
    return [codigo, detalle, dentro && 'dentro de ' + dentro, nav, so && so[0], 'v' + MI_VERSION].filter(Boolean).join(' · ');
  }
  function sinCamara(key, codigo, err) {
    var card = cardFor(key), pc = flow.classList.contains('is-desktop'), dentro = navegadorInterno(), sitio = siteUrl().replace(/^https?:\/\//, '').replace(/\/$/, '');
    var cerro = codigo === 'permiso' && /dismissed/i.test((err && err.message) || ''); // cerró la pregunta tocando afuera
    var texto = dentro && !pc ? 'No pudimos abrir la cámara dentro de ' + dentro + '. Abre ' + sitio + ' en ' + navegadorBueno() + '.'
      : cerro ? 'La pregunta de la cámara se cerró sin contestar. Toca otra vez «Grabar video» y elige «Permitir».'
      : codigo === 'permiso' ? 'No tenemos permiso para usar la cámara. Para activarlo:'
      : codigo === 'espera' ? 'Tu navegador no contestó al pedirle la cámara. Recarga la página (tu avance está guardado), toca otra vez «Grabar video» y, si te pregunta, elige «Permitir».' + (pc ? '' : ' También puedes usar el botón de abajo, que abre la cámara de tu celular.')
      : codigo === 'navegador' ? 'Este navegador no deja grabar dentro de la página. Abre ' + sitio + ' en Safari (iPhone) o en Chrome (Android).'
      : codigo === 'grabar' && pc ? 'No pudimos grabar el video en esta computadora. Abre la página en tu celular para grabar tus videos.'
      : codigo === 'grabar' ? 'Tu celular no pudo grabar el video dentro de la página. Grábalo con este botón, que abre la cámara de tu celular.'
      : pc ? 'No encontramos una cámara en esta computadora. Abre la página en tu celular para grabar tus videos.'
      : 'No pudimos abrir la cámara. Cierra otras aplicaciones que la estén usando y toca otra vez «Grabar».';
    showCardMsg(card, 'err', texto);
    var qs = card.querySelector('.qstatus');
    if (codigo === 'permiso' && !cerro && !(dentro && !pc)) qs.insertAdjacentHTML('beforeend', '<ol>' + pasosPermiso().map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ol>');
    qs.insertAdjacentHTML('beforeend', '<small class="detalle">Detalle: ' + esc(detalleTecnico(codigo, err && err.detalle)) + '</small>');
    if (pc || card.querySelector('.cam-alt')) return;
    var alt = document.createElement('label');
    alt.className = 'upload-btn cam-alt';
    alt.innerHTML = 'Grabar con la cámara de mi celular<input type="file" accept="video/*" capture="environment" data-file="' + key + '" />';
    card.appendChild(alt);
  }
  function grabar(key) {
    var G = window.OrtostepGrabadora;
    if (!G || !G.disponible()) { sinCamara(key, 'navegador'); return; }
    histPoner(true, { camara: 1 });
    function cerrada() { var s = histEstado(); if (!saliendo && s && s.camara) window.history.back(); }
    // Una captura que no cupo en el celular se perdería al recargar: en ese caso solo se ofrece reintentar.
    G.abrir(TOMAS[key], sinGuardar() ? null : function () { save(); location.reload(); }).then(function (r) {
      cerrada();
      if (r) handleFile(key, r.archivo, { duration: r.duracion, recorded: true });
    }, function (e) { cerrada(); sinCamara(key, e.codigo, e); });
  }
  qsa('[data-grabar]', flow).forEach(function (b) {
    b.addEventListener('click', function () { grabar(b.getAttribute('data-grabar')); });
  });

  /* ---------- Talla sugerida ---------- */
  function suggestTalla() {
    var len = parseFloat(val('f-largo')), box = $('tallaSuggest'), span = box.querySelector('span'), btn = $('useSuggest');
    if (!(len >= 12 && len <= 35)) { box.classList.remove('show'); return; }
    var opts = qsa('#f-talla option', flow).map(function (o) { return o.value; }).filter(function (v) { return v && v !== 'Otra'; });
    // La talla de calzado suele quedar de 0.5 a 2.2 cm por encima del largo del pie
    // (mediana 1.3 cm en pedidos reales del sistema de diseño); sugerimos +1 cm.
    var target = Math.round((len + 1.0) * 2) / 2;
    box.classList.add('show');
    if (target < 21) { span.textContent = 'Para tallas menores a 21, elige «Otra talla» y te contactamos.'; btn.hidden = true; box.dataset.talla = 'Otra'; return; }
    var best = opts.reduce(function (a, b) { return Math.abs(b - target) < Math.abs(a - target) ? b : a; });
    span.textContent = 'Talla sugerida: ' + best + ' MX (el calzado suele medir cerca de 1 cm más que el pie). Si usas otra, elige la tuya.';
    btn.hidden = false; box.dataset.talla = best;
  }
  $('f-largo').addEventListener('input', function () { this.dataset.auto = '0'; suggestTalla(); });
  $('f-talla').addEventListener('change', function () { this.dataset.auto = '0'; });
  $('useSuggest').addEventListener('click', function () { $('f-talla').value = $('tallaSuggest').dataset.talla; $('f-talla').dataset.auto = '0'; save(); });

  /* ---------- Zonas de presión ---------- */
  var vistaDolor = 'planta', QUITADAS = {}; // QUITADAS: respuestas de una zona desmarcada, por si se toca otra vez
  function nombreDe(key) { return (S.pain[key] && S.pain[key].nombre) || ZONES[key].nombre; }
  function enPie(key, pie) { return !!(S.pain[key] && S.pain[key].pies && S.pain[key].pies[pie]); }
  function piesDe(key) { var d = enPie(key, 'der'), i = enPie(key, 'izq'); return d && i ? 'ambos' : d ? 'derecho' : i ? 'izquierdo' : ''; }
  function piesTexto(key) { var p = piesDe(key); return p === 'ambos' ? 'los dos pies' : p ? 'pie ' + p : 'falta decir en qué pie'; }
  // Del amarillo (leve) al rojo oscuro (fuerte), como en un mapa de calor.
  function colorDolor(n) {
    var a = n <= 5 ? [242, 169, 59] : [226, 74, 42], b = n <= 5 ? [226, 74, 42] : [158, 14, 30], t = n <= 5 ? (n - 1) / 4 : (n - 5) / 5;
    return 'rgb(' + a.map(function (x, i) { return Math.round(x + (b[i] - x) * t); }).join(',') + ')';
  }
  (function dibujarMapa() {
    var Z = window.ORTOSTEP_ZONAS || {};
    $('dolorDibujo').innerHTML = '<div class="dolor-tabs" role="tablist" aria-label="Vista del pie">' + VISTAS.map(function (v) {
      return '<button type="button" role="tab" id="dt-' + v.id + '" aria-controls="dv-' + v.id + '" data-vista="' + v.id + '">' + v.tab + '<span class="cuenta" hidden></span></button>';
    }).join('') + '</div>' + VISTAS.map(function (v) {
      var z = Z[v.id] || { alto: 460, zonas: {} };
      return '<div class="dolor-vista" role="tabpanel" id="dv-' + v.id + '" aria-labelledby="dt-' + v.id + '"><div class="dolor-pies">' + v.pies.map(function (p) {
        return '<figure class="dolor-pie' + (p === 'izq' ? ' espejo' : '') + '"><figcaption>Pie ' + PIES[p] + '</figcaption><div class="dolor-lienzo">' +
          '<img src="assets/img/pies/' + v.id + '.svg?v=20261220" width="200" height="' + z.alto + '" alt="" aria-hidden="true" draggable="false" />' +
          '<svg viewBox="0 0 200 ' + z.alto + '" role="group" aria-label="Zonas del pie ' + PIES[p] + '">' + Object.keys(z.zonas).map(function (k) {
            return '<path class="zona" data-zone="' + k + '" data-pie="' + p + '" tabindex="0" role="button" aria-pressed="false" aria-label="' + esc(ZONES[k].nombre) + ', pie ' + PIES[p] + '" d="' + z.zonas[k] + '"/>';
          }).join('') + '</svg></div></figure>';
      }).join('') + '</div><p class="dolor-nota-vista">' + v.nota + '</p></div>';
    }).join('');
    $('dolorLista').innerHTML = VISTAS.map(function (v) {
      return '<h4>' + v.tab + '</h4>' + Object.keys(ZONES).filter(function (k) { return ZONES[k].vista === v.id; }).map(function (k) {
        return '<div class="dolor-fila"><span>' + esc(ZONES[k].nombre) + '</span>' + botonesPie(k) + '</div>';
      }).join('');
    }).join('');
  })();
  function botonesPie(k) {
    return '<span class="dolor-lados">' + ['der', 'izq'].map(function (p) {
      return '<button type="button" class="chip" data-zone="' + k + '" data-pie="' + p + '" aria-pressed="' + enPie(k, p) + '" aria-label="' + esc(ZONES[k].nombre) + ', pie ' + PIES[p] + '">' + (p === 'der' ? 'Derecho' : 'Izquierdo') + '</button>';
    }).join('') + '</span>';
  }
  function verVista(id, enfocar) {
    vistaDolor = id;
    VISTAS.forEach(function (v) {
      var on = v.id === id, t = $('dt-' + v.id);
      t.setAttribute('aria-selected', on ? 'true' : 'false'); t.tabIndex = on ? 0 : -1;
      $('dv-' + v.id).hidden = !on;
      if (on && enfocar) t.focus();
    });
  }
  function syncZoneUI(key) {
    qsa('[data-zone="' + key + '"]', flow).forEach(function (el) {
      var on = enPie(key, el.getAttribute('data-pie'));
      el.classList.toggle('sel', on);
      el.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (el.classList.contains('zona')) el.style.setProperty('--dolor', on ? colorDolor(S.pain[key].nivel) : '');
    });
  }
  function pintarMarcadas() {
    var keys = Object.keys(S.pain).filter(function (k) { return ZONES[k]; });
    $('dolorMarcadas').innerHTML = keys.length ? '<strong>Marcaste:</strong> ' + keys.map(function (k) {
      return '<button type="button" class="dolor-marca" data-ver="' + k + '"><i style="background:' + colorDolor(S.pain[k].nivel) + '"></i>' + esc(nombreDe(k)) + ' · ' + piesTexto(k) + '</button>';
    }).join('') : 'Todavía no marcas ninguna zona.';
    VISTAS.forEach(function (v) {
      var c = $('dt-' + v.id).querySelector('.cuenta'), n = keys.filter(function (k) { return ZONES[k].vista === v.id; }).length;
      c.hidden = !n; c.textContent = n; c.setAttribute('aria-label', n + (n === 1 ? ' zona marcada' : ' zonas marcadas'));
    });
  }
  function toggleZone(key, pie) {
    var z = S.pain[key];
    if (!z) z = S.pain[key] = QUITADAS[key] || { desde: 'Menos de 1 mes', nivel: 5, cuando: [] };
    if (!z.pies) z.pies = {};
    z.pies[pie] = !z.pies[pie];
    if (!z.pies.der && !z.pies.izq) { QUITADAS[key] = z; delete S.pain[key]; }
    syncZoneUI(key); renderPainDetails(); hideAlert(); save();
  }
  function tocarZona(e) {
    var z = e.target.closest('[data-zone][data-pie]'); if (!z) return;
    var d = S.pain[z.getAttribute('data-zone')];
    if (d && d.nombre && !piesDe(z.getAttribute('data-zone')) && !$('painDetails').contains(z)) delete d.nombre; // señaló la parte exacta en el dibujo o la lista
    toggleZone(z.getAttribute('data-zone'), z.getAttribute('data-pie'));
  }
  $('dolorDibujo').addEventListener('click', function (e) {
    var t = e.target.closest('[data-vista]');
    if (t) verVista(t.getAttribute('data-vista')); else tocarZona(e);
  });
  $('dolorMarcadas').addEventListener('click', function (e) {
    var m = e.target.closest('[data-ver]'), c = m && $('pd-' + m.getAttribute('data-ver'));
    if (c) { c.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' }); c.focus({ preventScroll: true }); }
  });
  $('dolorDibujo').addEventListener('keydown', function (e) {
    var t = e.target.closest('[data-vista]');
    if (t && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      var i = VISTAS.map(function (v) { return v.id; }).indexOf(vistaDolor), n = VISTAS.length;
      e.preventDefault(); verVista(VISTAS[(i + (e.key === 'ArrowRight' ? 1 : n - 1)) % n].id, true);
    } else if (e.target.matches('.zona') && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); tocarZona(e); }
  });
  $('dolorLista').addEventListener('click', tocarZona);
  verVista('planta');
  // Prueba de movimiento opcional: versión fácil (1 video), completa (1 video por pierna) o
  // «No puedo hacer esta prueba» (por edad, molestias o equilibrio). Las tarjetas de subida solo se
  // muestran para la versión elegida. (Con la página anterior en caché, los botones no existen y
  // nada se rompe: al subir el video queda elegida su versión.)
  function pintarPrueba() {
    var b = $('sentadillaNo'); if (b) b.setAttribute('aria-pressed', S.prueba === 'no' ? 'true' : 'false');
    qsa('.opcion-prueba', flow).forEach(function (o) {
      o.setAttribute('aria-pressed', o.getAttribute('data-prueba') === S.prueba ? 'true' : 'false');
    });
    qsa('.upload-card[data-prueba]', flow).forEach(function (c) { c.hidden = c.getAttribute('data-prueba') !== S.prueba; });
    var ej = flow.querySelector('#pruebaMov .ejemplo'); if (ej) ej.hidden = S.prueba === 'no';
  }
  // Los videos de la otra versión se conservan (por si cambia de opinión), pero no se envían: ver seUsa.
  function elegirPrueba(op) {
    S.prueba = op;
    pintarPrueba();
    hideAlert(); save();
    var primera = op && op !== 'no' && flow.querySelector('.upload-card[data-prueba="' + op + '"]');
    if (primera && primera.scrollIntoView) primera.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  if ($('sentadillaNo')) $('sentadillaNo').addEventListener('click', function () { elegirPrueba(S.prueba === 'no' ? '' : 'no'); });
  qsa('.opcion-prueba', flow).forEach(function (o) {
    o.addEventListener('click', function () { elegirPrueba(o.getAttribute('data-prueba')); });
  });
  // Primero se pregunta si siente algo. Con «No, ninguna» el dibujo se esconde; si ya había zonas
  // marcadas no se borran (por si se equivocó de botón), pero no se envían.
  function pintarDolor() {
    $('painYes').setAttribute('aria-pressed', S.dolor === 'si' ? 'true' : 'false');
    $('painNone').setAttribute('aria-pressed', S.dolor === 'no' ? 'true' : 'false');
    $('dolorMapa').hidden = S.dolor !== 'si';
    $('dolorNota').hidden = S.dolor !== 'no';
  }
  function elegirDolor(v) { S.dolor = v; pintarDolor(); hideAlert(); save(); }
  $('painYes').addEventListener('click', function () { elegirDolor('si'); });
  $('painNone').addEventListener('click', function () { elegirDolor('no'); });
  function renderPainDetails() {
    var box = $('painDetails'), keys = Object.keys(S.pain).filter(function (k) { return ZONES[k]; });
    var foco = document.activeElement && box.contains(document.activeElement) ? document.activeElement : null;
    var volver = foco && foco.getAttribute('data-zone') && '[data-zone="' + foco.getAttribute('data-zone') + '"][data-pie="' + foco.getAttribute('data-pie') + '"]';
    pintarMarcadas();
    box.innerHTML = keys.map(function (k) {
      var d = S.pain[k];
      var chips = CUANDO.map(function (c) {
        return '<button type="button" class="chip" aria-pressed="' + (d.cuando.indexOf(c) >= 0) + '" data-cuando="' + esc(c) + '" data-zkey="' + k + '">' + esc(c) + '</button>';
      }).join('');
      return '<div class="pain-detail" id="pd-' + k + '" tabindex="-1" style="--dolor:' + colorDolor(d.nivel) + '">' +
        '<h4>' + esc(nombreDe(k)) + '</h4>' +
        '<div class="field"><span class="label">¿En qué pie?</span>' + botonesPie(k) + '</div>' +
        '<div class="fgrid two" style="margin-top:12px">' +
          '<div class="field"><label for="pd-desde-' + k + '">¿Desde cuándo lo sientes?</label>' +
            '<select id="pd-desde-' + k + '" data-pfield="desde" data-zkey="' + k + '">' +
              ['Menos de 1 mes', 'De 1 a 6 meses', 'De 6 meses a 1 año', 'Más de 1 año'].map(function (o) {
                return '<option' + (d.desde === o ? ' selected' : '') + '>' + o + '</option>';
              }).join('') +
            '</select></div>' +
          '<div class="field"><label for="pd-nivel-' + k + '">¿Qué tan fuerte es? <span class="range-val" data-rval="' + k + '">' + d.nivel + '</span> / 10</label>' +
            '<input id="pd-nivel-' + k + '" type="range" min="1" max="10" step="1" value="' + d.nivel + '" data-pfield="nivel" data-zkey="' + k + '" />' +
            '<div class="dolor-escala" aria-hidden="true"><span>Leve</span><span>Muy fuerte</span></div></div>' +
        '</div>' +
        '<div class="field" style="margin-top:12px"><span class="label">¿Cuándo lo sientes más?</span><div class="mini-chips">' + chips + '</div></div>' +
      '</div>';
    }).join('');
    if (volver) { var el = box.querySelector(volver); if (el) el.focus({ preventScroll: true }); }
  }
  $('painDetails').addEventListener('click', tocarZona);
  $('painDetails').addEventListener('input', function (e) {
    var el = e.target, k = el.getAttribute('data-zkey'), f = el.getAttribute('data-pfield');
    if (!k || !f || !S.pain[k]) return;
    S.pain[k][f] = f === 'nivel' ? +el.value : el.value;
    if (f === 'nivel') {
      $('painDetails').querySelector('[data-rval="' + k + '"]').textContent = el.value;
      $('pd-' + k).style.setProperty('--dolor', colorDolor(+el.value));
      syncZoneUI(k); pintarMarcadas();
    }
  });
  $('painDetails').addEventListener('change', function (e) {
    var el = e.target, k = el.getAttribute('data-zkey'), f = el.getAttribute('data-pfield');
    if (k && f && S.pain[k]) S.pain[k][f] = f === 'nivel' ? +el.value : el.value;
  });
  $('painDetails').addEventListener('click', function (e) {
    var ch = e.target.closest('[data-cuando]'); if (!ch) return;
    var k = ch.getAttribute('data-zkey'), c = ch.getAttribute('data-cuando');
    var arr = S.pain[k].cuando, i = arr.indexOf(c);
    if (i >= 0) arr.splice(i, 1); else arr.push(c);
    ch.setAttribute('aria-pressed', i >= 0 ? 'false' : 'true');
    save();
  });

  /* ---------- Salud: «Ninguna» es excluyente ---------- */
  qsa('input[name="salud"]', flow).forEach(function (c) {
    c.addEventListener('change', function () {
      if (!c.checked) return;
      if (c.id === 'saludNinguna') qsa('input[name="salud"]', flow).forEach(function (o) { if (o !== c) o.checked = false; });
      else $('saludNinguna').checked = false;
    });
  });

  /* ---------- Uso ---------- */
  function syncUso() {
    var u = checkedVal('uso');
    $('usoDeporte').classList.toggle('show', u === 'Deporte');
    $('usoTrabajo').classList.toggle('show', u === 'Trabajo');
    $('usoTrabajo2').classList.toggle('show', checkedVal('uso2') === 'Trabajo'); // 2.º par del 2x1, si es Clásica
  }
  qsa('input[name="uso"], input[name="uso2"]', flow).forEach(function (r) { r.addEventListener('change', syncUso); });

  /* ---------- Códigos de promoción ---------- */
  function sbHeaders(extra) {
    var h = { apikey: C.supabaseAnonKey };
    if (/^eyJ/.test(C.supabaseAnonKey)) h.Authorization = 'Bearer ' + C.supabaseAnonKey;
    Object.keys(extra || {}).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }
  function rpc(fn, body) {
    var tope, limite = new Promise(function (_, rej) { tope = setTimeout(function () { rej(new Error('El servidor no respondió')); }, 60000); });
    var pedido = fetch(SB_URL + '/rest/v1/rpc/' + fn, {
      method: 'POST', headers: sbHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body)
    }).then(function (r) {
      return r.text().then(function (t) {
        if (!r.ok) { var e = new Error('Servidor ' + r.status + ': ' + t.slice(0, 200)); e.cuerpo = t; throw e; }
        return t ? JSON.parse(t) : null;
      });
    });
    function listo() { clearTimeout(tope); }
    pedido.then(listo, listo);
    return Promise.race([pedido, limite]);
  }
  function paintCupon() {
    var msg = $('cuponMsg'), c = S.cupon, fijo = productoDelCodigo();
    msg.className = 'cupon-msg';
    if (!c) { msg.textContent = ''; }
    else if (c.valid === true && c.amazon === true) { msg.classList.add('ok'); msg.textContent = 'Es el código de tu pedido de Amazon: tu compra ya está pagada y aquí no pagas nada. Se aplica al enviar tu pedido.'; }
    else if (c.valid === true) { msg.classList.add('ok'); msg.textContent = 'Código válido: tu pedido es de cortesía y no tienes que pagar nada. Se aplica al enviarlo.' + (fijo ? ' Es solo para ' + PRODUCTS[fijo].name + '.' : ''); }
    else if (c.valid === false) { msg.classList.add('err'); msg.textContent = 'Ese código no es válido, ya se usó o venció. Revísalo e inténtalo de nuevo.'; }
    else { msg.classList.add('ok'); msg.textContent = 'Anotamos tu código ' + c.code + '. Lo validamos al confirmar tu pedido por WhatsApp.'; }
    // Un código de una sola plantilla deja el pedido en esa plantilla (setProduct vuelve a pintar todo).
    if (fijo && fijo !== S.product) setProduct(fijo);
    else pintarPromo(); // con cortesía es 1 par: el 2x1 se deshabilita (sin borrar la elección) y cambian los totales
  }
  function paintTotals() {
    var p = PRODUCTS[S.product], free = cortesiaValida(), p2 = par2(), amz = esAmazon();
    var enPromo = promoVigente() && PROMO.indexOf(S.product) >= 0;
    // 2x1: se cobra el par más caro y el otro va como «Gratis».
    var cobra = p, regalo = null;
    if (p2) { if (PRODUCTS[p2].price > p.price) { cobra = PRODUCTS[p2]; regalo = p; } else regalo = PRODUCTS[p2]; }
    $('totProd').textContent = cobra.name;
    $('totPrecio').textContent = amz ? 'Pagado en Amazon' : money(cobra.price);
    $('totPar2Row').hidden = !regalo;
    if (regalo) $('totPar2').textContent = regalo.name + ' · 2x1 de apertura';
    $('totDescRow').hidden = !free || amz;
    $('totDesc').textContent = '−' + money(p.price);
    $('totEnvio').textContent = amz ? 'Incluido' : 'Gratis';
    var sinCodigoAmz = !amz && modoAmazon();
    $('totTotal').textContent = sinCodigoAmz ? 'Por confirmar' : money(totalPedido(p2)) + ' MXN';
    if (sinCodigoAmz) $('totPrecio').textContent = 'Compra de Amazon';
    $('pagoHint').textContent = amz ? 'Tu compra de Amazon ya está pagada: aquí no pagas nada. Tu pedido es de 1 par.'
      : sinCodigoAmz ? 'Todavía no podemos confirmar el código de tu pedido de Amazon. No pagues nada aquí: al enviar lo revisamos otra vez.'
      : free
      ? 'Tu código cubre todo el pedido: no tienes que pagar nada.' + (enPromo ? ' Con código de cortesía es 1 par: el 2x1 no se combina.' : '')
      : (p2 ? '2x1 de apertura: 2 pares por ' + money(totalPedido(p2)) + ' MXN. ' : '') +
        (S.cupon && S.cupon.valid == null ? 'Si tu código es válido, tu pedido sale gratis' + (enPromo ? ' (con código es 1 par: el 2x1 no se combina)' : '') + '. ' : '') + (PAGOS
          ? 'Al enviar tu pedido puedes pagar en línea o por transferencia.'
          : 'Al enviar tu pedido, avísanos por WhatsApp con tu folio y te mandamos las opciones de pago.');
  }
  function codigoEscrito() { return limpiarCodigo(val('f-cupon')); }
  // ¿Sirve el código? → { valid, producto, amazon }. Pregunta a validar_cupon_v2 (schema_v12_amazon.sql), que además dice
  // para qué plantilla es y si es de un pedido de Amazon. Si la base todavía no la tiene, pregunta a validar_cupon (v7),
  // que solo dice sí o no: así la página no se descompone antes de ejecutar la v12. Sin conexión, falla.
  var sinV2 = false;
  function revisarCodigo(code) {
    // v1: la base vieja no dice la plantilla ni si es de Amazon (sinDetalle).
    function v1() { return rpc('validar_cupon', { p_codigo: code }).then(function (ok) { return { valid: ok === true, producto: null, amazon: false, sinDetalle: true }; }); }
    if (sinV2) return v1();
    return rpc('validar_cupon_v2', { p_codigo: code }).then(function (r) {
      var ok = !!r && r.valido === true;
      return { valid: ok, producto: ok && PRODUCTS[r.producto] ? r.producto : null, amazon: ok && r.amazon === true };
    }, function (err) {
      // PostgREST contesta 404 (PGRST202) si la función no existe, y 403 (42501) si la página no tiene permiso de usarla.
      if (!/PGRST202|42501|^Servidor 40[34]/.test(String(err && err.message) + ' ' + String(err && err.cuerpo || ''))) throw err;
      sinV2 = true;
      return v1();
    });
  }
  $('f-cupon').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); if (!this.readOnly) $('btnCupon').click(); } });
  // Si lo cambia o lo borra después de aplicarlo, el total vuelve al precio normal hasta que aplique el nuevo.
  $('f-cupon').addEventListener('input', function () { if (S.cupon && codigoEscrito() !== S.cupon.code) { S.cupon = null; paintCupon(); save(); } });
  $('btnCupon').addEventListener('click', function () {
    if (modoAmazon() && codigoEscrito()) { // «Quitar»: el código de un pedido de Amazon solo se quita a propósito
      if (!window.confirm(esAmazon() ? '¿Quitar el código de tu pedido de Amazon? Sin él, tu pedido no queda ligado a tu compra de Amazon.'
        : '¿Quitar el código de tu liga? Sin él, tu pedido se registra aquí como un pedido normal, con su precio.')) return;
      $('f-cupon').value = ''; S.cupon = null; ligaEstado = ''; codigoLiga = ''; olvidarCodigoLiga(); paintCupon(); save();
      return;
    }
    aplicarCodigo(false);
  });
  // desdeLiga: el código llegó en la liga (?codigo=); si no sirve o no se pudo revisar, se avisa también en la portada.
  function aplicarCodigo(desdeLiga) {
    var code = codigoEscrito();
    var btn = $('btnCupon');
    if (!code) { S.cupon = null; paintCupon(); return; }
    // «2x1» no es un código: la promo se aplica sola. No se pregunta al servidor (diría «no es válido»).
    // Solo el texto completo: un código de cortesía que empiece con 2X1 (por ejemplo 2X1AMIGOS) sí se revisa.
    if (/^(PROMO)?2X1(DE)?(APERTURA)?$/.test(code) || /^\s*2\s*×\s*1\s*$/.test(val('f-cupon'))) {
      $('f-cupon').value = ''; S.cupon = null; paintCupon(); save();
      var aviso = $('cuponMsg'), vig = promoVigente();
      aviso.className = 'cupon-msg' + (vig ? ' ok' : '');
      aviso.textContent = !vig ? 'El 2x1 de apertura ya terminó.'
        : PROMO.indexOf(S.product) >= 0 ? 'El 2x1 de apertura se aplica solo, sin código: tu segundo par lo eliges arriba, junto al producto.'
        : 'El 2x1 de apertura se aplica solo, sin código, en Plantilla Clásica y Plantilla Deportiva.';
      if (avisoCodigo) { avisoCodigo = false; hideAlert(); }
      return;
    }
    if (!ONLINE) { S.cupon = { code: code, valid: null }; paintCupon(); save(); return; }
    btn.disabled = true; btn.textContent = 'Revisando…';
    if (desdeLiga) ligaEstado = 'revisando';
    revisarCodigo(code).then(function (r) {
      if (codigoEscrito() !== code) return; // lo cambió mientras se revisaba
      // La liga (?codigo=) solo sirve para los códigos de pedidos de Amazon: una liga con otro código (por ejemplo, una
      // cortesía que alguien compartió) no lo aplica solo. Ese código se puede escribir a mano en el paso 8.
      var sirve = r.valid && (!desdeLiga || r.amazon === true);
      S.cupon = { code: code, valid: sirve, producto: sirve ? r.producto : null, amazon: sirve && r.amazon };
      if (desdeLiga) { S.cupon.liga = true; ligaEstado = sirve ? 'ok' : 'no'; }
      if (code === codigoLiga) olvidarCodigoLiga(); // ya quedó revisado y guardado con el avance
      btn.disabled = false;
      paintCupon(); save();
      if (avisoCodigo) { avisoCodigo = false; hideAlert(); }
    }).catch(function () {
      if (codigoEscrito() !== code) return;
      if (desdeLiga) ligaEstado = 'error';
      btn.disabled = false;
      if (S.cupon) { paintCupon(); return; } // ya lo habíamos revisado; al enviar se revisa otra vez
      pintarCodigo();
      var msg = $('cuponMsg'); msg.className = 'cupon-msg err';
      msg.textContent = 'No pudimos revisar el código en este momento. Revisa tu conexión e inténtalo de nuevo.';
    }).then(function () { btn.disabled = false; pintarCodigo(); });
  }
  // Al terminar de leer el avance guardado: el código de la liga va al campo y se revisa (manda sobre uno anterior).
  function ponerCodigoLiga() {
    if (!codigoLiga) return;
    if (S.cupon && S.cupon.code !== codigoLiga) { S.cupon = null; paintCupon(); }
    $('f-cupon').value = codigoLiga;
    // Un envío anterior quedó en duda y pudo gastar este código: no se vuelve a preguntar (decide crear_pedido).
    if (S.dudoso && S.cupon) { olvidarCodigoLiga(); save(); return; }
    save();
    aplicarCodigo(true);
  }
  // Sin conexión al llegar: se intenta otra vez al volver la conexión o al empezar el escaneo.
  function reintentarLiga() {
    if (ligaEstado === 'error' && codigoLiga && codigoEscrito() === codigoLiga && !$('btnCupon').disabled) aplicarCodigo(true);
  }
  window.addEventListener('online', reintentarLiga);

  /* ---------- Resumen ---------- */
  var ICON_OK = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5"/></svg>';
  var ICON_MISS = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/></svg>';
  function li(ok, html, step) {
    return '<li class="' + (ok ? '' : 'miss') + '">' + (ok ? ICON_OK : ICON_MISS) + '<span>' + html + '</span>' +
      (step ? '<button type="button" class="edit" data-goto="' + step + '">Editar</button>' : '') + '</li>';
  }
  function gatherHealth() { return qsa('input[name="salud"]:checked', flow).map(function (c) { return c.value; }); }
  function saludTexto(l) { return l[0] === $('saludNinguna').value ? 'nada que señalar' : l.join(', '); }
  function countAccepted(keys) { return keys.filter(accepted).length; }
  function textoMedidas() {
    var d = medidaDe('derecho'), i = medidaDe('izquierdo');
    function t(m) { return m ? (m.largo_mm / 10).toFixed(1) + ' × ' + (m.ancho_mm / 10).toFixed(1) + ' cm' : 'sin medir'; }
    if (!d && !i) return val('f-largo') ? 'largo ' + val('f-largo') + ' cm (a mano)' : 'sin medir';
    return 'der ' + t(d) + ', izq ' + t(i) + ' (hoja ' + ((d || i).hoja) + ')';
  }
  function medidaParaEnvio(lado) {
    var m = medidaDe(lado);
    if (!m) { var meta = S.files[MEDIDAS[lado]]; return meta && meta.medida ? { ok: false, motivo: meta.medida.motivo || 'sin medición' } : null; }
    var c = {}; Object.keys(m).forEach(function (k) { if (k !== 'overlay') c[k] = m[k]; });
    return c;
  }
  function textoPrueba() {
    if (S.prueba === 'no') return 'no la pudiste hacer';
    if (S.prueba === 'facil') return accepted('sentadilla') ? 'fácil, lista' : 'fácil, falta el video';
    if (S.prueba === 'completa') return 'completa, ' + countAccepted(PRUEBA_KEYS.completa) + ' de 2 videos';
    return 'falta elegir';
  }
  // Uso y calzado en una línea, para el resumen y el texto del modo WhatsApp.
  function textoActividad(a) {
    return 'Uso: ' + (a.uso || '—') + (a.deporte ? ' · ' + a.deporte + (a.frecuencia ? ', ' + a.frecuencia.toLowerCase() : '') : '') +
      (a.horas_de_pie ? ' · ' + a.horas_de_pie.toLowerCase() + ' de pie' : '') + (a.calzado ? ' · Calzado ' + a.calzado.toLowerCase() : '') +
      (a.marca_modelo ? ' · Usa ' + a.marca_modelo : '');
  }
  function buildSummary() {
    var it = [], p = PRODUCTS[S.product], p2 = par2();
    it.push(li(true, !p2 ? '<strong>' + esc(p.name) + '</strong> · ' + esc(esAmazon() ? '1 par, pagado en Amazon' : modoAmazon() ? '1 par, compra de Amazon' : priceText(S.product))
      : (p2 === S.product ? '<strong>' + esc(nombrePares(S.product, p2)) + '</strong> (2x1 de apertura)'
        : '<strong>2 pares (2x1 de apertura): ' + esc(nombrePares(S.product, p2)) + '</strong>') + ' · pagas ' + esc(money(totalPedido(p2))) + ' MXN'));
    if (esCalzado(S.product)) { var col = checkedVal('upper-color'); it.push(li(!!col, 'Color: ' + esc(col || 'sin elegir (elígelo arriba)'))); }
    it.push(li(validate(1).length === 0, 'Datos: ' + esc(val('f-nombre') || '—') + (val('f-edad') ? ', ' + esc(val('f-edad')) + ' años' : '') + (val('f-peso') ? ' · ' + esc(val('f-peso')) + ' kg' : '') + (val('f-estatura') ? ' · ' + esc(val('f-estatura')) + ' cm' : ''), 1));
    it.push(li(validate(2).length === 0, 'Pies: ' + esc(textoMedidas()) + ' · ' + countAccepted(['scan-derecho', 'scan-izquierdo']) + ' de 2 videos · Talla ' + esc(val('f-talla') || '—') + ' · Arco: ' + esc(checkedVal('arco') || '—'), 2));
    it.push(li(validate(3).length === 0, 'Fotos: ' + countAccepted(PHOTOS.map(function (x) { return x.key; })) + ' de 7', 3));
    it.push(li(validate(4).length === 0, 'Videos caminando: ' + countAccepted(['marcha', 'marcha-lateral']) + ' de 2 · Prueba de movimiento: ' + textoPrueba(), 4));
    var pz = Object.keys(S.pain).map(function (k) { return nombreDe(k) + ', ' + piesTexto(k) + ' (' + S.pain[k].nivel + '/10)'; }).join('; ');
    it.push(li(validate(5).length === 0, 'Zonas de presión: ' + esc(S.dolor === 'no' ? 'sin incomodidad' : (pz || 'sin zonas marcadas')), 5));
    var salud = gatherHealth();
    it.push(li(validate(6).length === 0, 'Datos para tu comodidad: ' + esc(salud.length ? saludTexto(salud) : 'sin responder'), 6));
    var uso = checkedVal('uso'), e7 = validate(7).length, e2 = erroresPar2().length;
    it.push(li(e7 === e2, 'Uso: ' + esc(uso || '—') + (!esCalzado(S.product) && val('f-calzado-tipo') ? ' · Calzado ' + esc(val('f-calzado-tipo').toLowerCase()) : '') + (checkedVal('ancho') ? ' · Ancho ' + esc(checkedVal('ancho').toLowerCase()) : '') + (p2 === S.product ? ' (para tus 2 pares)' : ''), 7));
    if (p2 && p2 !== S.product) it.push(li(e2 === 0, 'Tu segundo par (' + esc(PRODUCTS[p2].name) + '): ' + esc(textoActividad(actividadPar2(p2))), 7));
    $('resumenExpediente').innerHTML = it.join('');
    paintTotals();
    $('btnEnviarText').textContent = ONLINE ? 'Enviar mis datos y confirmar pedido' : 'Continuar para enviar por WhatsApp';
    $('submitNote').textContent = ONLINE
      ? 'Subimos todos tus datos (videos, fotos y respuestas) a nuestro sistema privado. No cierres esta página mientras se envía.'
      : 'En el siguiente paso abrimos WhatsApp con tu resumen ya escrito; ahí nos adjuntas tus videos y fotos.';
  }
  $('resumenExpediente').addEventListener('click', function (e) {
    var b = e.target.closest('[data-goto]'); if (b) goTo(+b.getAttribute('data-goto'));
  });

  /* ---------- Datos del pedido ---------- */
  // Lo que lee el worker en datos.actividad (worker/…/ficha.py): es la del 1.er par.
  function actividadPar1() {
    var uso = checkedVal('uso');
    return {
      uso: uso, deporte: uso === 'Deporte' ? val('f-deporte') : null, frecuencia: uso === 'Deporte' ? val('f-deporte-frec') : null,
      horas_de_pie: uso === 'Trabajo' ? val('f-horas-pie') : null,
      calzado: esCalzado(S.product) ? null : val('f-calzado-tipo'), ancho: checkedVal('ancho'), marca_modelo: val('f-marca-modelo')
    };
  }
  // 2.º par del 2x1: con dos pares iguales, las mismas respuestas; si es distinto, las preguntas extra del paso 7 (el ancho es el mismo pie).
  function actividadPar2(p2) {
    var a = actividadPar1();
    if (p2 === S.product) return a;
    if (p2 === 'deportiva') {
      return { uso: 'Deporte', deporte: val('f-deporte-2'), frecuencia: val('f-deporte-frec-2'), horas_de_pie: null,
        calzado: val('f-calzado-tipo-2'), ancho: a.ancho, marca_modelo: val('f-marca-modelo-2') };
    }
    var uso2 = checkedVal('uso2');
    return { uso: uso2, deporte: null, frecuencia: null, horas_de_pie: uso2 === 'Trabajo' ? val('f-horas-pie-2') : null,
      calzado: val('f-calzado-tipo-2'), ancho: a.ancho, marca_modelo: val('f-marca-modelo-2') };
  }
  // p2: el 2.º par que se manda (por omisión, el de ahora). Al enviar se fija al tocar «Enviar»: si la promo
  // termina mientras suben los videos, decide el servidor (responde PROMO_2X1_TERMINO).
  function buildDatos(p2) {
    if (p2 === undefined) p2 = par2();
    var d = {
      producto: S.product, producto_nombre: PRODUCTS[S.product].name, precio_lista: PRODUCTS[S.product].price,
      color: esCalzado(S.product) ? checkedVal('upper-color') : null,
      nombre: val('f-nombre'), edad: +val('f-edad'), sexo: val('f-sexo'), peso_kg: +val('f-peso'), estatura_cm: +val('f-estatura'),
      correo: val('f-correo'), whatsapp: phone10(),
      medidas: { largo_pie_cm: val('f-largo') ? +val('f-largo') : null, talla_mx: val('f-talla'), arco: checkedVal('arco') },
      medicion_pie: { derecho: medidaParaEnvio('derecho'), izquierdo: medidaParaEnvio('izquierdo') },
      prueba_movimiento: { no: 'no la pudo hacer', facil: 'fácil (dos piernas, 1 video)', completa: 'completa (1 video por pierna)' }[S.prueba] || 'sin elegir',
      revision_postura: ['marcha', 'marcha-lateral'].concat(PRUEBA_KEYS[S.prueba] || []).reduce(function (o, k) {
        var m = S.files[k];
        if (!m || !m.postura) { o[k] = null; return o; }
        var c = {}; Object.keys(m.postura).forEach(function (x) { if (x !== 'vista') c[x] = m.postura[x]; });
        c.comprobaciones = m.revision || [];
        o[k] = c; return o;
      }, {}),
      dolor: S.dolor !== 'si' ? 'sin dolor' : Object.keys(S.pain).map(function (k) {
        var d = S.pain[k]; return { zona: ZONES[k].zona, detalle: nombreDe(k), pie: piesDe(k), desde: d.desde, intensidad: d.nivel, cuando: d.cuando };
      }),
      salud: gatherHealth(), salud_nota: val('f-salud-otro'),
      actividad: actividadPar1(),
      objetivo: val('f-objetivo'),
      // Con Amazon no va: se envía a la dirección de la compra en Amazon (Easy Ship).
      entrega: modoAmazon() ? null : { calle: val('f-dir-calle'), colonia: val('f-dir-colonia'), cp: val('f-dir-cp'), ciudad: val('f-dir-ciudad'), estado: val('f-dir-estado'), referencias: val('f-dir-ref') },
      cupon: S.cupon ? S.cupon.code : null,
      revision_capturas: FILE_ORDER.reduce(function (o, k) {
        var m = S.files[k]; if (m && seUsa(k)) o[k] = { nivel: m.level, detalle: m.info, observaciones: m.level === 'ok' ? [] : m.msgs }; return o;
      }, {}),
      consentimiento: { aceptado: true, fecha: new Date().toISOString() },
      navegador: navigator.userAgent
    };
    // Contrato con crear_pedido (schema_v10_2x1_apertura.sql): solo va si aplica el 2x1. El servidor revisa la
    // vigencia y la cortesía, cobra el más caro y crea el pedido del 2.º par con su propio folio.
    if (p2) d.segundo_par = { producto: p2, producto_nombre: PRODUCTS[p2].name, actividad: actividadPar2(p2) };
    return d;
  }
  function buildText() {
    var d = buildDatos(), L = [], dos = d.segundo_par;
    L.push('PEDIDO ORTOSTEP');
    if (dos) L.push('Producto: 2 pares, 2x1 de apertura · 1.er par: ' + d.producto_nombre + ' · 2.º par: ' + dos.producto_nombre);
    else L.push('Producto: ' + d.producto_nombre + ' (' + money(d.precio_lista) + ' MXN)' + (d.color ? ' · Color: ' + d.color : ''));
    L.push('Total: ' + money(totalPedido(dos ? dos.producto : '')) + ' MXN' + (dos ? ' por los 2 pares (el precio del más caro)' : '') + (d.cupon ? ' (si mi código es válido: $0, 1 par)' : ''));
    if (d.cupon) L.push('Código de promoción: ' + d.cupon);
    L.push('');
    L.push('DATOS');
    L.push(d.nombre + ' · ' + d.edad + ' años · ' + d.sexo);
    L.push('Peso ' + d.peso_kg + ' kg · Estatura ' + d.estatura_cm + ' cm');
    L.push('Correo: ' + d.correo + ' · WhatsApp: ' + d.whatsapp);
    L.push('');
    L.push('MEDIDAS');
    L.push('Talla MX: ' + d.medidas.talla_mx + (d.medidas.largo_pie_cm ? ' · Largo del pie: ' + d.medidas.largo_pie_cm + ' cm' : '') + ' · Arco: ' + d.medidas.arco);
    ['derecho', 'izquierdo'].forEach(function (lado) {
      var m = d.medicion_pie[lado];
      if (m && m.ok) L.push('Pie ' + lado + ': largo ' + m.largo_mm + ' mm, ancho ' + m.ancho_mm + ' mm, 1.ª cabeza metatarsal al ' + Math.round(m.mtp1_pct * 100) + ' % del largo (hoja ' + m.hoja + ', confianza ' + m.confianza + ')');
      else L.push('Pie ' + lado + ': sin medición automática');
    });
    L.push('');
    L.push('ZONAS DE PRESIÓN O INCOMODIDAD');
    if (d.dolor === 'sin dolor') L.push('Sin incomodidad.');
    else d.dolor.forEach(function (z) { L.push('- ' + z.detalle + ' (' + (z.pie === 'ambos' ? 'los dos pies' : 'pie ' + z.pie) + '): ' + z.intensidad + '/10, ' + z.desde.toLowerCase() + (z.cuando.length ? ', más ' + z.cuando.join(', ').toLowerCase() : '')); });
    L.push('');
    L.push('DATOS PARA MI COMODIDAD');
    L.push(saludTexto(d.salud));
    if (d.salud_nota) L.push('Nota: ' + d.salud_nota);
    L.push('');
    L.push('ACTIVIDAD Y CALZADO');
    var a = d.actividad;
    L.push('Uso: ' + a.uso + (a.deporte ? ' · ' + a.deporte + (a.frecuencia ? ', ' + a.frecuencia : '') : '') + (a.horas_de_pie ? ' · ' + a.horas_de_pie + ' de pie' : ''));
    L.push((a.calzado ? 'Calzado: ' + a.calzado + ' · ' : '') + 'Ancho: ' + a.ancho + (a.marca_modelo ? ' · Usa: ' + a.marca_modelo : ''));
    if (dos && dos.producto === d.producto) L.push('2.º par (' + dos.producto_nombre + '): igual al primero, con las mismas respuestas.');
    else if (dos) {
      var a2 = dos.actividad;
      L.push('2.º par (' + dos.producto_nombre + '): uso ' + a2.uso + (a2.deporte ? ' · ' + a2.deporte + (a2.frecuencia ? ', ' + a2.frecuencia : '') : '') + (a2.horas_de_pie ? ' · ' + a2.horas_de_pie + ' de pie' : '') +
        ' · Calzado: ' + a2.calzado + (a2.marca_modelo ? ' · Usa: ' + a2.marca_modelo : ''));
    }
    L.push('');
    L.push('OBJETIVO');
    L.push(d.objetivo);
    L.push('');
    L.push('ENTREGA');
    var e = d.entrega;
    L.push(!e ? 'A la dirección de mi compra en Amazon' : e.calle + ', col. ' + e.colonia + ', CP ' + e.cp + ', ' + e.ciudad + ', ' + e.estado + (e.referencias ? '. Ref: ' + e.referencias : ''));
    L.push('');
    L.push('ARCHIVOS (los adjunto en este chat)');
    enviables().forEach(function (k) { L.push('- ' + RULES[k].label + (S.files[k].level === 'warn' ? ' (con observaciones)' : '')); });
    if (S.prueba === 'no') L.push('- Prueba de movimiento: no la pude hacer');
    L.push('');
    L.push('Acepté el aviso de privacidad y los términos.');
    return L.join('\n');
  }

  /* ---------- Envío ---------- */
  function extFor(file, key) {
    var m = /\.([a-z0-9]{2,5})$/i.exec(file.name || '');
    if (m) return m[1].toLowerCase();
    var t = file.type || '';
    if (t.indexOf('mp4') >= 0) return 'mp4';
    if (t.indexOf('webm') >= 0) return 'webm';
    if (t.indexOf('quicktime') >= 0) return 'mov';
    if (t.indexOf('png') >= 0) return 'png';
    if (t.indexOf('heic') >= 0) return 'heic';
    return RULES[key].type === 'image' ? 'jpg' : 'mp4';
  }
  function uploadOnce(path, file, onProgress, ctype) {
    return new Promise(function (res, rej) {
      // Sin señal, algunos celulares no marcan error y la subida se queda esperando. Se corta por falta de
      // avance, no por tiempo total, para no cortar una subida lenta que sí avanza.
      var xhr = new XMLHttpRequest(), vigila;
      function avanza() {
        clearTimeout(vigila);
        vigila = setTimeout(function () { xhr.abort(); rej(new Error('La subida dejó de avanzar')); }, 45000);
      }
      xhr.open('POST', SB_URL + '/storage/v1/object/' + BUCKET + '/' + path);
      var h = sbHeaders({ 'x-upsert': 'false', 'Content-Type': ctype, 'cache-control': '3600' });
      Object.keys(h).forEach(function (k) { xhr.setRequestHeader(k, h[k]); });
      xhr.upload.onprogress = function (e) { avanza(); if (e.lengthComputable) onProgress(e.loaded); };
      xhr.onloadend = function () { clearTimeout(vigila); };
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) return res();
        if (/Duplicate|already exists/i.test(xhr.responseText)) return res(); // ya se había subido
        rej(new Error('Error ' + xhr.status + ' al subir'));
      };
      xhr.onerror = function () { rej(new Error('Sin conexión')); };
      avanza();
      xhr.send(file);
    });
  }
  function uploadRetry(path, file, onProgress, tries, ctype) {
    return uploadOnce(path, file, onProgress, ctype).catch(function (err) {
      if (tries <= 1) throw err;
      return new Promise(function (r) { setTimeout(r, 1500); }).then(function () { return uploadRetry(path, file, onProgress, tries - 1, ctype); });
    });
  }
  function showPanel(id) {
    flowMain.style.display = id ? 'none' : '';
    ['flowSend', 'flowDone', 'flowManual'].forEach(function (p) { $(p).classList.toggle('show', p === id); });
    flow.scrollTo({ top: 0 });
    var h = id && $(id).querySelector('h2');
    if (h) setTimeout(function () { h.focus({ preventScroll: true }); }, 30);
  }

  // Mientras se envía, el navegador pregunta antes de salir.
  function avisarSalida(e) { e.preventDefault(); e.returnValue = ''; }
  // El mensaje de la base cuando el código es de otra plantilla, sin la marca CODIGO_OTRO_PRODUCTO (schema_v12_amazon.sql):
  // «El código de tu pedido es para Plantilla Clásica. Elige Plantilla Clásica y envía tu pedido otra vez.» '' si es otro error.
  function mensajeOtroProducto(err) {
    var t = String(err && err.cuerpo || '') + ' ' + String(err && err.message || '');
    if (t.indexOf('CODIGO_OTRO_PRODUCTO') < 0) return '';
    var m = '';
    try { m = String(JSON.parse(err.cuerpo).message || ''); } catch (e) { /* no era JSON */ }
    if (m.indexOf('CODIGO_OTRO_PRODUCTO') < 0) m = (/CODIGO_OTRO_PRODUCTO[^"]*/.exec(t) || [''])[0];
    m = m.replace(/^[\s\S]*?CODIGO_OTRO_PRODUCTO:?\s*/, '').trim();
    return m ? m.charAt(0).toUpperCase() + m.slice(1)
      : 'El código de tu pedido es para otra plantilla. Elige la plantilla de tu código y envía tu pedido otra vez.';
  }
  function submitOnline() {
    if (S.sending) return;
    if (!S.orderId) S.orderId = uuid();
    save();
    // 2.º par del 2x1 que se manda. Si la promo terminó en el celular durante un intento anterior, se manda el que
    // ya tenía (o el del envío en duda) y decide el servidor: si de verdad terminó, contesta PROMO_2X1_TERMINO sin
    // registrar nada. Con cortesía también va el que tenía elegido (ver par2ConCortesia).
    // Con el código de un pedido de Amazon: siempre 1 par, sin pago y sin WhatsApp (Amazon le avisa al comprador). En modo
    // Amazon sin código válido solo se llega aquí con un envío anterior en duda: tampoco se le pide pagar aquí.
    var amz = modoAmazon();
    var p2Envio = amz ? '' : par2() || (!promoVigente() ? par2DelDudoso() : '') || par2ConCortesia() ||
      (!promoVigente() && !cortesiaValida() && PROMO.indexOf(par2Prometido) >= 0 ? par2Prometido : '');
    S.sending = true;
    $('flowClose').style.visibility = 'hidden'; // a medio envío no se sale
    window.addEventListener('beforeunload', avisarSalida);
    showPanel('flowSend');
    $('sendRetry').hidden = true;
    $('sendTitle').textContent = 'Enviando tu pedido…';
    var keys = enviables();
    var total = keys.reduce(function (s, k) { return s + FILES[k].size; }, 0) || 1, doneBytes = 0;
    function paint(extra, label) {
      var pct = Math.min(99, Math.round((doneBytes + extra) / total * 100));
      $('sendBar').style.width = pct + '%';
      $('sendStatus').textContent = label + ' · ' + pct + '%';
    }
    var huella = '', registrando = false;
    var chain = Promise.resolve();
    keys.forEach(function (k, i) {
      chain = chain.then(function () {
        var file = FILES[k];
        if (S.uploaded[k]) { doneBytes += file.size; return; }
        var path = S.orderId + '/' + k + (S.files[k].rev ? '-' + S.files[k].rev : '') + '.' + extFor(file, k);
        var label = 'Subiendo ' + (i + 1) + ' de ' + keys.length + ': ' + RULES[k].label.toLowerCase();
        paint(0, label);
        var ctype = file.type || (RULES[k].type === 'image' ? 'image/jpeg' : 'video/mp4');
        return uploadRetry(path, file, function (l) { paint(l, label); }, 3, ctype).then(function () {
          doneBytes += file.size; S.uploaded[k] = path; save();
        });
      });
    });
    chain.then(function () {
      $('sendStatus').textContent = 'Registrando tu pedido…';
      var subidos = {}, datos = buildDatos(p2Envio);
      keys.forEach(function (k) {
        if (!S.uploaded[k]) throw new Error('Falta subir: ' + RULES[k].label.toLowerCase());
        subidos[k] = S.uploaded[k];
      });
      // Si un intento anterior sí llegó pero se perdió la respuesta, el servidor conserva aquel: se avisa si algo cambió.
      huella = JSON.stringify([S.product, subidos, datos], function (k, v) { return k === 'fecha' ? undefined : v; });
      registrando = true;
      return rpc('crear_pedido', {
        p_id: S.orderId, p_producto: S.product, p_datos: datos,
        p_archivos: subidos, p_cupon: S.cupon && S.cupon.valid ? S.cupon.code : null
      });
    }).then(function (r) {
      S.sending = false;
      $('flowClose').style.visibility = '';
      window.removeEventListener('beforeunload', avisarSalida);
      $('sendBar').style.width = '100%';
      r = r || {};
      var gratis = !!r.gratis, liga = PAGOS && !gratis && !amz ? PAGOS + '/pagar/' + S.orderId : '';
      // Lo que cuenta es lo que registró el servidor (un reintento devuelve lo del primer envío), no lo de la página.
      var pares = r.pares === 2 ? 2 : 1, folio = r.folio || S.orderId.slice(0, 8).toUpperCase(), folio2 = pares === 2 && r.folio2 ? String(r.folio2) : '';
      var losPares = pares !== 2 ? '' : p2Envio ? nombrePares(S.product, p2Envio) : PRODUCTS[S.product].name + ' y tu segundo par';
      $('donePagar').hidden = !liga;
      if (liga) $('donePagar').href = liga;
      $('doneFolio').textContent = folio;
      $('doneFolio2').textContent = folio2;
      $('doneFolio2').hidden = $('doneFolio2T').hidden = !folio2;
      $('doneProducto').textContent = pares === 2 ? losPares + ' (2x1 de apertura)'
        : PRODUCTS[S.product].name + (esCalzado(S.product) ? ' · ' + checkedVal('upper-color') : '');
      $('doneTotal').textContent = gratis ? '$0 MXN' + (S.cupon ? ' (código ' + S.cupon.code + ')' : '')
        : money(r.total != null ? r.total : totalCon(PRODUCTS[S.product].price, pares === 2 && p2Envio ? PRODUCTS[p2Envio].price : 0, false)) + ' MXN' + (pares === 2 ? ' por los 2 pares' : '');
      $('doneLead').textContent = gratis
        ? 'Ya quedó registrado y tu código cubre el total, así que tu plantilla ya pasa a diseño. Te escribiremos por WhatsApp en cada etapa.'
        : 'Ya quedó registrado' + (pares === 2 ? ', con tus 2 pares del 2x1 de apertura' : '') + '. ' + (liga
          ? 'Puedes pagarlo ahora o después: ' + (pares === 2 ? 'tus plantillas entran' : 'tu plantilla entra') + ' a producción en cuanto confirmemos tu pago. Si nos avisas por WhatsApp, tu liga de pago queda guardada en el chat.'
          : 'Toca el botón para avisarnos por WhatsApp y te mandamos las opciones de pago: ' + (pares === 2 ? 'tus plantillas entran' : 'tu plantilla entra') + ' a producción en cuanto confirmemos tu pago.');
      if (S.cupon && S.cupon.valid && !gratis) $('doneLead').textContent += ' No pudimos aplicar tu código, así que se registró con el precio normal' +
        (pares === 2 ? ' del 2x1 de apertura (2 pares)' : ' (1 par)') + '; si crees que es un error, escríbenos antes de pagar.';
      else if (p2Envio && pares !== 2 && !gratis) $('doneLead').textContent += ' Tu pedido quedó registrado con 1 par. Si elegiste el 2x1 de apertura, escríbenos por WhatsApp antes de pagar para revisarlo.';
      if (S.dudoso && S.dudoso !== huella) $('doneLead').textContent += ' Como el primer intento de envío falló y después cambiaste algo, confírmanos tus cambios por WhatsApp.';
      // Pedido de Amazon: ya está pagado y Amazon le avisa del envío. Sin botón de pago ni de WhatsApp.
      if (amz) {
        $('doneTotal').textContent = gratis ? '$0 MXN (pagado en Amazon)' : 'Por revisar';
        $('doneLead').textContent = gratis
          ? 'Ya quedó registrado y tu compra de Amazon ya está pagada, así que tu plantilla pasa a diseño. Te la enviamos con Amazon: ahí puedes ver cuándo va en camino.'
          : 'Tu pedido quedó registrado, pero no pudimos ligarlo a tu compra de Amazon. No pagues nada aquí: escríbenos por los mensajes de tu pedido en Amazon con tu folio y lo revisamos.';
        if (S.dudoso && S.dudoso !== huella) $('doneLead').textContent += ' Como el primer intento de envío falló y después cambiaste algo, avísanos por los mensajes de tu pedido en Amazon.';
      }
      var wa = $('doneWa');
      if (amz) wa.style.display = 'none';
      else if (WA) wa.href = waLink('Hola, acabo de enviar mi pedido ORTOSTEP. Folio ' + folio + ', a nombre de ' + val('f-nombre') + '.' +
        (pares === 2 ? ' Es un 2x1 de apertura: ' + losPares + (folio2 ? ' (el 2.º par tiene el folio ' + folio2 + ')' : '') + '.' : '') + (liga ? ' Mi liga de pago: ' + liga : ''));
      else wa.style.display = 'none';
      showPanel('flowDone');
      S.done = true;
      clearSaved();
      olvidarCodigoLiga();
      histPoner(false, { fin: 1 }); // si recarga, ya no se abre el flujo vacío
    }).catch(function (err) {
      S.sending = false;
      $('flowClose').style.visibility = '';
      window.removeEventListener('beforeunload', avisarSalida);
      // El servidor dice que el 2x1 ya terminó y no registró nada: se quita el 2.º par y se pide enviar otra vez
      // (mismo número de pedido; los archivos ya subidos no se vuelven a subir).
      if (/PROMO_2X1_TERMINO/.test(String(err && err.message) + ' ' + String(err && err.cuerpo || ''))) {
        promoServidor = false; promoLista = true; clearTimeout(timerPromo);
        if (p2Envio) par2Prometido = p2Envio;
        S.dudoso = ''; // el servidor no tenía nada con este número: un envío anterior en duda no llegó
        // Si iba con código y el servidor llegó al 2x1, es que el código ya no servía (ver par2ConCortesia).
        if (cortesiaValida()) { S.cupon = { code: S.cupon.code, valid: false, amazon: S.cupon.amazon === true, liga: S.cupon.liga === true }; paintCupon(); } else pintarPromo();
        save();
        avisoPendiente = false; // el aviso de abajo ya se lo pide
        showPanel(null);
        goTo(8);
        showAlert(['El 2x1 de apertura terminó antes de que se registrara tu pedido, así que queda con 1 par (' + PRODUCTS[S.product].name + ') por ' + money(totalPedido()) +
          ' MXN. Si estás de acuerdo, toca «' + $('btnEnviarText').textContent + '» otra vez: tus videos y fotos ya están subidos.'], 'Tu pedido todavía no se registra');
        return;
      }
      // El código es de otra plantilla (schema_v12: por ejemplo, el equipo la corrigió después de que la página lo revisó).
      // La base no registró nada nuevo: se muestra su mensaje, se deja elegida la plantilla del código y se pide enviar otra vez.
      var otra = mensajeOtroProducto(err);
      if (otra) {
        var k = Object.keys(PRODUCTS).filter(function (x) { return otra.indexOf(PRODUCTS[x].name) >= 0; })[0];
        // Ya estaba elegida esa plantilla: un envío anterior (en duda) quedó registrado con otra y enviar otra vez daría el
        // mismo error. No se pide reenviar: que nos escriba con la referencia para corregirlo.
        if (k && S.product === k) {
          var ref = S.orderId.slice(0, 8).toUpperCase();
          showPanel(null);
          goTo(8);
          showAlert([otra, (amz ? 'Ya la tenías elegida, así que no lo podemos corregir desde aquí. Escríbenos por los mensajes de tu pedido en Amazon con esta referencia: '
            : 'Ya la tenías elegida, así que no lo podemos corregir desde aquí. Escríbenos por WhatsApp con esta referencia: ') + ref + '. Tus videos y fotos ya están guardados.'],
            'Tu pedido todavía no se registra');
          return;
        }
        if (k && cortesiaValida()) { S.cupon.producto = k; paintCupon(); save(); }
        showPanel(null);
        goTo(8);
        showAlert([otra].concat(k && S.product === k ? ['Ya dejamos elegida ' + PRODUCTS[k].name + '. Revisa tu pedido y toca «' + $('btnEnviarText').textContent + '» otra vez: tus videos y fotos ya están subidos.'] : []),
          'Tu pedido todavía no se registra');
        return;
      }
      if (registrando && !S.dudoso) { S.dudoso = huella; save(); }
      $('sendTitle').textContent = 'No se pudo completar el envío';
      $('sendStatus').textContent = 'Lo que ya se subió queda guardado; al reintentar seguimos desde ahí. (' + err.message + ')';
      $('sendRetry').hidden = false;
    });
  }
  $('btnRetry').addEventListener('click', submitOnline);
  $('btnSendBack').addEventListener('click', function () { if (S.sending) return; showPanel(null); goTo(8); });

  function submitManual() {
    var text = buildText();
    var wa = $('manualWa');
    if (WA) wa.href = waLink(text); else wa.style.display = 'none';
    var p2 = par2();
    var subject = 'Pedido ORTOSTEP — ' + val('f-nombre') + ' — ' + (p2 ? nombrePares(S.product, p2) + ' (2x1)' : PRODUCTS[S.product].name);
    var body = text.length > 6000 ? text.slice(0, 6000) + '\n…' : text;
    $('manualMail').href = 'mailto:' + EMAIL + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body + '\n\n(Adjunto mis videos y mis 9 fotos.)');
    var share = $('scanShare'); share.innerHTML = '';
    // Los videos se grabaron aquí, no están en la galería: cada uno con su botón para guardarlo o compartirlo.
    enviables().filter(function (k) { return RULES[k].type === 'video'; }).forEach(function (k) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'btn btn-outline';
      b.textContent = 'Guardar: ' + RULES[k].label;
      b.addEventListener('click', function () {
        var f = FILES[k] instanceof File ? FILES[k] : new File([FILES[k]], k + '.' + extFor(FILES[k], k), { type: FILES[k].type });
        if (navigator.canShare && navigator.canShare({ files: [f] })) {
          navigator.share({ files: [f], title: 'Pedido ORTOSTEP', text: RULES[k].label }).catch(function () {});
        } else {
          var a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name;
          document.body.appendChild(a); a.click(); a.remove();
        }
      });
      share.appendChild(b);
    });
    $('btnCopy').onclick = function () {
      var btn = this;
      function ok() { btn.textContent = '¡Resumen copiado!'; setTimeout(function () { btn.textContent = 'Copiar resumen'; }, 2500); }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok, fallback); else fallback();
      function fallback() {
        var ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); ok(); } catch (e) {} ta.remove();
      }
    };
    showPanel('flowManual');
  }

  $('btnEnviar').addEventListener('click', function () {
    var errs = validateFinal();
    if (errs.length) { showAlert(errs); return; }
    hideAlert();
    if (!ONLINE) { submitManual(); return; }
    // El código pudo vencer o agotarse desde que lo aplicó: se revisa otra vez, para no registrar a precio normal un pedido que
    // aceptó en $0. Si un envío anterior quedó en duda no se pregunta, porque ese envío pudo gastarlo ya.
    if (modoAmazon() && !esAmazon() && !S.dudoso) { enviarConCodigoAmazon(this); return; }
    if (!(S.cupon && S.cupon.valid) || S.dudoso) { submitOnline(); return; }
    var btn = this, rotulo = $('btnEnviarText').textContent, code = S.cupon.code, antes = S.cupon;
    btn.disabled = true; $('btnEnviarText').textContent = 'Revisando tu código…';
    // Sin respuesta (sin conexión) se envía igual: al registrar, la base lo revisa otra vez.
    revisarCodigo(code).then(null, function () { return null; }).then(function (r) {
      btn.disabled = false; $('btnEnviarText').textContent = rotulo;
      if (flow.hidden || S.step !== 8 || codigoEscrito() !== code) return; // se movió mientras se revisaba
      if (!r) { submitOnline(); return; }
      if (r.valid) {
        if (r.sinDetalle) { r.producto = antes.producto || null; r.amazon = antes.amazon === true; } // lo que ya se sabía
        // Si cambió la plantilla del código (el equipo la corrigió) o si es de Amazon, primero se le muestra.
        var cambio = r.producto !== (antes.producto || null) || r.amazon !== (antes.amazon === true);
        S.cupon = { code: code, valid: true, producto: r.producto, amazon: r.amazon };
        if (!cambio) { submitOnline(); return; }
        paintCupon(); save();
        showAlert([r.producto && r.producto === S.product && r.producto !== (antes.producto || null)
          ? 'El código de tu pedido es para ' + PRODUCTS[r.producto].name + ': ya la dejamos elegida. Revisa tu pedido y toca enviar otra vez.'
          : 'Revisa tu pedido: actualizamos lo que cubre tu código. Si estás de acuerdo, toca enviar otra vez.'], 'Tu pedido todavía no se envía');
        return;
      }
      var eraAmazon = esAmazon();
      // Sin código vuelve a aplicar el 2x1, si está vigente. Si era de Amazon, la página sigue en modo Amazon (no se
      // envía como pedido normal aunque toque «Enviar» otra vez).
      S.cupon = { code: code, valid: false, amazon: eraAmazon, liga: antes.liga === true }; paintCupon(); save();
      showAlert([eraAmazon
        ? 'El código de tu pedido de Amazon ya se usó o no está activo, así que no enviamos tu pedido. Si ya enviaste tu escaneo con ese código, tu pedido quedó registrado. Si no, escríbenos por los mensajes de tu pedido en Amazon.'
        : 'Revisar tu código: ya se usó o venció. Escribe otro, o toca enviar de nuevo para seguir con el precio normal (' + money(totalPedido()) + ' MXN' + (par2() ? ' por los 2 pares del 2x1 de apertura' : '') + ')']);
    });
  });
  // Modo Amazon con un código que no sirve o no se pudo revisar: se revisa otra vez. Si ya sirve (por ejemplo, el equipo lo
  // volvió a encender), se envía; si no, no se envía y se le dice qué hacer. Nunca se registra como pedido normal.
  function noSirveAmazon() {
    showAlert(['El código de tu pedido de Amazon ya se usó o no está activo, así que no enviamos tu pedido. Si ya enviaste tu escaneo con ese código, tu pedido quedó registrado. Si no, escríbenos por los mensajes de tu pedido en Amazon: tus videos y fotos se quedan guardados aquí.'],
      'Tu pedido todavía no se envía');
  }
  function enviarConCodigoAmazon(btn) {
    var code = (S.cupon && S.cupon.code) || codigoLiga, rotulo = $('btnEnviarText').textContent, antes = S.cupon || {};
    if (!code) { noSirveAmazon(); return; }
    btn.disabled = true; $('btnEnviarText').textContent = 'Revisando tu código…';
    revisarCodigo(code).then(null, function () { return null; }).then(function (r) {
      btn.disabled = false; $('btnEnviarText').textContent = rotulo;
      if (flow.hidden || S.step !== 8) return; // se movió mientras se revisaba
      if (!r) { showAlert(['No pudimos revisar el código de tu pedido de Amazon. Revisa tu conexión a internet y toca enviar otra vez.'], 'Tu pedido todavía no se envía'); return; }
      var sirve = r.valid && (r.amazon === true || (r.sinDetalle && antes.amazon === true));
      var liga = antes.liga === true || code === codigoLiga;
      if (!sirve) { S.cupon = { code: code, valid: false, amazon: antes.amazon === true, liga: liga }; paintCupon(); save(); noSirveAmazon(); return; }
      var producto = r.sinDetalle ? antes.producto || null : r.producto, antesProducto = S.product;
      S.cupon = { code: code, valid: true, producto: producto, amazon: true, liga: liga };
      if (code === codigoLiga) { ligaEstado = 'ok'; olvidarCodigoLiga(); }
      $('f-cupon').value = code;
      paintCupon(); save();
      if (S.product === antesProducto) { submitOnline(); return; }
      showAlert(['El código de tu pedido es para ' + PRODUCTS[S.product].name + ': ya la dejamos elegida. Revisa tu pedido y toca enviar otra vez.'], 'Tu pedido todavía no se envía');
    });
  }
  // Pedido enviado: se cierra y se reinicia la página para un pedido nuevo.
  function terminarPedido() { closeFlow(function () { sinAncla(); location.reload(); }); }
  $('btnDoneClose').addEventListener('click', function () {
    terminarPedido();
  });
  $('btnManualClose').addEventListener('click', function () { showPanel(null); closeFlow(); });

  /* ---------- Página al día ----------
     Al reabrir una pestaña, Chrome y Safari pueden mostrar la copia que tenían guardada sin preguntar al
     servidor, y la persona se queda con una versión anterior. Aquí se compara la versión propia con la
     publicada (el «?v=» de app.js en index.html). Si hay una más nueva:
     - con el pedido cerrado, o recién cargada y sin tocar nada, la página se recarga sola;
     - a medio pedido solo se avisa con un botón: recargar al volver de la cámara perdería la foto. */
  var MI_VERSION = +(((document.querySelector('script[src*="app.js?v="]') || {}).src || '').split('?v=')[1] || 0);
  var versionVista = 0, tocada = false;
  ['pointerdown', 'keydown', 'input'].forEach(function (t) {
    document.addEventListener(t, function () { tocada = true; }, { capture: true, passive: true });
  });
  function algunaCaptura(f) { return Object.keys(S.files).some(function (k) { return f(S.files[k]); }); }
  function enCurso() { // hay algo a medias que una recarga perdería
    var G = window.OrtostepGrabadora;
    return S.sending || S.done || guardando > 0 || (G && G.abierta()) || algunaCaptura(function (m) { return m.level === 'busy'; });
  }
  function sinGuardar() { return algunaCaptura(function (m) { return m.notSaved; }); } // no cupo en este celular: recargar la borraría
  var versionNueva = 0, versionDespues = 0;
  function verNueva(si) { $('nuevaAviso').hidden = !si; flow.classList.toggle('con-nueva', si); }
  function buscarVersion(alCargar) {
    if (!MI_VERSION || !window.fetch || Date.now() - versionVista < 60000) return;
    versionVista = Date.now();
    // «no-cache» pregunta al servidor si cambió; si no, la respuesta llega vacía y no gasta datos.
    fetch(location.pathname, { cache: 'no-cache' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (t) {
      var v = +((/app\.js\?v=(\d+)/.exec(t) || [])[1] || 0), yaRecargo = false;
      if (v <= MI_VERSION) return;
      try { yaRecargo = sessionStorage.getItem('ortostep-version') === String(v); sessionStorage.setItem('ortostep-version', String(v)); } catch (e) { yaRecargo = true; }
      if (sinGuardar() || v === versionDespues) return;
      // Sin guardar antes: aquí no hay nada nuevo, y otra pestaña puede tener un avance más reciente.
      if (!yaRecargo && !enCurso() && (flow.hidden || (alCargar && !tocada))) { location.reload(); return; }
      versionNueva = v; verNueva(true);
    }).catch(function () { /* sin conexión: se revisa la próxima vez */ });
  }
  $('nuevaBoton').addEventListener('click', function () {
    if (sinGuardar()) { $('nuevaTexto').textContent = 'Una de tus capturas no cupo en la memoria de este celular y se borraría al actualizar. Toca «Después» y termina tu pedido en esta visita.'; return; }
    if (enCurso()) { $('nuevaTexto').textContent = 'Espera a que termine lo que está en curso y toca otra vez «Actualizar».'; return; }
    var otro = null; try { otro = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { /* nada */ }
    if (!otro || !(otro.updated > miGuardado)) save(); // si otra pestaña avanzó más, no se pisa
    anotarFoto(null); location.reload();
  });
  $('nuevaDespues').addEventListener('click', function () { versionDespues = versionNueva; verNueva(false); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) buscarVersion(false); });
  window.addEventListener('pageshow', function (e) { if (e.persisted) buscarVersion(false); });

  /* ---------- Inicio ---------- */
  setProduct('clasica');
  programarFinPromo(); // con la fecha de config.js; al llegar los ajustes se programa otra vez con la de la base
  // Al volver a la pestaña (el celular pudo dormir el aviso en vivo) se revisa si el 2x1 sigue vigente.
  document.addEventListener('visibilitychange', function () { if (!document.hidden && !S.done) pintarPromo(); });
  restore().then(function (had) {
    setProduct(S.product);
    if (had) paintTotals();
    ponerCodigoLiga(); // ?codigo= de la liga (pedidos de Amazon): va al campo del código y se revisa
    // Si la página se recargó a medio pedido (el celular la descarga al cambiar de app), se vuelve a abrir.
    var s = histEstado();
    if (s && s.fin) histSalir(sinAncla); // recargó en la pantalla de «¡Listo!»: el pedido ya se envió
    else if (s) { if (isDesktop()) flow.classList.add('is-desktop'); openFlow(S.product, true); }
    else if (/^#(empezar-escaneo|pedido)$/.test(location.hash)) openFlow(S.product);
    fotoPerdida();
    buscarVersion(true);
  });
})();
