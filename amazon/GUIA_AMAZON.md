# Vender en Amazon México: guía para el dueño y para logística

Revisada el 21 de diciembre de 2026. Lo que dice **[por confirmar]** todavía no lo confirma Amazon: pregúntalo antes de darlo por hecho.

## Cómo funciona, en corto

1. El comprador compra en Amazon y paga ahí.
2. Ves el pedido en Seller Central (o en la app Amazon Seller).
3. Creas el **código de ese pedido** (uno por pedido de Amazon, para la plantilla que compró).
4. Le mandas, por los mensajes de Amazon, la liga `https://ortostep.com.mx/?codigo=EL-CÓDIGO`.
5. El comprador hace su escaneo en la página. Con ese código el pedido queda en $0 (ya pagó en Amazon), de 1 par y pasa solo a diseño, como cualquier pedido.
6. Logística lo envía con Easy Ship: programa la recolección e imprime la etiqueta de Amazon en Seller Central, y revisa que el pedido quede como enviado.

Qué ve el comprador al abrir la liga:

- Arriba: «Tu compra de Amazon ya está pagada. Solo falta tu escaneo para fabricar tus plantillas a tu medida.»
- La plantilla que compró ya está elegida y no se puede cambiar.
- No ve el 2x1 de apertura ni precios por pagar: dice «Pagado en Amazon» y el total es $0.
- No ve ningún acceso a WhatsApp ni el correo de contacto: dice «Escríbenos por los mensajes de tu pedido en Amazon».
- No se le pide su dirección (se envía a la de su compra en Amazon). Su correo y su celular son opcionales.
- Al terminar no le aparece el botón de pago ni el de WhatsApp. Amazon le avisa cuando su pedido va en camino. La página no le manda avisos por WhatsApp.
- Si su código ya no sirve (ya se usó o se apagó) o vuelve a abrir la liga, la página sigue sin 2x1 ni precios y no deja enviar el pedido como uno normal: le dice que escriba por los mensajes de su pedido en Amazon.
- El código se quita de la barra de direcciones en cuanto se abre la página, para que no lo comparta sin querer.

Antes de vender, en Supabase debe estar ejecutado `supabase/schema_v12_amazon.sql` (después de la v11). Sin la v12 la página sigue funcionando, pero no reconoce los códigos de Amazon. Si alguien vuelve a ejecutar la v11 (o la v10), hay que ejecutar otra vez la v12 al final: `/salud` del servicio del WhatsApp lo avisa en `pedidos_de_amazon`.

---

## 1. Qué hacer en Seller Central antes del 30 de diciembre

### 1.1 La promoción de vendedores nuevos

Son dos beneficios distintos (revisados el 21 de diciembre de 2026 en <https://vender.amazon.com.mx/terminos/promocion>):

- **3 meses sin comisión por venta y sin la tarifa de envío de Easy Ship.** Entra quien publica su primer producto a partir del 15 de julio de 2026. La inscripción cierra el **30 de diciembre de 2026**, así que tu primer producto debe estar publicado y a la venta antes de esa fecha. La inscripción es automática, pero Amazon tarda **hasta 2 semanas** en validarla, y lo que te cobre en ese tiempo no se devuelve. Los 3 meses cuentan desde que Amazon te inscribe. El descuento de Easy Ship solo aplica si el producto tiene Easy Ship activo. Hay un tope de ahorro por vendedor: la página dice $200,000, pero con letra dice «cincuenta mil pesos»; pregúntalo a Soporte **[por confirmar]**.
- **365 días sin la mensualidad del plan Profesional.** Cuentan desde el primer día que entraste a Seller Central, no desde que publicas. Necesitas al menos un producto publicado y vender **solo en México**.

**No actives Canadá ni Estados Unidos y no publiques nada ahí.** Si vendes en otro país pierdes los 365 días sin mensualidad. Amazon Canadá ya te pidió una verificación extra: déjala sin terminar.

### 1.2 Dar de alta cada producto

Son dos productos: **Plantilla Clásica** y **Plantilla Deportiva**. Cada uno se da de alta por separado.

1. **Catálogo → Agregar productos →** «Estoy agregando un producto que no se vende en Amazon» (el nombre del botón puede variar un poco).
2. **Categoría.** Sugerida: **Calzado → accesorios para zapatos → plantillas**. Escribe «plantillas» en el buscador de categorías de «Agregar un producto» y confirma ahí cuál te ofrece Amazon. Ojo: **Calzado** (igual que Ropa y Accesorios, y Salud y Cuidado personal) es una «categoría sujeta a autorización»: Amazon tiene que aprobarte antes de que publiques (<https://vender.amazon.com.mx/precios>, «Categorías sujetas a autorización»). Si te sale «Solicitar aprobación», pídela **ese mismo día**, porque puede tardar y la promoción cierra el 30 de diciembre. No elijas una categoría de salud: también pide autorización, y ORTOSTEP no se presenta como algo médico.
3. **Marca:** ORTOSTEP. El registro de marca en Amazon (Brand Registry) va después del registro en el IMPI. Guía oficial: <https://m.media-amazon.com/images/G/33/3P_MX/MXGS/GS_REGISTRO_DE_MARCA_EN_AMAZON.pdf>.
4. **Código de barras (GTIN).** Amazon pide un código de barras por producto. Hay dos caminos:
   - **Exención de GTIN** (pedirle a Amazon que te deje publicar sin código de barras). Es gratis. Sirve para marcas propias sin código de barras. Amazon pide fotos del producto y del empaque donde se vea la marca ORTOSTEP. Es lo más rápido para llegar antes del 30.
   - **Códigos de GS1 México.** Tienen costo anual. Conviene si después vas a vender en tiendas o en otras plataformas que los pidan.
   - Recomendación: pide la exención ahora y deja GS1 para después.
5. **SKU** (tu clave interna): por ejemplo `ORT-CLASICA` y `ORT-DEPORTIVA`.
6. **Precio:** el mismo de la página. **Plantilla Clásica $1,598** y **Plantilla Deportiva $1,798**. Si cambias el precio en la página (panel del WhatsApp, pestaña Datos), cámbialo también en Amazon.
7. **Talla:** como se hace a la medida con el escaneo, es talla única. Si Amazon te obliga a elegir talla, elige «Talla única» (o «Unitalla»). No pongas números de talla. Así lo dicen los textos del punto 5.
8. **Cantidad disponible:** como se fabrica bajo pedido, pon los pares que de verdad puedes hacer dentro del tiempo de preparación (por ejemplo 10) y ajústalo según tu capacidad.
9. **Tiempo de preparación** (en Amazon puede decir «tiempo de gestión»): son los días entre la compra y la entrega a la paquetería. Debe alcanzar para todo esto:
   - días que tarda el comprador en hacer su escaneo (después de recibir tu mensaje): **[__ días]**
   - diseño y fabricación (hoy la página dice 5 a 7 días hábiles): **[__ días]**
   - **Total que pones en Amazon: [N días]**

   Si lo pones corto, los pedidos salen tarde y Amazon te penaliza. Si lo pones largo, menos gente compra. El máximo que permite Amazon México está **[por confirmar]**.
10. **Fotos:** la foto principal debe tener fondo blanco puro, sin textos, y el producto debe ocupar casi toda la imagen (mínimo 1000 px de lado). Las fotos de la página tienen fondo: probablemente necesites fotos nuevas para Amazon.
11. **Envío al comprador:** en la plantilla de envío decide si el envío es gratis para el comprador, como en la página. Recomendado: gratis.

### 1.3 Easy Ship (Envíos Fáciles)

Amazon asigna la paquetería, recoge el paquete en tu dirección y le da seguimiento al comprador. Easy Ship ya quedó inscrito. Revisa esto antes del primer producto:

- **Una sola dirección de recolección:** la del taller donde se empacan los pedidos.
- **Celular de contacto:** el de la persona de logística, para que la paquetería la localice el día de la recolección.
- **Horario de recolección** que sí puedan cumplir.
- **Medidas y peso reales** del paquete empacado: de eso depende la tarifa.

Más información: <https://vender.amazon.com.mx/crecer/easy-ship>.

### 1.4 Atención al cliente

La «Atención al cliente por Amazon» (CSBA) está dada de baja: ustedes contestan los mensajes de los compradores. Revisa los mensajes de Seller Central **todos los días**: Amazon mide qué tan rápido contestas (menos de 24 horas).

---

## 2. La pregunta para Soporte de vendedores

Antes del primer pedido, pregúntale a Amazon si la liga está permitida. Ve a **Seller Central → Ayuda → Obtener soporte** y elige el tema de mensajes con compradores (o «Otro»). Pega este texto tal cual:

```
Hola. Vendo plantillas personalizadas que se fabrican a la medida de los pies de cada comprador. Para fabricarlas
necesito que el comprador me mande fotos y videos de sus pies, que se capturan en mi propia página
(https://ortostep.com.mx), con un código único de su pedido.

1. ¿Está permitido enviarle al comprador, por los mensajes comprador-vendedor, un enlace https a mi propia página
   para que suba ahí sus fotos y videos, como paso necesario para completar su pedido? El mensaje solo lleva ese
   enlace y el código de su pedido: no lleva teléfono, correo, WhatsApp, promociones ni enlaces a otros productos.
2. En esa página le pido su nombre (su celular y su correo son opcionales y no le pido su dirección), que uso solo
   para diseñar y fabricar ese pedido. ¿Está permitido o debo quitar alguno de esos datos?
3. Si no está permitido, ¿cuál es la forma correcta de pedirle al comprador esas fotos y videos para un producto
   hecho a la medida?
4. ¿Cuál es el tiempo de preparación (tiempo de gestión) máximo que puedo poner para un producto hecho a la medida?
5. ¿Los productos hechos a la medida se pueden excluir de devolución en Amazon México?
6. Si el comprador nunca manda sus fotos, ¿cómo cancelo el pedido sin que me penalicen?
7. Tengo dada de baja la Atención al cliente por Amazon. Con Easy Ship, ¿puedo seguir escribiéndole al comprador
   después de la venta por los mensajes comprador-vendedor?

Gracias.
```

Guarda la respuesta (captura de pantalla). Si Amazon dice que la liga **no** está permitida, no mandes ligas y avísale al equipo: hay que cambiar la forma de pedir el escaneo.

Reglas oficiales de mensajes: <https://m.media-amazon.com/images/G/01/SellerCentral/CommunicationGuidelines/MX_Communication_Guidelines.pdf>.

---

## 3. Rutina diaria, por cada pedido de Amazon

**1. Ver el pedido.** En Seller Central → **Pedidos → Administrar pedidos** (o en la app Amazon Seller). Anota:
- el número de pedido de Amazon (17 números, como `702-1234567-1234567`);
- qué compró: Plantilla Clásica o Plantilla Deportiva;
- cuántas piezas. Si compró 2 o más, o las dos plantillas, **no crees el código todavía**: avísale al dueño (hoy un código sirve para 1 par de una plantilla).

**2. Crear el código.** En la **página de logística**, pestaña **Amazon**: escribe el número de pedido, elige la plantilla y crea el código. La página te da el mensaje ya escrito.
Si esa pestaña no aparece (por ejemplo, porque todavía no se publica la versión nueva del servicio del WhatsApp), se hace en Supabase → SQL Editor:

```sql
select amazon_crear_codigo('702-1234567-1234567', 'clasica', 'Tu nombre');   -- o 'deportiva'
```

Si lo creas dos veces para el mismo pedido, te da **el mismo código**: no se duplica.

Por seguridad, cada día (24 horas) se pueden crear hasta **20 códigos nuevos**. Si de verdad hay más pedidos, el dueño sube el número en el panel del WhatsApp, pestaña **Datos**, «Tope de códigos de Amazon por día» (0 = nadie puede crear). Una vez por semana, compara la lista de códigos (pestaña Amazon) con los pedidos de Seller Central: cada código debe ser de un pedido real.

**3. Copiar el mensaje.** Toca **Copiar mensaje** en la página de logística. Si lo creaste en Supabase, usa este texto (cambia el número de pedido, la plantilla y el código):

```
Hola,

Pedido de Amazon 702-1234567-1234567: para hacer tu Plantilla Clásica a tu medida, necesitamos que completes el escaneo de tus pies en esta liga. Es necesario para completar tu pedido:
https://ortostep.com.mx/?codigo=EL-CÓDIGO

El código de tu pedido es EL-CÓDIGO y ya va incluido en la liga (si la página te lo pide, escríbelo tal cual). Se hace desde tu celular. Ten a la mano una hoja blanca tamaño carta y, si puedes, a alguien que te ayude. Hazlo lo antes posible para que te llegue a tiempo: cuando lo termines, empezamos a hacer tus plantillas.

Equipo ORTOSTEP
```

**4. Mandarlo por Amazon.** Abre el pedido en Seller Central → **Contactar al comprador** → elige el motivo que hable de información necesaria para completar el pedido → pega el mensaje → enviar. Sin archivos adjuntos y sin cambiar nada más del texto. Todos los mensajes llevan el número de pedido de Amazon y se mandan a más tardar 30 días después de la compra (regla de Amazon).

**5. Esperar el escaneo.** Cuando el comprador lo envía, el pedido aparece en el sistema con canal `amazon` y su número de pedido de Amazon, y pasa solo a diseño.
- En la pestaña Amazon de logística, los códigos sin usar salen primero, con cuántos días llevan. A los **2 días** la tarjeta se marca y el número de la pestaña se pone de color: mándale **un** recordatorio (botón **Copiar recordatorio**) por el mismo hilo de mensajes de Amazon. Este es el texto (por si lo escribes a mano):

  ```
  Hola,

  Pedido de Amazon 702-1234567-1234567: te recordamos que para hacer tu Plantilla Clásica a tu medida falta el escaneo de tus pies. Es necesario para completar tu pedido. Lo haces desde tu celular en esta liga:
  https://ortostep.com.mx/?codigo=EL-CÓDIGO

  Si ya lo hiciste, no tienes que hacer nada más. Si tienes una duda, contéstanos aquí mismo.

  Equipo ORTOSTEP
  ```
- Si **nunca** lo hace y se acerca el fin del tiempo de preparación: no envíes nada. Pregunta a Soporte de vendedores cómo cancelar sin penalización (pregunta 6 del punto 2) y, al cancelar, apaga el código (paso 8).

**6. Diseño y fabricación.** Igual que cualquier pedido de la página.

**7. Envío con Easy Ship.** En Seller Central, en el pedido: programa la recolección, imprime la **etiqueta de Amazon**, pégala en el paquete y entrégalo a la paquetería de Amazon el día de la recolección. Después revisa que el pedido diga **«Enviado»**; si Amazon te pide confirmar el envío, confírmalo. **[por confirmar con el primer pedido]**
En la página de logística, marca el pedido como enviado con la paquetería y la guía de la etiqueta de Amazon. A los pedidos de Amazon **no** les sale el aviso de WhatsApp: Amazon le avisa al comprador.

**8. Si Amazon cancela o reembolsa el pedido** y el código no se ha usado, apágalo en Supabase → SQL Editor:

```sql
select apagar_cortesia('EL-CÓDIGO');
```

Si el comprador ya hizo su escaneo, avísale al dueño antes de fabricar.

Para volver a encender un código (por ejemplo, si se apagó por error), ve a las instrucciones de arriba de `supabase/schema_v12_amazon.sql`: solo se reactiva si el pedido que lo usó está cancelado.

**Para revisar los códigos y pedidos de Amazon** (Supabase → SQL Editor):

```sql
select codigo, producto, amazon_pedido, creado, creado_por, usado, activo
  from public.cupones where amazon_pedido is not null order by creado desc;

select folio, creado, amazon_pedido, producto, estado, guia
  from public.pedidos where canal = 'amazon' order by creado desc;
```

---

## 4. Qué NO hacer

- **No escribirle al comprador fuera de Amazon:** nada de WhatsApp, llamadas, SMS ni correos, aunque tengas su celular o su correo porque los capturó en la página. Todo va por los mensajes de Amazon. Si él te escribe por WhatsApp, el asistente le contesta normal.
- **No poner en los mensajes de Amazon** teléfonos, correos, WhatsApp, redes sociales, logotipos con ligas ni más ligas que la del escaneo.
- **No mandar promociones** ni invitarlo a comprar en la página (nada del 2x1, descuentos ni «la próxima vez cómprala aquí»).
- **No decir «cupón».** Es «el código de tu pedido».
- **No usar palabras de salud o de medicina** en el anuncio ni en los mensajes. Por ejemplo: «ortopédica», «dolor», «paciente», «diagnóstico», «tratamiento», «corrige», «alivia» o nombres de padecimientos. Hablamos de comodidad, de presión o incomodidad, y de hacerlas a tu medida.
- **No pedir reseñas a cambio de algo** (descuentos, regalos, reembolsos) ni pedir solo reseñas buenas. Si quieres reseñas, usa el botón **Solicitar una reseña** de Amazon en el pedido.
- **No mandar el paquete sin la etiqueta de Easy Ship** ni con otra paquetería.
- **No crear un código para un pedido de 2 piezas o con las dos plantillas** sin hablar antes con el dueño.

---

## 5. Textos del anuncio

Cópialos tal cual en «Agregar un producto». Cada título tiene menos de 75 caracteres (regla de Amazon desde el 27 de julio de 2026 **[por confirmar para México]**). Lo demás va en «Aspectos destacados del producto» (hasta 125). Si Amazon te sugiere otro título, revisa que no traiga palabras como «ortopédica», «dolor» o «corrige»; si las trae, no lo aceptes. Ninguno promete algo médico.

### Plantilla Clásica

**Título** (71 caracteres):

```
ORTOSTEP Plantilla Clásica impresa en 3D a tu medida, uso diario, 1 par
```

**Aspectos destacados del producto** (125 caracteres):

```
Hecha a la medida de tus pies con un escaneo desde tu celular. Para calzado de diario y de trabajo. TPU flexible y microfibra
```

**Viñetas:**

1. HECHA A TU MEDIDA: después de tu compra te mandamos, por los mensajes de Amazon, la liga para escanear tus pies con tu celular. Con tus medidas, tu talla y tus respuestas diseñamos tu par. Tu talla la indicas en el escaneo: aquí no tienes que elegirla.
2. ESCANEO DESDE CASA: solo necesitas tu celular con cámara, una hoja blanca tamaño carta o A4 y, de preferencia, a alguien que te ayude. El escaneo te guía paso a paso y revisa cada foto y video en el momento.
3. PARA TU DÍA A DÍA: pensada para tu calzado de diario y de trabajo, para caminar, trabajar y moverte con comodidad durante todo el día.
4. IMPRESA EN 3D SOLO PARA TI: TPU flexible con recubrimiento de microfibra que deja respirar tu pie. Cada par se diseña con tus datos y se imprime solo para ti.
5. QUÉ RECIBES: 1 par de plantillas ORTOSTEP hechas en México. Las fabricamos cuando recibimos tu escaneo: hazlo lo antes posible para recibirlas a tiempo.

**Descripción:**

```
Las plantillas ORTOSTEP se diseñan desde cero para tus pies. Después de tu compra te mandamos, por los mensajes de Amazon, una liga para hacer tu escaneo con tu celular: una foto para medir cada pie sobre una hoja blanca, un video de cada pie, unas fotos guiadas y unos videos caminando. El escaneo te dice paso a paso qué hacer y revisa cada captura en el momento.

Con tus medidas, tu talla y tus respuestas diseñamos tu Plantilla Clásica y la imprimimos en 3D en TPU flexible, con recubrimiento de microfibra que deja respirar tu pie. Es para tu calzado de diario y de trabajo: para caminar, trabajar y moverte con comodidad.

Tu talla la indicas en el escaneo: aquí no tienes que elegirla. La fabricamos cuando recibimos tu escaneo. Hecha en México.
```

**Palabras clave de búsqueda** (117 bytes, en el campo «Términos de búsqueda»; sin repetir el título ni palabras de relleno):

```
zapatos tenis trabajo caminar diario comodas hechas mexico calzado vestir botas escaneo celular medida pie plantillas
```

### Plantilla Deportiva

**Título** (74 caracteres):

```
ORTOSTEP Plantilla Deportiva impresa en 3D a tu medida, para correr, 1 par
```

**Aspectos destacados del producto** (122 caracteres):

```
Hecha a la medida de tus pies con un escaneo desde tu celular. Para correr y entrenar con tenis. TPU flexible y microfibra
```

**Viñetas:**

1. HECHA A TU MEDIDA: después de tu compra te mandamos, por los mensajes de Amazon, la liga para escanear tus pies con tu celular. Con tus medidas, tu talla y tus respuestas diseñamos tu par. Tu talla la indicas en el escaneo: aquí no tienes que elegirla.
2. ESCANEO DESDE CASA: solo necesitas tu celular con cámara, una hoja blanca tamaño carta o A4 y, de preferencia, a alguien que te ayude. El escaneo te guía paso a paso y revisa cada foto y video en el momento.
3. PARA CORRER Y ENTRENAR: con la firmeza de nuestra línea deportiva, pensada para tenis de correr y de entrenamiento.
4. IMPRESA EN 3D SOLO PARA TI: TPU flexible con recubrimiento de microfibra que deja respirar tu pie, para tus tenis de correr y de entrenamiento.
5. QUÉ RECIBES: 1 par de plantillas ORTOSTEP hechas en México. Las fabricamos cuando recibimos tu escaneo: hazlo lo antes posible para recibirlas a tiempo.

**Descripción:**

```
La Plantilla Deportiva ORTOSTEP se diseña desde cero para tus pies y tu deporte. Después de tu compra te mandamos, por los mensajes de Amazon, una liga para hacer tu escaneo con tu celular: una foto para medir cada pie sobre una hoja blanca, un video de cada pie, unas fotos guiadas y unos videos caminando. El escaneo te dice paso a paso qué hacer y revisa cada captura en el momento.

Con tus medidas, tu talla y tus respuestas diseñamos tu plantilla, con la firmeza de nuestra línea deportiva, y la imprimimos en 3D en TPU flexible con recubrimiento de microfibra. Es para tus tenis de correr y de entrenamiento.

Tu talla la indicas en el escaneo: aquí no tienes que elegirla. La fabricamos cuando recibimos tu escaneo. Hecha en México.
```

**Palabras clave de búsqueda** (110 bytes):

```
plantillas deportivas tenis entrenar gimnasio running caminar comodas hechas mexico escaneo celular medida pie
```

---

## 6. Costos

| Concepto | Plantilla Clásica ($1,598) | Plantilla Deportiva ($1,798) |
|---|---|---|
| Comisión por venta de Amazon (15 %) | unos $240 | unos $270 |
| Tarifa de Easy Ship (según el peso del paquete) | $66 a $84 | $66 a $84 |
| Durante los 3 meses de la promoción (empiezan cuando Amazon te inscribe; lo que se cobre en las primeras 2 semanas no se devuelve) | $0 de comisión y $0 de Easy Ship | $0 de comisión y $0 de Easy Ship |
| Te queda, ya sin promoción (aproximado, antes de impuestos) | unos $1,270 a $1,290 | unos $1,440 a $1,460 |

- El 15 % ya incluye IVA (así lo dice <https://vender.amazon.com.mx/precios>) y es el de Calzado, Ropa y Deportes. Confírmalo cuando elijas la categoría.
- La mensualidad del plan Profesional no se cobra los primeros 365 días si vendes solo en México. Después, según la página de precios (revisada el 21 de diciembre de 2026), son $75 al mes si el mes anterior vendiste menos de $26,000, o $600 si vendiste más.
- Amazon puede retenerte impuestos de tus ventas (ISR e IVA): confírmalo con tu contador y en tu estado de cuenta de Seller Central.
- El comprador de Amazon no paga nada en la página: en el sistema su pedido queda con total $0. Lo que te paga Amazon lo ves en tu estado de cuenta de Seller Central, no en el panel.

---

## 7. Lo que falta confirmar

- **[por confirmar]** Si la liga https a ortostep.com.mx está permitida en los mensajes (punto 2). Es lo más importante.
- **[por confirmar]** El tiempo de preparación máximo para productos hechos a la medida en Amazon México.
- **[por confirmar]** Si en Amazon México se pueden excluir de devolución los productos personalizados. Hasta saberlo, cuenta con que el comprador puede pedir devolución.
- **[por confirmar]** Con Easy Ship y la Atención al cliente por Amazon dada de baja, si puedes seguir escribiéndole al comprador después de la venta.
- **[por decidir]** Cuántos días esperar el escaneo antes del recordatorio y del aviso al dueño. Hoy la página de logística marca el recordatorio a los 2 días; si decides otro número, pídelo al equipo.
- **[por confirmar]** El tope de ahorro de la promoción ($200,000 escrito con número o «cincuenta mil pesos» escrito con letra) y si en Calzado te piden autorización.
- **[por decidir]** Qué hacer con un pedido de Amazon de 2 piezas o con las dos plantillas.
- **[por decidir]** Si la garantía de 30 días de la página también aplica a las compras en Amazon (los términos lo dejan marcado en amarillo).
- **[por decidir]** Fotos del anuncio con fondo blanco.

## 8. Después: el botón «Personalizar» (Amazon Custom)

Decidido el 21 de diciembre de 2026: **primero se vende con códigos** (todo lo de arriba) y **después se agrega el botón «Personalizar ahora»** al mismo anuncio.

- Qué hace: antes de agregar al carrito, el comprador llena un pequeño formulario dentro de Amazon. Ahí puede escribir el nombre que se graba y leer que después de su compra le llega la liga para su escaneo.
- Qué NO hace: no acepta videos y no puede mandar al comprador a ortostep.com.mx. Por eso **los códigos se siguen usando**: la liga del escaneo va en el mensaje después de la compra, nunca en el formulario.
- Ventaja: queda claro desde antes que es un producto hecho a la medida; los productos personalizados no se devuelven por cambio de opinión (sí se reembolsan si llegan dañados o distintos a lo pedido).
- Cómo buscarlo: en el buscador de Seller Central escribe «Amazon Custom» o «personalización», o edita el anuncio y busca una sección de personalización. Si no aparece, pregunta a Soporte de vendedores: «Tengo cuenta Profesional en Amazon México. ¿Puedo registrarme en Amazon Custom (botón "Personalizar ahora") para vender plantillas para calzado hechas a la medida? ¿En qué menú se activa? ¿Funciona con Easy Ship?»
- No pidas talla ni arco en el formulario: la talla se indica en el escaneo de la página.

## Ligas oficiales

- Reglas de mensajes con compradores: <https://m.media-amazon.com/images/G/01/SellerCentral/CommunicationGuidelines/MX_Communication_Guidelines.pdf>
- Precios y comisiones: <https://vender.amazon.com.mx/precios>
- Promoción de vendedores nuevos: <https://vender.amazon.com.mx/terminos/promocion>
- Easy Ship: <https://vender.amazon.com.mx/crecer/easy-ship>
- Registro de marca en Amazon: <https://m.media-amazon.com/images/G/33/3P_MX/MXGS/GS_REGISTRO_DE_MARCA_EN_AMAZON.pdf>
