"""La lógica del cobro: abrir una liga, revisar en qué va y anotarlo en la base."""
from __future__ import annotations

import asyncio
import logging
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone

from .base import Base, ErrorBase
from .config import Config
from .proveedores import ErrorProveedor, Estado, MercadoPago, PayPal, Rechazo

log = logging.getLogger("ortostep")
FALLAS = (ErrorProveedor, Rechazo, ErrorBase)


class NoDisponible(Exception):
    """No se pudo abrir el cobro ahora; el pedido sigue igual y el cliente puede intentar otra vez."""


def edad(fecha: str) -> timedelta:
    return datetime.now(timezone.utc) - datetime.fromisoformat(fecha)


class Freno:
    """Cuenta en memoria: deja pasar tantas veces por clave en cierto tiempo."""

    def __init__(self, veces: int, segundos: float):
        self.veces, self.segundos, self._vistas = veces, segundos, {}

    def pasa(self, clave: str) -> bool:
        t = time.monotonic()
        if len(self._vistas) > 5000:
            self._vistas = {k: v for k, v in self._vistas.items() if t - v[0] < self.segundos}
        desde, n = self._vistas.get(clave, (t, 0))
        if t - desde >= self.segundos:
            desde, n = t, 0
        self._vistas[clave] = (desde, n + 1)
        return n < self.veces


class Cobros:
    def __init__(self, cfg: Config, base: Base):
        self.cfg, self.base = cfg, base
        self.proveedores = {}
        if cfg.con_mercadopago:
            self.proveedores["mercadopago"] = MercadoPago(cfg)
        if cfg.con_paypal:
            self.proveedores["paypal"] = PayPal(cfg)
        # Un candado por pedido: dos clics seguidos, o el aviso y el regreso del cliente a la vez, van en fila.
        self._candados: dict[str, asyncio.Lock] = defaultdict(asyncio.Lock)
        self._preguntando: dict[str, asyncio.Task] = {}
        self._claves: tuple[float, dict] = (0.0, {})

    async def cerrar(self) -> None:
        if self._preguntando:
            await asyncio.wait(list(self._preguntando.values()), timeout=15)
        for p in self.proveedores.values():
            await p.cerrar()

    def _candado(self, pedido: str) -> asyncio.Lock:
        if len(self._candados) > 2000:
            for k in [k for k, c in self._candados.items() if not c.locked()]:
                del self._candados[k]
        return self._candados[pedido]

    async def ver(self, pedido: str) -> dict:
        return await self.base.rpc("pago_ver", p_pedido=pedido, p_prueba=self.cfg.prueba)

    # ---------- Abrir ----------
    async def abrir(self, pedido: str, proveedor: str) -> str | None:
        """La liga para pagar, o None si el pedido no se puede cobrar (ya pagado, gratis, cancelado…)."""
        prov = self.proveedores[proveedor]
        # Antes de abrir otra forma de pago, pregunta si ya pagó con alguna liga anterior y el aviso aún no llega.
        await self.ponerse_al_dia(pedido, minimo=10)
        async with self._candado(pedido):
            for vuelta in range(2):
                r = await self.base.rpc("pago_abrir", p_pedido=pedido, p_proveedor=proveedor, p_prueba=self.cfg.prueba)
                if r["situacion"] == "demasiados":
                    raise NoDisponible("demasiados intentos hoy")
                # El 2.º par de un 2x1 (folio …-2) nunca se cobra: se paga en su pedido principal. La base ya lo da como
                # gratis porque su total es 0; esto es por si acaso.
                if r["situacion"] != "abierto" or r.get("pedido_principal_folio"):
                    return None
                for vieja in r["reemplazadas"]:      # venció o cambió el precio: que tampoco se pueda pagar allá
                    await prov.cancelar(vieja["orden"], vieja["intento"])
                if r.get("liga"):
                    return r["liga"]
                aqui = f"{self.cfg.url_publica}/pagar/{pedido}"
                try:
                    # producto2 solo viene en un 2x1 (y con la v10 en la base); el total ya es el del par más caro.
                    o = await prov.crear(folio=r["folio"], producto=r["producto"], producto2=r.get("producto2"), total=r["total"],
                                         intento=r["intento"], pago=r["pago"], regreso=f"{aqui}/regreso/{proveedor}", cancelar=aqui)
                except ErrorProveedor as e:
                    log.warning("%s: no contestó al abrir el cobro de %s: %s", proveedor, r["folio"], e)
                    raise NoDisponible(str(e)) from None
                except Rechazo as e:
                    await self.base.rpc("pago_descartar", p_intento=r["intento"], p_detalle=str(e))
                    # Solo vale la pena repetir si lo que chocó fue la llave o el número de factura.
                    if not vuelta and any(x in e.motivo.lower() for x in ("idempotency", "duplicate_invoice_id")):
                        continue
                    log.error("%s: rechazó abrir el cobro de %s: %s", proveedor, r["folio"], e)
                    raise NoDisponible(str(e)) from None
                if not await self.base.rpc("pago_guardar_liga", p_intento=r["intento"], p_orden=o.id, p_liga=o.liga, p_vence=o.vence.isoformat()):
                    raise NoDisponible("no se pudo guardar la liga")
                log.info("%s: cobro abierto para %s (%s)", proveedor, r["folio"], o.id)
                return o.liga
        raise NoDisponible("no se pudo abrir")

    # ---------- Revisar ----------
    async def revisar(self, orden: str, forzar: str | None = None) -> str:
        """Le pregunta al proveedor en qué va la orden y lo anota. «forzar» es para lo que su consulta no dice (disputas)."""
        pago = await self.base.rpc("pago_buscar", p_orden=orden)
        if not pago:
            return "orden_desconocida"
        if pago["proveedor"] not in self.proveedores or pago["prueba"] != self.cfg.prueba:
            return "otro_modo"
        async with self._candado(pago["pedido"]):
            return (await self._anotar(pago, Estado(forzar) if forzar else None))["resultado"]

    async def _anotar(self, pago: dict, e: Estado | None = None) -> dict:
        """Con el candado del pedido ya tomado."""
        prov = self.proveedores[pago["proveedor"]]
        e = e or await prov.consultar(pago)
        if e is None:      # el proveedor ya no la tiene: PayPal borra las que nadie aprobó
            if edad(pago["creado"]) < timedelta(hours=6):
                return {"resultado": "sin_cambio", "estado": pago["estado"]}
            e = Estado("vencido")
        if e.estado == "aprobado":
            motivo = await self._no_cobrar(pago)
            if motivo:
                log.info("paypal: no se cobra %s: %s", pago["folio"], motivo)
                e = Estado("cancelado", detalle=f"No se cobró: {motivo}")
            else:
                e = await prov.capturar(pago) or Estado("vencido")
                if e.estado == "aprobado":
                    return {"resultado": "sin_cambio", "estado": pago["estado"]}
        num = lambda x: None if x is None else str(x)  # noqa: E731
        r = await self.base.rpc("pago_aplicar", p_orden=pago["orden"], p_estado=e.estado, p_folio=e.folio, p_moneda=e.moneda, p_total=num(e.total),
                                p_pagado=num(e.pagado), p_metodo=e.metodo, p_detalle=e.detalle, p_ficha=e.ficha)
        if r.get("aviso"):
            log.warning("pago de %s: %s", r.get("folio"), r["aviso"])
        elif r["resultado"] not in ("sin_cambio", "ya_aplicado", "ignorado"):
            log.info("pago de %s: %s (%s)", r.get("folio"), r["resultado"], pago["proveedor"])
        # También si ya estaba anotado: así se termina de cerrar lo que un reinicio dejó a medias.
        if r.get("estado") == "pagado":
            await self._cerrar_las_demas(pago)
        return r

    async def _no_cobrar(self, pago: dict) -> str | None:
        """El cliente aprobó en PayPal. ¿Hay alguna razón para ya no cobrarle?"""
        # Pudo haber pagado con otra liga cuyo aviso todavía no llega: se pregunta primero.
        for otro in await self.base.pagos_de(pago["pedido"]):
            if otro["id"] != pago["id"] and otro["proveedor"] != "paypal" and otro["proveedor"] in self.proveedores \
                    and otro["prueba"] == self.cfg.prueba and otro["estado"] in ("creado", "pendiente", "fallido"):
                try:
                    await self._anotar({**otro, "folio": pago["folio"]})
                except (ErrorProveedor, Rechazo) as e:
                    # Mejor esperar al siguiente repaso que cobrar dos veces; pero no para siempre.
                    if edad(pago["creado"]) < timedelta(hours=1):
                        raise ErrorProveedor(f"no se pudo confirmar {otro['orden']}: {e}") from None
        v = await self.ver(pago["pedido"])
        if v["situacion"] not in ("por_pagar", "pendiente"):
            return f"el pedido está {v['situacion']}"
        if v["total"] != pago["monto_mxn"]:
            return "cambió el precio del pedido"
        return None

    async def _cerrar_las_demas(self, pago: dict) -> None:
        """Ya pagó: cancela sus otras ligas para que no pague dos veces."""
        try:
            for otro in await self.base.pagos_de(pago["pedido"]):
                prov = self.proveedores.get(otro["proveedor"])
                if prov and otro["id"] != pago["id"] and otro["prueba"] == self.cfg.prueba and edad(otro["creado"]) < timedelta(days=8) \
                        and otro["estado"] in ("creado", "pendiente", "fallido", "vencido"):
                    await prov.cancelar(otro["orden"], otro["intento"])
        except ErrorBase as e:
            log.info("no se pudieron cerrar las otras ligas: %s", e)

    # ---------- Cuando el cliente abre su página ----------
    async def ponerse_al_dia(self, pedido: str, *, minimo: float, via: str | None = None, espera: float = 5.0) -> None:
        """Pregunta por los cobros abiertos del pedido. Muchas visitas a la vez comparten una sola pregunta, y un
        cobro revisado hace menos de «minimo» segundos no se vuelve a preguntar. Si tarda, la página no espera más."""
        t = self._preguntando.get(pedido)
        if not t:
            t = self._preguntando[pedido] = asyncio.create_task(self._preguntar(pedido, minimo, via))
            t.add_done_callback(lambda _: self._preguntando.pop(pedido, None))
        await asyncio.wait({t}, timeout=espera)

    async def _preguntar(self, pedido: str, minimo: float, via: str | None) -> None:
        try:
            for p in await self.base.pagos_de(pedido):
                if p["prueba"] != self.cfg.prueba or edad(p["revisado"] or p["creado"]).total_seconds() < (0 if via and not p["revisado"] else minimo):
                    continue
                # Mercado Pago deja probar otra tarjeta en la misma liga: un «fallido» suyo todavía puede pagarse.
                if p["estado"] in ("creado", "pendiente") or (p["proveedor"], p["estado"]) == ("mercadopago", "fallido") or (p["proveedor"] == via and p["estado"] in ("fallido", "vencido", "revisar")):
                    try:
                        await self.revisar(p["orden"])
                    except (ErrorProveedor, Rechazo) as e:
                        log.warning("%s: no se pudo consultar %s: %s", p["proveedor"], p["orden"], e)
        except Exception as e:  # noqa: BLE001 — el aviso o el repaso lo resuelven después
            log.warning("no se pudo poner al día un pedido: %s", e)

    # ---------- Repaso ----------
    async def repasar(self) -> int:
        """Por si un aviso se perdió: pregunta por los cobros abiertos y, una vez al día, por los ya pagados."""
        n = 0
        for p in await self.base.rpc("pagos_por_revisar", p_prueba=self.cfg.prueba) or []:
            try:
                await self.revisar(p["orden"])
                n += 1
            except FALLAS as e:
                log.warning("repaso de %s: %s", p["orden"], e)
        return n

    async def vigilar(self, cada: float = 60.0) -> None:
        while True:
            await asyncio.sleep(cada)
            try:
                await self.repasar()
            except Exception as e:  # noqa: BLE001 — el repaso no debe morir nunca
                log.warning("repaso: %s", e)

    # ---------- ¿Sirven las claves? ----------
    async def probar_claves(self) -> dict[str, str]:
        """Le pregunta a cada proveedor si acepta las claves. Se guarda 5 minutos: /salud es pública."""
        hasta, dicho = self._claves
        if time.monotonic() > hasta:
            async def una(p):
                try:
                    await p.probar()
                    return "ok"
                except Rechazo as e:
                    return "rechazó las claves: revisa que sean las del modo " + ("prueba" if self.cfg.prueba else "real") if e.estado in (401, 403) else "ok"
                except ErrorProveedor:
                    return "no contesta"
            # Se aparta el turno antes de preguntar, para que varias visitas juntas no pregunten todas.
            self._claves = (time.monotonic() + 300, dicho or {n: "revisando" for n in self.proveedores})
            dicho = dict(zip(self.proveedores, await asyncio.gather(*(una(p) for p in self.proveedores.values()))))
            self._claves = (time.monotonic() + (300 if set(dicho.values()) <= {"ok"} else 30), dicho)
        return dicho
