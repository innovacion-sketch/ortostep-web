"""Servidor de pagos: la página para pagar y los avisos de Mercado Pago y PayPal."""
from __future__ import annotations

import asyncio
import json
import logging
import re
from contextlib import asynccontextmanager
from uuid import UUID

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse

from .base import Base, ErrorBase
from .cobros import FALLAS, Cobros, Freno, NoDisponible
from .config import Config, buena
from .pagina import Pagina
from .proveedores import orden_valida

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("ortostep")

MAX_AVISO = 64 * 1024


async def leer_json(request: Request) -> tuple[bytes, dict]:
    crudo = b""
    async for parte in request.stream():
        crudo += parte
        if len(crudo) > MAX_AVISO:
            raise HTTPException(413)
    try:
        d = json.loads(crudo or b"{}")
    except (ValueError, RecursionError):
        raise HTTPException(400) from None
    if not isinstance(d, dict):
        raise HTTPException(400)
    return crudo, d


def quien(request: Request) -> str:
    """La dirección del visitante. La última la pone el proxy de Easypanel; las anteriores las puede inventar cualquiera."""
    return request.headers.get("x-forwarded-for", "").split(",")[-1].strip() or (request.client.host if request.client else "")


def dic(d, clave: str) -> dict:
    v = d.get(clave) if isinstance(d, dict) else None
    return v if isinstance(v, dict) else {}


def crear_app(cfg: Config | None = None) -> FastAPI:
    cfg = cfg or Config()
    base = Base(cfg.supabase_url or "http://sin-configurar.invalid", cfg.supabase_clave if buena(cfg.supabase_clave) else "")
    cobros = Cobros(cfg, base)
    pagina = Pagina(cfg, list(cobros.proveedores))
    freno_abrir, freno_firma = Freno(20, 60), Freno(10, 60)
    img = cfg.pagina if buena(cfg.pagina) else "'none'"

    @asynccontextmanager
    async def vida(app: FastAPI):
        for f in cfg.faltan():
            log.error("falta configurar: %s", f)
        log.info("pagos en modo %s: %s", "PRUEBA" if cfg.prueba else "REAL", ", ".join(cobros.proveedores) or "ningún proveedor")
        vigia = asyncio.create_task(cobros.vigilar()) if cfg.supabase_clave and cobros.proveedores else None
        yield
        if vigia:
            vigia.cancel()
        await cobros.cerrar()
        await base.cerrar()

    app = FastAPI(title="ORTOSTEP Pagos", lifespan=vida, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.cobros = cobros

    @app.middleware("http")
    async def cabeceras(request: Request, seguir):
        r = await seguir(request)
        r.headers["X-Content-Type-Options"] = "nosniff"
        r.headers["X-Frame-Options"] = "DENY"
        r.headers["Referrer-Policy"] = "no-referrer"     # la liga del pedido no se le cuenta a nadie
        r.headers["X-Robots-Tag"] = "noindex"
        r.headers["Cache-Control"] = "no-store"
        # Sin form-action: en Chrome bloquearía el salto a Mercado Pago o PayPal después del botón.
        r.headers["Content-Security-Policy"] = (f"default-src 'none'; style-src 'unsafe-inline'; img-src {img}; "
                                                "frame-ancestors 'none'; base-uri 'none'")
        return r

    # ---------- Página ----------
    @app.get("/")
    async def raiz():
        return RedirectResponse(cfg.pagina)

    @app.get("/pagar/{pedido}", response_class=HTMLResponse)
    async def pagar(pedido: str, aviso: str = "", n: str = "", via: str = ""):
        try:
            pedido = str(UUID(pedido))
        except ValueError:      # una liga cortada al copiarla
            return HTMLResponse(pagina.no_existe(), 404)
        via = via if via in cobros.proveedores else ""
        volvio = int(n) if via and n in ("1", "2", "3", "4", "5") else 0
        try:
            v = await cobros.ver(pedido)
            # Si dejó una liga abierta, primero se pregunta si ya la pagó: el aviso pudo tardarse.
            if not volvio and v["situacion"] in ("por_pagar", "pendiente") and {"creado", "pendiente", "fallido"} & set(v["ultimos"].values()):
                await cobros.ponerse_al_dia(pedido, minimo=20)
                v = await cobros.ver(pedido)
        except ErrorBase as e:
            log.error("no se pudo leer el pedido: %s", e)
            return HTMLResponse(pagina.con_falla(pedido, via), 503)
        if v["situacion"] == "no_existe":
            return HTMLResponse(pagina.no_existe(), 404)
        return pagina.pedido(pedido, v, volvio=volvio, via=via, aviso=aviso)

    @app.post("/pagar/{pedido}/{proveedor}")
    async def abrir(request: Request, pedido: UUID, proveedor: str):
        if proveedor not in cobros.proveedores:
            raise HTTPException(404)
        aqui = f"/pagar/{pedido}"
        if not freno_abrir.pasa(quien(request)):
            return RedirectResponse(f"{aqui}?aviso=falla", 303)
        try:
            liga = await cobros.abrir(str(pedido), proveedor)
        except (NoDisponible, ErrorBase) as e:
            log.warning("no se abrió el cobro: %s", e)
            return RedirectResponse(f"{aqui}?aviso=falla", 303)
        return RedirectResponse(liga or aqui, 303)

    @app.get("/pagar/{pedido}/regreso/{proveedor}")
    async def regreso(pedido: UUID, proveedor: str, n: str = "1"):
        if proveedor not in cobros.proveedores:
            raise HTTPException(404)
        await cobros.ponerse_al_dia(str(pedido), minimo=4, via=proveedor, espera=12)
        return RedirectResponse(f"/pagar/{pedido}?n={n if n in ('2', '3', '4', '5') else '1'}&via={proveedor}", 303)

    # ---------- Avisos de los proveedores ----------
    # Se contesta 200 solo si quedó anotado; con 503 el proveedor lo vuelve a mandar.
    async def anotar(orden: str, forzar: str | None = None) -> JSONResponse:
        try:
            return JSONResponse({"resultado": await cobros.revisar(orden, forzar)})
        except FALLAS as e:
            log.warning("aviso de %s sin anotar: %s", orden, e)
            return JSONResponse({"resultado": "reintentar"}, 503)

    @app.post("/avisos/mercadopago")
    async def aviso_mercadopago(request: Request):
        prov = cobros.proveedores.get("mercadopago")
        if not prov:
            return JSONResponse({"resultado": "apagado"}, 503)
        _, d = await leer_json(request)
        data_id = request.query_params.get("data.id", "")
        if not prov.firma_valida(request.headers.get("x-signature", ""), request.headers.get("x-request-id", ""), data_id):
            log.warning("mercadopago: aviso con firma inválida (revisa MP_WEBHOOK_SECRET si se repite)")
            return JSONResponse({"resultado": "firma_invalida"}, 401)
        if d.get("type") != "order" or not orden_valida(data_id):
            return JSONResponse({"resultado": "ignorado"})
        # La firma cubre el identificador en minúsculas; las órdenes van en mayúsculas.
        return await anotar(data_id.upper())

    @app.post("/avisos/paypal")
    async def aviso_paypal(request: Request):
        prov = cobros.proveedores.get("paypal")
        if not prov:
            return JSONResponse({"resultado": "apagado"}, 503)
        crudo, d = await leer_json(request)
        tipo, recurso = str(d.get("event_type") or ""), dic(d, "resource")
        if not tipo.startswith(("CHECKOUT.ORDER.", "PAYMENT.CAPTURE.")):
            return JSONResponse({"resultado": "ignorado"})
        try:
            orden = await orden_de_paypal(tipo, recurso)
            if not orden:
                return JSONResponse({"resultado": "orden_desconocida"})
            # Cada firma se verifica llamando a PayPal: que nadie gaste ese cupo con avisos inventados.
            if not freno_firma.pasa(orden):
                return JSONResponse({"resultado": "reintentar"}, 503)
            if not await prov.firma_valida(request.headers, crudo):
                log.warning("paypal: aviso con firma inválida (revisa PAYPAL_WEBHOOK_ID si se repite)")
                return JSONResponse({"resultado": "firma_invalida"}, 401)
        except FALLAS as e:
            log.warning("paypal: aviso sin verificar: %s", e)
            return JSONResponse({"resultado": "reintentar"}, 503)
        return await anotar(orden, "contracargo" if tipo == "PAYMENT.CAPTURE.REVERSED" else None)

    async def orden_de_paypal(tipo: str, recurso: dict) -> str | None:
        """La orden del aviso, solo si es nuestra. En devoluciones a veces no viene la orden, sino nuestros identificadores."""
        orden = recurso.get("id") if tipo.startswith("CHECKOUT.ORDER.") else dic(dic(recurso, "supplementary_data"), "related_ids").get("order_id")
        intento = recurso.get("custom_id")
        try:
            intento = str(UUID(str(intento)))
        except ValueError:
            intento = None
        if not orden_valida(orden):
            orden = None
        factura = str(recurso.get("invoice_id") or "")
        factura = factura if re.fullmatch(r"OS-[A-Za-z0-9-]{4,40}", factura) else None
        if not (orden or intento or factura):
            return None
        pago = await base.rpc("pago_buscar", p_orden=orden, p_intento=intento, p_factura=factura)
        return pago and pago["orden"]

    # ---------- Salud ----------
    @app.get("/vivo")
    async def vivo():
        return PlainTextResponse("ok")

    @app.get("/salud")
    async def salud():
        try:
            await base.rpc("pago_buscar", p_orden="SALUD-SALUD")
            en_base = "ok"
        except ErrorBase as e:
            en_base = "falta ejecutar schema_v6_pagos.sql" if e.estado == 404 else "clave rechazada" if e.estado in (401, 403) else "sin conexión"
        faltan, claves = cfg.faltan(), await cobros.probar_claves()
        ok = en_base == "ok" and not faltan and set(claves.values()) <= {"ok"}
        return JSONResponse({"ok": ok, "modo": "prueba" if cfg.prueba else "real", "proveedores": claves,
                             "supabase": en_base, "faltan": faltan}, 200 if ok else 503)

    return app


app = crear_app()
