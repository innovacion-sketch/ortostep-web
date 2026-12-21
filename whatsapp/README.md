# WhatsApp de ORTOSTEP

Contesta el WhatsApp de ORTOSTEP con las preguntas frecuentes, dice a cada cliente en qué va **su** pedido y pasa el chat a una persona cuando hace falta. Es independiente de cualquier otro WhatsApp: tiene su propio número, su propia subcuenta de Twilio y sus propias claves.

```
Cliente ⇄ WhatsApp ⇄ Twilio ⇄ este servicio ⇄ Supabase (datos, respuestas, pedidos, chats)
                                     ⇅
                                  Claude (redacta la respuesta)
```

## El panel

Está en `https://<dirección-del-servicio>/panel/` y se entra con `PANEL_PASSWORD`.

| Pestaña | Para qué |
|---|---|
| **Resumen** | Estadísticas de hoy, 7, 30 o 90 días: personas que escribieron, quién contestó, chats que pasaron a una persona y cuánto tardó el equipo, pedidos (también los del 2x1 de apertura y cuántos pares hay que hacer), ventas y en qué etapa va cada pedido. |
| **Chats** | Ver las conversaciones. En rojo, quien espera a una persona. Si contestas tú, el asistente se calla en ese chat hasta que lo devuelvas o pasen las horas de `horas_reactivar_bot`. |
| **Respuestas rápidas** | Textos listos para contestar: en un chat escribe `/` o toca ⚡ y elige uno. Pueden llevar `{precio_clasica}` y los demás datos. |
| **Asistente** | Cambiar, apagar o agregar las preguntas frecuentes que usa el asistente. |
| **Datos** | Cambiar **tiempos, precios** y políticas. Los que dicen *página y WhatsApp* cambian en los dos lados, y el precio también en los pedidos nuevos. Aquí también se encienden los avisos automáticos de envío y entrega. |
| **Probar** | Platicar con el asistente sin mandar nada por WhatsApp. |

Los cambios se usan al momento. No hay que volver a desplegar.

## Qué contesta y qué no

- Contesta solo con lo que está en **Datos** y **Asistente**. Si algo no está, lo dice y pasa el chat a una persona.
- Pasa a una persona: pagos y comprobantes, quejas, garantía, cambios, cancelaciones, facturas, heridas o dolor intenso, borrado de datos, y a quien lo pida.
- Nunca da números de cuenta, descuentos ni diagnósticos.
- De promociones, solo habla del **2x1 de apertura** y solo mientras vale: hasta el día de `promo_2x1_hasta` (pestaña **Datos**) a las 11:59 de la noche, hora del centro de México. Después se apaga sola; durante el mes siguiente el asistente sabe que ya terminó y no lo ofrece aunque lo haya dicho antes en el chat. Vacío = sin 2x1. El texto de la promoción está en el código (`conocimiento.py`), no en **Asistente** ni en las respuestas rápidas: no le agregues ahí textos del 2x1, porque esos no se apagan solos.
- Solo da información de los pedidos hechos con el mismo número desde el que le escriben. En un pedido 2x1 dice los 2 pares y en qué va cada uno (el 2.º par tiene el folio con `-2`). Para enviar o entregar, cambia el folio principal: el `-2` lo sigue si su diseño ya terminó. Si el 1.er par ya salió y el 2.º no, el asistente no dice en qué va el 2.º y pasa el chat a una persona.
- No ve fotos ni videos: los guarda en el chat para que los veas tú.
- WhatsApp solo permite escribir libremente durante las 24 horas siguientes al último mensaje del cliente. Después, hay que esperar a que escriba de nuevo. Para escribirle primero se necesitan plantillas aprobadas por Meta. El servicio solo las usa para los avisos automáticos de envío y entrega (ver «Logística y avisos automáticos»). En el chat del panel esos avisos se ven como **Aviso automático**.

## Ponerlo a funcionar

1. **Supabase:** ejecuta `supabase/schema_v4_whatsapp.sql` en una consulta nueva; después de la v7 y la v8, `supabase/schema_v9_tablero.sql` (el Resumen y las respuestas rápidas), después `supabase/schema_v10_2x1_apertura.sql` (el 2x1 de apertura) y al final `supabase/schema_v11_logistica_avisos.sql` (logística y avisos automáticos). Si vuelves a ejecutar la v4 o la v9, ejecuta otra vez la v10 y la v11. Sin la v10 no existe `promo_2x1_hasta`, así que el asistente no ofrece el 2x1. Sin la v11 no funcionan la página de logística ni los avisos. Todo lo demás funciona igual.
2. **Easypanel:** App desde GitHub, rama `main`, **Build Path** `/whatsapp`, `Dockerfile`, puerto **8000**, HTTPS activado. **Una sola réplica.**
3. **Environment:** las variables de `config.ejemplo.env`.
4. Abre `https://<dirección>/salud`. Dice `"listo": true`, o qué falta.
5. Entra al panel y usa **Probar**.
6. **Twilio** (siguiente sección).
7. Escribe desde tu celular al número nuevo. Cuando conteste, cambia `whatsapp` en `assets/js/config.js` para que la página use ese número.

`/salud` revisa que las variables de Twilio estén escritas, no que sean correctas. Eso se comprueba con el primer mensaje.

### Twilio

Twilio permite **una sola cuenta de WhatsApp Business (WABA) por cuenta o subcuenta**. Si otra marca ya usa WhatsApp en la cuenta principal, ORTOSTEP necesita su propia **subcuenta**.

1. Crea la subcuenta «ORTOSTEP». Su **Account SID** y su **Auth Token** son los que van en Easypanel.
2. El número debe estar en esa subcuenta. Se puede comprar ahí mismo o mover el que ya tienes desde la cuenta principal (Twilio lo hace por API, no con un botón).
3. Dentro de la subcuenta: **WhatsApp Senders → Create new sender →** elige el número **→ Continue with Facebook**. Elige el portafolio de Meta, crea una cuenta de WhatsApp Business nueva para ORTOSTEP y verifica el número con el código.
4. Abre el número ya registrado, **Edit Sender**, y pon en el webhook de mensajes entrantes, con método **POST**:
   ```
   https://<dirección>/webhooks/twilio/whatsapp
   ```
   El aviso de entregado o leído (`/webhooks/twilio/estado`) lo pide el servicio en cada envío. No hay que configurarlo.

Guías de Twilio: [registrar un número](https://www.twilio.com/docs/whatsapp/self-sign-up) · [una WABA por cuenta](https://www.twilio.com/docs/whatsapp/key-concepts)

## Logística y avisos automáticos

La página de logística está en `https://<dirección-del-servicio>/logistica/`. También se abre con `https://ortostep.com.mx/logistica`. Tiene su propia contraseña, `LOGISTICA_PASSWORD`, distinta de la del panel: quien hace los envíos no ve los chats. Funciona en el celular y en la computadora.

| Pestaña | Qué se hace |
|---|---|
| **Por revisar** | Pedidos pagados con su diseño terminado. En un 2x1, los 2 pares (van juntos en el mismo paquete). Revisa nombre, dirección, teléfono, productos y pares, y toca **Datos revisados**. |
| **Listos para guía** | Haz la guía en Envíos Internacionales (botón en la tarjeta). Captura la paquetería, el número de guía y, si la tienes, la liga de rastreo. Toca **Marcar enviado**: antes de guardar, la página muestra el mensaje que recibirá el cliente. |
| **En camino** | La guía, la liga y si el aviso al cliente ya salió. **Corregir guía** si hubo un error. **Marcar entregado** cuando la paquetería lo muestre entregado. |
| **Entregados** | Los de los últimos 30 días, con la fecha y el aviso de gracias. |
| **En diseño** | Pedidos pagados que todavía se diseñan. Solo para ver lo que viene. |

Cada paso queda con el nombre de quien lo hizo. La página lo pregunta la primera vez y lo recuerda en ese celular.

**Avisos automáticos por WhatsApp**

- Al marcar enviado, el cliente recibe «tu pedido va en camino» con la paquetería, la guía y el botón **Rastrear envío**. Sale 5 minutos después.
- Al marcar entregado, recibe el agradecimiento con el video de usos y cuidados. Sale 30 minutos después.
- Solo salen de 9:00 a 20:00, hora del centro de México. Lo que toca de noche (o si se encienden de noche) sale a las 9:00.
- **Marcar enviado** sirve una sola vez. Si la guía estaba mal, usa **Corregir guía** en **En camino**. La página no acepta una guía que ya está en el pedido de otro cliente.
- Al cliente le llegan como máximo 2 avisos «va en camino» (el primero y una corrección). Si la guía se corrige otra vez, la página lo dice: avísale por el chat.
- El botón lleva a `https://ortostep.com.mx/rastreo/<código>`. Si capturaste la liga de la paquetería, lleva ahí. Si no, muestra la paquetería y la guía. Nunca muestra el nombre, el teléfono ni la dirección.
- La liga de la paquetería solo se acepta si es de una de las páginas de **Panel → Datos → Páginas de paquetería que se aceptan como liga de rastreo** (`dominios_rastreo`). Si usas otra paquetería, agrega ahí su dominio (por ejemplo `paqueteria.com.mx`). Así nadie puede mandar al cliente a otra página desde la liga de ORTOSTEP.
- Si un aviso no llega, la tarjeta lo dice y el chat del cliente queda en rojo en el panel, con el motivo. Avísale tú.
- Mientras el interruptor diga **No** o falte una plantilla, no se manda ningún WhatsApp. La página funciona igual y lo avisa arriba. Los avisos que esperan más de 3 días se descartan, para no mandar avisos viejos al encender.

**Para encenderlo (una sola vez)**

1. **Easypanel:** en **Environment** agrega `LOGISTICA_PASSWORD`, de mínimo 10 caracteres y distinta de `PANEL_PASSWORD`. Después toca **Implementar**. Sin ella, la página dice que está apagada.
2. **Supabase:** ejecuta `supabase/schema_v11_logistica_avisos.sql`, después de la v10. Se puede ejecutar más de una vez.
3. **Video:** sube el video de usos y cuidados a la página (en H.264 y AAC, hasta 16 MB; ver [plantillas_twilio.md](plantillas_twilio.md)) y **publica la página web**. Su nginx también manda `/rastreo/…` y `/logistica` a este servicio. Abre la liga del video en el celular para ver que funciona: la plantilla del video necesita esa liga ya publicada.
4. **Twilio:** crea las 2 plantillas y mándalas a aprobar. Los textos y los pasos están en [plantillas_twilio.md](plantillas_twilio.md).
5. **Panel → Datos:** pega el **Content SID** (`HX…`) de cada plantilla aprobada.
6. **Panel → Datos:** en **Avisos automáticos por WhatsApp** elige **Sí: encendidos**.
7. Abre `/salud`: `logistica_y_avisos_automaticos` debe decir `ok` y `pagina_logistica`, `true`.

## Si algo falla

| Qué pasa | Qué revisar |
|---|---|
| No contesta y en **Logs** dice «firma de Twilio no válida» | `TWILIO_AUTH_TOKEN` (debe ser el de la subcuenta) y `PUBLIC_BASE_URL`. |
| No contesta y en **Logs** no aparece nada | El webhook del número en Twilio. |
| «llegó un mensaje para otro número» | `TWILIO_WHATSAPP_FROM`. |
| Se disculpa y pasa todo a una persona | Saldo o clave de Anthropic. `/salud` muestra `ultimo_error_ia`. |
| `base_de_datos` no dice `ok` | El SQL v4 o `SUPABASE_SECRET_KEY`. |
| La página de logística dice que está apagada | `LOGISTICA_PASSWORD` en Easypanel: mínimo 10 caracteres y distinta de `PANEL_PASSWORD`. |
| Logística dice «Falta ejecutar schema_v11…» | Ejecuta `supabase/schema_v11_logistica_avisos.sql`. |
| Un aviso automático no se pudo mandar | El motivo sale en la tarjeta de logística y en el chat del panel. Revisa la plantilla en Twilio: aprobada, categoría **Utility** y el Content SID bien pegado en **Datos**. |
| Logística dice que la liga de rastreo «debe ser de la página de la paquetería» | La liga es de una página que no está en **Datos → Páginas de paquetería…**. Si es la página real de la paquetería, agrega su dominio ahí. Si no, deja la liga vacía. |
| Un aviso le llegó dos veces al cliente | Pasa si Twilio tardó más de 20 segundos en contestar (no se sabe si lo aceptó y se vuelve a intentar). En **Logs** sale «No se pudo conectar con Twilio». |

## Probar en una computadora

```
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python tests\test_basico.py          # sin internet ni claves
cd ..\supabase\pruebas && npm install && cd ..\..\whatsapp
.venv\Scripts\python tests\test_integracion.py     # base real en memoria, Twilio y Claude simulados
.venv\Scripts\python tests\test_integracion.py --servir   # deja el panel abierto en http://127.0.0.1:8123/panel/
#   y la página de logística en http://127.0.0.1:8123/logistica/ (contraseña: logistica-de-prueba), con pedidos de ejemplo
```

Ninguna prueba manda mensajes reales ni toca la base de producción.
