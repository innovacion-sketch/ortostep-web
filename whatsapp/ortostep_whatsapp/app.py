"""Servidor: recibe los mensajes de Twilio y sirve el panel del equipo."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import re
import time
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path

import anthropic
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel, Field

from .agente import Agente, FallaDelAsistente, armar_mensajes
from .base import Base, ErrorBase, ahora
from .config import Config, normalizar_telefono
from .conocimiento import Conocimiento, claves_desconocidas, describir_pedidos, normalizar_atajo, rellenar
from .servicio import Servicio, corto
from .twilio_canal import ErrorDeEnvio, Twilio, firma_valida, leer_entrante

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)   # sus líneas incluyen teléfonos completos
logging.getLogger("httpx2").setLevel(logging.WARNING)
logging.getLogger("twilio").setLevel(logging.WARNING)
log = logging.getLogger("ortostep")

PANEL = Path(__file__).parent / "panel"
VACIO = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response/>"
SIN_BASE = ("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response><Message>Tenemos un problema técnico en este momento. "
            "Por favor escríbenos de nuevo en unos minutos.</Message></Response>")
DIAS_SESION = 7
PERIODOS = {"1", "7", "30", "90"}   # días que se pueden ver en el Resumen
FALTA_V9 = "Falta ejecutar schema_v9_tablero.sql en Supabase."
ID_MAXIMO = 9223372036854775807   # el mayor número que cabe en un id (bigint) de la base


# ---------- Lo que manda el panel ----------
class Entrada(BaseModel):
    clave: str = Field(max_length=200)


class Texto(BaseModel):
    texto: str = Field(min_length=1, max_length=4000)


class Valor(BaseModel):
    valor: str = Field(max_length=1500)


class Pregunta(BaseModel):
    tema: str = Field(default="General", min_length=1, max_length=60)
    pregunta: str = Field(min_length=3, max_length=300)
    respuesta: str = Field(min_length=1, max_length=3000)
    activa: bool = True


class Rapida(BaseModel):
    # Sin topes aquí: revisar_rapida los revisa y contesta con un mensaje claro (aquí saldría un error que el panel no explica).
    atajo: str
    texto: str


class Dicho(BaseModel):
    autor: str = Field(pattern="^(cliente|bot)$")
    texto: str = Field(min_length=1, max_length=4000)


class Prueba(BaseModel):
    mensajes: list[Dicho] = Field(min_length=1, max_length=40)


def crear_app(cfg: Config | None = None, twilio=None, cliente_ia=None) -> FastAPI:
    cfg = cfg or Config()
    base = Base(cfg.supabase_url or "http://sin-configurar.invalid", cfg.supabase_clave)
    saber = Conocimiento(base)
    agente = Agente(cfg.modelo, cfg.esfuerzo, cliente_ia or anthropic.AsyncAnthropic(
        api_key=cfg.anthropic_clave or "sin-configurar", timeout=45.0, max_retries=2))
    servicio = Servicio(cfg, base, agente, twilio or Twilio(cfg), saber)

    @asynccontextmanager
    async def vida(app: FastAPI):
        for f in cfg.faltan():
            log.error("falta configurar: %s", f)
        vigia = asyncio.create_task(servicio.vigilar()) if cfg.supabase_clave else None
        yield
        if vigia:
            vigia.cancel()
        # Al volver a desplegar, deja terminar las respuestas que ya estaban en camino.
        try:
            await asyncio.wait_for(servicio.turnos.esperar_todo(), 20)
        except TimeoutError:
            log.warning("quedaron respuestas a medias; se retoman al arrancar")
        await base.cerrar()

    app = FastAPI(title="ORTOSTEP WhatsApp", lifespan=vida, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.servicio = servicio

    @app.middleware("http")
    async def cabeceras(request: Request, seguir):
        r = await seguir(request)
        r.headers["X-Content-Type-Options"] = "nosniff"
        r.headers["X-Frame-Options"] = "DENY"
        r.headers["Referrer-Policy"] = "no-referrer"
        r.headers["X-Robots-Tag"] = "noindex"
        if request.url.path.startswith("/panel"):
            r.headers["Content-Security-Policy"] = ("default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; "
                                                    "media-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            r.headers["Cache-Control"] = "no-store"
        return r

    @app.get("/")
    async def raiz():
        return RedirectResponse("/panel/")

    # ---------- Salud ----------
    revision = {"cuando": 0.0, "base": "", "tablero": ""}

    def explicar(e: ErrorBase, falta: str) -> str:
        return (falta if e.estado == 404 else
                "la clave secreta no es válida" if e.estado in (401, 403) else f"sin conexión ({e.estado})")

    @app.get("/salud")
    async def salud():
        """Dice si está listo y qué falta. No muestra claves ni datos de clientes."""
        if time.monotonic() - revision["cuando"] > 15 or not revision["cuando"]:
            contesta = True
            try:
                for t in ("ajustes", "bot_respuestas", "wa_mensajes", "wa_bandeja"):
                    await base.leer(t, select="*", limit="1")
                revision["base"] = "ok"
            except ErrorBase as e:
                revision["base"] = explicar(e, "falta ejecutar schema_v4_whatsapp.sql en Supabase")
                contesta = e.estado == 404
            # El tablero (v9) va aparte y no cambia "listo": el asistente contesta aunque falte.
            revision["tablero"] = revision["base"]
            if contesta:
                try:
                    await base.leer("wa_respuestas_rapidas", select="id", limit="1")
                    revision["tablero"] = "ok"
                except ErrorBase as e:
                    revision["tablero"] = explicar(e, "falta ejecutar schema_v9_tablero.sql")
            revision["cuando"] = time.monotonic()
        faltan = cfg.faltan()
        return {"listo": not faltan and revision["base"] == "ok" and not agente.ultimo_error, "faltan": faltan,
                "base_de_datos": revision["base"], "tablero": revision["tablero"], "modelo": cfg.modelo,
                "ultimo_error_ia": agente.ultimo_error or None,
                "notas_de_voz": bool(cfg.groq_clave), "avisos": bool(cfg.avisos_url), "version": 1}

    # ---------- Twilio ----------
    async def verificar_twilio(request: Request) -> dict:
        datos = {k: str(v) for k, v in (await request.form()).multi_items()}
        firma = request.headers.get("X-Twilio-Signature", "")
        ruta = request.url.path + (f"?{request.url.query}" if request.url.query else "")
        # La firma se calcula con la dirección pública. Se acepta la configurada o la que Twilio usó de verdad:
        # ninguna de las dos se puede falsificar sin el token.
        for origen in {cfg.url_publica, f"https://{request.headers.get('host', '')}"}:
            if origen and firma_valida(cfg, origen + ruta, datos, firma):
                return datos
        log.warning("firma de Twilio no válida en %s: revisa TWILIO_AUTH_TOKEN y PUBLIC_BASE_URL", request.url.path)
        raise HTTPException(403, "Firma no válida")

    @app.post("/webhooks/twilio/whatsapp")
    @app.post("/webhooks/twilio/whatsapp/", include_in_schema=False)
    async def entrante(request: Request):
        m = leer_entrante(await verificar_twilio(request))
        if m["para"] != cfg.twilio_numero:
            log.warning("llegó un mensaje para otro número (%s); se ignora", corto(m["para"] or "----"))
            return Response(VACIO, media_type="application/xml")
        if not m["telefono"]:
            return Response(VACIO, media_type="application/xml")
        try:
            await asyncio.wait_for(servicio.recibir(m), 12)  # Twilio espera 15 s
        except (ErrorBase, TimeoutError) as e:
            log.error("no se pudo guardar un mensaje de %s: %s", corto(m["telefono"]), e or "tardó demasiado")
            return Response(SIN_BASE, media_type="application/xml")
        return Response(VACIO, media_type="application/xml")

    @app.post("/webhooks/twilio/estado")
    async def estado(request: Request):
        d = await verificar_twilio(request)
        servicio.en_segundo_plano(servicio.actualizar_envio(d.get("MessageSid", ""), d.get("MessageStatus", ""), d.get("ErrorCode", "")))
        return Response(status_code=204)

    # ---------- Sesión del panel ----------
    secreto = hashlib.sha256(f"panel|{cfg.panel_clave}|{cfg.supabase_clave}".encode()).digest()
    fallos: list[float] = []

    def firmar(vence: int) -> str:
        return f"{vence}.{hmac.new(secreto, str(vence).encode(), hashlib.sha256).hexdigest()}"

    def con_sesion(request: Request) -> bool:
        galleta = request.cookies.get("ortostep_panel", "")
        vence = galleta.split(".")[0]
        return (vence.isdigit() and len(cfg.panel_clave) >= 10 and int(vence) > time.time()
                and hmac.compare_digest(galleta.encode(), firmar(int(vence)).encode()))

    def exigir_sesion(request: Request) -> None:
        if not con_sesion(request):
            raise HTTPException(401, "Entra con la contraseña del panel.")
        # Otra página no puede mandar esta cabecera en nombre de quien tiene la sesión abierta.
        if request.method != "GET" and request.headers.get("x-panel") != "1":
            raise HTTPException(403, "Petición no válida.")

    @app.post("/panel/api/entrar")
    async def entrar(e: Entrada, request: Request):
        if len(cfg.panel_clave) < 10:
            raise HTTPException(503, "Falta PANEL_PASSWORD (mínimo 10 caracteres) en las variables del servicio.")
        t = time.monotonic()
        fallos[:] = [x for x in fallos if t - x < 600]
        if len(fallos) >= 15:
            raise HTTPException(429, "Demasiados intentos. Espera 10 minutos.")
        if not hmac.compare_digest(e.clave.strip().encode(), cfg.panel_clave.encode()):
            fallos.append(t)
            await asyncio.sleep(1)
            raise HTTPException(401, "Esa contraseña no es.")
        r = JSONResponse({"ok": True})
        r.set_cookie("ortostep_panel", firmar(int(time.time()) + DIAS_SESION * 86400), max_age=DIAS_SESION * 86400, httponly=True,
                     samesite="strict", path="/panel", secure=request.url.hostname not in ("localhost", "127.0.0.1"))
        return r

    @app.post("/panel/api/salir")
    async def salir():
        r = JSONResponse({"ok": True})
        r.delete_cookie("ortostep_panel", path="/panel")
        return r

    @app.exception_handler(ErrorBase)
    async def error_base(request: Request, e: ErrorBase):
        log.error("%s en %s", e, request.url.path.split("/chats/")[0])
        m = e.mensaje
        if "ajustes_precio_valido" in m:
            return JSONResponse({"detail": "El precio va solo con números, sin $ ni comas. Por ejemplo: 1798"}, 400)
        if "ajustes_horas_validas" in m:
            return JSONResponse({"detail": "Escribe un número de horas, por ejemplo 12 (o 0 para que nunca retome solo)."}, 400)
        if "ajustes_promo_2x1_valida" in m:   # schema_v10_2x1_apertura.sql
            return JSONResponse({"detail": "Escribe la fecha como AAAA-MM-DD, por ejemplo 2026-12-31, o déjala vacía para que no haya 2x1."}, 400)
        return JSONResponse({"detail": "No se pudo leer o guardar en la base de datos. Intenta de nuevo."}, 502)

    # ---------- Panel: chats ----------
    def telefono(tel: str) -> str:
        t = normalizar_telefono(tel)
        if not t:
            raise HTTPException(404, "No existe ese chat.")
        return t

    async def chat_de(tel: str) -> dict:
        filas = await base.leer("wa_bandeja", select="*", telefono=f"eq.{tel}")
        if not filas:
            raise HTTPException(404, "No existe ese chat.")
        return filas[0]

    @app.get("/panel/api/chats", dependencies=[Depends(exigir_sesion)])
    async def chats():
        return await base.leer("wa_bandeja", select="*", order="pendiente.desc,ultimo_mensaje.desc", limit="200")

    @app.get("/panel/api/chats/{tel}", dependencies=[Depends(exigir_sesion)])
    async def chat(tel: str):
        tel = telefono(tel)
        c, mensajes, pedidos = await asyncio.gather(chat_de(tel), base.historial(tel, limite=200), base.pedidos_de(tel))
        for m in mensajes:
            m["archivo"] = bool(m.pop("media_url"))
            m.pop("twilio_sid")
        def para_el_panel(p: dict) -> dict:
            d = {k: p[k] for k in ("folio", "producto", "fecha_del_pedido", "etapa")}
            if p.get("segundo"):   # 2x1: su 2.º par, con su folio y su etapa
                d["segundo"] = {k: p["segundo"][k] for k in ("folio", "producto", "etapa")}
            return d
        return {"chat": c, "mensajes": mensajes, "pedidos": [para_el_panel(p) for p in describir_pedidos(pedidos)]}

    @app.post("/panel/api/chats/{tel}/responder", dependencies=[Depends(exigir_sesion)])
    async def responder(tel: str, t: Texto):
        tel = telefono(tel)
        if not t.texto.strip():
            raise HTTPException(400, "Escribe un mensaje.")
        if not (await chat_de(tel))["ventana_abierta"]:
            raise HTTPException(409, "Pasaron más de 24 horas desde su último mensaje: WhatsApp no deja escribirle hasta que el cliente escriba de nuevo.")
        # Primero se toma el chat, para que el asistente no conteste al mismo tiempo.
        await base.cambiar("wa_conversaciones", {"telefono": f"eq.{tel}"}, {"modo": "humano", "humano_desde": ahora()})
        await base.marcar_atendidos(tel)
        try:
            await servicio.enviar(tel, t.texto.strip(), "asesor")
        except ErrorDeEnvio as e:
            raise HTTPException(502, str(e))
        await base.cambiar("wa_conversaciones", {"telefono": f"eq.{tel}"}, {"pendiente": False})
        return {"ok": True}

    @app.post("/panel/api/chats/{tel}/bot", dependencies=[Depends(exigir_sesion)])
    async def devolver(tel: str):
        await base.cambiar("wa_conversaciones", {"telefono": f"eq.{telefono(tel)}"},
                           {"modo": "bot", "pendiente": False, "motivo": "", "humano_desde": None})
        return {"ok": True}

    @app.post("/panel/api/chats/{tel}/cerrar", dependencies=[Depends(exigir_sesion)])
    async def cerrar(tel: str):
        """Tema resuelto: lo siguiente que escriba el cliente se trata como una consulta nueva."""
        await base.cambiar("wa_conversaciones", {"telefono": f"eq.{telefono(tel)}"},
                           {"modo": "bot", "pendiente": False, "motivo": "", "humano_desde": None, "historial_desde": ahora()})
        return {"ok": True}

    @app.post("/panel/api/chats/{tel}/borrar", dependencies=[Depends(exigir_sesion)])
    async def borrar(tel: str):
        """Para quien pide que borren sus datos. Borra el chat completo; no toca sus pedidos."""
        await base.borrar("wa_conversaciones", {"telefono": f"eq.{telefono(tel)}"})
        return {"ok": True}

    EN_LINEA = {"image/jpeg", "image/png", "image/webp", "audio/ogg", "audio/mpeg", "audio/mp4", "audio/amr", "video/mp4"}

    @app.get("/panel/api/archivo/{id}", dependencies=[Depends(exigir_sesion)])
    async def archivo(id: int):
        filas = await base.leer("wa_mensajes", select="media_url,media_tipo", id=f"eq.{id}")
        if not filas or not filas[0]["media_url"]:
            raise HTTPException(404, "Ese mensaje no tiene archivo.")
        try:
            datos, tipo = await servicio.twilio.descargar(filas[0]["media_url"])
        except Exception as e:
            log.warning("no se pudo bajar un archivo: %s", type(e).__name__)
            raise HTTPException(502, "No se pudo bajar el archivo de Twilio.")
        tipo = tipo if re.fullmatch(r"[\w.+-]+/[\w.+-]+", tipo or "") else "application/octet-stream"
        # Solo fotos, audios y videos se abren en el panel; lo demás se descarga.
        como = "inline" if tipo in EN_LINEA else "attachment"
        ext = tipo.split("/")[1].split("+")[0]
        return Response(datos, media_type=tipo if como == "inline" else "application/octet-stream",
                        headers={"Content-Disposition": f'{como}; filename="archivo-{id}.{re.sub(r"[^a-z0-9]", "", ext)[:8]}"'})

    # ---------- Panel: datos y respuestas ----------
    @app.get("/panel/api/ajustes", dependencies=[Depends(exigir_sesion)])
    async def ver_ajustes():
        return await base.leer("ajustes", select="*", order="orden.asc,clave.asc")

    @app.put("/panel/api/ajustes/{clave}", dependencies=[Depends(exigir_sesion)])
    async def guardar_ajuste(clave: str, v: Valor):
        valor = v.valor.strip()
        if clave.startswith("precio_"):
            valor = re.sub(r"[$,\s]", "", valor)
        filas = await base.cambiar("ajustes", {"clave": f"eq.{clave}"}, {"valor": valor})
        if not filas:
            raise HTTPException(404, "Ese dato no existe.")
        saber.olvidar()
        return filas[0]

    @app.get("/panel/api/respuestas", dependencies=[Depends(exigir_sesion)])
    async def ver_respuestas():
        return await base.leer("bot_respuestas", select="*", order="orden.asc,clave.asc")

    async def revisar(p: Pregunta) -> dict:
        fila = {k: v.strip() if isinstance(v, str) else v for k, v in p.model_dump().items()}
        if not all(fila[k] for k in ("tema", "pregunta", "respuesta")):
            raise HTTPException(400, "Faltan el tema, la pregunta o la respuesta.")
        raras = claves_desconocidas(p.respuesta, (await saber.actual()).ajustes)
        if raras:
            raise HTTPException(400, "No existe este dato: " + ", ".join("{" + c + "}" for c in raras) + ". Revisa la pestaña Datos.")
        return fila

    @app.post("/panel/api/respuestas", dependencies=[Depends(exigir_sesion)])
    async def agregar_respuesta(p: Pregunta):
        fila = await base.insertar("bot_respuestas", await revisar(p))
        saber.olvidar()
        return fila

    @app.put("/panel/api/respuestas/{clave}", dependencies=[Depends(exigir_sesion)])
    async def guardar_respuesta(clave: str, p: Pregunta):
        filas = await base.cambiar("bot_respuestas", {"clave": f"eq.{clave}"}, await revisar(p))
        if not filas:
            raise HTTPException(404, "Esa respuesta no existe.")
        saber.olvidar()
        return filas[0]

    # ---------- Panel: resumen y respuestas rápidas (schema_v9_tablero.sql) ----------
    @contextmanager
    def tablas_v9():
        """Lo del tablero es opcional: si falta su SQL se dice claro, y el resto del panel sigue igual."""
        try:
            yield
        except ErrorBase as e:
            if e.estado == 404:
                raise HTTPException(503, FALTA_V9) from None
            if e.estado == 409 or "duplicate key" in e.mensaje:
                raise HTTPException(409, "Ya hay una respuesta rápida con ese atajo.") from None
            raise

    @app.get("/panel/api/tablero", dependencies=[Depends(exigir_sesion)])
    async def tablero(dias: str = ""):
        if dias not in PERIODOS:
            raise HTTPException(400, "Elige un periodo válido.")
        with tablas_v9():
            return await base.rpc("wa_tablero", reintentar=True, p_dias=int(dias))

    async def listas(filas: list[dict]) -> list[dict]:
        """Cada respuesta rápida con sus {datos} ya cambiados por el valor de la pestaña Datos."""
        ajustes = (await saber.actual()).ajustes
        return [{"id": f["id"], "atajo": f["atajo"], "texto": f["texto"], "texto_listo": rellenar(f["texto"], ajustes),
                 "orden": f["orden"]} for f in filas]

    async def revisar_rapida(r: Rapida) -> dict:
        atajo = normalizar_atajo(r.atajo)
        if not atajo:
            raise HTTPException(400, "El atajo va en minúsculas, sin espacios ni acentos, por ejemplo: saludo")
        texto = r.texto.strip()
        if not texto:
            raise HTTPException(400, "Escribe el texto de la respuesta rápida.")
        if len(texto) > 2000:
            raise HTTPException(400, "El texto puede tener hasta 2000 caracteres.")
        raras = claves_desconocidas(texto, (await saber.actual()).ajustes)
        if raras:
            raise HTTPException(400, "No existe este dato: " + ", ".join("{" + c + "}" for c in raras) + ". Revisa la pestaña Datos.")
        return {"atajo": atajo, "texto": texto}

    def revisar_id(id: int) -> None:
        """Un número que no cabe en la base no puede ser de ninguna respuesta (y la base contestaría con un error)."""
        if not 0 < id <= ID_MAXIMO:
            raise HTTPException(404, "Esa respuesta rápida no existe.")

    @app.get("/panel/api/rapidas", dependencies=[Depends(exigir_sesion)])
    async def ver_rapidas():
        with tablas_v9():
            filas = await base.leer("wa_respuestas_rapidas", select="id,atajo,texto,orden", order="orden.asc,atajo.asc")
        return await listas(filas)

    @app.post("/panel/api/rapidas", dependencies=[Depends(exigir_sesion)])
    async def agregar_rapida(r: Rapida):
        fila = await revisar_rapida(r)
        with tablas_v9():
            fila = await base.insertar("wa_respuestas_rapidas", fila)
        return (await listas([fila]))[0]

    @app.put("/panel/api/rapidas/{id}", dependencies=[Depends(exigir_sesion)])
    async def guardar_rapida(id: int, r: Rapida):
        revisar_id(id)
        fila = await revisar_rapida(r)
        with tablas_v9():
            filas = await base.cambiar("wa_respuestas_rapidas", {"id": f"eq.{id}"}, fila)
        if not filas:
            raise HTTPException(404, "Esa respuesta rápida no existe.")
        return (await listas(filas))[0]

    @app.delete("/panel/api/rapidas/{id}", dependencies=[Depends(exigir_sesion)])
    async def borrar_rapida(id: int):
        revisar_id(id)
        with tablas_v9():
            filas = await base.borrar("wa_respuestas_rapidas", {"id": f"eq.{id}"})
        if not filas:
            raise HTTPException(404, "Esa respuesta rápida no existe.")
        return (await listas(filas))[0]

    # ---------- Panel: probar sin mandar nada por WhatsApp ----------
    @app.post("/panel/api/probar", dependencies=[Depends(exigir_sesion)])
    async def probar(p: Prueba):
        async def pedido_de_ejemplo():
            # Uno de 1 par y uno del 2x1 de apertura (como los devuelve pedidos_por_whatsapp_v2), cada par en su etapa.
            hoy = ahora()[:10]
            return [{"folio": "OS-EJEMPLO", "producto": "clasica", "fecha": hoy, "etapa": "en_diseno"},
                    {"folio": "OS-EJEMPLO2", "producto": "deportiva", "producto2": "clasica", "promo": "2x1_apertura", "gratis": False,
                     "fecha": hoy, "etapa": "en_diseno",
                     "segundo": {"folio": "OS-EJEMPLO2-2", "producto": "clasica", "etapa": "por_entrar_a_diseno"}}]
        mensajes = armar_mensajes([{"autor": m.autor, "tipo": "texto", "texto": m.texto} for m in p.mensajes])
        if not mensajes:
            raise HTTPException(400, "Escribe un mensaje.")
        try:
            r = await agente.responder(await saber.actual(), mensajes, pedido_de_ejemplo)
        except FallaDelAsistente as e:
            log.error("falló la prueba del panel: %s", e)
            pista = {"AuthenticationError (401)": "la clave ANTHROPIC_API_KEY no es válida",
                     "BadRequestError (400)": "revisa que la cuenta de Anthropic tenga saldo y que ANTHROPIC_MODEL exista",
                     "NotFoundError (404)": "ese modelo no existe: revisa ANTHROPIC_MODEL",
                     "RateLimitError (429)": "se llegó al límite de uso de la cuenta de Anthropic"}.get(agente.ultimo_error, str(e)[:150])
            raise HTTPException(502, f"El asistente no pudo contestar: {pista}.")
        return {"texto": r.texto, "motivo": r.motivo}

    # ---------- Archivos del panel ----------
    @app.get("/panel")
    async def panel_sin_barra():
        return RedirectResponse("/panel/")

    @app.get("/panel/")
    async def panel():
        return FileResponse(PANEL / "index.html", media_type="text/html")

    @app.get("/panel/{nombre}")
    async def estatico(nombre: str):
        tipos = {"panel.js": "text/javascript", "panel.css": "text/css"}
        if nombre not in tipos:
            raise HTTPException(404, "No existe.")
        return FileResponse(PANEL / nombre, media_type=tipos[nombre])

    return app


app = crear_app()
