"""Lo que entra y sale por Twilio."""
from __future__ import annotations

import asyncio
import json
import re
from urllib.parse import urlsplit

import httpx
from twilio.base.exceptions import TwilioRestException
from twilio.http.http_client import TwilioHttpClient
from twilio.request_validator import RequestValidator
from twilio.rest import Client

from .config import Config, normalizar_telefono

# Explicaciones de los errores de envío más comunes, para el panel.
ERRORES = {
    "63016": "Pasaron más de 24 horas desde el último mensaje del cliente: WhatsApp no deja escribirle hasta que él escriba.",
    "63015": "Estás usando el número de prueba de Twilio (sandbox) y esa persona no se ha unido a él.",
    "63003": "Ese número no tiene WhatsApp.",
    "63007": "El número de ORTOSTEP no está dado de alta como WhatsApp en esta cuenta de Twilio.",
    "63024": "Ese número no es válido en WhatsApp.",
    "63018": "Se llegó al límite de mensajes por segundo. Intenta de nuevo.",
    "20003": "Twilio no aceptó las claves: revisa TWILIO_ACCOUNT_SID y TWILIO_AUTH_TOKEN.",
    # Avisos automáticos (plantillas de Twilio, schema_v11)
    "21211": "Ese número de teléfono no es válido.",
    "21656": "Los datos del aviso automático no son válidos para la plantilla (un dato vacío, con saltos de línea o más de los que espera).",
    "63028": "La plantilla espera otra cantidad de datos ({{1}}, {{2}}…): revisa que el HX de la pestaña Datos sea el de la plantilla correcta.",
    "63027": "La plantilla no existe en ese idioma o aún no está aprobada: revisa en Twilio que esté aprobada en español (es_MX) y que el HX de la pestaña Datos sea el correcto.",
    "63019": "WhatsApp no pudo descargar el archivo del mensaje (por ejemplo, el video): su liga debe abrirse sin contraseña y el archivo debe ser MP4 de hasta 16 MB.",
    "63043": "La liga del video de la plantilla pide permiso para abrirse: debe ser pública, sin contraseña.",
    "63032": "WhatsApp no deja mandarle mensajes a este número por una limitación de WhatsApp (el número está en una prueba de ellos).",
    "63049": "WhatsApp (Meta) no entregó el mensaje porque la plantilla quedó como «Marketing». Las de ORTOSTEP deben ser de categoría «Utility».",
}

# Errores de un aviso automático que no se arreglan reintentando: el aviso queda como fallido de una vez.
DEFINITIVOS = {"63003", "63024", "21211", "63032", "63049", "21656", "63028"}
PLANTILLA_SID = re.compile(r"HX[0-9a-f]{32}")


def explicar_error(codigo) -> str:
    codigo = str(codigo or "")
    return ERRORES.get(codigo, f"Twilio no lo pudo entregar (error {codigo})." if codigo else "Twilio no lo pudo entregar.")


class ErrorDeEnvio(Exception):
    """El mensaje de la excepción es la explicación para el panel; codigo, el número de error de Twilio (si lo hubo)."""

    def __init__(self, mensaje: str, codigo: str | int | None = ""):
        super().__init__(mensaje)
        self.codigo = str(codigo or "")


def firma_valida(cfg: Config, url: str, datos: dict, firma: str) -> bool:
    """Solo Twilio conoce el token, así que solo Twilio puede firmar."""
    return bool(cfg.twilio_token and firma) and RequestValidator(cfg.twilio_token).validate(url, datos, firma)


def _tipo(datos: dict) -> str:
    if (datos.get("NumMedia") or "0") not in ("", "0"):
        t = (datos.get("MediaContentType0") or "").lower()
        if "vcard" in t:
            return "contacto"
        return {"audio": "audio", "image": "imagen", "video": "video"}.get(t.split("/")[0], "documento")
    if datos.get("Latitude"):
        return "ubicacion"
    return "texto" if (datos.get("Body") or datos.get("ButtonText") or "").strip() else "otro"


def leer_entrante(datos: dict) -> dict:
    tipo = _tipo(datos)
    texto = (datos.get("Body") or datos.get("ButtonText") or "").strip()
    if tipo == "ubicacion":
        texto = " ".join(x for x in (datos.get("Label"), datos.get("Address")) if x)
    return {
        "telefono": normalizar_telefono(datos.get("From", "")),
        "para": normalizar_telefono(datos.get("To", "")),
        "nombre": re.sub(r"\s+", " ", datos.get("ProfileName") or "").strip()[:80],
        "sid": datos.get("MessageSid") or datos.get("SmsMessageSid") or "",
        "tipo": tipo, "texto": texto,
        "media_url": datos.get("MediaUrl0") or None, "media_tipo": datos.get("MediaContentType0") or None,
    }


# Lo más que se espera a Twilio por mensaje. Sin tope, una llamada que se queda colgada detiene los avisos (van uno
# por uno) hasta que se reinicia el servicio. Si se acaba el tiempo, no se sabe si Twilio lo aceptó: el aviso se
# reintenta (puede llegar dos veces) y queda escrito en el registro.
ESPERA_TWILIO = 20.0


class Twilio:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.cliente = (Client(cfg.twilio_sid, cfg.twilio_token, http_client=TwilioHttpClient(timeout=ESPERA_TWILIO))
                        if cfg.twilio_sid and cfg.twilio_token else None)

    async def _crear(self, telefono: str, **contenido):
        if not self.cliente or not self.cfg.twilio_numero:
            raise ErrorDeEnvio("Falta configurar Twilio en el servicio.")
        kw = {"from_": f"whatsapp:{self.cfg.twilio_numero}", "to": f"whatsapp:{telefono}", **contenido}
        if self.cfg.url_publica:
            kw["status_callback"] = f"{self.cfg.url_publica}/webhooks/twilio/estado"
        try:
            return await asyncio.to_thread(self.cliente.messages.create, **kw)
        except TwilioRestException as e:
            raise ErrorDeEnvio(explicar_error(e.code), e.code) from e
        except Exception as e:
            raise ErrorDeEnvio(f"No se pudo conectar con Twilio ({type(e).__name__}).") from e

    async def enviar(self, telefono: str, texto: str) -> tuple[str, str]:
        """Texto libre (solo dentro de las 24 horas). Devuelve (identificador, estado). Lanza ErrorDeEnvio con una explicación clara."""
        m = await self._crear(telefono, body=texto)
        return m.sid, str(m.status or "queued")

    async def enviar_plantilla(self, telefono: str, content_sid: str, variables: dict) -> str:
        """Una plantilla aprobada (sirve aunque pasaran las 24 horas). Devuelve el identificador del mensaje.

        variables: {"1": "Ana", "2": "OS-…"}, ya limpias (avisos.limpiar_variables). Twilio las recibe como texto JSON.
        """
        if not PLANTILLA_SID.fullmatch(content_sid or ""):
            raise ErrorDeEnvio("La plantilla no es válida: en la pestaña Datos va el Content SID de Twilio (HX y 32 letras o números).")
        m = await self._crear(telefono, content_sid=content_sid, content_variables=json.dumps(variables, ensure_ascii=False))
        return m.sid

    async def descargar(self, url: str, maximo: int = 20_000_000) -> tuple[bytes, str]:
        """Baja un archivo que mandó el cliente. Las claves solo se mandan a Twilio."""
        p = urlsplit(url)
        if p.scheme != "https" or p.hostname != "api.twilio.com":
            raise ValueError("el archivo no está en Twilio")
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as c:
            # Al redirigir a otro dominio, httpx quita la autorización: el archivo se baja con una liga temporal.
            async with c.stream("GET", url, auth=(self.cfg.twilio_sid, self.cfg.twilio_token)) as r:
                r.raise_for_status()
                datos = bytearray()
                async for trozo in r.aiter_bytes():
                    datos += trozo
                    if len(datos) > maximo:
                        raise ValueError("el archivo es demasiado grande")
                return bytes(datos), (r.headers.get("content-type") or "").split(";")[0].strip()


async def transcribir(cfg: Config, datos: bytes, tipo: str) -> str:
    """Nota de voz → texto, con Whisper en Groq. Solo si pusiste GROQ_API_KEY."""
    ext = {"audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp4": "mp4", "audio/amr": "amr", "audio/wav": "wav"}.get(tipo, "ogg")
    async with httpx.AsyncClient(timeout=40.0) as c:
        r = await c.post("https://api.groq.com/openai/v1/audio/transcriptions",
                         headers={"Authorization": f"Bearer {cfg.groq_clave}"},
                         files={"file": (f"nota.{ext}", datos, tipo or "audio/ogg")},
                         data={"model": "whisper-large-v3-turbo", "language": "es"})
        r.raise_for_status()
        return (r.json().get("text") or "").strip()
