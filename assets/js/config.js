/* ==========================================================
   ORTOSTEP — configuración
   Edita SOLO este archivo para conectar la página.
   ========================================================== */
window.ORTOSTEP_CONFIG = {
  /* Supabase (recibe pedidos, videos y fotos, y valida códigos).
     Déjalos vacíos y la página funciona en "modo WhatsApp": el cliente
     te manda su resumen y sus archivos por WhatsApp.
     Dónde encontrarlos: Supabase → Project Settings → API.
     La clave "anon" / "publishable" es pública por diseño: es seguro ponerla aquí
     siempre que ejecutes supabase/schema.sql (que bloquea lecturas). */
  supabaseUrl: 'https://plqrtljatdmisluwurmc.supabase.co',
  supabaseAnonKey: 'sb_publishable_puQkW2T2j7_mdeqpDxjNSA_iNu4nvAu',
  bucket: 'expedientes',

  /* Tamaño máximo por archivo, en MB. En el plan gratis de Supabase el máximo es 50. */
  maxUploadMB: 50,

  /* WhatsApp del negocio (lo contesta el bot), sin espacios ni signos: tal como lo
     registró Twilio, 521 + 10 dígitos. */
  whatsapp: '5215666984094',

  /* Productos que se ven en gris con «Próximamente» y todavía no se pueden pedir.
     Para abrir uno, bórralo de la lista (por ejemplo: proximamente: []). */
  proximamente: ['sandalia', 'bostoniana'],

  /* 2x1 de apertura (2 pares de Plantilla Clásica o Deportiva con un solo escaneo; se paga el más caro).
     Quien manda es la base: el ajuste «promo_2x1_hasta» (último día, AAAA-MM-DD) en el panel del WhatsApp,
     pestaña Datos, o en Supabase, tabla "ajustes". Esta fecha solo se usa si la página no pudo leer los ajustes.
     Es el FIN (sin incluirlo), con la hora del centro de México (-06:00, sin horario de verano):
     '2027-01-01T00:00:00-06:00' = vale hasta el 31 de diciembre de 2026 a las 23:59:59.
     Para apagarla antes, déjala vacía ('') y pon vacío también el ajuste promo_2x1_hasta. */
  promo2x1Hasta: '2027-01-01T00:00:00-06:00',

  /* Pagos en línea: dirección del servicio de la carpeta /pagos, sin diagonal al final
     (por ejemplo 'https://pagos.ortostep.com.mx'). Vacío: no aparece el botón de pagar. */
  pagosUrl: '',

  email: 'hola@ortostep.com.mx'
};
