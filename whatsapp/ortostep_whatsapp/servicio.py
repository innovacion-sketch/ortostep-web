"""Qué pasa con cada mensaje: esperar por si viene otro, contestar, o dejarlo a una persona."""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

import httpx

from .agente import Agente, FallaDelAsistente, Respuesta, armar_mensajes, partir
from .base import Base
from .config import Config
from .conocimiento import Conocimiento
from .twilio_canal import ErrorDeEnvio, Twilio, explicar_error, transcribir

log = logging.getLogger("ortostep.servicio")

DISCULPA = "Tuve un problema técnico y no pude contestarte. Ya le avisé a una persona del equipo, que te responderá por aquí."
TOPE = "Hoy ya platicamos bastante y prefiero que te siga atendiendo una persona del equipo. Te contestará por aquí."


def corto(tel: str) -> str:
    """En los registros solo van los últimos 4 dígitos."""
    return f"…{tel[-4:]}"


@dataclass
class _Turno:
    primero: float
    ultimo: float
    hay_nuevo: bool = True
    ya: asyncio.Event = field(default_factory=asyncio.Event)


class Turnos:
    """Un solo turno a la vez por conversación, y los mensajes seguidos se contestan juntos.

    En WhatsApp la gente escribe «hola», «una pregunta», «¿cuánto cuesta?» en tres mensajes.
    Se esperan unos segundos de silencio, con un tope. Vive en memoria: el servicio corre en un
    solo proceso. Lo que se pierda al reiniciar lo recupera `Servicio.vigilar`.
    """

    def __init__(self, procesar: Callable[[str], Awaitable[None]], espera: float, maximo: float):
        self.procesar, self.espera, self.maximo = procesar, max(0.0, espera), max(espera, maximo)
        self._activos: dict[str, _Turno] = {}
        self._tareas: set[asyncio.Task] = set()

    def activo(self, tel: str) -> bool:
        return tel in self._activos

    def tocar(self, tel: str, inmediato: bool = False) -> None:
        t = asyncio.get_running_loop().time()
        turno = self._activos.get(tel)
        if turno is None:
            turno = self._activos[tel] = _Turno(t, t)
            tarea = asyncio.create_task(self._correr(tel, turno))
            self._tareas.add(tarea)
            tarea.add_done_callback(self._tareas.discard)
        else:
            if not turno.hay_nuevo:
                turno.primero = t
            turno.hay_nuevo, turno.ultimo = True, t
        if inmediato:
            turno.ya.set()

    async def _correr(self, tel: str, turno: _Turno) -> None:
        reloj = asyncio.get_running_loop().time
        try:
            while turno.hay_nuevo:
                while not turno.ya.is_set():
                    falta = min(turno.ultimo + self.espera, turno.primero + self.maximo) - reloj()
                    if falta <= 0:
                        break
                    try:
                        await asyncio.wait_for(turno.ya.wait(), falta)
                    except TimeoutError:
                        pass  # se vuelve a medir: pudo llegar otro mensaje
                turno.hay_nuevo = False
                turno.ya.clear()
                try:
                    await self.procesar(tel)
                except Exception:
                    log.exception("no se pudo procesar el chat %s", corto(tel))
        finally:
            del self._activos[tel]

    async def esperar_todo(self) -> None:
        while self._tareas:
            await asyncio.gather(*self._tareas, return_exceptions=True)


class Servicio:
    def __init__(self, cfg: Config, base: Base, agente: Agente, twilio: Twilio, saber: Conocimiento):
        self.cfg, self.base, self.agente, self.twilio, self.saber = cfg, base, agente, twilio, saber
        self.turnos = Turnos(self.procesar, cfg.espera, cfg.espera_maxima)
        self._tareas: set[asyncio.Task] = set()

    async def recibir(self, m: dict) -> None:
        """Guarda el mensaje (una sola vez) y programa la respuesta. No espera al asistente: Twilio da 15 segundos."""
        r = await self.base.registrar_entrante(m)
        if not r["nuevo"]:
            log.info("mensaje repetido, se ignora (%s)", corto(m["telefono"]))
        elif r["modo"] == "bot":
            self.turnos.tocar(m["telefono"], inmediato=m["tipo"] != "texto")
        else:
            log.info("el chat %s lo atiende una persona", corto(m["telefono"]))

    # ---------- Un turno ----------
    async def procesar(self, tel: str) -> None:
        conv = await self.base.conversacion(tel)
        if not conv or conv["modo"] != "bot":
            return
        nuevos = await self.base.sin_atender(tel)
        if not nuevos:
            return
        await self._escuchar_audios(nuevos)
        r = await self._pensar(tel, conv, nuevos)

        # Mientras el asistente pensaba, una persona pudo tomar el chat: entonces ya no contesta él.
        conv = await self.base.conversacion(tel)
        if not conv or conv["modo"] != "bot":
            return
        await self.base.marcar_atendidos(tel, nuevos[-1]["id"])
        if r.motivo is not None:
            await self.escalar(tel, r.motivo, conv["nombre"])
        await self.enviar(tel, r.texto, "bot")

    async def _pensar(self, tel: str, conv: dict, nuevos: list[dict]) -> Respuesta:
        if await self.base.respuestas_ultimo_dia(tel) >= self.cfg.max_respuestas_dia:
            return Respuesta(TOPE, "Llegó al tope de respuestas automáticas del día")
        try:
            ids = {m["id"] for m in nuevos}
            previos = [m for m in await self.base.historial(tel, conv["historial_desde"]) if m["id"] not in ids]
            return await self.agente.responder(await self.saber.actual(), armar_mensajes(previos + nuevos),
                                               lambda: self.base.pedidos_de(tel),
                                               (conv["motivo"] or "") if conv["pendiente"] else None)
        except FallaDelAsistente as e:
            log.error("el asistente no pudo contestar a %s: %s", corto(tel), e)
        except Exception:
            log.exception("falla inesperada al contestar a %s", corto(tel))
        return Respuesta(DISCULPA, "El asistente no pudo contestar por una falla técnica")

    async def _escuchar_audios(self, mensajes: list[dict]) -> None:
        for m in mensajes:
            if m["tipo"] != "audio" or m["texto"] or not m["media_url"] or not self.cfg.groq_clave:
                continue
            try:
                datos, tipo = await self.twilio.descargar(m["media_url"])
                m["texto"] = (await transcribir(self.cfg, datos, tipo))[:4000]
                await self.base.cambiar("wa_mensajes", {"id": f"eq.{m['id']}"}, {"texto": m["texto"]})
            except Exception as e:
                log.warning("no se pudo transcribir un audio de %s: %s", corto(m["telefono"]), type(e).__name__)

    # ---------- Salida ----------
    async def enviar(self, tel: str, texto: str, autor: str) -> None:
        """Manda el texto y lo guarda. Si Twilio falla, queda escrito en el chat con la explicación."""
        for parte in partir(texto):
            try:
                sid, estado = await self.twilio.enviar(tel, parte)
            except ErrorDeEnvio as e:
                await self.base.guardar_saliente(tel, autor, parte, None, "failed", str(e))
                if autor == "bot":
                    log.error("no se pudo enviar a %s: %s", corto(tel), e)
                    await self.escalar(tel, f"No se le pudo enviar la respuesta: {e}")
                    return
                raise
            await self.base.guardar_saliente(tel, autor, parte, sid, estado)

    async def escalar(self, tel: str, motivo: str, nombre: str = "") -> None:
        await self.base.pasar_a_persona(tel, motivo)
        log.info("el chat %s pasó a una persona", corto(tel))
        if self.cfg.avisos_url:
            self.en_segundo_plano(self._avisar(tel, motivo, nombre))

    async def _avisar(self, tel: str, motivo: str, nombre: str) -> None:
        try:
            async with httpx.AsyncClient(timeout=10.0) as c:
                r = await c.post(self.cfg.avisos_url, json={"motivo": motivo, "nombre": nombre, "telefono": tel,
                                                            "panel": f"{self.cfg.url_publica}/panel/"})
                r.raise_for_status()
        except httpx.HTTPError as e:
            log.warning("no se pudo mandar el aviso: %s", type(e).__name__)

    def en_segundo_plano(self, corrutina) -> None:
        tarea = asyncio.create_task(corrutina)
        self._tareas.add(tarea)  # sin esta referencia, Python podría descartar la tarea a medias
        tarea.add_done_callback(self._tareas.discard)

    # Twilio avisa el estado de cada envío, a veces en desorden: solo se avanza, no se retrocede.
    _ANTES = {"sent": "queued,accepted,sending,scheduled", "delivered": "queued,accepted,sending,scheduled,sent",
              "read": "queued,accepted,sending,scheduled,sent,delivered"}

    async def actualizar_envio(self, sid: str, estado: str, codigo: str) -> None:
        fallo = estado in ("failed", "undelivered")
        if not sid or not (fallo or estado in self._ANTES):
            return
        filtro = {"twilio_sid": f"eq.{sid}"}
        if not fallo:
            filtro["envio"] = f"in.({self._ANTES[estado]})"
        cambios = {"envio": "failed" if fallo else estado, "envio_error": explicar_error(codigo) if fallo else None}
        for pausa in (0, 2, 5):  # el aviso puede llegar antes de que el mensaje quede guardado
            await asyncio.sleep(pausa)
            filas = await self.base.cambiar("wa_mensajes", filtro, cambios)
            if filas or not fallo:
                break
        if fallo and filas and filas[0]["autor"] == "bot":
            await self.escalar(filas[0]["telefono"], f"No se le pudo entregar la respuesta: {cambios['envio_error']}")

    # ---------- Vigilancia ----------
    async def vigilar(self, cada: float = 60.0) -> None:
        """Retoma mensajes que se quedaron sin respuesta, por ejemplo si el servicio se reinició."""
        while True:
            try:
                for fila in await self.base.rpc("wa_sin_atender", p_segundos=60, p_minutos=60):
                    if not self.turnos.activo(fila["telefono"]):
                        log.info("retomando un mensaje sin contestar de %s", corto(fila["telefono"]))
                        self.turnos.tocar(fila["telefono"], inmediato=True)
            except Exception as e:
                log.warning("no se pudo revisar si hay mensajes sin contestar: %s", e)
            await asyncio.sleep(cada)
