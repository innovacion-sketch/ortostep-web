# ORTOSTEP — sitio web

Página de venta y captura de expediente de ORTOSTEP: plantillas personalizadas impresas en 3D.
Sitio estático (HTML + CSS + JS, sin compilación). Está listo para GitHub Pages.

## Estructura

```
index.html              Página principal y flujo de compra (8 pasos)
aviso-privacidad.html   Aviso de privacidad (BORRADOR: completar)
terminos.html           Términos, garantía y devoluciones (BORRADOR: completar)
assets/css/styles.css   Estilos (modo claro y oscuro)
assets/js/config.js     ← lo único que tienes que editar para conectar la página
assets/js/ajustes.js    Pone en la página los precios y tiempos que se editan en el panel
assets/js/app.js        Lógica: revisión de capturas, guardado, envío
assets/js/grabadora.js  Graba los videos dentro de la página (cuenta regresiva, fin automático, repetir)
assets/js/medicion.js   Mide el pie en la foto sobre la hoja (carta o A4, en el navegador)
assets/js/postura.js    Revisa con MediaPipe que en los videos se vean el cuerpo y los pies
assets/js/zonas-dolor.js  Forma de cada zona de presión o incomodidad (va sobre los dibujos de assets/img/pies)
assets/img/             Imágenes
supabase/schema.sql     Base de datos: pedidos, archivos y códigos
supabase/schema_v2_disenos.sql   Tabla y bucket de fichas de diseño
worker/                 Programa de extracción (computadora del taller): métricas de marcha,
                        ficha de diseño y exportación al sistema de plantillas. Ver worker/README.md
supabase/schema_v4_whatsapp.sql   Precios, tiempos y respuestas editables, y chats de WhatsApp
supabase/schema_v8_textos.sql     Respuestas de WhatsApp que hablan de comodidad (después de la v4 y la v7)
supabase/schema_v9_tablero.sql    Resumen (estadísticas) y respuestas rápidas del panel de WhatsApp (después de la v8)
supabase/schema_v10_2x1_apertura.sql  2x1 de apertura: 2 pares (Clásica o Deportiva) por el precio del más caro, hasta el día de promo_2x1_hasta (después de la v9)
supabase/schema_v11_logistica_avisos.sql  Logística (revisar datos, guía, enviado, entregado) y avisos automáticos por WhatsApp, apagados hasta que los enciendas (después de la v10)
supabase/schema_v12_amazon.sql    Pedidos de Amazon México: un código de un solo uso por cada pedido de Amazon, para una sola plantilla; sin avisos por WhatsApp (después de la v11)
supabase/schema_v13_doctores.sql  Página para doctores: registro con aprobación, precio de doctor, recetas y pedidos para sus clientes (después de la v12)
supabase/schema_v14_doctores_ajustes.sql  Ajustes a la página para doctores: cancelar desde el panel, pagos en proceso y avisos más claros (después de la v13)
doctores/                         La página para doctores (ortostep.com.mx/doctores/)
whatsapp/               WhatsApp con asistente y panel del equipo. Ver whatsapp/README.md
```

## Cómo funciona el envío de pedidos

La página tiene dos modos, según `assets/js/config.js`:

| | **Modo Supabase** (recomendado) | **Modo WhatsApp** (sin configurar) |
|---|---|---|
| Respuestas del cliente | Se guardan en la tabla `pedidos` | Se abren en WhatsApp ya escritas |
| Videos y fotos | Se suben a un almacenamiento privado | El cliente los adjunta en el chat |
| Códigos de cortesía | Se validan en el servidor, con límite de usos y vencimiento | Se anotan y los validas tú a mano |
| Folio | Automático (`OS-AAMMDD-XXXXX`) | Lo das tú por WhatsApp |

En ningún modo los códigos aparecen en el código de la página.

## Paso a paso: conectar Supabase (unos 10 minutos)

1. Crea una cuenta y un proyecto en [supabase.com](https://supabase.com) (el plan gratis alcanza para empezar). Región sugerida: la más cercana a México.
2. En el proyecto ve a **SQL Editor → New query**, pega todo `supabase/schema.sql` y presiona **Run**.
3. Ve a **Project Settings → API** y copia:
   - **Project URL** → `supabaseUrl`
   - La clave **anon public** (o **publishable**) → `supabaseAnonKey`
4. Pégalas en `assets/js/config.js`. Esa clave es pública por diseño; lo que protege tus datos es `schema.sql`, que impide leer, listar o borrar desde la página.
5. Para ver pedidos: **Table Editor → pedidos**. Los videos y fotos están en **Storage → expedientes → (id del pedido)**.
6. Para crear códigos de cortesía (el pedido queda en $0 y no pide pago), ejecuta `supabase/schema_v7_cortesia.sql` una vez y luego, en el SQL Editor: `select crear_cortesia('TUPALABRA', 100, null, 'general');` (la misma palabra para todos, hasta 100 pedidos, sin vencimiento). Para apagarla: `select apagar_cortesia('TUPALABRA');`. Si vuelves a ejecutar `schema.sql`, la v3 o la v4, ejecuta otra vez la v7, después la v10, la v11, la v12 y al final la v14.
7. Pedidos de Amazon (el comprador ya pagó en Amazon): ejecuta `supabase/schema_v12_amazon.sql` una vez. Por cada pedido de Amazon, en el SQL Editor: `select amazon_crear_codigo('702-1234567-1234567', 'clasica', 'tu nombre');` (o `'deportiva'`). Devuelve el código y su liga (`https://ortostep.com.mx/?codigo=…`): mándasela al comprador por los mensajes de Amazon, sin teléfono, correo, WhatsApp ni promociones. Si lo pides otra vez para el mismo pedido, devuelve el mismo código. Más detalles al principio de ese archivo.
8. Página para doctores: ejecuta `supabase/schema_v13_doctores.sql` una vez, después `supabase/schema_v14_doctores_ajustes.sql`, y publica enseguida (ver DESPLIEGUE.md: el orden importa). En el panel, pestaña **Doctores**, pones el precio de doctor (sin precio nadie puede pedir), apruebas a cada doctor y le mandas su liga, revisas las recetas y confirmas que el diseño terminado ya las lleva. Un pedido de doctor entra a diseño solo cuando está pagado y con la receta aceptada, y no se puede enviar sin esa confirmación. Si vuelves a ejecutar `schema.sql`, ejecuta otra vez la v13 y la v14 al final; si vuelves a ejecutar cualquier otra anterior, la v14 al final.

> **Límite de tamaño:** en el plan gratis cada archivo puede pesar hasta 50 MB. Los videos se graban dentro de la página y pesan unos 10 a 15 MB. Solo si el navegador no deja grabar ahí se usa la cámara del celular, y un video en 4K puede pasarse: la página avisa y pide repetirlo. Si necesitas más, sube de plan y cambia `maxUploadMB` en `config.js` y `file_size_limit` en Storage.

> **Aviso de pedidos nuevos (opcional):** en Supabase → Database → Webhooks puedes mandar un aviso a tu correo, Slack, etc. cada vez que entra un registro en `pedidos`.

## Publicar en GitHub Pages

1. Crea un repositorio en GitHub y sube todo el contenido de esta carpeta.
2. **Settings → Pages → Build and deployment → Deploy from a branch →** rama `main`, carpeta `/ (root)`.
3. Para usar `ortostep.com.mx`: en esa misma pantalla escribe el dominio en **Custom domain**, y en tu proveedor de dominio crea los registros DNS que indica GitHub. Activa **Enforce HTTPS** (la cámara del celular solo funciona con HTTPS).

## Antes de publicar: pendientes

- [ ] Completa lo marcado en amarillo en `aviso-privacidad.html` y `terminos.html` (razón social, domicilio, RFC, plazos) y pide a un abogado que los revise.
- [ ] Ejecuta `supabase/schema_v4_whatsapp.sql`, la v7, `supabase/schema_v8_textos.sql`, `supabase/schema_v9_tablero.sql`, `supabase/schema_v10_2x1_apertura.sql`, `supabase/schema_v11_logistica_avisos.sql` y `supabase/schema_v12_amazon.sql`, en ese orden. Si vuelves a ejecutar alguno de los anteriores, ejecuta otra vez la v10, la v11 y la v12 al final, y después la v14 si ya tienes la página para doctores. Desde ahí, los precios y tiempos se cambian en el panel de WhatsApp (pestaña Datos), no en el código.
- [ ] Página para doctores: que un abogado revise la sección 12 de `terminos.html` y si la venta con receta necesita aviso o permiso ante COFEPRIS, y decide si un error en la receta o en la talla se repone sin costo (hoy los términos no lo dicen).
- [ ] Despliega el WhatsApp y conecta el número en Twilio (ver whatsapp/README.md).
- [ ] Si la página anterior estuvo publicada, sus códigos gratis quedaron expuestos: desactívalos en la tabla `cupones` (`activo = false`) y crea nuevos.
- [x] Conecta Supabase.
- [ ] Haz un pedido de prueba completo desde un celular Android y un iPhone.
- [x] Ejecuta `supabase/schema_v2_disenos.sql` en Supabase.
- [ ] Ejecuta `supabase/schema_v3_integracion.sql` en Supabase (conexión con el sistema de plantillas).
- [ ] Despliega el programa de extracción en Easypanel (ver DESPLIEGUE.md).
- [ ] Valida la medición con 10 a 20 pies reales (regla o calibrador) antes de confiar en ella para producción.

## Qué revisa la página en cada captura

En el celular del cliente, sin enviar nada:

- **Los videos no se eligen de la galería:** se graban en el momento, se ven antes de aceptarlos y se pueden repetir. Si la nueva toma no sirve, se conserva la anterior. Un video cortado (llamada, otra app, celular girado) se descarta con aviso.
- **Videos:** duración mínima (10 s para el escaneo, 6 s para marcha y sentadilla), resolución, luz y tamaño máximo. En los videos de movimiento, MediaPipe Pose revisa que se vea a la persona, sus pies y su cuerpo completo, que no haya otra persona y, en el lateral, que cruce el cuadro. La prueba de movimiento es opcional y el cliente elige: la versión fácil (media sentadilla con las dos piernas, agarrado de una silla, 1 video), la completa (sentadilla en una pierna, 1 video por pierna) o «No puedo hacer esta prueba».
- **Tomar o elegir la foto:** en el celular, «Tomar foto» abre la cámara y «o elegir una que ya tengo» abre la galería. Son dos botones a propósito: en Android reciente, uno solo abre Google Fotos sin ofrecer la cámara.
- **Zonas de presión o incomodidad** (en los datos, `dolor`): tres vistas (planta, por arriba y por detrás) con los dos pies. Cada zona se guarda con el nombre general que usan las reglas (`zona`), la parte exacta (`detalle`) y el pie (`pie`: derecho, izquierdo o ambos). Si agregas una zona, ponla en `zonas-dolor.js` y en `ZONES` de `app.js`.
- **Página al día:** al publicar, sube el número `?v=` de `index.html` y `app.js`. La página lo compara con el del servidor: se actualiza sola si no hay un pedido a medias y, si lo hay, solo avisa con un botón.
- **Fotos:** resolución mínima, luz (ni muy oscura ni quemada) y nitidez (detecta fotos movidas o borrosas).
- **Fotos de medida:** detecta la hoja, distingue carta de A4 aunque la foto esté inclinada, corrige la perspectiva y mide en mm el largo (desde la pared), el ancho del antepié, la posición de la 1.ª y la 5.ª cabeza metatarsal y el contorno del pie. Con eso llena el largo y sugiere la talla.
- Si hay un error grave, la captura no se acepta. Si es solo una advertencia, se acepta y se le recomienda repetirla. El equipo hace la revisión final.

El avance se guarda en el navegador del celular (localStorage + IndexedDB) y se borra al enviar el pedido.
