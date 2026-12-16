"""Acceso a Supabase (REST) con la clave secreta del servidor."""
from __future__ import annotations

import asyncio

import httpx


class ErrorBase(Exception):
    def __init__(self, estado: int, mensaje: str):
        super().__init__(f"Supabase {estado}: {mensaje}")
        self.estado, self.mensaje = estado, mensaje


class Base:
    def __init__(self, url: str, clave: str):
        h = {"apikey": clave}
        if clave.startswith("eyJ"):  # claves antiguas (JWT)
            h["Authorization"] = f"Bearer {clave}"
        self.c = httpx.AsyncClient(base_url=f"{url}/rest/v1/", headers=h, timeout=6.0)

    async def cerrar(self) -> None:
        await self.c.aclose()

    async def _pedir(self, metodo: str, ruta: str, **kw):
        """Todas las funciones de pagos se pueden repetir sin duplicar nada, así que siempre se reintenta una vez."""
        for intento in range(2):
            try:
                r = await self.c.request(metodo, ruta, **kw)
                if r.status_code < 500:
                    break
                error = ErrorBase(r.status_code, r.text[:200])
            except httpx.HTTPError as e:
                error = ErrorBase(0, type(e).__name__)
            if intento:
                raise error
            await asyncio.sleep(0.4)
        if r.status_code >= 400:
            try:
                mensaje = r.json().get("message", "")
            except ValueError:
                mensaje = r.text[:200]
            raise ErrorBase(r.status_code, mensaje)
        return r.json() if r.content else None

    async def rpc(self, funcion: str, **args):
        return await self._pedir("POST", f"rpc/{funcion}", json=args)

    async def pagos_de(self, pedido: str) -> list[dict]:
        """Los cobros de un pedido que llegaron a tener orden, del más nuevo al más viejo."""
        p = {"select": "*", "pedido": f"eq.{pedido}", "order": "id.desc", "limit": "20"}
        return [f for f in await self._pedir("GET", "pagos", params=p) if f["orden"]]
