/* ==========================================================
   ORTOSTEP — grabadora de video a pantalla completa.
   Los videos se graban en el momento, dentro de la página: no se
   eligen de la galería. Cada toma pasa por:
     cámara abierta → cuenta regresiva → grabación → «Usar» o «Grabar otra vez»
   Pensada para que la persona pueda grabarse sola con el celular fijo:
   cuenta regresiva con pitidos, aviso grande en pantalla y fin automático.

   OrtostepGrabadora.abrir(toma) → Promise
     { archivo: File, duracion: segundos }   la persona eligió «Usar este video»
     null                                    canceló (no cambia nada)
     rechazo con .codigo: 'navegador' | 'permiso' | 'espera' (la cámara nunca contestó) | 'camara' |
       'grabar' (abre la cámara, pero no logra grabar), y .detalle con el nombre del error del navegador
   ========================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var A = null; // la toma abierta; null = cerrada

  function disponible() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof MediaRecorder !== 'undefined' && $('grabador'));
  }
  // Hay celulares que dicen que sí graban en un formato y cortan la grabación al empezar, sin dar error.
  // El formato que falla se descarta para el resto de la visita y se sigue con el siguiente.
  var FORMATOS = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm']; // vp8 pesa menos en celulares modestos
  var fallidos = {};
  function tiposDeVideo() {
    var ok = MediaRecorder.isTypeSupported ? FORMATOS.filter(function (x) { return MediaRecorder.isTypeSupported(x); }) : [];
    ok.push(''); // al final, lo que el navegador elija solo
    var buenos = ok.filter(function (x) { return !fallidos[x]; });
    if (buenos.length) return buenos;
    fallidos = {}; return ok; // todos fallaron (cámara ocupada, poca memoria): la próxima vez se prueban otra vez
  }
  var fallas = 0; // tomas seguidas que no se pudieron grabar: a la segunda se ofrece la cámara del teléfono
  function descartarFormato(tipo) { // una toma dañada o cortada descarta la familia completa (todos los mp4 o todos los webm): usan el mismo codificador
    var f = /mp4/.test(tipo) ? 'mp4' : /webm/.test(tipo) ? 'webm' : null;
    fallidos[tipo] = true;
    FORMATOS.forEach(function (x) { if (f && x.indexOf(f) > 0) fallidos[x] = true; });
  }
  function noGrabo(texto) {
    fallas++;
    if (fallas >= 2) { fallas = 0; terminar(null, error('grabar')); } else interrumpir(texto);
  }
  var ladoFijo = 'environment'; // con el celular fijo se recuerda la cámara elegida para el siguiente video
  function error(codigo, e) { var x = new Error((e && e.message) || codigo); x.codigo = codigo; x.detalle = (e && e.name) || ''; return x; }
  function nada() { /* a propósito */ }

  /* ---------- Sonido: pitidos de la cuenta, del inicio y del final ---------- */
  var audio = null;
  function prepararAudio() { // dentro de un toque: si no, el celular lo bloquea
    try {
      var K = window.AudioContext || window.webkitAudioContext;
      if (!K) return;
      // iPhone (iOS 17 o más nuevo): que los pitidos suenen aunque esté en silencio. Con la cámara
      // trasera la persona no ve la pantalla, así que son su única señal.
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
      audio = audio || new K();
      if (audio.state !== 'running' && audio.resume) audio.resume().catch(function () {});
    } catch (e) { audio = null; }
  }
  function pitido(hz, ms) {
    if (!audio || audio.state !== 'running') return;
    try {
      var o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime, d = ms / 1000;
      o.frequency.value = hz; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.5, t + 0.02);
      g.gain.setValueAtTime(0.5, t + Math.max(0.03, d - 0.03));
      g.gain.linearRampToValueAtTime(0.0001, t + d);
      o.start(t); o.stop(t + d + 0.02);
    } catch (e) { /* sin sonido: la pantalla también avisa */ }
  }

  function soltarAudio() { try { if (navigator.audioSession) navigator.audioSession.type = 'auto'; } catch (e) { /* nada */ } }

  /* ---------- Pantalla siempre encendida mientras se graba ---------- */
  function mantenerEncendida() {
    if (!A || A.candado || !navigator.wakeLock || document.hidden) return;
    var mia = A;
    navigator.wakeLock.request('screen').then(function (c) {
      if (A !== mia) { c.release().catch(function () {}); return; }
      mia.candado = c;
      c.addEventListener('release', function () { if (mia.candado === c) mia.candado = null; });
    }).catch(function () { /* no es indispensable */ });
  }

  /* ---------- Pantalla ---------- */
  // Un doble toque no debe caer en el botón que acaba de aparecer en el mismo lugar.
  function reciente() { return performance.now() - A.desde < 700; }
  function estado(e) {
    A.estado = e; A.desde = performance.now();
    $('grabador').setAttribute('data-estado', e);
    var b = $('gbBoton');
    b.disabled = e === 'abriendo';
    b.removeAttribute('aria-disabled');
    b.hidden = e === 'revisar';
    $('gbRevisar').hidden = e !== 'revisar';
    $('gbEspera').hidden = !(e === 'listo' || e === 'abriendo');
    $('gbCambiar').hidden = !(A.camaras > 1 && e === 'listo');
    $('gbMedidor').hidden = e !== 'grabando';
    $('gbVolumen').hidden = !(A.toma.fijo && e === 'listo');
    $('gbVivo').hidden = e === 'revisar';
    $('gbToma').hidden = e !== 'revisar';
    if (e === 'abriendo') b.textContent = 'Abriendo la cámara…';
    if (e === 'listo') b.textContent = 'Grabar';
    if (e === 'cuenta') b.textContent = 'Cancelar la cuenta';
    if (e !== 'cuenta') $('gbCuenta').textContent = '';
    pintarGiro();
  }
  function guia(texto) { var g = $('gbGuia'); if (g.textContent !== texto) g.textContent = texto; }
  function aviso(texto) { var a = $('gbAviso'); a.textContent = texto || ''; a.hidden = !texto; }
  function pintarEspera() {
    Array.prototype.forEach.call($('gbEspera').querySelectorAll('[data-espera]'), function (b) {
      b.setAttribute('aria-pressed', +b.getAttribute('data-espera') === A.espera ? 'true' : 'false');
    });
  }
  function pintarGiro() {
    if (!A) return;
    var v = $('gbVivo'), vertical = v.videoWidth ? v.videoHeight > v.videoWidth : window.innerHeight > window.innerWidth;
    $('gbGiro').hidden = !(A.toma.horizontal && vertical && (A.estado === 'listo' || A.estado === 'cuenta'));
  }

  /* ---------- Cámara ---------- */
  var PAUSADA = 'La cámara se pausó a media grabación (una llamada u otra aplicación). Grábala otra vez.';
  // Anota cuándo llegó el último cuadro, para notar si la imagen se congela mientras se graba.
  // Hay navegadores que anuncian esa señal y nunca la mandan: solo se le hace caso si ya llegó alguna vez.
  function vigilarCuadros(mia, f) {
    var v = $('gbVivo');
    mia.cuadro = performance.now(); mia.avisa = false;
    if (!v.requestVideoFrameCallback) return;
    function otro() { if (A !== mia || mia.flujo !== f) return; mia.avisa = true; mia.cuadro = performance.now(); v.requestVideoFrameCallback(otro); }
    v.requestVideoFrameCallback(otro);
  }
  function congelada() {
    var v = $('gbVivo');
    if (!A.avisa && v.currentTime !== A.reproducido) { A.reproducido = v.currentTime; A.cuadro = performance.now(); }
    // Varias revisiones seguidas: si solo fue el celular trabado un momento, el cuadro llega enseguida.
    A.sinCuadro = performance.now() - A.cuadro > 1500 ? (A.sinCuadro || 0) + 1 : 0;
    return A.sinCuadro > 5;
  }
  function soltarCamara() {
    if (!A || !A.flujo) return;
    var f = A.flujo; A.flujo = null;
    f.getTracks().forEach(function (t) { t.onended = t.onmute = null; t.stop(); });
    $('gbVivo').srcObject = null;
  }
  function pedirCamara(lado, simple) { // simple: sin pedir tamaño ni cuadros, por si eso es lo que falla
    return navigator.mediaDevices.getUserMedia({
      video: simple ? { facingMode: { ideal: lado } } : { facingMode: { ideal: lado }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      audio: false
    });
  }
  // La cámara abrió, pero se apagó o no manda imagen. Se abre otra vez; a la tercera se ofrece la del teléfono.
  function fallaCamara(texto, detalle) {
    if (detalle === 'sin-imagen' && A.sirvio && A.sirvio !== A.lado) { // la otra cámara sí daba imagen: se regresa a esa
      A.lado = A.sirvio; interrumpir('Esa cámara no dio imagen. Usamos la otra.'); return;
    }
    A.caidas++;
    if (A.caidas >= 3) terminar(null, error('camara', { name: detalle })); else interrumpir(texto);
  }
  // Imagen negra: la cámara está tapada o el celular tiene apagado el acceso a la cámara (barra de arriba).
  var NEGRA = 'La imagen se ve negra. Quita lo que tape la cámara. Si sigue igual, ' + (/Android/i.test(navigator.userAgent || '')
    ? 'baja la barra de arriba de tu celular y activa «Acceso a la cámara».' : 'cierra las demás aplicaciones e inténtalo otra vez.');
  function vigilarLuz(mia, f) { // mientras se prepara la toma; al terminar la cuenta, empezarCuenta revisa mia.negras
    var v = $('gbVivo'), c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
    c.width = 16; c.height = 16; mia.negras = 0;
    function ver() {
      if (A !== mia || mia.flujo !== f || (mia.estado !== 'listo' && mia.estado !== 'cuenta')) return;
      setTimeout(ver, 900);
      if (!v.videoWidth || v.readyState < 2) return; // todavía no llega el primer cuadro
      var max = 0, d, texto = $('gbAviso').textContent;
      try { x.drawImage(v, 0, 0, 16, 16); d = x.getImageData(0, 0, 16, 16).data; } catch (e) { return; }
      for (var i = 0; i < d.length; i += 4) max = Math.max(max, d[i], d[i + 1], d[i + 2]);
      mia.negras = max < 10 ? mia.negras + 1 : 0;
      if (mia.estado !== 'listo') return;
      if (mia.negras >= 3 && !texto) aviso(NEGRA); else if (!mia.negras && texto === NEGRA) aviso('');
    }
    setTimeout(ver, 900);
  }
  function abrirCamara(alternativa) {
    var mia = A, turno = ++A.turno;
    function vigente() { return A === mia && mia.turno === turno && mia.estado === 'abriendo' && !document.hidden; }
    estado('abriendo'); if (!mia.reintentos) guia(A.toma.antes);
    soltarCamara();
    // Si es la primera vez, se dice qué contestar: cerrar la pregunta tocando afuera cuenta como un «no».
    try {
      navigator.permissions.query({ name: 'camera' }).then(function (p) {
        if (vigente() && p.state === 'prompt') guia('Te van a preguntar si la página puede usar la cámara: toca «Permitir».');
      }).catch(nada);
    } catch (e) { /* este navegador no lo dice */ }
    setTimeout(function () {
      if (!vigente()) return;
      mia.tardo = true;
      // Chrome atiende las peticiones de cámara una por una: si esta se atoró, las siguientes esperan detrás. Solo recargar la suelta.
      guia('Si tu celular pregunta por la cámara, toca «Permitir». Si no ves ninguna pregunta, ' + (mia.recargar ? 'recarga la página: tu avance está guardado.' : 'toca «Volver a intentar».'));
      $('gbBoton').disabled = false; $('gbBoton').textContent = mia.recargar ? 'Recargar la página' : 'Volver a intentar';
    }, 8000);
    return pedirCamara(A.lado, mia.reintentos >= 2).then(function (f) {
      if (A !== mia || mia.turno !== turno || document.hidden) { // se cerró, o se abrió otra, mientras se pedía permiso
        f.getTracks().forEach(function (t) { t.stop(); });
        return;
      }
      A.flujo = f;
      var pista = f.getVideoTracks()[0], ajustes = pista && pista.getSettings ? pista.getSettings() : {}, v = $('gbVivo');
      pista.onended = function () { if (A === mia && A.flujo === f) fallaCamara('La cámara se apagó. La abrimos otra vez.', 'se-apago'); };
      // Una llamada u otra app puede pausar la cámara sin cerrarla: el video seguiría, pero en negro.
      pista.onmute = function () {
        setTimeout(function () {
          if (A === mia && A.flujo === f && pista.muted && (A.estado === 'cuenta' || A.estado === 'grabando')) fallaCamara(PAUSADA, 'en-pausa');
        }, 500);
      };
      vigilarCuadros(mia, f);
      v.classList.toggle('espejo', (ajustes.facingMode || '') === 'user'); // solo lo que ves; el video se guarda al derecho
      v.srcObject = f;
      v.play().catch(function () { v.addEventListener('loadedmetadata', function () { v.play().catch(nada); }, { once: true }); });
      setTimeout(function () {
        if (A === mia && A.flujo === f && A.estado === 'listo' && !document.hidden && !v.videoWidth) fallaCamara('La cámara no mostró imagen. La abrimos otra vez.', 'sin-imagen');
      }, 5000);
      mantenerEncendida();
      if (navigator.mediaDevices.enumerateDevices) navigator.mediaDevices.enumerateDevices().then(function (d) {
        if (A !== mia) return;
        A.camaras = d.filter(function (x) { return x.kind === 'videoinput'; }).length;
        $('gbCambiar').hidden = !(A.camaras > 1 && A.estado === 'listo');
      }).catch(function () {});
      mia.tardo = false; mia.reintentos = 0;
      estado('listo'); guia(A.toma.antes);
      vigilarLuz(mia, f);
      $('gbBoton').focus({ preventScroll: true });
    }, function (e) {
      if (A !== mia || mia.turno !== turno) return;
      var n = (e && e.name) || '';
      // Cámara ocupada por un momento (otra aplicación la está soltando): se insiste antes de rendirse.
      // Nunca después de un «no»: sin un toque nuevo, el navegador lo niega solo.
      if (/^(NotReadable|Abort|Overconstrained|InvalidState|NotFound)Error$/.test(n) && mia.reintentos < (n === 'NotFoundError' ? 1 : alternativa ? 2 : 3)) {
        var pausa = [500, 1200, 2500][mia.reintentos++];
        guia('La cámara está tardando en abrir. Lo intentamos otra vez…');
        setTimeout(function () { if (vigente()) abrirCamara(alternativa); }, pausa);
        return;
      }
      if (alternativa && n !== 'NotAllowedError') { // se regresa a la que sí abre, y se dice
        aviso(A.lado === 'user' ? 'No pudimos abrir la cámara de adelante. Usamos la de atrás.' : 'No pudimos abrir la cámara de atrás. Usamos la de adelante.');
        A.lado = alternativa; mia.reintentos = 0;
        return abrirCamara();
      }
      terminar(null, error(n === 'NotAllowedError' || n === 'SecurityError' ? 'permiso' : 'camara', e));
    });
  }

  /* ---------- Cuenta regresiva y grabación ---------- */
  function empezarCuenta() {
    prepararAudio(); aviso('');
    mantenerEncendida(); // dentro del toque: en iPhone el primer intento, al abrir la cámara, puede negarse
    var fin = performance.now() + A.espera * 1000, ultimo = null;
    estado('cuenta'); guia(A.toma.antes);
    $('gbVoz').textContent = 'La grabación empieza en ' + A.espera + ' segundos.';
    function paso() {
      var s = Math.ceil((fin - performance.now()) / 1000);
      if (s <= 0) {
        pararReloj();
        // Todo negro: se avisa en vez de grabar. Solo una vez, por si el celular es el que no deja ver la imagen.
        if (A.negras >= 3 && !A.yaNegra) { A.yaNegra = true; estado('listo'); aviso(NEGRA); pitido(300, 500); return; }
        grabar(); return;
      }
      if (s === ultimo) return;
      ultimo = s; $('gbCuenta').textContent = s;
      pitido(s <= 3 ? 880 : 660, 90);
    }
    paso();
    A.reloj = setInterval(paso, 100);
  }
  function pararReloj() { if (A && A.reloj) { clearInterval(A.reloj); A.reloj = null; } }

  function grabar() {
    var mia = A, toma = A.toma, partes = [], mr = null, tipo = tiposDeVideo()[0], t0 = null;
    var op = { videoBitsPerSecond: toma.bps || 2500000 };
    if (tipo) op.mimeType = tipo;
    try { mr = new MediaRecorder(A.flujo, op); } catch (e) { otroFormato(tipo); return; }
    var g = { mr: mr, tipo: tipo, tirar: false, pedido: false, ancho: $('gbVivo').videoWidth, alto: $('gbVivo').videoHeight, dur: 0 };
    A.grabacion = g;
    function seCorto() { // con la cámara viva, lo que falló fue la grabación: la siguiente usa otro formato
      var p = A.flujo && A.flujo.getVideoTracks()[0], texto = 'La grabación se interrumpió. Grábala otra vez.';
      if (p && p.readyState === 'live' && !p.muted) { descartarFormato(tipo); noGrabo(texto); } else interrumpir(texto);
    }
    function vigente() { return A === mia && A.grabacion === g && !g.tirar; }
    mr.ondataavailable = function (ev) { if (ev.data && ev.data.size) partes.push(ev.data); };
    mr.onerror = function () {
      if (!vigente()) return;
      if (partes.length) seCorto(); else otroFormato(tipo);
    };
    mr.onstart = function () { if (t0 === null) t0 = performance.now(); };
    mr.onstop = function () {
      if (!vigente()) return;
      var t = (mr.mimeType || tipo || 'video/webm').split(';')[0], blob = new Blob(partes, { type: t });
      if (!g.pedido) { // se detuvo sola: nadie tocó «Terminar»
        if (blob.size) seCorto(); else otroFormato(tipo);
        return;
      }
      A.grabacion = null;
      if (!blob.size) { descartarFormato(tipo); noGrabo('El video no se guardó. Grábalo otra vez.'); return; }
      var nombre = toma.archivo + (t.indexOf('mp4') >= 0 ? '.mp4' : t.indexOf('quicktime') >= 0 ? '.mov' : '.webm');
      revisar(new File([blob], nombre, { type: t, lastModified: Date.now() }), g.dur, tipo || t);
    };
    try { mr.start(1000); } catch (e) { otroFormato(tipo); return; }
    var desde = performance.now();
    if (A.estado !== 'grabando') { estado('grabando'); $('gbVoz').textContent = 'Grabando.'; pitido(1320, 350); }
    A.segundos = function () { return (performance.now() - (t0 === null ? desde : t0)) / 1000; };
    pararReloj();
    A.sinCuadro = 0;
    function pintar() {
      if (congelada()) { fallaCamara(PAUSADA, 'congelada'); return; }
      var s = A.segundos(), b = $('gbBoton'), texto = toma.guia[0][1];
      toma.guia.forEach(function (x) { if (s >= x[0]) texto = x[1]; });
      guia(texto);
      $('gbBarra').style.width = Math.min(100, s / toma.max * 100) + '%';
      $('gbTiempo').textContent = 'Grabando · ' + Math.floor(s) + ' s';
      b.setAttribute('aria-disabled', s < toma.min ? 'true' : 'false'); // sin «disabled», que sacaría el foco de aquí
      b.textContent = s < toma.min ? 'Terminar (faltan ' + Math.ceil(toma.min - s) + ' s)' : 'Terminar';
      if (s >= toma.max) acabar(s);
    }
    pintar();
    A.reloj = setInterval(pintar, 100);
  }
  // El formato no arrancó: se sigue grabando en el siguiente, sin que la persona tenga que hacer nada.
  function otroFormato(tipo) {
    tirarGrabacion();
    fallidos[tipo] = true;
    A.intentos = (A.intentos || 0) + 1;
    if (tipo === '' || A.intentos > 6 || !A.flujo) { A.intentos = 0; noGrabo('No pudimos grabar. Cierra otras aplicaciones y grábalo otra vez.'); return; }
    grabar();
  }
  function acabar(s) {
    pararReloj();
    var g = A.grabacion; if (!g) return;
    g.dur = s; g.pedido = true; A.intentos = 0;
    $('gbBoton').disabled = true;
    pitido(990, 900);
    setTimeout(function () { if (A && A.grabacion === g) noGrabo('El video no se guardó. Grábalo otra vez.'); }, 8000);
    try { g.mr.stop(); } catch (e) { interrumpir('La grabación se interrumpió. Grábala otra vez.'); }
  }
  // Llamada, otra app, pantalla bloqueada, cámara desconectada…: un video cortado no se guarda.
  function interrumpir(texto) {
    if (!A || A.estado === 'revisar') return;
    pararReloj(); tirarGrabacion();
    soltarCamara();
    aviso(texto);
    if (!document.hidden) abrirCamara(); else estado('abriendo'); // al volver a la página se abre otra vez
  }
  function tirarGrabacion() {
    var g = A && A.grabacion; if (!g) return;
    A.grabacion = null; g.tirar = true;
    try { if (g.mr.state !== 'inactive') g.mr.stop(); } catch (e) { /* ya estaba detenida */ }
  }

  /* ---------- Revisar la toma ---------- */
  function revisar(archivo, duracion, tipo) {
    A.resultado = { archivo: archivo, duracion: duracion }; A.caidas = 0;
    soltarCamara(); aviso('');
    var v = $('gbToma'), mia = A;
    soltarToma();
    v.onloadeddata = function () { fallas = 0; };
    v.onerror = function () { // ni este celular lo abre: está dañado. La siguiente toma usa otro formato.
      if (A !== mia || mia.estado !== 'revisar') return;
      descartarFormato(tipo);
      mia.resultado = null; soltarToma(); estado('abriendo');
      noGrabo('El video no se guardó bien. Grábalo otra vez.');
    };
    A.url = URL.createObjectURL(archivo);
    v.src = A.url; v.play().catch(function () {});
    estado('revisar');
    guia(A.toma.revisa || 'Así quedó tu video. ¿Se ve bien?');
    $('gbVoz').textContent = 'Grabación terminada. Elige usar este video o grabarlo otra vez.';
    $('gbUsar').focus({ preventScroll: true });
  }
  function soltarToma() {
    var v = $('gbToma');
    v.onloadeddata = v.onerror = null;
    if (A && A.url) {
      try { v.pause(); } catch (e) { /* nada */ }
      v.removeAttribute('src'); v.load();
      URL.revokeObjectURL(A.url); A.url = null;
    }
  }

  /* ---------- Abrir y cerrar ---------- */
  function abrir(toma, recargar) { // recargar: cómo recargar la página sin perder nada; sin ella solo se ofrece reintentar
    if (!disponible()) return Promise.reject(error('navegador'));
    if (A) terminar(null);
    return new Promise(function (res, rej) {
      A = { toma: toma, lado: toma.fijo ? ladoFijo : 'environment', espera: toma.espera || 3, camaras: 0, estado: '', flujo: null, grabacion: null, reloj: null,
        resultado: null, url: null, candado: null, turno: 0, res: res, rej: rej, desde: 0, tardo: false, reintentos: 0, caidas: 0, negras: 0, yaNegra: false, sirvio: '', recargar: recargar || null, foco: document.activeElement };
      $('gbTitulo').textContent = toma.titulo;
      aviso(''); $('gbVoz').textContent = '';
      $('grabador').hidden = false;
      pintarEspera();
      abrirCamara(A.lado === 'user' ? 'environment' : undefined);
      $('gbCerrar').focus({ preventScroll: true });
    });
  }
  function terminar(resultado, err) {
    if (!A) return;
    var a = A;
    pararReloj(); tirarGrabacion(); soltarCamara(); soltarToma();
    if (a.candado) a.candado.release().catch(function () {});
    soltarAudio();
    A = null;
    $('grabador').hidden = true;
    if (a.foco && a.foco.focus) a.foco.focus({ preventScroll: true });
    if (err) a.rej(err); else a.res(resultado);
  }

  // Cancelar, «atrás» o Esc. Si la cámara nunca contestó, se explica y se ofrece la del teléfono.
  function cancelar() { if (A) terminar(null, A.tardo && A.estado === 'abriendo' ? error('espera') : null); }
  function conectar() {
    if (!$('grabador')) return;
    $('gbCerrar').addEventListener('click', cancelar);
    $('gbBoton').addEventListener('click', function () {
      if (!A) return;
      if (A.estado === 'abriendo') { if (!A.tardo) return; if (A.recargar) A.recargar(); else { A.reintentos = 0; abrirCamara(); } }
      else if (A.estado === 'listo') { if (!(performance.now() - A.cancelo < 700)) empezarCuenta(); }
      else if (A.estado === 'cuenta') { if (!reciente()) { pararReloj(); estado('listo'); A.cancelo = A.desde; } }
      else if (A.estado === 'grabando' && A.segundos() >= A.toma.min) acabar(A.segundos());
    });
    $('gbCambiar').addEventListener('click', function () {
      if (!A || A.estado !== 'listo') return;
      var antes = A.lado;
      A.lado = antes === 'user' ? 'environment' : 'user';
      abrirCamara(antes);
    });
    $('gbEspera').addEventListener('click', function (e) {
      var b = e.target.closest('[data-espera]'); if (!b || !A) return;
      A.espera = +b.getAttribute('data-espera'); pintarEspera();
    });
    $('gbUsar').addEventListener('click', function () { if (A && A.resultado && !reciente()) terminar(A.resultado); });
    $('gbRepetir').addEventListener('click', function () {
      if (!A || reciente()) return;
      prepararAudio(); A.resultado = null; soltarToma(); abrirCamara();
    });
    $('gbVivo').addEventListener('loadedmetadata', function () {
      pintarGiro();
      if (!A || !A.flujo || !$('gbVivo').videoWidth) return;
      A.sirvio = A.lado; if (A.toma.fijo) ladoFijo = A.lado; // solo se recuerda una cámara que sí dio imagen
    });
    $('gbVivo').addEventListener('resize', function () {
      pintarGiro();
      var g = A && A.grabacion, v = $('gbVivo');
      if (!g || !v.videoWidth || !g.ancho) return;
      // El celular se giró a media grabación: el archivo quedaría mitad vertical y mitad horizontal.
      if ((v.videoWidth > v.videoHeight) !== (g.ancho > g.alto)) {
        interrumpir('La pantalla de tu celular giró durante la grabación. ' + (A.toma.horizontal ? 'Déjalo siempre acostado' : 'Activa el bloqueo de rotación') + ' y grábalo otra vez.');
      }
    });
    window.addEventListener('resize', pintarGiro);
    document.addEventListener('visibilitychange', function () {
      if (!A) return;
      if (document.hidden) {
        if (A.estado === 'revisar') return;
        interrumpir(A.estado === 'grabando' || A.estado === 'cuenta' ? 'Saliste de la página y la grabación se detuvo. Grábala otra vez.' : $('gbAviso').textContent);
      } else if (A.estado === 'abriendo' && !A.flujo) abrirCamara();
      else mantenerEncendida();
    });
  }
  conectar();

  window.OrtostepGrabadora = {
    disponible: disponible,
    abrir: abrir,
    cerrar: function (todo) { if (todo) terminar(null); else cancelar(); }, // todo: se cierra el pedido completo, sin mensajes
    abierta: function () { return !!A; },
    grabando: function () { return !!(A && A.estado === 'grabando'); }
  };
})();
