# Despliegue en el VPS (Easypanel)

Son tres apps en el mismo proyecto de Easypanel, todas desde este repositorio de GitHub (`innovacion-sketch/ortostep-web`, rama `main`).

| App | Qué hace | Construcción | Puerto | Dominio |
|---|---|---|---|---|
| `ortostep-web` | La página (sitio estático con nginx) | Ruta `/`, `Dockerfile` | 80 | `ortostep.com.mx` (con HTTPS) |
| `ortostep-extraccion` | Programa que convierte cada pedido en ficha de diseño | Ruta `/worker`, `Dockerfile` | ninguno | ninguno |
| `ortostep-whatsapp` | Contesta el WhatsApp y tiene el panel para editar precios, tiempos y respuestas | Ruta `/whatsapp`, `Dockerfile` | 8000 | el de Easypanel (con HTTPS) |

> En el Easypanel actual los nombres quedaron distintos: la página es `ortostep` y el programa de extracción es `ortostep-web`. Funciona igual; solo no los confundas al darle Deploy.

## 1. La página

1. En Easypanel → tu proyecto → **+ Service → App**. Nombre: `ortostep-web`.
2. **Source → GitHub**: repositorio `innovacion-sketch/ortostep-web`, rama `main`, **Build Path** `/`.
3. **Build → Dockerfile**: archivo `Dockerfile`.
4. **Domains → Add Domain**: `ortostep.com.mx` (y `www.ortostep.com.mx` si lo usas), puerto **80**, HTTPS activado.
5. **Deploy**. Comprueba que `https://ortostep.com.mx/salud` responda `ok`.
6. En tu proveedor de dominio, apunta `ortostep.com.mx` (registro A) a la IP del VPS. Easypanel saca el certificado HTTPS solo. La cámara del celular **requiere HTTPS**.
7. Cuando el dominio funcione, apaga la copia de GitHub Pages para no tener dos páginas: GitHub → Settings → Pages → *Unpublish site*.

## 2. El programa de extracción

1. **+ Service → App**. Nombre: `ortostep-extraccion`.
2. **Source → GitHub**: el mismo repositorio, rama `main`, **Build Path** `/worker`.
3. **Build → Dockerfile**: archivo `Dockerfile`. La construcción corre las pruebas y descarga el modelo de pose; si algo falla, no se despliega.
4. **Environment**:
   ```
   SUPABASE_URL=https://plqrtljatdmisluwurmc.supabase.co
   SUPABASE_SECRET_KEY=sb_secret_...      ← la clave SECRETA; solo aquí, nunca en la página ni en GitHub
   INTERVALO_SEGUNDOS=60
   ```
5. Sin dominio ni puerto. **Deploy**. En **Logs** debe aparecer `Vigilando pedidos nuevos cada 60 s`.
6. Recursos: con 1 vCPU y 2 GB alcanza. Cada pedido tarda de 1 a 3 minutos en analizar los 3 videos.

> Antes de esto, `supabase/schema_v2_disenos.sql` debe estar ejecutado en Supabase (ya lo hiciste).

## 3. El WhatsApp

Ver los pasos en [whatsapp/README.md](whatsapp/README.md). Antes, ejecuta en Supabase `supabase/schema_v4_whatsapp.sql`, la v7, `supabase/schema_v8_textos.sql`, `supabase/schema_v9_tablero.sql`, `supabase/schema_v10_2x1_apertura.sql`, `supabase/schema_v11_logistica_avisos.sql` y `supabase/schema_v12_amazon.sql` (pedidos de Amazon), en ese orden (si algún día vuelves a ejecutar la v4, ejecuta otra vez la v9, la v10, la v11 y la v12; si vuelves a ejecutar cualquier otro, ejecuta otra vez la v10, la v11 y la v12 al final). Para la página de doctores, al final ejecuta `supabase/schema_v13_doctores.sql` y `supabase/schema_v14_doctores_ajustes.sql` (la v14 siempre es la última: si vuelves a ejecutar cualquier otro, ejecútala otra vez) y publica en este orden: el programa de extracción, el WhatsApp y la página. Hazlo todo seguido, el mismo día: desde que se ejecuta el SQL, el asistente del WhatsApp ya manda a los doctores a `ortostep.com.mx/doctores` (si vas a dejar la página para después, apaga esa respuesta en el panel, pestaña **Asistente**, y enciéndela cuando la página abra). Usa **una sola réplica**.

## 4. Actualizaciones

Cada cambio que se sube a `main` se publica con **Deploy** en cada app. Para que sea automático, activa **Auto Deploy** en la pestaña Source de cada app.

Si cambian las preguntas del pedido, publica **primero el programa de extracción** y después la página: el programa entiende las respuestas de antes y las nuevas, pero uno viejo no entiende las nuevas y la ficha sale incompleta, sin avisar.

## No hacer

- No pongas `DISENO_CMD` apuntando al motor del sistema de plantillas. Esa conexión será el **importador** que cree el caso en la cola de revisión de las diseñadoras, cuando lo apruebes.
- No pongas la clave secreta de Supabase en `assets/js/config.js`: ahí solo va la clave pública (publishable).
