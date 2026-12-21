/* ==========================================================
   ORTOSTEP — precios y tiempos editables
   Los lee de Supabase (tabla "ajustes") y los pone en la página:
     <span data-ajuste="tiempo_envio">…</span>   <span data-precio="clasica">$…</span>
     <span data-ajuste-fecha="promo_2x1_hasta">31 de diciembre de 2026</span>   (fecha AAAA-MM-DD escrita en palabras)
   Si no hay conexión o la tabla no existe, se queda lo que está escrito en el HTML.
   ========================================================== */
window.ORTOSTEP_AJUSTES = (function () {
  'use strict';
  var C = window.ORTOSTEP_CONFIG || {};
  if (!C.supabaseUrl || !C.supabaseAnonKey || !window.fetch) return Promise.resolve({});
  var h = { apikey: C.supabaseAnonKey, 'Content-Type': 'application/json' };
  if (/^eyJ/.test(C.supabaseAnonKey)) h.Authorization = 'Bearer ' + C.supabaseAnonKey;
  return fetch(C.supabaseUrl.replace(/\/+$/, '') + '/rest/v1/rpc/ajustes_publicos', { method: 'POST', headers: h, body: '{}' })
    .then(function (r) { return r.ok ? r.json() : {}; })
    .then(function (a) {
      a = a || {};
      document.querySelectorAll('[data-ajuste]').forEach(function (e) {
        var v = a[e.getAttribute('data-ajuste')];
        if (v) e.textContent = v;
      });
      document.querySelectorAll('[data-precio]').forEach(function (e) {
        var v = Number(a['precio_' + e.getAttribute('data-precio')]);
        if (v > 0) e.textContent = '$' + v.toLocaleString('es-MX');
      });
      // Fechas AAAA-MM-DD → «31 de diciembre de 2026». Vacía o mal escrita: se queda lo del HTML.
      var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
      document.querySelectorAll('[data-ajuste-fecha]').forEach(function (e) {
        var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(a[e.getAttribute('data-ajuste-fecha')] || '').trim());
        if (m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31) e.textContent = +m[3] + ' de ' + MESES[+m[2] - 1] + ' de ' + m[1];
      });
      return a;
    })
    .catch(function () { return {}; });
})();
