"""Servidor: recibe los mensajes de Twilio y sirve el panel del equipo."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import html
import ipaddress
import logging
import re
import time
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from uuid import UUID

import anthropic
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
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
LOGISTICA = Path(__file__).parent / "logistica"
VACIO = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response/>"
SIN_BASE = ("<?xml version=\"1.0\" encoding=\"UTF-8\"?><Response><Message>Tenemos un problema técnico en este momento. "
            "Por favor escríbenos de nuevo en unos minutos.</Message></Response>")
DIAS_SESION = 7
PERIODOS = {"1", "7", "30", "90"}   # días que se pueden ver en el Resumen
FALTA_V9 = "Falta ejecutar schema_v9_tablero.sql en Supabase."
FALTA_V11 = "Falta ejecutar schema_v11_logistica_avisos.sql en Supabase."
FALTA_V12 = "Falta ejecutar schema_v12_amazon.sql en Supabase."
FALTA_V13 = "Falta ejecutar schema_v13_doctores.sql en Supabase."
# Cómo se entrega cada archivo de una receta, según su extensión (nunca según lo que diga quien lo subió).
TIPOS_RECETA = {"pdf": "application/pdf", "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "webp": "image/webp"}
ID_MAXIMO = 9223372036854775807   # el mayor número que cabe en un id (bigint) de la base
# Página de logística: intentos de contraseña fallidos permitidos en 15 minutos, por dirección y en total. El panel cuenta
# igual, con sus propios números (15 por dirección en 10 minutos) y el mismo total.
# El total es alto: si fuera bajo, cualquiera con unas cuantas direcciones dejaría sin entrar al equipo (con una
# contraseña larga, 300 intentos cada 15 minutos no alcanzan para adivinarla).
INTENTOS_POR_IP, INTENTOS_EN_TOTAL, VENTANA_INTENTOS = 10, 300, 15 * 60
TOKEN_RASTREO = re.compile(r"[0-9a-fA-F]{16,64}")
# El código de ejemplo de la plantilla ortostep_pedido_enviado (crear_plantilla_twilio.ps1 y plantillas_twilio.md): Meta
# revisa que la liga del botón abra una página. Con este código se ve una página de ejemplo, sin datos de nadie.
EJEMPLO_RASTREO = "9f1c2b3a4d5e6f708192a3b4c5d6e7f8"
# Liga de rastreo a la que se manda al cliente: https, sin usuario (@) ni puerto. La base ya solo deja ligas de las
# paqueterías de la lista dominios_rastreo; esto es por si acaso.
LIGA_SEGURA = re.compile(r'https://[A-Za-z0-9.-]+(?:[/?#][^\s<>"]*)?')
# Pedidos de Amazon (schema_v12): la liga que recibe el comprador, tal como la arma la base.
LIGA_AMAZON = re.compile(r"https://ortostep\.com\.mx/\?codigo=([A-Z0-9-]{4,40})")
PLANTILLAS_AMAZON = {"clasica": "Plantilla Clásica", "deportiva": "Plantilla Deportiva"}


NUMERO_AMAZON = re.compile(r"[0-9]{3}-[0-9]{7}-[0-9]{7}")


def _partes_amazon(liga: str | None, producto: str | None, amazon_pedido: str | None):
    m = LIGA_AMAZON.fullmatch(liga or "")
    if not m:
        return None
    plantilla = PLANTILLAS_AMAZON.get(producto or "")
    numero = amazon_pedido if NUMERO_AMAZON.fullmatch(amazon_pedido or "") else None
    que = f"tu {plantilla}" if plantilla else "tus plantillas"
    return m[1], numero, que


def _con_numero(numero: str | None, frase: str) -> str:
    """«Pedido de Amazon 702-…: para hacer…» (o «Para hacer…» si no hay número)."""
    return f"Pedido de Amazon {numero}: {frase}" if numero else frase[0].upper() + frase[1:]


def mensaje_amazon(liga: str | None, producto: str | None, amazon_pedido: str | None = None) -> str | None:
    """El mensaje listo para mandarle al comprador por los mensajes de Amazon (comprador-vendedor).

    Reglas de Amazon México (MX_Communication_Guidelines): todo mensaje que mande el vendedor lleva el número de pedido
    de 17 dígitos y se manda a más tardar 30 días después de la compra; solo lo necesario para completar el pedido, con
    una sola liga https; sin teléfono, correo, WhatsApp, promociones ni emojis. Se le dice «el código de tu pedido»,
    nunca «cupón». Sin palabras médicas. None si el código ya no sirve (ya se usó, está apagado o venció: la base no da
    liga)."""
    p = _partes_amazon(liga, producto, amazon_pedido)
    if not p:
        return None
    codigo, numero, que = p
    return ("Hola,\n\n"
            + _con_numero(numero, f"para hacer {que} a tu medida, necesitamos que completes el escaneo de tus pies en esta liga. ")
            + "Es necesario para completar tu pedido:\n"
            f"{liga}\n\n"
            f"El código de tu pedido es {codigo} y ya va incluido en la liga (si la página te lo pide, escríbelo tal cual). "
            "Se hace desde tu celular. Ten a la mano una hoja blanca tamaño carta y, si puedes, a alguien que te ayude. "
            "Hazlo lo antes posible para que te llegue a tiempo: cuando lo termines, empezamos a hacer tus plantillas.\n\n"
            "Equipo ORTOSTEP")


def recordatorio_amazon(liga: str | None, producto: str | None, amazon_pedido: str | None = None) -> str | None:
    """El recordatorio para un código que sigue sin usar (mismas reglas que mensaje_amazon)."""
    p = _partes_amazon(liga, producto, amazon_pedido)
    if not p:
        return None
    _, numero, que = p
    return ("Hola,\n\n"
            + _con_numero(numero, f"te recordamos que para hacer {que} a tu medida falta el escaneo de tus pies. ")
            + "Es necesario para completar tu pedido. Lo haces desde tu celular en esta liga:\n"
            f"{liga}\n\n"
            "Si ya lo hiciste, no tienes que hacer nada más. Si tienes una duda, contéstanos aquí mismo.\n\n"
            "Equipo ORTOSTEP")


def con_mensaje(codigo: dict) -> dict:
    """Un código de Amazon de la base, con el mensaje y el recordatorio para el comprador (None si ya no sirve)."""
    args = (codigo.get("liga"), codigo.get("producto"), codigo.get("amazon_pedido"))
    return {**codigo, "mensaje": mensaje_amazon(*args), "recordatorio": recordatorio_amazon(*args)}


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


# ---------- Lo que manda la página de logística ----------
# Los topes son amplios a propósito: la base revisa cada dato y contesta con un mensaje claro.
class Paso(BaseModel):
    folio: str = Field(max_length=60)
    quien: str = Field(default="", max_length=200)


class Revision(Paso):
    nota: str | None = Field(default=None, max_length=2000)


class Envio(Paso):
    paqueteria: str = Field(default="", max_length=200)
    guia: str = Field(default="", max_length=200)
    rastreo_url: str | None = Field(default=None, max_length=1000)
    corregir: bool = False   # «Corregir guía» de un pedido en camino (sin esto, «Marcar enviado» no cambia una guía)


class Decision(BaseModel):
    """Lo que decide el dueño sobre un doctor o una receta (schema_v13). La base revisa que la acción exista y se pueda."""
    accion: str = Field(max_length=20)
    nota: str | None = Field(default=None, max_length=600)
    version: str | None = Field(default=None, max_length=64)   # la del pedido o del doctor que se leyó en el panel


class CodigoAmazon(BaseModel):
    """Crear el código de un pedido de Amazon (schema_v12). La base revisa el número, la plantilla y el nombre."""
    amazon_pedido: str = Field(default="", max_length=200)
    producto: str = Field(default="", max_length=60)
    quien: str = Field(default="", max_length=200)


def firma_de_sesion(secreto: bytes, uso: str, vence: int) -> str:
    """«vence.firma». uso ('panel' o 'logistica') va dentro de lo firmado: una sesión no sirve para la otra."""
    mensaje = str(vence) if uso == "panel" else f"{uso}|{vence}"   # el panel firma así desde antes: sus sesiones siguen valiendo
    return f"{vence}.{hmac.new(secreto, mensaje.encode(), hashlib.sha256).hexdigest()}"


def sesion_valida(galleta: str, secreto: bytes, uso: str) -> bool:
    vence = (galleta or "").split(".")[0]
    return (vence.isdigit() and len(vence) <= 12 and int(vence) > time.time()
            and hmac.compare_digest(galleta.encode(), firma_de_sesion(secreto, uso, int(vence)).encode()))


def secreto_de(uso: str, clave: str, otra: str) -> bytes:
    """El secreto con que se firma la sesión de cada página. Cambia si cambia su contraseña (cierra las sesiones abiertas)."""
    return hashlib.sha256(f"{uso}|{clave}|{otra}".encode()).digest()


def ip_de(request: Request) -> str:
    """De dónde viene la petición. Detrás del proxy de Easypanel, la ÚLTIMA dirección de X-Forwarded-For la pone el
    proxy (la del celular); las anteriores las puede inventar cualquiera.
    Una dirección IPv6 cuenta por su bloque /64: un mismo celular o módem tiene millones de direcciones de ese bloque."""
    xff = request.headers.get("x-forwarded-for", "")
    ultima = xff.split(",")[-1].strip() if xff else ""
    ip = ultima[:64] or (request.client.host if request.client else "") or "?"
    try:
        dir_ip = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    if dir_ip.version == 4:
        return str(dir_ip)
    if dir_ip.ipv4_mapped:   # ::ffff:1.2.3.4 es la IPv4 1.2.3.4
        return str(dir_ip.ipv4_mapped)
    return str(ipaddress.ip_network(f"{dir_ip}/64", strict=False))


def pagina_rastreo(estado: int, titulo: str, parrafos: list[str], datos: list[tuple[str, str]] = (), whatsapp: str = "") -> HTMLResponse:
    """La página de https://ortostep.com.mx/rastreo/… cuando no hay liga de la paquetería. Todo va escapado y sin datos personales."""
    e = html.escape
    filas = "".join(f"<div class=\"dato\"><dt>{e(k)}</dt><dd>{e(v)}</dd></div>" for k, v in datos if v)
    texto = "".join(f"<p>{e(p)}</p>" for p in parrafos if p)
    wa = (f"<p class=\"ayuda\">¿Dudas? <a href=\"https://wa.me/{e(whatsapp)}\">Escríbenos por WhatsApp</a>.</p>"
          if re.fullmatch(r"\d{8,15}", whatsapp or "") else "")
    cuerpo = f"""<!DOCTYPE html>
<html lang="es-MX">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>{e(titulo)} · ORTOSTEP</title>
<style>
:root{{--navy:#2B2D42;--teal:#0E7C7B;--teal-pale:#EAF4F4;--bg:#F4F9F9;--card:#fff;--ink:#23253A;--ink-soft:#4B4E63;--line:#DCE9E9}}
@media (prefers-color-scheme:dark){{:root{{--teal:#2EA8A5;--teal-pale:#1E3338;--bg:#171927;--card:#22243A;--ink:#F2F4F7;--ink-soft:#C6C9D6;--line:#333650}}}}
*{{box-sizing:border-box}}
body{{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink)}}
header{{background:var(--navy);color:#fff;padding:14px 20px;font-weight:800;letter-spacing:.06em}}
main{{width:min(520px,100%);margin:0 auto;padding:24px 16px 48px}}
.tarjeta{{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:22px 20px;display:grid;gap:12px}}
h1{{font-size:1.35rem;margin:0;color:var(--teal)}}
p{{margin:0}}
dl{{margin:4px 0 0;display:grid;gap:8px}}
.dato{{background:var(--teal-pale);border-radius:12px;padding:10px 14px}}
dt{{font-size:.85rem;color:var(--ink-soft)}}
dd{{margin:0;font-weight:700;font-size:1.1rem;overflow-wrap:anywhere;user-select:all}}
.ayuda{{color:var(--ink-soft);font-size:.95rem}}
a{{color:var(--teal);font-weight:700}}
</style>
</head>
<body>
<header>ORTOSTEP</header>
<main><div class="tarjeta"><h1>{e(titulo)}</h1>{texto}{f"<dl>{filas}</dl>" if filas else ""}{wa}
<p class="ayuda"><a href="https://ortostep.com.mx/">ortostep.com.mx</a></p></div></main>
</body>
</html>"""
    return HTMLResponse(cuerpo, status_code=estado)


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
        if cfg.logistica_apagada():
            log.info("%s", cfg.logistica_apagada())
        # Uno retoma los chats sin contestar; el otro manda los avisos automáticos (pedido enviado y entregado).
        vigias = [asyncio.create_task(servicio.vigilar()), asyncio.create_task(servicio.vigilar_avisos())] if cfg.supabase_clave else []
        yield
        # Primero deja terminar el aviso que se está mandando (si se cortara a la mitad, podría llegar dos veces).
        await servicio.detener_avisos()
        for vigia in vigias:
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
        if request.url.path.startswith(("/panel", "/logistica")):
            r.headers["Content-Security-Policy"] = ("default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; "
                                                    "media-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
            r.headers["Cache-Control"] = "no-store"
        elif request.url.path.startswith("/rastreo"):
            # Página sin programas: solo su estilo. No se guarda en caché (la guía puede corregirse).
            r.headers["Content-Security-Policy"] = ("default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; "
                                                    "base-uri 'none'; form-action 'none'")
            r.headers["Cache-Control"] = "no-store"
        return r

    @app.get("/")
    async def raiz():
        return RedirectResponse("/panel/")

    # ---------- Salud ----------
    revision = {"cuando": 0.0, "base": "", "tablero": "", "avisos": "", "amazon": ""}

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
            revision["tablero"] = revision["avisos"] = revision["amazon"] = revision["base"]
            if contesta:
                try:
                    await base.leer("wa_respuestas_rapidas", select="id", limit="1")
                    revision["tablero"] = "ok"
                except ErrorBase as e:
                    revision["tablero"] = explicar(e, "falta ejecutar schema_v9_tablero.sql")
                # Logística y avisos automáticos (v11): tampoco cambian "listo".
                try:
                    await base.leer("avisos", select="id", limit="1")
                    revision["avisos"] = "ok"
                except ErrorBase as e:
                    revision["avisos"] = explicar(e, "falta ejecutar schema_v11_logistica_avisos.sql")
                # Pedidos de Amazon (v12): tampoco cambian "listo". amazon_salud dice si lo de la v12 sigue en su lugar:
                # si alguien volvió a ejecutar la v11 (o la v10) después, hay que ejecutar otra vez la v12.
                try:
                    s = await base.amazon_salud()
                    revision["amazon"] = ("ok" if isinstance(s, dict) and s.get("ok") else
                                          "vuelve a ejecutar schema_v12_amazon.sql al final (se volvió a ejecutar la v11 o la v10 después)")
                except ErrorBase as e:
                    revision["amazon"] = explicar(e, "falta ejecutar schema_v12_amazon.sql")
            revision["cuando"] = time.monotonic()
        faltan = cfg.faltan()
        return {"listo": not faltan and revision["base"] == "ok" and not agente.ultimo_error, "faltan": faltan,
                "base_de_datos": revision["base"], "tablero": revision["tablero"], "modelo": cfg.modelo,
                "ultimo_error_ia": agente.ultimo_error or None,
                "notas_de_voz": bool(cfg.groq_clave), "avisos": bool(cfg.avisos_url),
                "logistica_y_avisos_automaticos": revision["avisos"], "pedidos_de_amazon": revision["amazon"],
                "pagina_logistica": not cfg.logistica_apagada(), "version": 1}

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
    secreto = secreto_de("panel", cfg.panel_clave, cfg.supabase_clave)
    fallos: dict[str, list[float]] = {}

    def firmar(vence: int) -> str:
        return firma_de_sesion(secreto, "panel", vence)

    def con_sesion(request: Request) -> bool:
        return len(cfg.panel_clave) >= 10 and sesion_valida(request.cookies.get("ortostep_panel", ""), secreto, "panel")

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
        t, ip = time.monotonic(), ip_de(request)
        for k in list(fallos):
            fallos[k] = [x for x in fallos[k] if t - x < 600]
            if not fallos[k]:
                del fallos[k]
        if len(fallos.get(ip, ())) >= 15 or sum(map(len, fallos.values())) >= INTENTOS_EN_TOTAL:
            raise HTTPException(429, "Demasiados intentos. Espera 10 minutos.")
        if not hmac.compare_digest(e.clave.strip().encode(), cfg.panel_clave.encode()):
            fallos.setdefault(ip, []).append(t)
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
        if "ajustes_doctor_precio_valido" in m:   # schema_v13_doctores.sql
            return JSONResponse({"detail": "El precio de doctor va en pesos completos, sin centavos (de 100 en adelante). Vacío: nadie puede pedir esa plantilla."}, 400)
        if "ajustes_precio_valido" in m:
            return JSONResponse({"detail": "El precio va solo con números, sin $ ni comas. Por ejemplo: 1798"}, 400)
        if "ajustes_horas_validas" in m:
            return JSONResponse({"detail": "Escribe un número de horas, por ejemplo 12 (o 0 para que nunca retome solo)."}, 400)
        if "ajustes_promo_2x1_valida" in m:   # schema_v10_2x1_apertura.sql
            return JSONResponse({"detail": "Escribe la fecha como AAAA-MM-DD, por ejemplo 2026-12-31, o déjala vacía para que no haya 2x1."}, 400)
        if "ajustes_avisos_whatsapp_valido" in m:   # schema_v11_logistica_avisos.sql
            return JSONResponse({"detail": "Escribe si o no."}, 400)
        if "ajustes_dominios_rastreo_valido" in m:   # schema_v11_logistica_avisos.sql
            return JSONResponse({"detail": "Escribe solo el dominio de cada página de paquetería, separados por comas, sin https:// "
                                           "ni diagonales. Por ejemplo: dhl.com, fedex.com, estafeta.com"}, 400)
        if "ajustes_amazon_tope_valido" in m:   # schema_v12_amazon.sql
            return JSONResponse({"detail": "Escribe solo un número, por ejemplo 20 (o 0 para que nadie pueda crear códigos de Amazon)."}, 400)
        if "ajustes_plantilla_valida" in m:   # schema_v11_logistica_avisos.sql
            return JSONResponse({"detail": "Pega el Content SID de la plantilla tal como sale en Twilio: HX y 32 letras o números más, "
                                           "sin espacios (o déjalo vacío para no mandar ese aviso)."}, 400)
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
        if clave.startswith(("precio_", "doctor_precio_")):
            valor = re.sub(r"[$,\s]", "", valor)
        if clave == "avisos_whatsapp":   # «Sí», «SI» o «No» también valen
            valor = {"sí": "si", "si": "si", "no": "no"}.get(valor.lower(), valor)
        if clave.startswith("plantilla_") and re.fullmatch(r"(?i)hx[0-9a-f]{32}", valor):
            valor = "HX" + valor[2:].lower()   # el Content SID de Twilio va con HX y el resto en minúsculas
        if clave == "dominios_rastreo":   # «DHL.com  fedex.com» → «dhl.com, fedex.com»
            valor = ", ".join(d for d in re.split(r"[,\s]+", valor.lower()) if d)
        filas = await base.cambiar("ajustes", {"clave": f"eq.{clave}"}, {"valor": valor})
        if not filas:
            raise HTTPException(404, "Ese dato no existe.")
        saber.olvidar()
        return filas[0]

    # ---------- Panel: doctores (schema_v13_doctores.sql) ----------
    @contextmanager
    def tablas_v13():
        try:
            yield
        except ErrorBase as e:
            if e.estado == 404:
                raise HTTPException(503, FALTA_V13) from None
            if e.codigo == "P0001" and e.mensaje:   # mensajes escritos para la persona
                raise HTTPException(400, e.mensaje[:400]) from None
            raise

    @app.get("/panel/api/doctores", dependencies=[Depends(exigir_sesion)])
    async def ver_doctores():
        with tablas_v13():
            return await base.rpc("doctores_panel", reintentar=True)

    @app.post("/panel/api/doctores/{id}/decidir", dependencies=[Depends(exigir_sesion)])
    async def decidir_doctor(id: UUID, d: Decision):
        with tablas_v13():
            return await base.rpc("doctor_decidir", p_id=str(id), p_accion=d.accion, p_nota=d.nota, p_version=d.version)

    @app.post("/panel/api/doctores/pedidos/{id}/receta", dependencies=[Depends(exigir_sesion)])
    async def decidir_receta(id: UUID, d: Decision):
        with tablas_v13():
            return await base.rpc("doctor_receta", p_pedido=str(id), p_accion=d.accion, p_nota=d.nota, p_version=d.version)

    @app.get("/panel/api/doctores/pedidos/{id}/archivo/{clave}", dependencies=[Depends(exigir_sesion)])
    async def archivo_receta(id: UUID, clave: str):
        if not re.fullmatch(r"(receta|pie)-[a-z0-9]{1,16}", clave):
            raise HTTPException(404, "No existe ese archivo.")
        with tablas_v13():
            ruta = await base.rpc("doctor_archivo", reintentar=True, p_pedido=str(id), p_clave=clave)
        # La base ya revisó la ruta al guardar el pedido; aquí se revisa otra vez antes de usar la clave del servidor.
        if not isinstance(ruta, str) or not re.fullmatch(rf"doctores/{id}/[a-z0-9-]{{1,40}}\.[a-z]{{3,4}}", ruta):
            raise HTTPException(404, "No existe ese archivo.")
        try:
            datos = await base.bajar(ruta)
        except ErrorBase as e:
            log.warning("no se pudo bajar una receta: %s", e.estado)
            raise HTTPException(404 if e.estado == 404 else 502, "No se pudo abrir el archivo. Intenta de nuevo.") from None
        ext = ruta.rsplit(".", 1)[1]
        tipo = TIPOS_RECETA.get(ext)
        return Response(datos, media_type=tipo or "application/octet-stream",
                        headers={"Content-Disposition": f'{"inline" if tipo else "attachment"}; filename="{clave}.{ext}"'})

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
            return await base.tablero(int(dias))

    @app.get("/panel/api/pagos-por-revisar", dependencies=[Depends(exigir_sesion)])
    async def pagos_por_revisar():
        return await base.pagos_por_revisar()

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

    # ---------- Página de logística (/logistica/) ----------
    # La usa quien revisa los pedidos y hace las guías, con SU contraseña (LOGISTICA_PASSWORD) y su propia sesión:
    # la sesión del panel no sirve aquí ni la de logística en el panel. Solo ve lo que necesita para enviar.
    secreto_log = secreto_de("logistica", cfg.logistica_clave, cfg.supabase_clave)
    fallos_log: dict[str, list[float]] = {}

    def con_sesion_log(request: Request) -> bool:
        return not cfg.logistica_apagada() and sesion_valida(request.cookies.get("ortostep_logistica", ""), secreto_log, "logistica")

    def exigir_logistica(request: Request) -> None:
        apagada = cfg.logistica_apagada()
        if apagada:
            raise HTTPException(503, apagada)
        if not con_sesion_log(request):
            raise HTTPException(401, "Entra con la contraseña de logística.")
        if request.method != "GET" and request.headers.get("x-logistica") != "1":
            raise HTTPException(403, "Petición no válida.")

    @contextmanager
    def tablas_v11():
        """Los errores de logística vienen de la base ya escritos para la persona (P0001): se muestran tal cual."""
        try:
            yield
        except ErrorBase as e:
            if e.estado == 404:
                raise HTTPException(503, FALTA_V11) from None
            if e.codigo == "P0001" and e.mensaje:
                raise HTTPException(400, e.mensaje[:300]) from None
            raise

    @app.post("/logistica/api/entrar")
    async def entrar_logistica(e: Entrada, request: Request):
        apagada = cfg.logistica_apagada()
        if apagada:
            raise HTTPException(503, apagada)
        t, ip = time.monotonic(), ip_de(request)
        for k in list(fallos_log):
            fallos_log[k] = [x for x in fallos_log[k] if t - x < VENTANA_INTENTOS]
            if not fallos_log[k]:
                del fallos_log[k]
        if len(fallos_log.get(ip, ())) >= INTENTOS_POR_IP or sum(map(len, fallos_log.values())) >= INTENTOS_EN_TOTAL:
            raise HTTPException(429, "Demasiados intentos. Espera 15 minutos.")
        if not hmac.compare_digest(e.clave.strip().encode(), cfg.logistica_clave.encode()):
            fallos_log.setdefault(ip, []).append(t)
            await asyncio.sleep(1)
            raise HTTPException(401, "Esa contraseña no es.")
        r = JSONResponse({"ok": True})
        r.set_cookie("ortostep_logistica", firma_de_sesion(secreto_log, "logistica", int(time.time()) + DIAS_SESION * 86400),
                     max_age=DIAS_SESION * 86400, httponly=True, samesite="strict", path="/logistica",
                     secure=request.url.hostname not in ("localhost", "127.0.0.1"))
        return r

    @app.post("/logistica/api/salir")
    async def salir_logistica():
        r = JSONResponse({"ok": True})
        r.delete_cookie("ortostep_logistica", path="/logistica")
        return r

    @app.get("/logistica/api/pedidos", dependencies=[Depends(exigir_logistica)])
    async def logistica_pedidos(pruebas: str = ""):
        with tablas_v11():
            return await base.logistica_pedidos(pruebas in ("1", "si", "true"))

    @app.post("/logistica/api/revisar", dependencies=[Depends(exigir_logistica)])
    async def logistica_revisar(p: Revision):
        with tablas_v11():
            return await base.logistica_revisar(p.folio, p.quien, p.nota)

    @app.post("/logistica/api/enviado", dependencies=[Depends(exigir_logistica)])
    async def logistica_enviado(p: Envio):
        with tablas_v11():
            return await base.logistica_enviado(p.folio, p.paqueteria, p.guia, (p.rastreo_url or "").strip() or None, p.quien,
                                                p.corregir)

    @app.post("/logistica/api/entregado", dependencies=[Depends(exigir_logistica)])
    async def logistica_entregado(p: Paso):
        with tablas_v11():
            return await base.logistica_entregado(p.folio, p.quien)

    # ---------- Pedidos de Amazon (schema_v12_amazon.sql) ----------
    # Por cada pedido de Amazon, logística crea un código de un solo uso para la plantilla que compró y le manda al
    # comprador, por los mensajes de Amazon, la liga para hacer su escaneo. Pedirlo otra vez devuelve el mismo código.
    @contextmanager
    def tablas_v12():
        try:
            yield
        except ErrorBase as e:
            if e.estado == 404:
                raise HTTPException(503, FALTA_V12) from None
            if e.codigo == "P0001" and e.mensaje:   # mensajes escritos para la persona (número, plantilla, nombre…)
                raise HTTPException(400, e.mensaje[:400]) from None
            raise

    @app.post("/logistica/api/amazon/codigo", dependencies=[Depends(exigir_logistica)])
    async def amazon_codigo(p: CodigoAmazon):
        with tablas_v12():
            r = await base.amazon_crear_codigo(p.amazon_pedido, p.producto, p.quien)
        if not isinstance(r, dict) or not r.get("codigo"):
            raise HTTPException(502, "No se pudo crear el código. Intenta de nuevo.")
        return con_mensaje(r)

    @app.get("/logistica/api/amazon/codigos", dependencies=[Depends(exigir_logistica)])
    async def amazon_codigos(dias: str = ""):
        if dias and not re.fullmatch(r"[0-9]{1,4}", dias):
            raise HTTPException(400, "Periodo no válido: de 1 a 3650 días")
        with tablas_v12():
            filas = await base.amazon_codigos(int(dias) if dias else 90)
        return {"codigos": [con_mensaje(c) for c in filas if isinstance(c, dict)]}

    @app.get("/logistica")
    async def logistica_sin_barra():
        return RedirectResponse("/logistica/")

    @app.get("/logistica/")
    async def logistica():
        return FileResponse(LOGISTICA / "index.html", media_type="text/html")

    @app.get("/logistica/{nombre}")
    async def logistica_estatico(nombre: str):
        tipos = {"logistica.js": "text/javascript", "logistica.css": "text/css"}
        if nombre not in tipos:
            raise HTTPException(404, "No existe.")
        return FileResponse(LOGISTICA / nombre, media_type=tipos[nombre])

    # ---------- La liga que recibe el cliente: https://ortostep.com.mx/rastreo/<token> ----------
    # La página (nginx) la manda aquí. Si logística capturó la liga de la paquetería, lleva directo a ella; si no,
    # muestra la paquetería y la guía. Nunca muestra nombre, teléfono ni dirección.
    @app.get("/rastreo/{token}")
    async def rastreo(token: str):
        wa = re.sub(r"\D", "", cfg.twilio_numero)
        no_existe = pagina_rastreo(404, "No encontramos este envío",
                                   ["Revisa que la liga esté completa, tal como te llegó por WhatsApp."], whatsapp=wa)
        if not TOKEN_RASTREO.fullmatch(token):
            return no_existe
        if token.lower() == EJEMPLO_RASTREO:
            return pagina_rastreo(200, "Así verás el envío de tu pedido",
                                  ["Esta es una página de ejemplo. Cuando tu pedido salga, aquí verás su paquetería y su número "
                                   "de guía, o te llevaremos directo al rastreo de la paquetería."],
                                  [("Pedido", "OS-261221-00079"), ("Paquetería", "DHL"), ("Número de guía", "JD0146000062")],
                                  whatsapp=wa)
        try:
            d = await base.rastreo_destino(token)
        except ErrorBase as e:
            log.warning("no se pudo consultar un rastreo: %s", e)
            return pagina_rastreo(503, "No pudimos consultar tu envío",
                                  ["Intenta de nuevo en unos minutos."], whatsapp=wa)
        if not isinstance(d, dict) or not d.get("folio"):
            return no_existe
        url = (d.get("rastreo_url") or "").strip()
        if LIGA_SEGURA.fullmatch(url) and len(url) <= 500:
            return RedirectResponse(url, 302)
        folios = d["folio"] + (f" y {d['folio2']} (2 pares)" if d.get("folio2") else "")
        if d.get("guia"):
            paq = d.get("paqueteria") or "la paquetería"
            entregado = d.get("estado") == "entregado"
            return pagina_rastreo(200, "Tu pedido ya se entregó" if entregado else "Tu pedido va en camino",
                                  [f"Para ver dónde va, busca tu número de guía en la página de {paq}."] if not entregado else [],
                                  [("Pedido", folios), ("Paquetería", paq), ("Número de guía", d["guia"])], whatsapp=wa)
        if d.get("estado") == "cancelado":
            return pagina_rastreo(200, "Este pedido no tiene un envío", ["Si tienes dudas, escríbenos."], [("Pedido", folios)], whatsapp=wa)
        return pagina_rastreo(200, "Tu pedido todavía no sale",
                              ["Cuando lo enviemos, aquí verás la paquetería y el número de guía."], [("Pedido", folios)], whatsapp=wa)

    @app.get("/rastreo/")
    @app.get("/rastreo", include_in_schema=False)
    async def rastreo_sin_liga():
        return pagina_rastreo(404, "No encontramos este envío", ["Revisa que la liga esté completa, tal como te llegó por WhatsApp."],
                              whatsapp=re.sub(r"\D", "", cfg.twilio_numero))

    return app


app = crear_app()
