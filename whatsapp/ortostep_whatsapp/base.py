"""Acceso a Supabase (REST) con la clave secreta del servidor."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import httpx


class ErrorBase(Exception):
    def __init__(self, estado: int, mensaje: str, codigo: str = ""):
        super().__init__(f"Supabase {estado}: {mensaje}")
        # codigo: el de Postgres o PostgREST. P0001 = un mensaje escrito para personas (los de logística, schema_v11).
        self.estado, self.mensaje, self.codigo = estado, mensaje, codigo or ""


def ahora() -> str:
    return datetime.now(timezone.utc).isoformat()


class Base:
    def __init__(self, url: str, clave: str):
        self.url = url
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
                d = r.json()
                mensaje, codigo = str(d.get("message") or ""), str(d.get("code") or "")
            except (ValueError, AttributeError):
                mensaje, codigo = r.text[:200], ""
            raise ErrorBase(r.status_code, mensaje, codigo)
        # Una función que devuelve null: PostgREST contesta «null» y el Supabase de pruebas, vacío (204). Los dos son None.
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

    async def bajar(self, ruta: str) -> bytes:
        """Un archivo del almacén privado «expedientes» (las fotos y los PDF de las recetas)."""
        try:
            r = await self.c.get(f"{self.url}/storage/v1/object/authenticated/expedientes/{ruta}", timeout=60.0)
        except httpx.HTTPError as e:
            raise ErrorBase(0, type(e).__name__) from None
        if r.status_code >= 400:
            raise ErrorBase(404 if r.status_code in (400, 404) else r.status_code, "no se pudo bajar el archivo")
        return r.content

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
        """Los pedidos del número, con el 2.º par de cada 2x1, si ya salió, su paquetería y su guía (schema_v11) y si es
        de Amazon o de un doctor (canal, schema_v12; receta_estado, schema_v13). Si falta ese SQL usa la función anterior:
        v12, v11, v10 (sin guía) y, al final, la de la v4."""
        for funcion in ("pedidos_por_whatsapp_v5", "pedidos_por_whatsapp_v4", "pedidos_por_whatsapp_v3", "pedidos_por_whatsapp_v2"):
            try:
                return await self.rpc(funcion, reintentar=True, p_telefono=tel) or []
            except ErrorBase as e:
                if e.estado != 404:
                    raise
        return await self.rpc("pedidos_por_whatsapp", reintentar=True, p_telefono=tel)

    # ---------- Avisos automáticos (schema_v11_logistica_avisos.sql) ----------
    async def tomar_avisos(self, limite: int = 10) -> list[dict]:
        """Los avisos que ya toca mandar; quedan como «enviando». Vacío si están apagados o falta la plantilla."""
        return await self.rpc("tomar_avisos", p_limite=limite) or []

    async def aviso_resultado(self, id: int, ok: bool, sid: str | None = None, error: str | None = None,
                              definitivo: bool = False) -> dict:
        # Se puede reintentar: solo cambia el aviso si sigue «enviando».
        return await self.rpc("aviso_resultado", reintentar=True, p_id=id, p_ok=ok, p_twilio_sid=sid, p_error=error,
                              p_definitivo=definitivo) or {}

    async def aviso_por_sid(self, sid: str, estado: str, error: str | None = None) -> dict | None:
        """Lo que Twilio dijo de un mensaje. None si ese mensaje no es un aviso automático (o falta la v11)."""
        try:
            return await self.rpc("aviso_por_sid", reintentar=True, p_twilio_sid=sid, p_estado=estado, p_error=error)
        except ErrorBase as e:
            if e.estado == 404:
                return None
            raise

    async def rastreo_destino(self, token: str) -> dict | None:
        return await self.rpc("rastreo_destino", reintentar=True, p_token=token)

    async def chats_del_telefono(self, variantes: list[str]) -> list[dict]:
        """Los chats que ya existen con alguno de esos números (+52… y +521… son el mismo celular), el más reciente primero."""
        return await self.leer("wa_conversaciones", select="telefono,nombre,modo", telefono=f"in.({','.join(variantes)})",
                               order="ultimo_mensaje.desc")

    async def crear_chat(self, tel: str, nombre: str) -> None:
        """Crea el chat si no existe. Si ya existe (otro proceso lo creó al mismo tiempo), no lo toca."""
        try:
            await self.insertar("wa_conversaciones", {"telefono": tel, "nombre": (nombre or "")[:80]})
        except ErrorBase as e:
            if e.estado != 409:
                raise

    # ---------- Página de logística ----------
    async def logistica_pedidos(self, pruebas: bool) -> dict:
        return await self.rpc("logistica_pedidos", reintentar=True, p_incluir_pruebas=pruebas)

    async def logistica_revisar(self, folio: str, quien: str, nota: str | None) -> dict:
        return await self.rpc("logistica_revisar", p_folio=folio, p_quien=quien, p_nota=nota)

    async def logistica_enviado(self, folio: str, paqueteria: str, guia: str, rastreo_url: str | None, quien: str,
                                corregir: bool = False) -> dict:
        """«Marcar enviado» (corregir=False) o «Corregir guía» de un pedido en camino (corregir=True)."""
        return await self.rpc("logistica_enviado", p_folio=folio, p_paqueteria=paqueteria, p_guia=guia,
                              p_rastreo_url=rastreo_url, p_quien=quien, p_corregir=bool(corregir))

    async def logistica_entregado(self, folio: str, quien: str) -> dict:
        return await self.rpc("logistica_entregado", p_folio=folio, p_quien=quien)

    # ---------- Pedidos de Amazon (schema_v12_amazon.sql) ----------
    async def amazon_crear_codigo(self, amazon_pedido: str, producto: str, quien: str) -> dict:
        """El código de un pedido de Amazon. Si ese pedido ya tenía código, devuelve el mismo (nuevo: false)."""
        return await self.rpc("amazon_crear_codigo", p_amazon_pedido=amazon_pedido, p_producto=producto, p_quien=quien)

    async def amazon_codigos(self, dias: int = 90) -> list[dict]:
        """Los códigos de Amazon de los últimos «dias» días y los que siguen sin usar, del más nuevo al más viejo."""
        return await self.rpc("amazon_codigos", reintentar=True, p_dias=dias) or []

    async def amazon_avisos_descartar(self, ids: list[int]) -> set[int] | None:
        """De esos avisos (los que dio tomar_avisos), los de pedidos de Amazon: la base los cancela y aquí no se mandan.
        None si falta la v12 (entonces no hay pedidos de Amazon)."""
        try:
            r = await self.rpc("amazon_avisos_descartar", reintentar=True, p_ids=list(ids))
        except ErrorBase as e:
            if e.estado == 404:
                return None
            raise
        return {int(x) for x in (r or [])}

    async def amazon_salud(self) -> dict:
        """{ok, avisos, ficha, disparadores}: si lo de la v12 sigue en su lugar (alguien pudo volver a ejecutar la v11)."""
        return await self.rpc("amazon_salud", reintentar=True) or {}

    async def tablero(self, dias: int) -> dict:
        """El Resumen del panel. Con la v12, los pedidos de Amazon van aparte (no como cortesías); sin ella, el de la v9–v11."""
        try:
            return await self.rpc("wa_tablero_amazon", reintentar=True, p_dias=dias)
        except ErrorBase as e:
            if e.estado != 404:
                raise
        return await self.rpc("wa_tablero", reintentar=True, p_dias=dias)

    async def pagos_por_revisar(self) -> list[dict]:
        """Los cobros que una persona tiene que revisar, de cualquier pedido: en panel_pagos (schema_v6 y v10), «pago»
        empieza con REVISAR y dice qué pasó. Se filtra en la base porque ella devuelve como máximo 1000 pedidos."""
        return await self.leer("panel_pagos", select="folio,nombre,pago", pago=["gte.REVISAR", "lt.REVISAS"], order="creado.desc")
