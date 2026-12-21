"""Mercado Pago (Checkout Pro, API de Orders) y PayPal (Orders v2).

Los dos se usan igual: crear() devuelve la liga donde paga el cliente y consultar() dice en qué va.
Los datos de la tarjeta nunca pasan por aquí: el cliente los escribe en la página del proveedor.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import logging
import re
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

import httpx

from .config import Config

log = logging.getLogger("ortostep")

NOMBRES = {"clasica": "Plantilla Clásica", "deportiva": "Plantilla Deportiva", "sandalia": "Sandalia", "bostoniana": "Bostoniana"}
PROMOS = {"2x1_apertura": "2x1 de apertura"}
LARGO = 127   # PayPal no acepta descripciones más largas; en Mercado Pago se usa el mismo título


def que_se_cobra(producto: str, producto2: str | None = None) -> str:
    """Lo que paga el cliente, en palabras. Con producto2 es el 2x1: dos pares por el precio del más caro."""
    uno = NOMBRES.get(producto, "Plantillas")
    if not producto2:
        return uno
    if producto2 == producto:
        return f"2 pares de {uno} (2x1)"
    return f"{PROMOS['2x1_apertura']}: {uno} + {NOMBRES.get(producto2, 'Plantillas')}"


def titulo(folio: str, producto: str, producto2: str | None = None) -> str:
    """El título del cobro, de máximo 127 caracteres. Si hiciera falta recortar, se recorta el nombre y no el folio."""
    cola = f" ORTOSTEP, pedido {folio}"
    return (que_se_cobra(producto, producto2)[:max(0, LARGO - len(cola))] + cola)[:LARGO].strip()


class ErrorProveedor(Exception):
    """Falla pasajera (red, saturación, 5xx): se puede repetir igual."""


class Rechazo(Exception):
    """El proveedor contestó que no (datos o claves). Repetir lo mismo no sirve."""

    def __init__(self, estado: int, motivo: str):
        super().__init__(f"{estado} {motivo}")
        self.estado, self.motivo = estado, motivo


@dataclass(frozen=True)
class Orden:
    id: str
    liga: str
    vence: datetime


@dataclass(frozen=True)
class Estado:
    estado: str                     # los de la tabla pagos
    folio: str | None = None
    moneda: str | None = None
    total: Decimal | None = None
    pagado: Decimal | None = None
    metodo: str | None = None
    detalle: str | None = None
    ficha: str | None = None        # dónde ver la ficha de OXXO u otro pago en efectivo


def _dinero(v) -> Decimal | None:
    try:
        return None if v in (None, "") else Decimal(str(v))
    except InvalidOperation:
        return None


def _en(horas: float) -> datetime:
    return datetime.now(timezone.utc) + timedelta(hours=horas)


def liga_valida(liga: str, dominios: tuple[str, ...]) -> bool:
    """Solo mandamos al cliente a la página del proveedor, nunca a otra."""
    try:
        u = urlsplit(liga)
    except ValueError:
        return False
    sitio = (u.hostname or "").lower()
    return u.scheme == "https" and any(sitio == d or sitio.endswith("." + d) for d in dominios)


async def _pedir(c: httpx.AsyncClient, metodo: str, ruta: str, **kw) -> dict | None:
    """None si no existe (404). Lanza ErrorProveedor o Rechazo."""
    try:
        r = await c.request(metodo, ruta, **kw)
    except httpx.HTTPError as e:
        raise ErrorProveedor(type(e).__name__) from None
    if r.status_code == 404:
        return None
    if r.status_code >= 500 or r.status_code in (408, 423, 429):
        raise ErrorProveedor(f"HTTP {r.status_code}")
    try:
        d = r.json() if r.content else {}
    except ValueError:
        raise ErrorProveedor(f"HTTP {r.status_code} sin JSON") from None
    if r.status_code >= 400:
        raise Rechazo(r.status_code, _motivo(d))
    return d if isinstance(d, dict) else {}


def _motivo(d) -> str:
    """Los códigos del error, sin copiar datos del cliente."""
    if not isinstance(d, dict):
        return "sin detalle"
    partes = [d.get("errorKey"), d.get("name"), d.get("error")]
    for clave in ("errors", "details"):
        for x in d.get(clave) or []:
            if isinstance(x, dict):
                partes += [x.get("code"), x.get("issue"), x.get("message") if clave == "errors" else None]
    return " ".join(dict.fromkeys(str(p) for p in partes if p))[:300] or "sin detalle"


# ============================================================
class MercadoPago:
    nombre = "mercadopago"
    SITIOS = ("mercadopago.com", "mercadopago.com.mx")
    DIAS = 3   # cuánto tiempo se reutiliza una liga
    # Mercado Pago cuenta el plazo de la ficha de OXXO desde que se creó la orden, no desde que se generó la ficha.
    # Con el doble, quien abre su liga al tercer día todavía tiene tres días para ir a la tienda.
    PLAZO = f"P{2 * DIAS}D"

    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.c = httpx.AsyncClient(base_url=cfg.mp_api, timeout=9.0, headers={"Authorization": f"Bearer {cfg.mp_token}"})

    async def cerrar(self) -> None:
        await self.c.aclose()

    async def crear(self, *, folio: str, producto: str, total: int, intento: str, pago: int, regreso: str, cancelar: str,
                    producto2: str | None = None) -> Orden:
        """«total» es el que dio la base (en un 2x1, el del par más caro): aquí no se calcula nada."""
        monto = f"{total}.00"
        config: dict = {
            "statement_descriptor": "ORTOSTEP",
            "default_payment_due_date": self.PLAZO,
            "online": {"success_url": regreso, "pending_url": regreso, "failure_url": regreso, "auto_return": "approved"},
        }
        if self.cfg.mp_msi > 1:
            config["payment_method"] = {"installments": {"interest_free": {"type": "range", "values": [1, self.cfg.mp_msi]}}}
        d = await _pedir(self.c, "POST", "/v1/orders", headers={"X-Idempotency-Key": intento}, json={
            "type": "online", "processing_mode": "manual", "total_amount": monto, "external_reference": folio,
            "description": f"Pedido {folio}" + (f", {PROMOS['2x1_apertura']} (2 pares)" if producto2 else ""), "expiration_time": self.PLAZO,
            "items": [{"title": titulo(folio, producto, producto2), "external_code": (producto + (f"+{producto2}" if producto2 else ""))[:30],
                       "unit_price": monto, "quantity": 1}],
            "config": config})
        orden, liga = str((d or {}).get("id") or ""), str((d or {}).get("checkout_url") or "")
        if not orden or not liga_valida(liga, self.SITIOS):
            raise Rechazo(200, "respuesta sin liga de pago válida")
        # Las órdenes de prueba empiezan con ORDTST. Si no cuadra con PAGOS_MODO, no se le da la liga a nadie:
        # con claves reales en modo de prueba se cobraría de verdad, y al revés se regalaría el pedido.
        if orden.startswith("ORDTST") != self.cfg.prueba:
            await self.cancelar(orden, intento)
            raise Rechazo(200, "las claves de Mercado Pago son de " + ("producción" if self.cfg.prueba else "prueba")
                          + " y PAGOS_MODO dice " + ("prueba" if self.cfg.prueba else "real"))
        return Orden(orden, liga, _en(self.DIAS * 24 - 1))

    async def consultar(self, pago: dict) -> Estado | None:
        d = await _pedir(self.c, "GET", f"/v1/orders/{pago['orden']}")
        return d and self.leer(d)

    async def cancelar(self, orden: str, intento: str) -> None:
        """Cierra una liga que ya no hace falta. Si no se puede, no pasa nada: un pago doble se detecta y se avisa."""
        try:
            await _pedir(self.c, "POST", f"/v1/orders/{orden}/cancel", headers={"X-Idempotency-Key": f"{intento}-x"})
        except (ErrorProveedor, Rechazo) as e:
            log.info("mercadopago: no se pudo cancelar %s: %s", orden, e)

    async def probar(self) -> None:
        """Lanza Rechazo si la clave no sirve. Pregunta por una orden que no existe."""
        await _pedir(self.c, "GET", "/v1/orders/ORD00000000000000000000000000")

    @classmethod
    def leer(cls, d: dict) -> Estado:
        estado, detalle = str(d.get("status") or ""), str(d.get("status_detail") or "")
        pagos = [p for p in (d.get("transactions") or {}).get("payments") or [] if isinstance(p, dict)]
        ultimo = pagos[-1] if pagos else {}
        metodo = ultimo.get("payment_method") if isinstance(ultimo.get("payment_method"), dict) else {}
        nuevo = {
            "created": "creado", "processing": "pendiente", "action_required": "pendiente", "failed": "fallido",
            "canceled": "cancelado", "cancelled": "cancelado", "expired": "vencido", "charged_back": "contracargo",
            "refunded": "devuelto_parcial" if detalle == "partially_refunded" else "devuelto",
            "processed": {"accredited": "pagado", "partially_refunded": "devuelto_parcial", "refunded": "devuelto"}.get(detalle, "pendiente"),
        }.get(estado)
        if nuevo is None:
            raise ErrorProveedor(f"estado desconocido: {estado[:40]}/{detalle[:40]}")
        # «amount» es lo que se cobró por el pedido; «paid_amount» baja si el cliente usó un cupón de Mercado Pago.
        sumas = [_dinero(p.get("amount")) or _dinero(p.get("paid_amount")) for p in pagos if p.get("status") == "processed"]
        pagado = sum((s for s in sumas if s), Decimal(0)) if sumas else _dinero(d.get("total_paid_amount"))
        moneda = d.get("currency") or d.get("currency_id") or ("MXN" if d.get("country_code") in ("MEX", "MX") else None)
        nombre = str(metodo.get("id") or "")
        if int(metodo.get("installments") or 1) > 1:
            nombre += f" a {metodo['installments']} meses"
        ficha = re.sub(r"^http://", "https://", html.unescape(str(metodo.get("ticket_url") or "")))
        if nuevo == "pendiente" and not liga_valida(ficha, cls.SITIOS):
            # Solo nombres de campos y el sitio: sirve para saber por qué el cliente no puede volver a ver su ficha.
            log.info("mercadopago: %s en espera sin liga de ficha (campos: %s; sitio: %s)", str(d.get("id"))[:40],
                     ", ".join(sorted(str(k) for k, x in metodo.items() if x))[:200] or "ninguno", "/".join(ficha.split("/")[:3])[:80] or "ninguno")
        return Estado(nuevo, folio=d.get("external_reference"), moneda=moneda, total=_dinero(d.get("total_amount")),
                      pagado=pagado, metodo=nombre or None, detalle=detalle or None, ficha=ficha if liga_valida(ficha, cls.SITIOS) else None)

    def firma_valida(self, firma: str, request_id: str, data_id: str) -> bool:
        """x-signature: ts=…,v1=…  El manifiesto omite las partes que no llegaron."""
        partes = dict(p.strip().split("=", 1) for p in (firma or "").split(",") if "=" in p)
        ts, v1 = partes.get("ts", ""), partes.get("v1", "")
        if not ts or not v1:
            return False
        texto = (f"id:{data_id.lower()};" if data_id else "") + (f"request-id:{request_id};" if request_id else "") + f"ts:{ts};"
        bueno = hmac.new(self.cfg.mp_firma.encode(), texto.encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(bueno.encode(), v1.encode())


# ============================================================
class PayPal:
    nombre = "paypal"
    HORAS = 5   # PayPal da 6 horas para mandar al cliente a pagar

    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.c = httpx.AsyncClient(base_url=cfg.paypal_api, timeout=9.0)
        self._token, self._hasta = "", 0.0

    async def cerrar(self) -> None:
        await self.c.aclose()

    async def _cabeceras(self, **mas) -> dict:
        if not self._token or time.monotonic() > self._hasta:
            basico = base64.b64encode(f"{self.cfg.pp_cliente}:{self.cfg.pp_secreto}".encode()).decode()
            d = await _pedir(self.c, "POST", "/v1/oauth2/token", data={"grant_type": "client_credentials"},
                             headers={"Authorization": f"Basic {basico}"})
            if not (d or {}).get("access_token"):
                raise ErrorProveedor("sin token")
            self._token, self._hasta = d["access_token"], time.monotonic() + max(60, int(d.get("expires_in") or 0) - 300)
        return {"Authorization": f"Bearer {self._token}", **mas}

    async def _api(self, metodo: str, ruta: str, cabeceras: dict | None = None, **kw) -> dict | None:
        for vuelta in range(2):
            try:
                return await _pedir(self.c, metodo, ruta, headers=await self._cabeceras(**(cabeceras or {})), **kw)
            except Rechazo as e:
                if e.estado != 401 or vuelta or not self._token:
                    raise
                self._token = ""   # el token se venció antes de tiempo: pide otro una sola vez
        return None

    async def crear(self, *, folio: str, producto: str, total: int, intento: str, pago: int, regreso: str, cancelar: str,
                    producto2: str | None = None) -> Orden:
        d = await self._api("POST", "/v2/checkout/orders", {"PayPal-Request-Id": intento, "Prefer": "return=representation"}, json={
            "intent": "CAPTURE",
            "purchase_units": [{
                "custom_id": intento, "invoice_id": f"{folio}-{pago}",
                "description": titulo(folio, producto, producto2),
                "amount": {"currency_code": "MXN", "value": f"{total}.00"}}],
            "payment_source": {"paypal": {"experience_context": {
                "brand_name": "ORTOSTEP", "locale": "es-MX", "user_action": "PAY_NOW", "shipping_preference": "NO_SHIPPING",
                "payment_method_preference": "IMMEDIATE_PAYMENT_REQUIRED", "return_url": regreso, "cancel_url": cancelar}}}})
        ligas = {x.get("rel"): x.get("href") for x in (d or {}).get("links") or [] if isinstance(x, dict)}
        orden, liga = str((d or {}).get("id") or ""), str(ligas.get("payer-action") or ligas.get("approve") or "")
        if not orden or not liga_valida(liga, ("sandbox.paypal.com",) if self.cfg.prueba else ("paypal.com",)):
            raise Rechazo(200, "respuesta sin liga de pago válida")
        return Orden(orden, liga, _en(self.HORAS))

    async def consultar(self, pago: dict) -> Estado | None:
        d = await self._api("GET", f"/v2/checkout/orders/{pago['orden']}")
        return d and self.leer(d, pago)

    async def capturar(self, pago: dict) -> Estado | None:
        """El cliente ya aprobó en PayPal; aquí se hace el cobro. Se puede repetir: PayPal cobra una sola vez por orden."""
        try:
            d = await self._api("POST", f"/v2/checkout/orders/{pago['orden']}/capture",
                                {"PayPal-Request-Id": f"{pago['intento']}-c", "Prefer": "return=representation"}, json={})
        except Rechazo as e:
            if "ORDER_ALREADY_CAPTURED" in e.motivo:
                return await self.consultar(pago)
            if "ORDER_NOT_APPROVED" in e.motivo:
                return Estado("creado")
            if e.estado == 422:   # tarjeta rechazada, cuenta restringida…
                return Estado("fallido", detalle=e.motivo)
            raise
        return d and self.leer(d, pago)

    async def probar(self) -> None:
        """Lanza Rechazo si las claves no sirven."""
        self._token = ""
        await self._cabeceras()

    async def cancelar(self, orden: str, intento: str) -> None:
        """No hace falta: sin nuestra captura, PayPal no cobra."""

    @staticmethod
    def leer(d: dict, pago: dict) -> Estado:
        estado = str(d.get("status") or "")
        unidad = next((u for u in d.get("purchase_units") or [] if isinstance(u, dict)), {})
        if estado in ("CREATED", "SAVED", "PAYER_ACTION_REQUIRED"):
            return Estado("creado")
        if estado == "APPROVED":
            return Estado("aprobado")     # falta capturar
        if estado == "VOIDED":
            return Estado("cancelado")
        if estado != "COMPLETED":
            raise ErrorProveedor(f"estado desconocido: {estado[:40]}")
        capturas = [c for c in (unidad.get("payments") or {}).get("captures") or [] if isinstance(c, dict)]
        if not capturas:
            raise ErrorProveedor("orden completa sin captura")
        c = capturas[-1]
        nuevo = {"COMPLETED": "pagado", "PENDING": "pendiente", "DECLINED": "fallido", "FAILED": "fallido",
                 "REFUNDED": "devuelto", "PARTIALLY_REFUNDED": "devuelto_parcial"}.get(str(c.get("status") or ""))
        if nuevo is None:
            raise ErrorProveedor(f"captura en estado desconocido: {str(c.get('status'))[:40]}")
        monto = c.get("amount") or {}
        propio = str(c.get("custom_id") or unidad.get("custom_id") or "") == str(pago["intento"])
        return Estado(nuevo, folio=pago.get("folio") if propio else None, moneda=monto.get("currency_code"),
                      total=_dinero((unidad.get("amount") or monto).get("value")), pagado=_dinero(monto.get("value")),
                      metodo=next(iter(d.get("payment_source") or {}), "paypal"),
                      detalle=(c.get("status_details") or {}).get("reason"))

    async def firma_valida(self, cabeceras, crudo: bytes) -> bool:
        """PayPal pide que el evento se le regrese exactamente como llegó, así que se pega sin volver a escribirlo."""
        datos = {campo: cabeceras.get(c, "") for campo, c in (
            ("auth_algo", "paypal-auth-algo"), ("cert_url", "paypal-cert-url"), ("transmission_id", "paypal-transmission-id"),
            ("transmission_sig", "paypal-transmission-sig"), ("transmission_time", "paypal-transmission-time"))}
        if not all(datos.values()) or not liga_valida(datos["cert_url"], ("paypal.com",)):
            return False
        datos["webhook_id"] = self.cfg.pp_webhook
        cuerpo = json.dumps(datos).encode()[:-1] + b', "webhook_event": ' + crudo + b"}"
        try:
            d = await self._api("POST", "/v1/notifications/verify-webhook-signature", {"Content-Type": "application/json"}, content=cuerpo)
        except Rechazo as e:
            log.warning("paypal: no aceptó verificar la firma: %s", e)
            return False
        return (d or {}).get("verification_status") == "SUCCESS"


_ORDEN = re.compile(r"^[A-Za-z0-9-]{8,64}$")


def orden_valida(texto) -> bool:
    return bool(_ORDEN.match(str(texto or "")))
