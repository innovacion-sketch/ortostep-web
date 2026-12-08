/* ==========================================================
   ORTOSTEP — precios y tiempos editables
   Los lee de Supabase (tabla "ajustes") y los pone en la página:
     <span data-ajuste="tiempo_envio">…</span>   <span data-precio="clasica">$…</span>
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
      return a;
    })
    .catch(function () { return {}; });
})();
