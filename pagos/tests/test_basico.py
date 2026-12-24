"""Pruebas sin internet ni base de datos. Corren también al construir el contenedor.

Uso (en la carpeta pagos):  python tests/test_basico.py
"""
import asyncio
import hashlib
import hmac
import json
import os
import sys
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
for v in [k for k in os.environ if k.startswith(("MP_", "PAYPAL_", "SUPABASE_", "PAGOS_", "PUBLIC_"))]:
    del os.environ[v]

import httpx  # noqa: E402

from ortostep_pagos.app import crear_app  # noqa: E402
from ortostep_pagos.cobros import Cobros, Freno  # noqa: E402
from ortostep_pagos.config import Config  # noqa: E402
from ortostep_pagos.pagina import Pagina  # noqa: E402
from ortostep_pagos.proveedores import NOMBRES, MercadoPago, Orden, PayPal, Rechazo, liga_valida, titulo  # noqa: E402

UUID = "7c9e6679-7425-40de-944b-e07fc1f90ae7"


def cfg(**k) -> Config:
    b = dict(supabase_url="https://x.supabase.co", supabase_clave="sb_secret_x", url_publica="https://pagos.ejemplo.mx", modo="prueba",
             mp_token="APP_USR-x", mp_firma="secreta", pp_cliente="id", pp_secreto="sec", pp_webhook="WH-1")
    return Config(**{**b, **k})


def simulado(prov, responder):
    prov.c = httpx.AsyncClient(base_url="https://simulado.invalid", transport=httpx.MockTransport(responder))
    return prov


def test_config():
    assert cfg().faltan() == [] and cfg().prueba and not cfg(modo="real").prueba
    assert cfg(modo="producción").prueba and any("PAGOS_MODO" in x for x in cfg(modo="producción").faltan())
    assert cfg(pp_cliente="", pp_secreto="", pp_webhook="").faltan() == []           # solo Mercado Pago: está bien
    assert cfg(pp_secreto="").faltan() == ["PAYPAL_CLIENT_SECRET"]
    assert not cfg(pp_secreto="").con_paypal and not cfg(mp_firma="").con_mercadopago  # a medias, apagado
    vacia = Config()
    assert vacia.prueba and len(vacia.faltan()) == 4
    assert "pública" in cfg(supabase_clave="sb_publishable_x").faltan()[0]
    tapada = cfg(mp_token="APP_USR-••••", supabase_clave="sb_secret_Ab••••")      # copiada como la enseña el panel
    assert not tapada.con_mercadopago and tapada.con_paypal and [f.split()[0] for f in tapada.faltan()] == ["SUPABASE_SECRET_KEY", "MP_ACCESS_TOKEN"]
    crear_app(tapada)                                                              # antes tumbaba todo el servicio
    assert "secreta" not in repr(cfg()) and "APP_USR" not in repr(cfg()) and "sb_secret" not in repr(cfg())
    assert "sandbox" in cfg().paypal_api and "sandbox" not in cfg(modo="real").paypal_api


def test_ligas():
    mp, pp = ("mercadopago.com", "mercadopago.com.mx"), ("paypal.com",)
    assert liga_valida("https://www.mercadopago.com.mx/checkout/v1/redirect?order_id=1", mp)
    assert liga_valida("https://www.sandbox.paypal.com/checkoutnow?token=1", pp)
    for mala in ("http://www.paypal.com/x", "https://paypal.com.malo.mx/x", "https://malopaypal.com/x", "javascript:alert(1)", "", "https://[malo"):
        assert not liga_valida(mala, pp), mala


def test_firma_mercadopago():
    p = MercadoPago(cfg())
    bien = hmac.new(b"secreta", b"id:ord01abc;request-id:r-1;ts:1742505638683;", hashlib.sha256).hexdigest()
    assert p.firma_valida(f"ts=1742505638683,v1={bien}", "r-1", "ORD01ABC")
    assert p.firma_valida(f" ts=1742505638683 , v1={bien}", "r-1", "ORD01ABC")
    for f, r, i in ((f"ts=1,v1={bien}", "r-1", "ORD01ABC"), (f"ts=1742505638683,v1={bien}", "r-2", "ORD01ABC"),
                    (f"ts=1742505638683,v1={bien}", "r-1", "ORD01ABD"), ("", "r-1", "ORD01ABC"), ("ts=1", "", ""), ("v1=ñ,ts=1", "", "")):
        assert not p.firma_valida(f, r, i), (f, r, i)
    sin = hmac.new(b"secreta", b"id:1;ts:2;", hashlib.sha256).hexdigest()
    assert p.firma_valida(f"ts=2,v1={sin}", "", "1")


def orden_mp(estado, detalle, **k):
    return {"id": "ORDTST1", "status": estado, "status_detail": detalle, "external_reference": "OS-1", "total_amount": "1798.00",
            "total_paid_amount": "1798.00", "currency": "MXN",
            "transactions": {"payments": [{"status": estado, "amount": "1798.00", "paid_amount": "1798.00", "payment_method": {"id": "visa", "installments": 3}}]}, **k}


def test_estados_mercadopago():
    for e, d, r in (("processed", "accredited", "pagado"), ("processed", "partially_refunded", "devuelto_parcial"), ("refunded", "refunded", "devuelto"),
                    ("refunded", "partially_refunded", "devuelto_parcial"), ("charged_back", "in_process", "contracargo"),
                    ("action_required", "waiting_payment", "pendiente"), ("processing", "in_process", "pendiente"), ("created", "created", "creado"),
                    ("failed", "high_risk", "fallido"), ("canceled", "canceled", "cancelado"), ("expired", "expired", "vencido"),
                    ("processed", "algo_nuevo", "pendiente")):     # lo que no se conoce nunca cuenta como pagado
        assert MercadoPago.leer(orden_mp(e, d)).estado == r, (e, d)
    x = MercadoPago.leer(orden_mp("processed", "accredited"))
    assert (x.folio, x.moneda, x.total, x.pagado, x.metodo) == ("OS-1", "MXN", Decimal("1798.00"), Decimal("1798.00"), "visa a 3 meses")
    y = orden_mp("processed", "accredited", currency=None, country_code="MEX", total_paid_amount="1698.00")   # usó un cupón de $100
    y["transactions"]["payments"][0]["paid_amount"] = "1698.00"
    assert MercadoPago.leer(y).pagado == Decimal("1798.00") and MercadoPago.leer(y).moneda == "MXN"
    del y["transactions"]["payments"][0]["amount"]
    assert MercadoPago.leer(y).pagado == Decimal("1698.00")
    z = orden_mp("action_required", "waiting_payment")
    z["transactions"]["payments"][0]["payment_method"] = {"id": "oxxo", "ticket_url": "https://www.mercadopago.com.mx/payments/1/ticket?caller_id&#61;01&amp;hash&#61;f0"}
    assert MercadoPago.leer(z).ficha == "https://www.mercadopago.com.mx/payments/1/ticket?caller_id=01&hash=f0"
    z["transactions"]["payments"][0]["payment_method"]["ticket_url"] = "https://malo.mx/x"
    assert MercadoPago.leer(z).ficha is None
    z["transactions"]["payments"][0]["payment_method"]["ticket_url"] = "http://www.mercadopago.com.mx/payments/1/ticket"
    assert MercadoPago.leer(z).ficha == "https://www.mercadopago.com.mx/payments/1/ticket"
    z["transactions"]["payments"][0]["payment_method"] = {"id": "oxxo"}        # en la prueba del 17-dic-2026 no llegó la liga
    x = MercadoPago.leer(z)
    assert (x.estado, x.metodo, x.ficha) == ("pendiente", "oxxo", None)
    assert MercadoPago.leer(orden_mp("processed", "accredited", currency=None)).moneda is None
    try:
        MercadoPago.leer({"status": "marciano"})
        raise AssertionError("aceptó un estado desconocido")
    except Exception as e:  # noqa: BLE001
        assert "desconocido" in str(e)


ARGS = dict(folio="OS-261216-7B783", producto="clasica", total=1798, intento=UUID, pago=7,
            regreso="https://pagos.ejemplo.mx/pagar/x/regreso/p", cancelar="https://pagos.ejemplo.mx/pagar/x")
MEZCLA = "2x1 de apertura: Plantilla Clásica + Plantilla Deportiva ORTOSTEP, pedido OS-261216-7B783"


def test_titulos():
    assert titulo("OS-1", "clasica") == "Plantilla Clásica ORTOSTEP, pedido OS-1"                    # 1 par: igual que siempre
    assert titulo("OS-1", "bostoniana", None) == "Bostoniana ORTOSTEP, pedido OS-1" and titulo("OS-1", "otro") == "Plantillas ORTOSTEP, pedido OS-1"
    assert titulo("OS-261216-7B783", "clasica", "deportiva") == MEZCLA
    assert titulo("OS-1", "deportiva", "clasica") == "2x1 de apertura: Plantilla Deportiva + Plantilla Clásica ORTOSTEP, pedido OS-1"   # en el orden que eligió
    assert titulo("OS-1", "clasica", "clasica") == "2 pares de Plantilla Clásica (2x1) ORTOSTEP, pedido OS-1"
    assert titulo("OS-1", "deportiva", "deportiva") == "2 pares de Plantilla Deportiva (2x1) ORTOSTEP, pedido OS-1"
    # El folio más largo que puede dar la base (OS-AAMMDD- y hasta 32 caracteres): cabe completo con cualquier combinación.
    largo = "OS-261220-" + "ABCDEF0123456789" * 2
    for p in NOMBRES:
        for p2 in (None, "", *NOMBRES):
            t = titulo(largo, p, p2)
            assert len(t) <= 127 and t.endswith(f"ORTOSTEP, pedido {largo}"), (p, p2, t)
    loco = titulo("OS-" + "9" * 300, "clasica", "deportiva")                         # nunca pasa de 127
    assert len(loco) <= 127 and loco.startswith("ORTOSTEP, pedido OS-999")


async def probar_crear_mercadopago():
    vistos = []

    def responder(r: httpx.Request):
        vistos.append(r)
        if r.url.path.endswith("/cancel"):
            return httpx.Response(200, json={})
        return httpx.Response(201, json={"id": orden, "checkout_url": f"https://www.mercadopago.com.mx/checkout/v1/redirect?order_id={orden}"})
    orden = "ORDTST01"
    o = await simulado(MercadoPago(cfg(mp_msi=6)), responder).crear(**ARGS)
    d = json.loads(vistos[0].content)
    assert o.id == orden and vistos[0].headers["x-idempotency-key"] == UUID
    assert d["total_amount"] == "1798.00" == d["items"][0]["unit_price"] and d["external_reference"] == "OS-261216-7B783"
    assert d["expiration_time"] == d["config"]["default_payment_due_date"] == "P6D" and 70 < (o.vence - datetime.now(timezone.utc)).total_seconds() / 3600 < 72
    assert d["type"] == "online" and d["processing_mode"] == "manual" and "payer" not in d
    assert d["config"]["payment_method"]["installments"]["interest_free"] == {"type": "range", "values": [1, 6]}
    assert d["description"] == "Pedido OS-261216-7B783" and d["items"][0]["quantity"] == 1                  # 1 par: igual que siempre
    assert d["items"][0]["title"] == "Plantilla Clásica ORTOSTEP, pedido OS-261216-7B783" and d["items"][0]["external_code"] == "clasica"
    await simulado(MercadoPago(cfg()), responder).crear(**ARGS)
    assert "payment_method" not in json.loads(vistos[1].content)["config"]
    # 2x1: el título lo dice; el monto es el que dio la base, sin tocarlo, en una sola línea.
    await simulado(MercadoPago(cfg()), responder).crear(**{**ARGS, "total": 1998}, producto2="deportiva")
    d = json.loads(vistos[-1].content)
    assert d["items"][0]["title"] == MEZCLA and len(d["items"][0]["title"]) <= 127 and d["items"][0]["quantity"] == 1
    assert d["total_amount"] == "1998.00" == d["items"][0]["unit_price"] and d["items"][0]["external_code"] == "clasica+deportiva"
    assert d["description"] == "Pedido OS-261216-7B783, 2x1 de apertura (2 pares)" and d["external_reference"] == "OS-261216-7B783"
    await simulado(MercadoPago(cfg()), responder).crear(**ARGS, producto2="clasica")
    d = json.loads(vistos[-1].content)
    assert d["items"][0]["title"] == "2 pares de Plantilla Clásica (2x1) ORTOSTEP, pedido OS-261216-7B783" and d["total_amount"] == "1798.00"
    # Claves que no cuadran con el modo: nunca se entrega la liga, y la orden se cancela.
    for orden, modo in (("ORD01REAL", "prueba"), ("ORDTST01", "real")):
        vistos.clear()
        try:
            await simulado(MercadoPago(cfg(modo=modo)), responder).crear(**ARGS)
            raise AssertionError("entregó una liga del modo equivocado")
        except Rechazo as e:
            assert "PAGOS_MODO" in e.motivo and vistos[-1].url.path == f"/v1/orders/{orden}/cancel"


def orden_pp(estado, captura=None, **k):
    u = {"custom_id": UUID, "amount": {"currency_code": "MXN", "value": "1798.00"}}
    if captura:
        u["payments"] = {"captures": [{"id": "C1", "status": captura, "custom_id": UUID, "amount": {"currency_code": "MXN", "value": "1798.00"}, **k}]}
    return {"id": "5O190127TN364715T", "status": estado, "purchase_units": [u], "payment_source": {"paypal": {}}}


def test_estados_paypal():
    pago = {"intento": UUID, "folio": "OS-1"}
    for e, c, r in (("CREATED", None, "creado"), ("PAYER_ACTION_REQUIRED", None, "creado"), ("APPROVED", None, "aprobado"), ("VOIDED", None, "cancelado"),
                    ("COMPLETED", "COMPLETED", "pagado"), ("COMPLETED", "PENDING", "pendiente"), ("COMPLETED", "DECLINED", "fallido"),
                    ("COMPLETED", "FAILED", "fallido"), ("COMPLETED", "REFUNDED", "devuelto"), ("COMPLETED", "PARTIALLY_REFUNDED", "devuelto_parcial")):
        assert PayPal.leer(orden_pp(e, c), pago).estado == r, (e, c)
    x = PayPal.leer(orden_pp("COMPLETED", "COMPLETED"), pago)
    assert (x.folio, x.moneda, x.total, x.pagado, x.metodo) == ("OS-1", "MXN", Decimal("1798.00"), Decimal("1798.00"), "paypal")
    assert PayPal.leer(orden_pp("COMPLETED", "COMPLETED", custom_id="otro"), pago).folio is None     # no es nuestro cobro: irá a revisión


async def probar_paypal():
    vistos, tokens = [], []

    def responder(r: httpx.Request):
        if r.url.path == "/v1/oauth2/token":
            tokens.append(r)
            return httpx.Response(200, json={"access_token": f"t{len(tokens)}", "expires_in": 32000})
        vistos.append(r)
        if r.headers["authorization"] == "Bearer t1" and len(vistos) == 3:
            return httpx.Response(401, json={"error": "invalid_token"})
        if r.url.path.endswith("/capture"):
            return httpx.Response(422, json={"name": "UNPROCESSABLE_ENTITY", "details": [{"issue": falla}]})
        if r.url.path.endswith("verify-webhook-signature"):
            return httpx.Response(200, json={"verification_status": "SUCCESS"})
        if r.method == "GET":
            return httpx.Response(200, json=orden_pp("COMPLETED", "COMPLETED"))
        return httpx.Response(200, json={"id": "5O190127TN364715T", "status": "PAYER_ACTION_REQUIRED", "links": [
            {"rel": "self", "href": "https://api"}, {"rel": "payer-action", "href": "https://www.sandbox.paypal.com/checkoutnow?token=5O190127TN364715T"}]})
    p, falla = simulado(PayPal(cfg()), responder), ""
    o = await p.crear(**ARGS)
    u = json.loads(vistos[0].content)["purchase_units"][0]
    assert o.liga.startswith("https://www.sandbox.paypal.com/") and vistos[0].headers["paypal-request-id"] == UUID
    assert u["amount"] == {"currency_code": "MXN", "value": "1798.00"} and u["custom_id"] == UUID and u["invoice_id"] == "OS-261216-7B783-7"
    assert u["description"] == "Plantilla Clásica ORTOSTEP, pedido OS-261216-7B783"
    pago = {"orden": o.id, "intento": UUID, "folio": "OS-1"}
    await p.consultar(pago)
    assert len(tokens) == 1
    await p.consultar(pago)                       # 401: renueva el token y repite una vez
    assert len(tokens) == 2
    for falla, r in (("INSTRUMENT_DECLINED", "fallido"), ("ORDER_NOT_APPROVED", "creado"), ("ORDER_ALREADY_CAPTURED", "pagado")):
        assert (await p.capturar(pago)).estado == r, falla
    # El evento viaja byte por byte como llegó (espacios y acentos incluidos).
    crudo = '{ "id":"WH-9",  "resource": {"nota":"ñ \\u00e1"} }'.encode()
    h = {"paypal-auth-algo": "SHA256withRSA", "paypal-cert-url": "https://api.sandbox.paypal.com/v1/cert", "paypal-transmission-id": "a",
         "paypal-transmission-sig": "b", "paypal-transmission-time": "c"}
    assert await p.firma_valida(h, crudo)
    assert crudo in vistos[-1].content and json.loads(vistos[-1].content)["webhook_id"] == "WH-1" and json.loads(vistos[-1].content)["webhook_event"]["id"] == "WH-9"
    n = len(vistos)
    assert not await p.firma_valida({**h, "paypal-cert-url": "https://malo.mx/cert"}, crudo) and not await p.firma_valida({}, crudo) and len(vistos) == n
    # 2x1: la descripción lo dice (PayPal acepta hasta 127 caracteres) y el monto es el que dio la base.
    nuevo, largo = simulado(PayPal(cfg()), responder), "OS-261220-" + "ABCDEF0123456789" * 2
    for folio, uno, dos, total, texto in (
            (ARGS["folio"], "clasica", "deportiva", 1998, MEZCLA),
            (largo, "deportiva", "clasica", 1998, f"2x1 de apertura: Plantilla Deportiva + Plantilla Clásica ORTOSTEP, pedido {largo}"),
            (largo, "deportiva", "deportiva", 1998, f"2 pares de Plantilla Deportiva (2x1) ORTOSTEP, pedido {largo}")):
        await nuevo.crear(**{**ARGS, "folio": folio, "producto": uno, "total": total}, producto2=dos)
        u = json.loads(vistos[-1].content)["purchase_units"][0]
        assert u["description"] == texto and len(u["description"]) <= 127, u["description"]
        assert u["amount"] == {"currency_code": "MXN", "value": f"{total}.00"} and u["invoice_id"] == f"{folio}-7"


def test_pagina():
    g = Pagina(cfg(), ["mercadopago", "paypal"])
    v = {"situacion": "por_pagar", "folio": "OS-1<b>", "producto": "clasica", "total": 1798, "ultimos": {}, "pendiente": None}
    h = g.pedido(UUID, v)
    assert "OS-1&lt;b&gt;" in h and "<b>" not in h and "$1,798 MXN" in h and "Modo de prueba" in h
    assert h.count("<form") == 2 and f'action="/pagar/{UUID}/mercadopago"' in h and "http-equiv" not in h
    assert "Modo de prueba" not in Pagina(cfg(modo="real"), ["paypal"]).pedido(UUID, v)
    assert Pagina(cfg(), ["paypal"]).pedido(UUID, v).count("<form") == 1
    assert "<form" not in Pagina(cfg(), []).pedido(UUID, v) and "no está disponible" in Pagina(cfg(), []).pedido(UUID, v)
    for s in ("pagado", "gratis", "cancelado", "solo_pruebas", "en_revision"):
        assert "<form" not in g.pedido(UUID, {**v, "situacion": s}), s
    assert "No pagues otra vez" in g.pedido(UUID, {**v, "situacion": "en_revision"})
    mezcla = {**v, "ultimos": {"mercadopago": "creado", "paypal": "fallido"}}
    de_mp, de_pp, abierta = g.pedido(UUID, mezcla, 1, "mercadopago"), g.pedido(UUID, mezcla, 1, "paypal"), g.pedido(UUID, mezcla)
    assert "Estamos confirmando" in de_mp and 'http-equiv="refresh"' in de_mp and "no pasó" not in de_mp      # el rechazo era de PayPal
    assert "Ese pago no pasó" in de_pp and "http-equiv" not in de_pp and "Si ya pagaste, no pagues otra vez" in abierta
    assert "Todavía no vemos tu pago" in g.pedido(UUID, mezcla, 5, "mercadopago")
    pend = {**v, "situacion": "pendiente", "ultimos": {"mercadopago": "pendiente", "paypal": "fallido"},
            "pendiente": {"proveedor": "mercadopago", "liga": 'https://www.mercadopago.com.mx/?a=1&b="'}}
    assert "Ver mi ficha" in g.pedido(UUID, pend) and "&amp;b=&quot;" in g.pedido(UUID, pend)
    assert "Quiero pagar de otra forma" in g.pedido(UUID, pend)
    # La liga con la que se abrió el cobro ya no abre después de sacar la ficha: no se le ofrece.
    sin = g.pedido(UUID, {**pend, "pendiente": {"proveedor": "mercadopago", "liga": "https://www.mercadopago.com.mx/checkout/v1/redirect?order_id=1"}})
    assert "Ver mi ficha" not in sin and "/checkout/" not in sin and "al correo que escribiste" in sin
    assert "Sacar otra ficha" in sin and sin.count("<form") == 2
    pp = g.pedido(UUID, {**pend, "pendiente": {"proveedor": "paypal", "liga": None}})
    assert "PayPal está revisando" in pp and "<button" not in pp and "otra forma" not in pp                  # ese pago ya se hizo
    de_mp = g.pedido(UUID, {**v, "ultimos": {"mercadopago": "fallido"}}, 1, "mercadopago")
    assert "Ese pago no pasó" in de_mp and "no pagues otra vez" in de_mp and "no se te cobró" not in de_mp
    assert "Ese pago no pasó" in g.pedido(UUID, pend, 1, "paypal") and "No pudimos abrir" in g.pedido(UUID, pend, aviso="falla")
    falla = g.con_falla(UUID, "paypal")
    assert "no pagues otra vez" in falla and "no se te cobró" not in falla and f"/pagar/{UUID}/regreso/paypal" in falla


def test_pagina_de_doctor():
    """Pedido de un doctor (canal, schema_v14): al pagar regresa a su cuenta, no a la página para el público."""
    g = Pagina(cfg(), ["mercadopago", "paypal"])
    v = {"situacion": "pagado", "folio": "OS-1", "producto": "clasica", "total": 999, "ultimos": {}, "pendiente": None}
    dr = g.pedido(UUID, {**v, "canal": "doctor"})
    assert '<a class="btn sec" href="https://ortostep.com.mx/doctores/">Volver a mis pedidos</a>' in dr and "Ir a la página de ORTOSTEP" not in dr
    assert "ves en qué va" in dr and "Ya puedes cerrar esta pestaña." in dr and "en cada etapa" not in dr
    normal = g.pedido(UUID, v)                                                              # la base sin la v14 no dice el canal
    assert "te escribiremos por WhatsApp en cada etapa" in normal and "Ir a la página de ORTOSTEP" in normal and "/doctores/" not in normal
    for canal in ("pagina", "amazon", None):
        assert g.pedido(UUID, {**v, "canal": canal}) == normal, canal
    for s in ("por_pagar", "pendiente", "cancelado", "solo_pruebas", "en_revision"):         # lo demás es igual para todos
        assert g.pedido(UUID, {**v, "situacion": s, "canal": "doctor"}) == g.pedido(UUID, {**v, "situacion": s}), s


def test_pagina_2x1():
    g = Pagina(cfg(), ["mercadopago", "paypal"])
    uno = {"situacion": "por_pagar", "folio": "OS-1", "producto": "clasica", "total": 1798, "ultimos": {}, "pendiente": None,
           "producto2": None, "promo": None, "pedido_principal_folio": None}             # la base con la v10, pedido de 1 par
    h = g.pedido(UUID, uno)
    assert "<dt>Producto</dt><dd>Plantilla Clásica</dd>" in h and "Promoción" not in h and "2x1" not in h and h.count("<form") == 2
    assert h == g.pedido(UUID, {k: x for k, x in uno.items() if k not in ("producto2", "promo", "pedido_principal_folio")})   # base sin la v10
    # El principal del 2x1: los dos pares y la promoción; se paga como cualquier pedido, por el total que dio la base.
    dos = {**uno, "producto2": "deportiva", "promo": "2x1_apertura", "total": 1998}
    h = g.pedido(UUID, dos)
    assert "<dt>Productos</dt><dd>Plantilla Clásica + Plantilla Deportiva</dd>" in h and "<dt>Promoción</dt><dd>2x1 de apertura</dd>" in h
    assert "$1,998 MXN" in h and h.count("<form") == 2 and "<dt>Producto</dt>" not in h
    assert "Plantilla Clásica + Plantilla Clásica" in g.pedido(UUID, {**dos, "producto2": "clasica", "total": 1798})
    for s in ("pagado", "cancelado", "en_revision"):
        assert "Plantilla Clásica + Plantilla Deportiva" in g.pedido(UUID, {**dos, "situacion": s}), s
    raro = g.pedido(UUID, {**dos, "producto": "<b>uno", "producto2": "<i>dos", "folio": "OS-<x>"})                  # todo escapado
    assert "&lt;b&gt;uno + &lt;i&gt;dos" in raro and "<b>" not in raro and "<i>" not in raro and "OS-&lt;x&gt;" in raro
    # El 2.º par (folio …-2): nunca botones de pago, diga lo que diga la base; manda al pedido principal.
    par2 = {**uno, "folio": "OS-1-2", "producto": "deportiva", "promo": "2x1_apertura", "pedido_principal_folio": "OS-1", "total": 0, "situacion": "gratis"}
    for s in ("gratis", "por_pagar", "pendiente", "pagado", "cancelado", "solo_pruebas", "en_revision"):
        for volvio, via, aviso in ((0, "", ""), (1, "mercadopago", ""), (0, "", "falla")):
            h = g.pedido(UUID, {**par2, "situacion": s, "pendiente": {"proveedor": "mercadopago", "liga": "https://www.mercadopago.com.mx/x"}}, volvio, via, aviso)
            assert "<form" not in h and "<button" not in h and "/pagar/" not in h and "http-equiv" not in h, (s, volvio, via, aviso)
            assert "Este es el 2.º par de tu pedido" in h and "El folio OS-1-2 es el 2.º par de tu pedido OS-1" in h and "no se paga aparte" in h
            assert "<dt>Se paga en</dt><dd>el pedido OS-1</dd>" in h and "<dt>Producto</dt><dd>Plantilla Deportiva</dd>" in h
            assert "$0 MXN" not in h and "Tu código" not in h and "wa.me/" in h and "OS-1%20%282x1%20de%20apertura%29" in h
    raro = g.pedido(UUID, {**par2, "folio": "OS-<1>-2", "pedido_principal_folio": 'OS-"<1>'})
    assert "<1>" not in raro and "OS-&lt;1&gt;-2" in raro and "OS-&quot;&lt;1&gt;" in raro and "<form" not in raro
    assert "<form" not in Pagina(cfg(), []).pedido(UUID, par2) and "2.º par" in Pagina(cfg(modo="real"), ["paypal"]).pedido(UUID, par2)


class BaseFalsa:
    """Contesta pago_abrir con lo que se le diga y anota qué funciones se llamaron."""

    def __init__(self, respuesta: dict):
        self.respuesta, self.llamadas = respuesta, []

    async def rpc(self, funcion: str, **args):
        self.llamadas.append(funcion)
        return self.respuesta if funcion == "pago_abrir" else True

    async def pagos_de(self, pedido: str) -> list[dict]:
        return []


class ProveedorFalso:
    def __init__(self):
        self.creados = []

    async def crear(self, **k) -> Orden:
        self.creados.append(k)
        return Orden("ORDTST9", "https://www.mercadopago.com.mx/checkout/v1/redirect?order_id=ORDTST9", datetime.now(timezone.utc))

    async def cancelar(self, orden: str, intento: str) -> None:
        pass

    async def cerrar(self) -> None:
        pass


async def probar_cobros_2x1():
    abierto = {"situacion": "abierto", "folio": "OS-1", "producto": "clasica", "total": 1998, "intento": UUID, "pago": 3,
               "orden": None, "liga": None, "reemplazadas": []}

    async def abrir(respuesta: dict):
        c = Cobros(cfg(), BaseFalsa(respuesta))
        for p in c.proveedores.values():
            await p.cerrar()
        prov = c.proveedores["mercadopago"] = ProveedorFalso()
        liga = await c.abrir(UUID, "mercadopago")
        return liga, prov.creados, c.base.llamadas
    # Base sin la v10 (no trae producto2): se cobra igual que siempre.
    liga, creados, _ = await abrir(abierto)
    assert liga and creados[0]["producto2"] is None and creados[0]["total"] == 1998 and creados[0]["folio"] == "OS-1"
    # Principal del 2x1: el proveedor recibe el 2.º par; el monto es el de la base.
    liga, creados, _ = await abrir({**abierto, "producto2": "deportiva", "promo": "2x1_apertura", "pedido_principal_folio": None})
    assert liga and (creados[0]["producto"], creados[0]["producto2"], creados[0]["total"]) == ("clasica", "deportiva", 1998)
    # El 2.º par nunca se cobra: la base lo da como gratis y, aun si un día dijera «abierto», no se abre nada.
    for s in ("gratis", "abierto"):
        liga, creados, llamadas = await abrir({**abierto, "situacion": s, "folio": "OS-1-2", "total": 0, "pedido_principal_folio": "OS-1"})
        assert liga is None and not creados and "pago_guardar_liga" not in llamadas, s


def test_freno():
    f = Freno(2, 60)
    assert [f.pasa("a"), f.pasa("a"), f.pasa("a"), f.pasa("b")] == [True, True, False, True]
    f.segundos = 0
    assert f.pasa("a")


if __name__ == "__main__":
    for nombre, f in list(globals().items()):
        if nombre.startswith("test_"):
            f()
            print("ok", nombre)
    asyncio.run(probar_crear_mercadopago())
    asyncio.run(probar_paypal())
    asyncio.run(probar_cobros_2x1())
    print("ok proveedores simulados")
    print("TODO BIEN")
