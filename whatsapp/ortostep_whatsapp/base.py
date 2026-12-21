"""Acceso a Supabase (REST) con la clave secreta del servidor."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import httpx


class ErrorBase(Exception):
    def __init__(self, estado: int, mensaje: str):
        super().__init__(f"Supabase {estado}: {mensaje}")
        self.estado, self.mensaje = estado, mensaje


def ahora() -> str:
    return datetime.now(timezone.utc).isoformat()


class Base:
    def __init__(self, url: str, clave: str):
        h = {"apikey": clave}
        if clave.startswith("eyJ"):  # claves antiguas (JWT)
            h["Authorization"] = f"Bearer {clave}"
        self.c = httpx.AsyncClient(base_url=f"{url}/rest/v1/", headers=h, timeout=8.0)

    async def cerrar(self) -> None:
        await self.c.aclose()

    async def _pedir(self, metodo: str, ruta: str, *, params=None, json=None, devolver=False, reintentar=False):
        h = {"Prefer": "return=representation" if devolver else "return=minimal"} if metodo != "GET" else {}
        for intento in range(3 if reintentar else 1):
            try:
                r = await self.c.request(metodo, ruta, params=params, json=json, headers=h)
                if r.status_code < 500:
                    break
                error = ErrorBase(r.status_code, r.text[:200])
            except httpx.HTTPError as e:
                error = ErrorBase(0, type(e).__name__)
            if not reintentar or intento == 2:
                raise error
            await asyncio.sleep(0.4 * (intento + 1))
        if r.status_code >= 400:
            try:
                mensaje = r.json().get("message", "")
            except ValueError:
                mensaje = r.text[:200]
            raise ErrorBase(r.status_code, mensaje)
        return r.json() if r.content else None

    async def leer(self, tabla: str, **params) -> list[dict]:
        return await self._pedir("GET", tabla, params=params, reintentar=True)

    async def rpc(self, funcion: str, reintentar: bool = False, **args):
        return await self._pedir("POST", f"rpc/{funcion}", json=args, reintentar=reintentar)

    async def insertar(self, tabla: str, fila: dict) -> dict:
        return (await self._pedir("POST", tabla, json=fila, devolver=True))[0]

    async def cambiar(self, tabla: str, filtro: dict, cambios: dict) -> list[dict]:
        return await self._pedir("PATCH", tabla, params=filtro, json=cambios, devolver=True)

    async def borrar(self, tabla: str, filtro: dict) -> list[dict]:
        return await self._pedir("DELETE", tabla, params=filtro, devolver=True)

    # ---------- Conversaciones ----------
    async def registrar_entrante(self, m: dict) -> dict:
        # Se puede reintentar sin duplicar: el identificador de Twilio es único en la tabla.
        return await self.rpc("wa_registrar_entrante", reintentar=True, p_telefono=m["telefono"], p_nombre=m["nombre"],
                              p_sid=m["sid"], p_tipo=m["tipo"], p_texto=m["texto"],
                              p_media_url=m["media_url"], p_media_tipo=m["media_tipo"])

    async def conversacion(self, tel: str) -> dict | None:
        filas = await self.leer("wa_conversaciones", select="*", telefono=f"eq.{tel}")
        return filas[0] if filas else None

    async def sin_atender(self, tel: str) -> list[dict]:
        return await self.leer("wa_mensajes", select="*", telefono=f"eq.{tel}", autor="eq.cliente",
                               atendido="is.false", order="id.asc", limit="50")

    async def historial(self, tel: str, desde: str | None = None, limite: int = 30) -> list[dict]:
        p = {"select": "*", "telefono": f"eq.{tel}", "order": "id.desc", "limit": str(limite)}
        if desde:
            p["creado"] = f"gt.{desde}"
        return list(reversed(await self.leer("wa_mensajes", **p)))

    async def marcar_atendidos(self, tel: str, hasta_id: int | None = None) -> None:
        f = {"telefono": f"eq.{tel}", "atendido": "is.false"}
        if hasta_id is not None:
            f["id"] = f"lte.{hasta_id}"
        await self.cambiar("wa_mensajes", f, {"atendido": True})

    async def guardar_saliente(self, tel: str, autor: str, texto: str, sid: str | None, envio: str, error: str | None = None) -> dict:
        fila = await self.insertar("wa_mensajes", {"telefono": tel, "autor": autor, "texto": texto, "twilio_sid": sid,
                                                   "envio": envio, "envio_error": error})
        await self.cambiar("wa_conversaciones", {"telefono": f"eq.{tel}"}, {"ultimo_mensaje": ahora()})
        return fila

    async def respuestas_ultimo_dia(self, tel: str) -> int:
        hace = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
        return len(await self.leer("wa_mensajes", select="id", telefono=f"eq.{tel}", autor="eq.bot",
                                   creado=f"gt.{hace}", limit="500"))

    async def pasar_a_persona(self, tel: str, motivo: str) -> None:
        await self.rpc("wa_pasar_a_persona", reintentar=True, p_telefono=tel, p_motivo=motivo)
        await self.marcar_atendidos(tel)

    async def pedidos_de(self, tel: str) -> list[dict]:
        """Los pedidos del número, con el 2.º par de cada 2x1 (schema_v10). Si falta ese SQL, usa la función de la v4."""
        try:
            return await self.rpc("pedidos_por_whatsapp_v2", reintentar=True, p_telefono=tel) or []
        except ErrorBase as e:
            if e.estado != 404:
                raise
        return await self.rpc("pedidos_por_whatsapp", reintentar=True, p_telefono=tel)
