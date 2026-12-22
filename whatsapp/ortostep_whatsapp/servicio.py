"""Qué pasa con cada mensaje: esperar por si viene otro, contestar, o dejarlo a una persona."""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field

import httpx

from .agente import Agente, FallaDelAsistente, Respuesta, armar_mensajes, partir
from .avisos import limpiar_variables, motivo_de_falla, texto_del_aviso, variantes_telefono
from .base import Base, ErrorBase
from .config import Config
from .conocimiento import Conocimiento
from .twilio_canal import DEFINITIVOS, ErrorDeEnvio, Twilio, explicar_error, transcribir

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
        # Avisos que Twilio ya aceptó pero que la base no alcanzó a marcar como enviados (id → identificador de Twilio):
        # si vuelven a la cola, se marcan sin mandarlos otra vez.
        self._avisos_mandados: dict[int, str] = {}
        self._falta_v11 = False
        self._avisando = asyncio.Lock()
        self._parar = False   # el servicio se está apagando: ya no se toman avisos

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
        aviso = None
        for pausa in (0, 2, 5):  # Twilio puede avisar antes de que el mensaje (o su aviso) quede guardado
            await asyncio.sleep(pausa)
            if fallo and aviso is None:
                # ¿Era un aviso automático (pedido enviado o entregado)? Entonces queda como fallido en su cola (schema_v11).
                # Se busca en cada vuelta: si Twilio avisó antes de que se anotara el identificador del aviso, en la
                # siguiente vuelta ya está (y así queda fallido y el pase dice el folio).
                aviso = await self._aviso_por_sid(sid, estado, cambios["envio_error"])
            filas = await self.base.cambiar("wa_mensajes", filtro, cambios)
            if not fallo or (filas and (aviso is not None or filas[0]["autor"] != "sistema")) or (aviso and not aviso.get("cambio")):
                break
        if fallo and filas and filas[0]["autor"] == "bot":
            await self.escalar(filas[0]["telefono"], f"No se le pudo entregar la respuesta: {cambios['envio_error']}")
        elif fallo and ((aviso and aviso.get("cambio")) or (filas and filas[0]["autor"] == "sistema" and aviso is None)):
            # Un aviso automático no llegó: que una persona le avise al cliente.
            tel = filas[0]["telefono"] if filas else await self._chat_existente((aviso or {}).get("telefono") or "")
            if tel:
                await self.escalar(tel, motivo_de_falla((aviso or {}).get("tipo") or "", (aviso or {}).get("folio") or "",
                                                        cambios["envio_error"], codigo))

    async def _aviso_por_sid(self, sid: str, estado: str, error: str) -> dict | None:
        try:
            return await self.base.aviso_por_sid(sid, estado, error)
        except ErrorBase as e:
            log.warning("no se pudo marcar como fallido un aviso automático: %s", e)
            return None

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

    # ---------- Avisos automáticos (schema_v11_logistica_avisos.sql) ----------
    async def vigilar_avisos(self, cada: float = 60.0) -> None:
        """Cada minuto manda los avisos que ya toca («va en camino», «se entregó»). Un error nunca detiene el servicio."""
        while True:
            try:
                await self.mandar_avisos()
            except Exception as e:
                log.warning("no se pudieron revisar los avisos automáticos: %s", e)
            await asyncio.sleep(cada)

    async def mandar_avisos(self, tandas: int = 5, limite: int = 10) -> int:
        """Toma de la cola los avisos que ya toca mandar y los manda. Devuelve cuántos tomó."""
        total = 0
        async with self._avisando:   # una sola vuelta a la vez
            for _ in range(tandas):
                if self._parar:
                    break
                try:
                    avisos = await self.base.tomar_avisos(limite)
                except ErrorBase as e:
                    if e.estado != 404:
                        raise
                    if not self._falta_v11:
                        log.warning("los avisos automáticos no funcionan: falta ejecutar schema_v11_logistica_avisos.sql en Supabase")
                    self._falta_v11 = True
                    return total
                self._falta_v11 = False
                # Los pedidos de Amazon nunca llevan aviso por WhatsApp (Amazon le avisa al comprador). La base ya no los
                # crea (schema_v12), pero si alguien vuelve a ejecutar la v11 después de la v12, tomar_avisos podría dar
                # uno: se le pregunta a la base cuáles son de Amazon y esos no se mandan (la base los cancela). Si la
                # base no contesta, no se manda ninguno en esta vuelta: vuelven a salir en 15 minutos.
                tomados = len(avisos)
                if avisos:
                    try:
                        de_amazon = await self.base.amazon_avisos_descartar([a["id"] for a in avisos if a.get("id") is not None])
                    except Exception as e:
                        log.warning("no se mandan avisos en esta vuelta: no se pudo revisar si son de Amazon (%s)", e)
                        return total
                    if de_amazon:
                        log.info("avisos de pedidos de Amazon que no se mandan: %s", sorted(de_amazon))
                        avisos = [a for a in avisos if a.get("id") not in de_amazon]
                for a in avisos:
                    if self._parar:
                        # Se apaga: los que faltan quedan «enviando» y la base los vuelve a dar en 15 minutos
                        # (no se mandaron, así que no se repiten).
                        log.info("el servicio se apaga: el aviso %s se manda después", a.get("id"))
                        continue
                    try:
                        await self._mandar_aviso(a)
                    except Exception:
                        # Queda «enviando»: la base lo vuelve a dar en 15 minutos (hasta 3 intentos).
                        log.exception("no se pudo mandar el aviso %s", a.get("id"))
                total += tomados
                if tomados < limite:
                    break
        return total

    async def detener_avisos(self, espera: float = 5.0) -> bool:
        """Al apagar el servicio (por ejemplo, al publicar una versión nueva): ya no toma avisos y espera a que termine el
        que se está mandando. Si se cortara a la mitad (Twilio ya lo aceptó pero no se anotó), quedaría «enviando» y el
        servicio nuevo lo mandaría otra vez a los 15 minutos. Docker da unos 10 segundos para apagar y mandar un aviso
        tarda menos de 1: por eso espera hasta 5. Devuelve False si no alcanzó a terminar."""
        self._parar = True
        try:
            await asyncio.wait_for(self._avisando.acquire(), espera)
        except asyncio.TimeoutError:
            log.warning("el servicio se apagó mientras mandaba un aviso: revisa en la página de logística si se repitió")
            return False
        self._avisando.release()
        return True

    async def _chat_existente(self, tel: str) -> str | None:
        """El chat que ya existe con ese celular (+521… o +52…), el más reciente."""
        if not tel:
            return None
        filas = await self.base.chats_del_telefono(variantes_telefono(tel))
        return filas[0]["telefono"] if filas else None

    async def _chat_del_aviso(self, tel: str, nombre: str) -> str:
        """El número al que se manda el aviso: el de su chat si ya escribió; si no, se crea su chat (sin cambiar quién lo atiende)."""
        existente = await self._chat_existente(tel)
        if existente:
            return existente
        # Con el número como llegan los mensajes de México (+521…), para que no queden dos chats del mismo cliente.
        await self.base.crear_chat(variantes_telefono(tel)[0], " ".join((nombre or "").split()).title())
        return await self._chat_existente(tel) or tel

    async def _mandar_aviso(self, a: dict) -> None:
        aid, tipo, folio = int(a["id"]), a.get("tipo") or "", a.get("folio") or ""
        if aid in self._avisos_mandados:   # Twilio ya lo aceptó antes: solo falta anotarlo
            await self.base.aviso_resultado(aid, True, self._avisos_mandados[aid])
            self._avisos_mandados.pop(aid, None)
            return
        tel = await self._chat_del_aviso(a.get("telefono") or "", a.get("nombre") or "")
        variables = limpiar_variables(a.get("variables"), tipo)
        texto = texto_del_aviso(tipo, variables)
        try:
            sid = await self.twilio.enviar_plantilla(tel, a.get("content_sid") or "", variables)
        except ErrorDeEnvio as e:
            definitivo = e.codigo in DEFINITIVOS
            r = await self.base.aviso_resultado(aid, False, None, str(e), definitivo)
            log.warning("no se pudo mandar el aviso %s (%s) a %s: %s", aid, tipo, corto(tel), e)
            if r.get("estado") == "fallido":
                await self.base.guardar_saliente(tel, "sistema", texto, None, "failed", str(e))
                await self.escalar(tel, motivo_de_falla(tipo, folio, str(e), e.codigo), a.get("nombre") or "")
            return
        # Primero se anota en la cola (así no se repite aunque falle lo demás) y después se guarda en el chat.
        self._avisos_mandados[aid] = sid
        await self.base.aviso_resultado(aid, True, sid)
        self._avisos_mandados.pop(aid, None)
        log.info("aviso %s (%s) mandado a %s", aid, tipo, corto(tel))
        await self.base.guardar_saliente(tel, "sistema", texto, sid, "queued")
