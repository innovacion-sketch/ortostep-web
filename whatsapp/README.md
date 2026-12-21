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
| **Datos** | Cambiar **tiempos, precios** y políticas. Los que dicen *página y WhatsApp* cambian en los dos lados, y el precio también en los pedidos nuevos. |
| **Probar** | Platicar con el asistente sin mandar nada por WhatsApp. |

Los cambios se usan al momento. No hay que volver a desplegar.

## Qué contesta y qué no

- Contesta solo con lo que está en **Datos** y **Asistente**. Si algo no está, lo dice y pasa el chat a una persona.
- Pasa a una persona: pagos y comprobantes, quejas, garantía, cambios, cancelaciones, facturas, heridas o dolor intenso, borrado de datos, y a quien lo pida.
- Nunca da números de cuenta, descuentos ni diagnósticos.
- De promociones, solo habla del **2x1 de apertura** y solo mientras vale: hasta el día de `promo_2x1_hasta` (pestaña **Datos**) a las 11:59 de la noche, hora del centro de México. Después se apaga sola; durante el mes siguiente el asistente sabe que ya terminó y no lo ofrece aunque lo haya dicho antes en el chat. Vacío = sin 2x1. El texto de la promoción está en el código (`conocimiento.py`), no en **Asistente** ni en las respuestas rápidas: no le agregues ahí textos del 2x1, porque esos no se apagan solos.
- Solo da información de los pedidos hechos con el mismo número desde el que le escriben. En un pedido 2x1 dice los 2 pares y en qué va cada uno (el 2.º par tiene el folio con `-2`). Para enviar o entregar, cambia el folio principal: el `-2` lo sigue si su diseño ya terminó. Si el 1.er par ya salió y el 2.º no, el asistente no dice en qué va el 2.º y pasa el chat a una persona.
- No ve fotos ni videos: los guarda en el chat para que los veas tú.
- WhatsApp solo permite escribir libremente durante las 24 horas siguientes al último mensaje del cliente. Después, hay que esperar a que escriba de nuevo. Para escribirle primero se necesitan plantillas aprobadas por Meta, que este servicio todavía no usa.

## Ponerlo a funcionar

1. **Supabase:** ejecuta `supabase/schema_v4_whatsapp.sql` en una consulta nueva; después de la v7 y la v8, `supabase/schema_v9_tablero.sql` (el Resumen y las respuestas rápidas), y al final `supabase/schema_v10_2x1_apertura.sql` (el 2x1 de apertura). Si vuelves a ejecutar la v4 o la v9, ejecuta otra vez la v10. Sin la v10 no existe `promo_2x1_hasta`, así que el asistente no ofrece el 2x1 (y todo lo demás funciona igual).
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

## Si algo falla

| Qué pasa | Qué revisar |
|---|---|
| No contesta y en **Logs** dice «firma de Twilio no válida» | `TWILIO_AUTH_TOKEN` (debe ser el de la subcuenta) y `PUBLIC_BASE_URL`. |
| No contesta y en **Logs** no aparece nada | El webhook del número en Twilio. |
| «llegó un mensaje para otro número» | `TWILIO_WHATSAPP_FROM`. |
| Se disculpa y pasa todo a una persona | Saldo o clave de Anthropic. `/salud` muestra `ultimo_error_ia`. |
| `base_de_datos` no dice `ok` | El SQL v4 o `SUPABASE_SECRET_KEY`. |

## Probar en una computadora

```
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python tests\test_basico.py          # sin internet ni claves
cd ..\supabase\pruebas && npm install && cd ..\..\whatsapp
.venv\Scripts\python tests\test_integracion.py     # base real en memoria, Twilio y Claude simulados
.venv\Scripts\python tests\test_integracion.py --servir   # deja el panel abierto en http://127.0.0.1:8123/panel/
```

Ninguna prueba manda mensajes reales ni toca la base de producción.
