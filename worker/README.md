# Programa de extracción ORTOSTEP

Convierte cada pedido que llega a Supabase en una **ficha de diseño de plantilla**:

1. Toma las medidas del pie que la página ya calculó con la foto sobre la hoja: largo, ancho, cabezas metatarsales y contorno, en mm.
2. Descarga los videos de movimiento y calcula las métricas de marcha y sentadilla con MediaPipe: cadencia, tiempo de paso, % de apoyo, asimetría y ángulo FPPA de rodilla. La prueba de movimiento es opcional (2026-12-14): llega como `sentadilla` (versión fácil con las dos piernas, o pedidos anteriores) o como `sentadilla-der` y `sentadilla-izq` (versión completa, un video por pierna), que se juntan en un solo resultado `sentadilla`; la pierna la da el video en que se subió, aunque la cámara lo haya guardado en espejo. Si falta o no se pudo medir, se diseña sin el FPPA de esa pierna y la bandera `prueba_movimiento_…` solo informa.
3. Aplica reglas configurables y genera un **diseño sugerido por pie**: largo de plantilla, altura y posición del arco, copa de talón, poste medial, almohadilla metatarsal, talón suave, espesor y relleno de impresión.
4. Marca **banderas** (diabetes, dolor intenso, cirugías, medición dudosa, talla que no cuadra, dolor en el dorso, etc.) que la diseñadora ve en el caso. Por decisión del 2026-11-26, **todos los pedidos pasan a diseño** y solo los detiene la falta de talla. Para volver a detener un tipo de caso, agrega su código a `banderas_que_bloquean` en `reglas.json` (por ejemplo `"diabetes"`).
5. Sube a Supabase `ficha.json` y un `reporte.html` para el ortesista, y registra el estado en la tabla `disenos`.
6. Si se configura `DISENO_CMD`, llama al **sistema de diseño de plantillas** con la ficha y sube los archivos 3D que genere.

Los videos llegan de la grabadora de la página (`assets/js/grabadora.js`), en mp4 o webm. Con poca luz el celular graba menos cuadros por segundo, y a veces se salta algunos, así que el tiempo de cada cuadro se lee del propio video y los videos irregulares se pasan a 30 cuadros por segundo antes de medir. Las pruebas usan los videos de `tests/videos`: la construcción del Dockerfile falla si faltan.

Los videos se borran de la computadora al terminar cada pedido, porque son datos de salud.

## Instalación (Windows)

1. Instala **Python 3.12 o más nuevo** desde python.org. Al instalar, marca "Add Python to PATH".
2. En esta carpeta (`worker`), haz doble clic en **`instalar.bat`**. Crea el entorno e instala MediaPipe, OpenCV y NumPy.
3. Copia `config.ejemplo.env` como **`.env`** y llena:
   - `SUPABASE_URL`: la de tu proyecto.
   - `SUPABASE_SECRET_KEY`: la clave **secreta** (`sb_secret_…`), de Supabase → Project Settings → API Keys.
     ⚠️ Esta clave da acceso total. Va solo en este archivo, en esta computadora. Nunca la pegues en la página web, en un chat ni en GitHub (el `.gitignore` ya excluye `.env`).
4. En Supabase → SQL Editor, ejecuta **`supabase/schema_v2_disenos.sql`**. Crea la tabla `disenos` y el bucket `disenos`.
5. Doble clic en **`iniciar.bat`**: queda vigilando pedidos nuevos cada minuto.

## Comandos

```
.venv\Scripts\python -m ortostep_worker vigilar           # modo continuo
.venv\Scripts\python -m ortostep_worker procesar OS-...    # un pedido por folio
.venv\Scripts\python -m ortostep_worker local CARPETA      # sin Supabase: CARPETA con pedido.json y videos (marcha.mp4, marcha-lateral.mp4 y sentadilla.mp4, o sentadilla-der.mp4 y sentadilla-izq.mp4)
.venv\Scripts\python tests\test_basico.py                  # pruebas
```

## Estados del pedido

| Estado | Significa |
|---|---|
| `nuevo` | Recién llegado de la página |
| `ficha_lista` | Ficha generada, sin banderas, esperando el diseño 3D |
| `disenado` | El sistema de diseño generó los archivos 3D |
| `requiere_revision` | Tiene banderas: el ortesista debe revisarlo antes de diseñar |
| `error_ficha` | Falló 5 veces seguidas. El motivo está en los Logs. Para reintentar: `update pedidos set estado = 'nuevo' where folio = 'OS-…';` |

## 2x1 de apertura

`supabase/schema_v10_2x1_apertura.sql` agrega el 2x1: un solo escaneo y **dos pares** (Clásica y/o Deportiva; Sandalia y Bostoniana nunca entran). Cada par es su **propio pedido**, con su propia ficha, su propio caso en el sistema de plantillas y sus propios STL:

- **Folio `X`** (el principal, el que se cobra): bandera `2x1_par_1_de_2`, «… el par 2 (Plantilla …) es el folio X-2. Fabricar 1 par de cada folio.»
- **Folio `X-2`** (el hermano, el par 2, $0): bandera `2x1_par_2_de_2`, «… del pedido X. Se cobra en el pedido principal.» Usa los mismos videos y medidas que `X`; el producto y la actividad son los de su par.
- Aunque los dos pares sean iguales, son dos folios: se diseña y se fabrica 1 par de cada uno.

La bandera va **primero** (el sistema de plantillas muestra pocas en la cabecera), no detiene el pedido y se repite al inicio de la justificación. `sin_pago` sigue al final. `reporte.html` lo dice debajo del título y `para_diseno.json` trae el bloque informativo `promo` (el formato sigue en `version: 1`).

- El producto lo decide la **columna** `pedidos.producto` (la que validó el servidor), no `datos.producto`.
- El worker **no mira la fecha**: la vigencia (hasta el 31 de diciembre de 2026, hora del centro) la decide la base al registrar el pedido. Un reproceso en enero sigue diciendo 2x1.
- Con código de cortesía (pedido en $0) no hay 2x1, y el worker ignora la promo de un pedido `gratis` aunque la fila dijera otra cosa.
- **Para reprocesar un 2x1, pon en `nuevo` los dos folios**: `update pedidos set estado = 'nuevo' where folio in ('OS-…', 'OS-…-2');` Cada uno lleva su propia versión.
- **Fabricación, envío y entrega**: cambia solo el principal (`en_produccion`, `enviado`, `entregado`). El `-2` lo sigue solo si su diseño ya terminó (`stl_listo` o `disenado` en adelante), porque van juntos. Si su diseño no ha terminado, se queda como va. Si mandas los pares por separado, cambia el `-2` a mano: `update pedidos set estado = 'enviado' where folio = 'OS-…-2';`
- Si cancelas un 2x1 y luego reactivas el principal, su `-2` vuelve solo a `nuevo` y el worker rehace su ficha.
- Si el worker corre antes de ejecutar la v10, Supabase responde que faltan las columnas: sigue trabajando sin ellas (avisa en los Logs) y vuelve a probar cada 10 minutos.

## Ajustar las reglas

Copia `ortostep_worker/reglas_default.json` como **`reglas.json`** en esta carpeta y cambia solo lo que quieras: alturas de arco, copa de talón, posteos, posición de la almohadilla, relleno por peso, bloqueos. Casi todos los valores son **puntos de partida de opinión experta**, no umbrales clínicos validados; el ortesista debe calibrarlos.

## Cuándo se genera el diseño

**Hoy (desde el 2026-12-16), mientras duran las pruebas: todos los pedidos.** `supabase/schema_v5_diseno_automatico.sql` agrega un interruptor, la fila `diseno_automatico` de la tabla `ajustes`:

```sql
update public.ajustes set valor = 'no' where clave = 'diseno_automatico';   -- apagar
update public.ajustes set valor = 'si' where clave = 'diseno_automatico';   -- encender
```

- Con `si`, el pedido se diseña aunque no esté pagado y aunque tenga banderas (por ejemplo, un video que no sirve), y el sistema de plantillas deja sus STL en Drive. La diseñadora ve las banderas y, si no está pagado, también `sin_pago`. Las fichas que se detuvieron **antes** de encenderlo se quedan detenidas.
- Nunca pasa un pedido sin talla («Otra talla»), cancelado o ya rechazado por diseño.
- El sistema de plantillas deja de tomar pedidos cuando tiene 30 casos de la página sin validar. Ese tope se cambia ahí con la variable `ORTOSTEP_COLA`.
- Diseñar no es fabricar: antes de imprimir, confirma el pago en `panel_pedidos` (la situación dice «SIN PAGAR»).

**Con el interruptor en `no`**, un pedido pasa al sistema de plantillas **solo** cuando:

1. **Sus videos sirven.** Se revisan en el celular al subirlos (MediaPipe) y otra vez aquí, con el modelo completo. Si alguno de los 2 videos caminando no sirve (no se ve a la persona o sus pies, o no se detectan pasos), la ficha queda en `requiere_revision` con la bandera `video_…`. La prueba de movimiento no detiene el pedido.
2. **Está pagado**, o es gratis por código. La base de datos solo entrega a diseño los pedidos con `pagado = true` o `gratis = true`. Para marcar un pago, en el SQL Editor:
   ```sql
   select marcar_pagado('OS-...', 'transferencia', 'referencia del pago');
   ```
   O marca la casilla `pagado` en Table Editor → pedidos.

Para ver en qué va cada pedido: `select * from panel_pedidos;` La columna `situacion` dice "esperando pago", "detenido: revisar banderas", "en diseño", "STL listos", etc.

Pruebas del SQL (Postgres embebido, no toca Supabase): `cd supabase/pruebas && npm install && npm test`.

## Flujo hasta el STL (acordado el 2026-11-24)

1. **Este programa** genera la ficha y deja `disenos.estado = 'ficha_lista'`. Si la ficha tiene banderas, queda en `'requiere_revision'`: el ortesista la revisa en el reporte y, si procede, la libera desde el SQL Editor con `select liberar_ficha('<id del pedido>', 1, 'Nombre');`, que deja registrado quién la aprobó.
   - Si un pedido se reprocesa cuando su ficha ya la tomó el sistema de plantillas (o ya tiene STL, o fue rechazada), se crea una **versión nueva** (`v2`, `v3`…) en lugar de pisarla.
2. **El sistema de plantillas**, que corre en el mismo Easypanel, revisa Supabase con `tomar_para_diseno()`. La ficha pasa a `'en_cola_diseno'`. Lee `para_diseno.json` y `medidas.json` y crea el caso en la cola de las diseñadoras con:
   - horma = `producto.horma_para_diseno` (Sandalia y Bostoniana se diseñan como **CLASICA**);
   - densidad = `sugerencias_ortostep.densidad_sugerida.valor`;
   - sucursal = `ORTOSTEP`.
   Lo autodeclarado es **solo informativo**: se muestra a la diseñadora y nunca entra a «notas».
3. Al crear el caso, el sistema llama a `confirmar_caso_diseno()`. Si se cae antes, la ficha se le vuelve a entregar a los 15 minutos.
4. La diseñadora valida y el sistema sube los 2 STL a `disenos/{id_pedido}/v{versión}/stl/`. Después llama a `registrar_stl()`: el diseño pasa a `'stl_validado'` y el pedido a `'stl_listo'`, salvo que ya esté cancelado, en producción o enviado.
   - Si la diseñadora reabre un caso validado, el sistema llama a `retirar_stl()` y borra esos STL: así en la carpeta `stl/` solo queda el par vigente.
   - Si no se puede diseñar, llama a `marcar_diseno_rechazado()`.
   - Los pedidos cancelados no se toman.

Las funciones están en `supabase/schema_v3_integracion.sql`. **Hay que ejecutarlo** en Supabase. Solo funcionan con la clave secreta, que va en las variables del sistema de plantillas en Easypanel.

## Conectar el sistema de diseño de plantillas

Por cada pedido se generan dos archivos en el formato acordado con el proyecto de diseño (`automatizacion de plantillas`):

- **`para_diseno.json`**: contiene el pedido, el cliente, el producto (CLASICA/DEPORTIVA), los pies medidos (largo, ancho, cabezas metatarsales y contorno con origen en el talón), los datos autodeclarados **en un bloque aparte** (nunca en «notas», porque ese sistema convierte las notas en aditamentos), la marcha, las banderas y las sugerencias de ORTOSTEP.
- **`medidas.json`**: `{"left": {"footLength", "footWidth"}, "right": {...}}`, el formato que ese sistema ya lee como medidas opcionales.

Se suben a Supabase Storage en `disenos/{id_pedido}/v1/`. El sistema de diseño **todavía no tiene importador** para ORTOSTEP. Hay dos vías posibles, y la decisión es tuya:

1. El sistema de diseño lee de Supabase con una clave de solo lectura.
2. Este programa le envía cada pedido a una ruta nueva con token.

`DISENO_CMD` (en `.env`) existe para cuando haya un **importador aprobado** que cree el caso en la cola de revisión de las diseñadoras. El programa sustituye `{para_diseno}`, `{ficha}` y `{salida}`, y solo lo llama cuando la ficha no tiene banderas.

> ⚠️ **No conectes `DISENO_CMD` directamente al motor de diseño.** En ese sistema, todo diseño pasa por la validación de una diseñadora antes de imprimirse. Un comando que genere los STL directo se saltaría esa revisión.
>
> Tampoco pruebes contra su servidor real: cada llamada crea un caso de verdad en la cola de las diseñadoras.

### Detalles del formato que conviene saber

- **Largo de la plantilla:** sale de la **talla** (talla 25 → 253 mm), no del largo del pie. En pedidos reales, la talla × 10 queda entre 5 y 22 mm por encima del pie (mediana 13). Si no cae en ese rango, la ficha pone la bandera `talla_corta_*` o `talla_larga_*` y pide revisión.
- **`mtf1_pct` y `mtf5_pct`:** son **fracción** del largo del pie desde el talón, de 0 a 1 (0.71 = 71 %), no de 0 a 100. El JSON lo declara en `unidades`.
- **`cliente.nombre`:** trae nombre y apellido; la página lo exige. De ahí salen las iniciales grabadas y el nombre de los archivos.
- **`sugerencias_ortostep.por_pie`:** usa grados de poste y almohadilla metatarsal, mientras que el sistema de diseño trabaja con cuñas en mm y barras. No hay traducción uno a uno y es criterio clínico, así que el importador las ignora hasta que decidas. Solo `densidad_sugerida` usa su mismo vocabulario.

## Formato de la ficha (resumen)

- `pies.derecho|izquierdo`: `largo_mm`, `ancho_mm`, `ancho_talon_mm` (estimado), `mtp1_pct`, `mtp5_pct` (posición de la 1.ª y 5.ª cabeza metatarsal como fracción del largo, desde el talón), `contorno_mm` (puntos `[x, y]` en mm; `y` desde el talón, `x` positivo hacia el lado interno), `fuente`, `confianza`.
- `marcha`: métricas por video (`marcha-lateral`, `marcha`, `sentadilla`) con su calidad y notas.
- `banderas`: lista `{codigo, mensaje, bloquea}`. `requiere_revision` es verdadero si alguna bloquea.
- `pedido.promo`: `null`, o en un 2x1 qué par es este folio (`este_par` 1 o 2), el folio principal y el otro folio. En `para_diseno.json` va igual en el bloque `promo`.
- `diseno_sugerido.por_pie`: parámetros de diseño por pie; `diseno_sugerido.impresion`: material y relleno.

Ejemplo completo: `tests/salida_ejemplo/ficha.json` y `tests/salida_ejemplo/reporte.html`.

## Limitaciones honestas

- Las medidas son 2D (foto desde arriba). El talón queda tapado por la pierna y su ancho es estimado. **La planta del pie no se mide**: el arco se diseña con reglas, no con un escaneo.
- Las métricas de marcha son de **tamizaje**. Cadencia, tiempo de paso y % de apoyo (de lado) son lo más confiable; el FPPA de la sentadilla detecta desalineación, pero no equivale al valgo real en 3D.
- Está probado con datos sintéticos y con detección de pose en imágenes reales. **Falta validarlo con videos y pies reales** de clientes, comparando contra regla, calibrador y la valoración del ortesista.
