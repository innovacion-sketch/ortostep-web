"""El asistente: arma la conversación, llama a Claude y ejecuta sus herramientas."""
from __future__ import annotations

import json
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime

import anthropic

from .conocimiento import MEXICO, Saber, describir_pedidos, promocion_2x1

log = logging.getLogger("ortostep.agente")
DIAS = ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"]
MAX_VUELTAS = 4

HERRAMIENTAS = [
    {
        "name": "consultar_mi_pedido",
        "description": "Busca los pedidos hechos con el número de WhatsApp desde el que escribe el cliente y dice en qué etapa van. "
                       "Úsala cuando pregunte por su pedido, su pago o su entrega. No recibe datos: el sistema ya conoce el número.",
        "strict": True,
        "input_schema": {"type": "object", "properties": {}, "required": [], "additionalProperties": False},
    },
    {
        "name": "pasar_a_persona",
        "description": "Deja el chat en manos de una persona del equipo de ORTOSTEP, que contestará por este mismo WhatsApp. "
                       "Después de usarla escribes un último mensaje y dejas de contestar en este chat hasta que el equipo te lo regrese.",
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {"motivo": {"type": "string", "description": "Qué necesita el cliente, en una frase, para quien lo va a atender."}},
            "required": ["motivo"],
            "additionalProperties": False,
        },
    },
]

TEXTO_MEDIA = {
    "imagen": "[El cliente envió una imagen]",
    "video": "[El cliente envió un video]",
    "documento": "[El cliente envió un documento]",
    "contacto": "[El cliente envió un contacto]",
    "ubicacion": "[El cliente envió su ubicación]",
    "audio": "[El cliente envió una nota de voz que no se pudo escuchar: pídele que lo escriba]",
    "otro": "[El cliente envió algo que no se puede mostrar aquí]",
}


@dataclass
class Respuesta:
    texto: str
    motivo: str | None = None  # si viene, el chat pasa a una persona


class FallaDelAsistente(Exception):
    """Claude no pudo contestar. El mensaje de la excepción sirve para el registro, no para el cliente."""


def texto_para_modelo(m: dict) -> str:
    # Los signos < y > se cambian para que nadie pueda escribir una <nota> falsa.
    texto = (m.get("texto") or "").replace("<", "‹").replace(">", "›").strip()
    if m["tipo"] == "texto":
        return texto or TEXTO_MEDIA["otro"]
    if m["tipo"] == "audio" and texto:
        return f"[Nota de voz] {texto}"
    return f"{TEXTO_MEDIA.get(m['tipo'], TEXTO_MEDIA['otro'])} {texto}".strip()


def armar_mensajes(historial: list[dict]) -> list[dict]:
    """De la tabla de mensajes a turnos user/assistant: empieza en user, alterna y termina en user."""
    turnos: list[dict] = []
    for m in historial:
        if m["autor"] == "cliente":
            rol, texto = "user", texto_para_modelo(m)
        elif m["autor"] == "bot":
            if m.get("envio") == "failed":
                continue
            rol, texto = "assistant", m["texto"]
        elif m["autor"] == "asesor":
            rol, texto = "user", f"<nota>Una persona del equipo le escribió al cliente: {m['texto']}</nota>"
        elif m["autor"] == "sistema":
            # Un aviso automático (pedido enviado o entregado, schema_v11): el asistente sabe qué recibió el cliente.
            que = "No le llegó este aviso automático" if m.get("envio") == "failed" else "Se le mandó este aviso automático por WhatsApp"
            aviso = (m.get("texto") or "").replace("<", "‹").replace(">", "›").strip()   # lleva el nombre que escribió el cliente
            rol, texto = "user", f"<nota>{que}: {aviso}</nota>"
        else:
            rol, texto = "user", f"<nota>{m['texto']}</nota>"
        if not texto or (rol == "assistant" and not turnos):
            continue
        if turnos and turnos[-1]["role"] == rol:
            turnos[-1]["content"] += "\n" + texto
        else:
            turnos.append({"role": rol, "content": texto})
    while turnos and turnos[-1]["role"] != "user":
        turnos.pop()
    return turnos


def limpiar_para_whatsapp(texto: str) -> str:
    texto = re.sub(r"\*\*(.+?)\*\*", r"*\1*", texto)
    texto = re.sub(r"(?m)^#{1,6}\s+", "", texto)
    texto = re.sub(r"\[([^\]\n]+)\]\((https?://[^)\s]+)\)", r"\1: \2", texto)
    return re.sub(r"\n{3,}", "\n\n", texto).strip()


def partir(texto: str, limite: int = 1500) -> list[str]:
    """WhatsApp por Twilio acepta 1600 caracteres por mensaje: corta en párrafos, frases o espacios."""
    partes = []
    while len(texto) > limite:
        corte = max(texto.rfind("\n\n", 0, limite), texto.rfind("\n", 0, limite))
        if corte < limite // 3:
            corte = texto.rfind(". ", 0, limite) + 1
        if corte < limite // 3:
            corte = texto.rfind(" ", 0, limite)
        if corte < limite // 3:
            corte = limite
        partes.append(texto[:corte].strip())
        texto = texto[corte:].strip()
    return [p for p in [*partes, texto] if p]


def nota_del_momento(saber: Saber, pendiente: str | None, ahora: datetime | None = None) -> str:
    """Lo que cambia en cada turno va aparte, para no invalidar el caché del texto largo.

    La promoción va aquí y no en saber.sistema: ese texto se guarda en caché (y, si la base falla, se sigue usando),
    y la promoción tiene que apagarse justo a su hora. `ahora` sirve para las pruebas; si no viene, es la hora actual.
    """
    if ahora is not None and ahora.tzinfo is None:
        ahora = ahora.replace(tzinfo=MEXICO)
    t = (ahora or datetime.now(MEXICO)).astimezone(MEXICO)
    nota = f"Ahora es {DIAS[t.weekday()]} {t:%d/%m/%Y}, {t:%H:%M} (hora del centro de México)."
    if pendiente is not None:
        nota += (" Este cliente ya está esperando a una persona del equipo"
                 + (f" por este motivo: {pendiente}." if pendiente else ".")
                 + " Ayúdale con lo que puedas, sin decir que ya lo atendieron. Usa pasar_a_persona solo si pide algo nuevo que no puedas resolver.")
    promo = promocion_2x1(saber.ajustes, t)
    if promo:
        nota += f"\n\n<promocion>\n{promo}\n</promocion>"
    return nota


class Agente:
    def __init__(self, modelo: str, esfuerzo: str, cliente: anthropic.AsyncAnthropic):
        self.modelo, self.esfuerzo, self.cliente = modelo, esfuerzo, cliente
        self.ultimo_error = ""

    async def _llamar(self, **kw):
        if self.esfuerzo:
            kw["output_config"] = {"effort": self.esfuerzo}
        try:
            r = await self.cliente.messages.create(model=self.modelo, max_tokens=8000, **kw)
        except anthropic.APIStatusError as e:
            self.ultimo_error = f"{type(e).__name__} ({e.status_code})"
            raise FallaDelAsistente(f"{self.ultimo_error}: {e.message}") from e
        except anthropic.APIConnectionError as e:
            self.ultimo_error = type(e).__name__
            raise FallaDelAsistente(self.ultimo_error) from e
        self.ultimo_error = ""
        return r

    async def responder(self, saber: Saber, mensajes: list[dict], buscar_pedidos: Callable[[], Awaitable[list[dict]]],
                        pendiente: str | None = None) -> Respuesta:
        sistema = [{"type": "text", "text": saber.sistema, "cache_control": {"type": "ephemeral"}},
                   {"type": "text", "text": nota_del_momento(saber, pendiente)}]
        mensajes, motivo, dicho = list(mensajes), None, ""
        for _ in range(MAX_VUELTAS):
            r = await self._llamar(system=sistema, tools=HERRAMIENTAS, messages=mensajes)
            u = r.usage
            log.info("turno modelo=%s fin=%s entrada=%s cache=%s salida=%s", self.modelo, r.stop_reason,
                     u.input_tokens, u.cache_read_input_tokens or 0, u.output_tokens)
            if r.stop_reason in ("refusal", "max_tokens"):
                raise FallaDelAsistente(f"terminó por {r.stop_reason}")
            texto = "\n".join(b.text for b in r.content if b.type == "text").strip()
            usos = [b for b in r.content if b.type == "tool_use"]
            if not usos:
                texto = limpiar_para_whatsapp(texto or dicho)
                if not texto and motivo is None:
                    raise FallaDelAsistente("contestó vacío")
                return Respuesta(texto or self._despedida(saber), motivo)
            dicho = texto or dicho
            resultados = []
            for b in usos:
                contenido, error = "", False
                if b.name == "pasar_a_persona":
                    motivo = str((b.input or {}).get("motivo") or "Pide ayuda de una persona").strip()
                    horario = saber.ajustes.get("horario_asesores", "").strip()
                    contenido = ("El chat ya quedó con el equipo. Escribe ahora el mensaje completo para el cliente; lo que hayas escrito antes de "
                                 "llamar esta herramienta no se le envía. Dile en pocas frases lo que deba saber y que una persona le contestará por aquí"
                                 + (f" en su horario de atención: {horario}." if horario else ", sin prometer cuándo."))
                elif b.name == "consultar_mi_pedido":
                    try:
                        pedidos = describir_pedidos(await buscar_pedidos())
                        contenido = json.dumps({"pedidos": pedidos} if pedidos else {
                            "pedidos": [], "que_decir": "No hay pedidos con este número. Dile que no lo encuentras con el número desde el que escribe y "
                            "pregúntale si lo hizo con otro. Si dice que sí hizo un pedido, usa pasar_a_persona."}, ensure_ascii=False)
                    except Exception as e:  # la consulta falló: que el asistente lo sepa y lo pase a una persona
                        log.warning("no se pudo consultar el pedido: %s", e)
                        contenido, error = "No se pudo consultar en este momento. Usa pasar_a_persona.", True
                else:
                    contenido, error = "Esa herramienta no existe.", True
                resultados.append({"type": "tool_result", "tool_use_id": b.id, "content": contenido, "is_error": error})
            mensajes += [{"role": "assistant", "content": r.content}, {"role": "user", "content": resultados}]
        if motivo is not None:
            return Respuesta(limpiar_para_whatsapp(dicho) or self._despedida(saber), motivo)
        raise FallaDelAsistente("demasiadas vueltas sin contestar")

    @staticmethod
    def _despedida(saber: Saber) -> str:
        horario = saber.ajustes.get("horario_asesores", "").strip()
        return "Le paso tu mensaje a una persona del equipo, que te contestará por aquí" + (f" ({horario})." if horario else ".")
