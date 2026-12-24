# Pagos de ORTOSTEP

Cobra los pedidos en línea con **Mercado Pago** (tarjeta y OXXO) y **PayPal**. El pago es **opcional**: el pedido se registra y se diseña aunque nadie pague. Este servicio solo ofrece la liga y anota quién ya pagó.

```
Cliente → https://<pagos>/pagar/<id del pedido> → elige → página de Mercado Pago o PayPal
                    ↑                                              │ aviso firmado
                    └── Supabase (pagos, pedidos.pagado) ←─ este servicio ←─┘ (consulta la orden antes de creerle)
```

Los datos de la tarjeta nunca pasan por aquí.

## Cómo cuida el dinero

- El **monto** sale de `pedidos.total_mxn`. Ni la página ni el cliente lo mandan.
- Un **aviso** solo sirve para ir a preguntarle al proveedor. Si la firma no es válida, se rechaza; si el monto, la moneda o el folio no cuadran, queda en **REVISAR** y el pedido sigue sin pagar.
- Varios clics abren **un solo cobro**. Al pagar, se cierran sus otras ligas. Si aun así paga dos veces, el panel dice cuál de los dos cobros devolver.
- Si un pago queda en **REVISAR**, el cliente ve «lo estamos revisando, no pagues otra vez» en lugar de los botones.
- Si se pierde un aviso, lo resuelven el regreso del cliente o el repaso que corre cada minuto.
- Una **devolución** completa o una **disputa** regresan el pedido a «sin pagar» y lo marcan en REVISAR. Las devoluciones se hacen en el panel de Mercado Pago o de PayPal, no aquí.
- En **modo de prueba** solo acepta los pedidos que tú marcaste con `de_prueba` (las tarjetas de prueba son públicas: cualquiera podría usarlas), y no entrega ligas si las claves de Mercado Pago son de otro modo.
- En el **2x1 de apertura** (`schema_v10_2x1_apertura.sql`) se cobra **un solo** pedido, el principal, por el precio del par más caro; ese total lo calcula la base. En Mercado Pago y PayPal el cobro dice, por ejemplo, «2x1 de apertura: Plantilla Clásica + Plantilla Deportiva ORTOSTEP, pedido OS-…», y en la página de pago aparecen los dos productos y la promoción.
- En los **pedidos de doctor** (`schema_v14_doctores_ajustes.sql`), al terminar de pagar, el botón lo regresa a la página para doctores. Se cobran igual que los demás.
- El **2.º par** del 2x1 tiene su propio folio (`OS-…-2`), vale $0 y **nunca** se cobra: su liga de pago no tiene botones y explica que se paga en el pedido principal. Queda pagado, deja de estarlo con una devolución o se cancela solo, siguiendo al principal (y si reactivas el principal, el `-2` vuelve a `nuevo`). En `panel_pagos` no aparece; ahí el principal dice sus dos pares, por ejemplo `clasica + deportiva (2x1)`. Si el cliente te da el folio `-2` como referencia de una transferencia, `select marcar_pagado('OS-…-2', 'transferencia', '…');` paga el principal (contesta su folio).

## Ver en qué va el dinero

En Supabase → Table Editor → vista `panel_pagos`, o en el SQL Editor:

```sql
select folio, nombre, total_mxn, pago, liga_de_pago from panel_pagos;
```

`liga_de_pago` es la que le puedes mandar a un cliente por WhatsApp. Aparece cuando guardas la dirección de este servicio:

```sql
update ajustes set valor = 'https://<dirección-del-servicio>' where clave = 'pagos_url';
```

Las transferencias se siguen marcando igual: `select marcar_pagado('OS-…', 'transferencia', 'referencia');`

### Cuando dice REVISAR

El texto empieza con el proveedor y el número de orden, y dice qué hacer. Se quita solo cuando lo resuelves:

| Dice | Qué hacer |
|---|---|
| «pagó dos veces» o «el pedido es gratis» | Devuelve **esa** orden en el panel de Mercado Pago o PayPal. |
| «ya estaba marcado como pagado a mano» | Si es el mismo pago: `select marcar_pagado('OS-…', 'mercadopago', 'ORD…');`. Si es otro, devuélvelo. |
| «el pedido ahora cuesta…» o «no coincide» | Corrige `total_mxn`, acéptalo con `marcar_pagado` como arriba, o devuélvelo. |
| «se cobró en línea y además se marcó como pagado a mano» | Si es el mismo pago, confírmalo como arriba. Si son dos, devuelve uno. |
| «el pedido está cancelado y este cobro no se ha devuelto» | Devuelve esa orden. |
| «el cliente disputó el cobro» | Responde la disputa allá. Si te quedas con el dinero, o ya te pagó de otra forma: `select marcar_pagado('OS-…');`. Si lo perdiste y no se va a fabricar, cancela el pedido. |
| «se devolvió el pago completo» | Cancela el pedido si no se va a fabricar. |

## Ponerlo a funcionar (en modo de prueba)

1. **Supabase:** ejecuta `supabase/schema_v6_pagos.sql` en una consulta nueva. Si ya tenías la v10 o alguna posterior, ejecuta otra vez después la v10, la v11, la v12 y la v14 (las que ya tengas), en ese orden: la v6 repone la página de pago sin el 2x1 y sin saber si el pedido es de un doctor.
2. **Easypanel:** App desde GitHub, rama `main`, **Build Path** `/pagos`, `Dockerfile`, puerto **8000**, HTTPS activado. **Una sola réplica.**
3. **Environment:** las variables de `config.ejemplo.env`, con las claves **de prueba**.
4. **Mercado Pago** → tu aplicación → Webhooks → modo **Prueba** → URL `https://<dirección>/avisos/mercadopago`, evento **Order (Mercado Pago)**. Al guardar aparece la clave secreta: es `MP_WEBHOOK_SECRET`.
5. **PayPal** → tu app en **Sandbox** → Add Webhook → URL `https://<dirección>/avisos/paypal`, eventos `Checkout order approved` y los `Payment capture` (completed, pending, declined, denied, refunded, reversed). El **Webhook ID** es `PAYPAL_WEBHOOK_ID`.
6. Abre `https://<dirección>/salud`. Dice `"ok": true`, o qué falta. Comprueba la base y que cada proveedor acepte sus claves; **no** comprueba los avisos (`MP_WEBHOOK_SECRET` y `PAYPAL_WEBHOOK_ID`): eso se ve en el paso 8.
7. Guarda la dirección del servicio, haz un pedido, márcalo como de prueba y abre su `liga_de_pago`:
   ```sql
   update ajustes set valor = 'https://<dirección>' where clave = 'pagos_url';
   update pedidos set de_prueba = true where folio = 'OS-…';
   select folio, pago, liga_de_pago from panel_pagos;
   ```
8. Paga con una tarjeta de prueba y revisa en Easypanel → Logs que no aparezca «aviso con firma inválida». Si aparece, la clave del webhook está mal copiada; el pago se anota de todos modos, pero más tarde.
9. Al terminar, cancela tus pedidos de prueba. Con el diseño automático encendido también llegan a diseño, y al pagarlos con una tarjeta de prueba se ven como pagados:
   ```sql
   update pedidos set estado = 'cancelado' where de_prueba;
   ```
   Avisa a las diseñadoras que los ignoren. No se pueden borrar, porque ya tienen cobros.

## Encenderlo para clientes

1. Haz en modo de prueba al menos un pago aprobado, uno rechazado, uno de OXXO y una devolución.
2. Cambia `PAGOS_MODO=real` y **todas** las claves por las de producción, y crea los dos webhooks también en producción.
3. Haz una compra real pequeña **con cada proveedor** y devuélvela. Un solo pedido alcanza: bájale el total antes de abrir su liga (`update pedidos set total_mxn = 20 where folio = 'OS-…';`), paga con uno, devuélvelo, paga con el otro, devuélvelo y cancela el pedido. Es la única forma de saber que las claves reales, los webhooks y la cuenta funcionan.
4. Pon la dirección en `pagosUrl` de `assets/js/config.js`: con eso aparece «Pagar ahora» al terminar el pedido.
5. Actualiza los textos que hoy dicen que se paga por WhatsApp: las preguntas frecuentes de `index.html`, `terminos.html`, `aviso-privacidad.html` (debe nombrar a Mercado Pago y a PayPal) y el dato `metodos_pago` del panel de WhatsApp.

## Pruebas

```
python tests/test_basico.py          # sin internet ni base; corre también al construir
python tests/test_integracion.py     # servicio real + SQL reales + proveedores simulados
python tests/test_integracion.py --servir   # deja la página abierta para verla
```

Las de integración usan la base de mentira de `supabase/pruebas` (Node; la primera vez, `npm install` ahí) y los puertos 54396, 54395 y 8124. Incluyen pedidos 2x1 pagados con Mercado Pago y con PayPal; ponen el último día del 2x1 en mañana, así que no dependen de la fecha real.
