# Plantillas de WhatsApp para los avisos automáticos

El servicio manda dos avisos al cliente cuando logística marca su pedido:

| Aviso | Cuándo sale | Plantilla |
|---|---|---|
| «Tu pedido va en camino» | 5 minutos después de **Marcar enviado** | `ortostep_pedido_enviado` |
| «Tu pedido se entregó» (con video) | 30 minutos después de **Marcar entregado** | `ortostep_pedido_entregado` |

Solo salen de 9:00 a 20:00, hora del centro de México. Si toca de noche, salen a las 9:00 del día siguiente.

WhatsApp solo deja escribirle primero a un cliente con una **plantilla aprobada por Meta**. Por eso hay que crear estas dos en Twilio. Mientras no estén aprobadas y pegadas en el panel, el servicio **no manda nada** y los avisos esperan en la cola. Después de 3 días sin salir se descartan.

> El texto de abajo es el que manda el código. Si cambias una plantilla en Twilio, el texto del chat del panel y el de la página de logística ya no van a coincidir. Avísale a quien mantiene el código para que también cambie `ortostep_whatsapp/avisos.py` y `ortostep_whatsapp/logistica/logistica.js`.

---

## 1. `ortostep_pedido_enviado`

| Campo | Valor |
|---|---|
| Nombre (Template Name) | `ortostep_pedido_enviado` |
| Tipo (Content type) | **Call to action** (`twilio/call-to-action`) |
| Categoría | **Utility** |
| Idioma | **Spanish (MEX)** · `es_MX` |

**Texto (Body).** Cópialo tal cual:

```
Hola {{1}}, tu pedido {{2}} de ORTOSTEP ya va en camino con {{3}}. Tu número de guía es {{4}}. Puedes seguir tu envío con el botón de abajo. Si tienes alguna duda, responde a este mensaje.
```

**Botón** (Call to action → *Visit website*):

| Campo | Valor |
|---|---|
| Texto del botón | `Rastrear envío` |
| Tipo de liga | **Dynamic** (con variable al final) |
| Liga | `https://ortostep.com.mx/rastreo/{{5}}` |

**Variables y ejemplos.** Twilio pide un ejemplo de cada una para que Meta la revise:

| Variable | Qué lleva | Ejemplo |
|---|---|---|
| `{{1}}` | Primer nombre del cliente | `María` |
| `{{2}}` | Folio. En un 2x1, los dos folios | `OS-261221-00079 y OS-261221-00079-2 (2 pares)` |
| `{{3}}` | Paquetería | `DHL` |
| `{{4}}` | Número de guía | `JD0146000062` |
| `{{5}}` | Código de la liga de rastreo (32 letras y números) | `9f1c2b3a4d5e6f708192a3b4c5d6e7f8` |

## 2. `ortostep_pedido_entregado`

| Campo | Valor |
|---|---|
| Nombre (Template Name) | `ortostep_pedido_entregado` |
| Tipo (Content type) | **Media** (`twilio/media`), con **video** |
| Categoría | **Utility** |
| Idioma | **Spanish (MEX)** · `es_MX` |

**Texto (Body).** Cópialo tal cual:

```
Hola {{1}}, tu pedido {{2}} de ORTOSTEP aparece como entregado. Gracias por tu compra. En este video te mostramos cómo usar y cuidar tus plantillas. Si notas presión o incomodidad, o algo no llegó bien, responde a este mensaje y te ayudamos.
```

**Video (Media URL).** Usa la liga **fija** del video de usos y cuidados, sin variables. Requisitos:

- Que se abra sin contraseña. Twilio lo descarga en cada envío: si pide permiso falla con el error 63043, y si no lo puede bajar, con el 63019.
- Que termine en `.mp4` y pese **hasta 16 MB**.
- Que el video sea **H.264** y el audio **AAC**: es lo único que WhatsApp reproduce. En iPhone, al exportarlo elige **Más compatible** (no HEVC); en otros programas, «H.264» o «MP4 (H.264)». Si no se reproduce en WhatsApp, vuelve a exportarlo así.
- Por ejemplo, súbelo a la página como `assets/video/usos-y-cuidados.mp4` y usa `https://ortostep.com.mx/assets/video/usos-y-cuidados.mp4`.
- **Publícalo antes de crear la plantilla.** Meta revisa la plantilla con esa liga: si todavía no existe, la puede rechazar.

**Variables y ejemplos:**

| Variable | Qué lleva | Ejemplo |
|---|---|---|
| `{{1}}` | Primer nombre del cliente | `María` |
| `{{2}}` | Folio. En un 2x1, los dos folios | `OS-261221-00079 y OS-261221-00079-2 (2 pares)` |

---

## Cómo crearlas en Twilio (paso a paso)

Entra tú, con tu sesión, a la **subcuenta de ORTOSTEP**. Es la misma del WhatsApp, no la cuenta principal. Los nombres de los botones pueden variar un poco según la versión de la consola.

1. Abre **Messaging → Templates**. En la consola anterior se llama **Messaging → Content Template Builder**.
2. Toca **Create new template** (o **Create new**).
3. Llena estos campos:
   - **Template name**: `ortostep_pedido_enviado`.
   - **Template language**: español de México (`es_MX`).
   - **Select content type**: **Call to action** para la primera plantilla y **Media** para la segunda.
4. Pega el **Body** tal cual, con las variables `{{1}}`, `{{2}}`… como vienen arriba.
5. Agrega el botón o el video:
   - **Primera plantilla**: en **Add buttons**, elige la acción de abrir una liga (URL). En **Button text** pon `Rastrear envío`. En **URL** escribe `https://ortostep.com.mx/rastreo/{{5}}`. La variable va al final de la liga.
   - **Segunda plantilla**: pega la liga del video.
6. Escribe el **ejemplo** de cada variable con los de las tablas de arriba. Meta los pide para revisar la plantilla.
7. Toca **Save and submit for WhatsApp approval** y elige la categoría **Utility**.
   - Meta suele contestar en menos de una hora. A veces tarda hasta un día hábil.
   - Si la rechaza o la cambia a **Marketing**, no la uses. Con Marketing, WhatsApp puede no entregarla (error 63049). Revisa el motivo que da Twilio y vuelve a enviarla.
8. Cuando diga **Approved**, copia su **Content SID**. Empieza con `HX` y sigue con 32 letras y números. Está en el detalle de la plantilla.

Guía de Twilio: [crear plantillas](https://www.twilio.com/docs/content/create-templates-with-the-content-template-builder).

## Encender los avisos

1. Abre el panel del WhatsApp, pestaña **Datos**.
2. Pega cada `HX…` en su lugar y toca **Guardar**:
   - **Plantilla «tu pedido va en camino»** → el de `ortostep_pedido_enviado`.
   - **Plantilla «tu pedido se entregó»** → el de `ortostep_pedido_entregado`.
3. En **Avisos automáticos por WhatsApp** elige **Sí: encendidos** y toca **Guardar**.

Para **apagar** todo: elige **No**. Para apagar **solo uno** de los avisos: borra su `HX…` y guarda el campo vacío.

## Si un aviso no llega

- En la página de logística, la tarjeta del pedido dice si el aviso está pendiente, si salió o si falló, y por qué.
- Si falla, el chat del cliente queda en rojo en el panel («Espera a una persona»), con el motivo. Avísale tú.
- Los errores más comunes y qué significan están en `ortostep_whatsapp/twilio_canal.py` (lista `ERRORES`).
