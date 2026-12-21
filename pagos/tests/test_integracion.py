"""Prueba completa sin dinero y sin internet: el servicio real + los SQL reales (Postgres embebido) +
un Mercado Pago y un PayPal simulados.

Uso (en la carpeta pagos):
    cd ../supabase/pruebas && npm install && cd ../../pagos
    .venv/Scripts/python tests/test_integracion.py
Con --servir deja la página abierta e imprime las ligas para verla en el navegador.
"""
import asyncio
import hashlib
import hmac
import json
import logging
import subprocess
import sys
import uuid
from pathlib import Path

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI.parent))

import httpx  # noqa: E402
import uvicorn  # noqa: E402
from fastapi import FastAPI, Request  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402

from ortostep_pagos.app import crear_app  # noqa: E402
from ortostep_pagos.config import Config  # noqa: E402

P_BASE, P_PROV, P_APP = 54396, 54395, 8124
PUBLICA = f"http://127.0.0.1:{P_APP}"


# ---------- Mercado Pago y PayPal simulados ----------
class Mundo:
    def __init__(self):
        self.mp, self.pp, self.llaves, self.capturas, self.cancelados, self.caido, self.rechaza = {}, {}, {}, [], [], "", ""
        self.consultas = self.firmas = 0


m, falso = Mundo(), FastAPI()


@falso.middleware("http")
async def caida(request: Request, seguir):
    """m.caido: «todo», «mp» o «pp»."""
    de = "mp" if request.url.path.startswith("/v1/orders") else "pp"
    return JSONResponse({}, 503) if m.caido in ("todo", de) else await seguir(request)


@falso.post("/v1/orders")
async def mp_crear(r: Request):
    d, llave = await r.json(), r.headers["x-idempotency-key"]
    await asyncio.sleep(0.05)
    if llave not in m.llaves:
        i = f"ORDTST{len(m.mp):020d}"
        m.llaves[llave] = i
        m.mp[i] = {"id": i, "status": "created", "status_detail": "created", "external_reference": d["external_reference"], "currency": "MXN",
                   "total_amount": d["total_amount"], "description": d["description"], "items": d["items"],
                   "checkout_url": f"https://www.mercadopago.com.mx/checkout/v1/redirect?order_id={i}"}
    return JSONResponse(m.mp[m.llaves[llave]], 201)


@falso.get("/v1/orders/{i}")
async def mp_ver(i: str):
    m.consultas += 1
    return m.mp.get(i) or JSONResponse({"errorKey": "not_found"}, 404)


@falso.post("/v1/orders/{i}/cancel")
async def mp_cancelar(i: str):
    m.cancelados.append(i)
    m.mp[i].update(status="canceled", status_detail="canceled")
    return m.mp[i]


@falso.post("/v1/oauth2/token")
async def pp_token():
    return {"access_token": "t", "expires_in": 30000}


@falso.post("/v2/checkout/orders")
async def pp_crear(r: Request):
    d, i = await r.json(), f"PAYPAL{len(m.pp):011d}"
    m.pp[i] = {"id": i, "status": "PAYER_ACTION_REQUIRED", "purchase_units": d["purchase_units"], "payment_source": {"paypal": {}},
               "links": [{"rel": "payer-action", "href": f"https://www.sandbox.paypal.com/checkoutnow?token={i}"}]}
    return m.pp[i]


@falso.get("/v2/checkout/orders/{i}")
async def pp_ver(i: str):
    return m.pp.get(i) or JSONResponse({"name": "RESOURCE_NOT_FOUND"}, 404)


@falso.post("/v2/checkout/orders/{i}/capture")
async def pp_capturar(i: str):
    o = m.pp[i]
    await asyncio.sleep(0.05)
    if m.rechaza:
        return JSONResponse({"name": "UNPROCESSABLE_ENTITY", "details": [{"issue": m.rechaza}]}, 422)
    if o["status"] == "COMPLETED":
        return JSONResponse({"name": "UNPROCESSABLE_ENTITY", "details": [{"issue": "ORDER_ALREADY_CAPTURED"}]}, 422)
    m.capturas.append(i)
    u = o["purchase_units"][0]
    o["status"] = "COMPLETED"
    u["payments"] = {"captures": [{"id": "C" + i, "status": "COMPLETED", "amount": u["amount"], "custom_id": u["custom_id"]}]}
    return o


@falso.post("/v1/notifications/verify-webhook-signature")
async def pp_firma(r: Request):
    m.firmas += 1
    d = await r.json()
    return {"verification_status": "SUCCESS" if d["transmission_sig"] == "buena" and d["webhook_id"] == "WH-1" else "FAILURE"}


async def correr(app, puerto):
    s = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=puerto, log_level="error"))
    t = asyncio.create_task(s.serve())
    while not s.started:
        await asyncio.sleep(0.05)
    return s, t


async def principal(servir: bool):
    node = subprocess.Popen(["node", "servidor_local.mjs", str(P_BASE)], cwd=AQUI.parent.parent / "supabase" / "pruebas", stdout=subprocess.PIPE)
    try:
        node.stdout.readline()
        cfg = Config(supabase_url=f"http://127.0.0.1:{P_BASE}", supabase_clave="sb_secret_prueba", url_publica=PUBLICA, modo="prueba", mp_token="t",
                     mp_firma="secreta", pp_cliente="a", pp_secreto="b", pp_webhook="WH-1", mp_api=f"http://127.0.0.1:{P_PROV}", pp_api=f"http://127.0.0.1:{P_PROV}")
        app = crear_app(cfg)
        prov, t1 = await correr(falso, P_PROV)
        real, t2 = await correr(app, P_APP)
        async with httpx.AsyncClient(timeout=20) as c:
            if servir:
                await ejemplos(c)
                await asyncio.Event().wait()
            await pruebas(c, app)
        prov.should_exit = real.should_exit = True
        await asyncio.gather(t1, t2)
    finally:
        node.kill()


async def sql(c, texto):
    r = await c.post(f"http://127.0.0.1:{P_BASE}/sql", json={"sql": texto}, headers={"apikey": "sb_secret_x"})
    assert r.status_code == 200, r.text
    return r.json()


async def nuevo(c, nombre="Ana", producto="clasica", de_prueba=True):
    i, r = await registrar(c, nombre, producto, None, de_prueba)
    return i, r["folio"]


async def registrar(c, nombre, producto, producto2, de_prueba):
    """Como la página: crear_pedido con la clave pública. Con producto2 pide el 2x1 (segundo_par en p_datos)."""
    i, datos = str(uuid.uuid4()), {"nombre": nombre, "correo": "a@b.mx", "whatsapp": "5512345678"}
    if producto2:
        datos["segundo_par"] = {"producto": producto2, "producto_nombre": {"clasica": "Plantilla Clásica", "deportiva": "Plantilla Deportiva"}[producto2],
                                "actividad": {"uso": "deporte", "deporte": "correr"}}
    r = await c.post(f"http://127.0.0.1:{P_BASE}/rest/v1/rpc/crear_pedido", headers={"apikey": "sb_publishable_x"}, json={
        "p_id": i, "p_producto": producto, "p_archivos": {}, "p_cupon": None, "p_datos": datos})
    assert r.status_code == 200, r.text
    if de_prueba:
        await sql(c, f"update pedidos set de_prueba = true where id = '{i}' returning id")
    return i, r.json()


async def con_2x1(c):
    """El 2x1 vale hasta mañana (hora del centro de México), sea cual sea la fecha real: la prueba sigue sirviendo en 2027."""
    await sql(c, "update ajustes set valor = to_char((now() at time zone 'America/Mexico_City')::date + 1, 'YYYY-MM-DD') "
                 "where clave = 'promo_2x1_hasta' returning clave")


async def nuevo_2x1(c, producto, producto2, de_prueba=True):
    """Pedido 2x1: devuelve el id del principal, la respuesta de crear_pedido y el id del 2.º par (folio …-2)."""
    i, r = await registrar(c, "Ana", producto, producto2, de_prueba)
    assert r["pares"] == 2 and r["promo"] == "2x1_apertura" and r["folio2"] == r["folio"] + "-2", r
    h = await sql(c, f"select id from pedidos where pedido_principal = '{i}'")
    return i, r, h[0]["id"]


async def ejemplos(c):
    for nombre, hacer in (("por pagar", None), ("liga abierta", "abierta"), ("en proceso", "pendiente"), ("pagado", "pagado"), ("en revisión", "revisar")):
        i, folio = await nuevo(c, producto="bostoniana")
        if hacer:
            r = await c.post(f"{PUBLICA}/pagar/{i}/mercadopago")
            o = r.headers["location"].split("=")[-1]
            estado = {"abierta": ("created", "created"), "pendiente": ("action_required", "waiting_payment")}.get(hacer, ("processed", "accredited"))
            m.mp[o].update(status=estado[0], status_detail=estado[1], total_paid_amount="100.00" if hacer == "revisar" else "2858.00")
            await c.get(f"{PUBLICA}/pagar/{i}/regreso/mercadopago")
        print(nombre, f"{PUBLICA}/pagar/{i}", flush=True)
    print("cliente en modo de prueba", f"{PUBLICA}/pagar/{(await nuevo(c, 'Cliente Real', de_prueba=False))[0]}", flush=True)
    await con_2x1(c)
    i, _, h = await nuevo_2x1(c, "clasica", "deportiva")
    print("2x1 por pagar", f"{PUBLICA}/pagar/{i}", flush=True)
    print("2x1, su 2.º par", f"{PUBLICA}/pagar/{h}", flush=True)


async def pruebas(c, app):
    cobros = app.state.cobros

    async def pedido(i):
        return (await sql(c, f"select * from pedidos where id = '{i}'"))[0]

    async def pagos(i):
        return await sql(c, f"select * from pagos where pedido = '{i}' order by id")

    async def clic(i, prov):
        r = await c.post(f"{PUBLICA}/pagar/{i}/{prov}", headers={"x-forwarded-for": f"inventada, {uuid.uuid4()}"})   # cada clic, otra conexión
        assert r.status_code == 303, r.text
        return r.headers["location"]

    async def aviso_mp(orden, secreto=b"secreta", tipo="order"):
        f = hmac.new(secreto, f"id:{orden.lower()};request-id:r;ts:1;".encode(), hashlib.sha256).hexdigest()
        return await c.post(f"{PUBLICA}/avisos/mercadopago?data.id={orden}&type=order", json={"type": tipo, "data": {"id": orden}},
                            headers={"x-signature": f"ts=1,v1={f}", "x-request-id": "r"})

    async def aviso_pp(tipo, recurso, firma="buena"):
        return await c.post(f"{PUBLICA}/avisos/paypal", json={"id": "WH", "event_type": tipo, "resource": recurso}, headers={
            "paypal-auth-algo": "x", "paypal-cert-url": "https://api.sandbox.paypal.com/c", "paypal-transmission-id": "i", "paypal-transmission-sig": firma, "paypal-transmission-time": "t"})

    def paga_mp(orden, monto="1798.00"):
        m.mp[orden].update(status="processed", status_detail="accredited", total_paid_amount=monto,
                           transactions={"payments": [{"status": "processed", "amount": monto, "paid_amount": monto, "payment_method": {"id": "visa", "installments": 1}}]})

    # 1) Salud y páginas
    s = (await c.get(f"{PUBLICA}/salud")).json()
    assert s["supabase"] == "ok" and s["modo"] == "prueba" and s["proveedores"] == {"mercadopago": "ok", "paypal": "ok"}, s
    assert (await c.get(f"{PUBLICA}/pagar/{uuid.uuid4()}")).status_code == 404 and (await c.get(f"{PUBLICA}/pagar/{str(uuid.uuid4())[:-1]}")).status_code == 404
    assert "Revisa que la liga esté completa" in (await c.get(f"{PUBLICA}/pagar/no-es-id")).text
    a, folio = await nuevo(c)
    r = await c.get(f"{PUBLICA}/pagar/{a}")
    assert r.status_code == 200 and folio in r.text and "$1,798 MXN" in r.text and ">Ana<" not in r.text and "a@b.mx" not in r.text
    assert r.headers["referrer-policy"] == "no-referrer" and "default-src 'none'" in r.headers["content-security-policy"]
    assert (await c.post(f"{PUBLICA}/pagar/{a}/otro")).status_code == 404
    print("ok salud y páginas")

    # 2) Mercado Pago: cinco clics a la vez dan la misma liga; el aviso marca el pago una sola vez
    ligas = await asyncio.gather(*(clic(a, "mercadopago") for _ in range(5)))
    assert len(set(ligas)) == 1 and ligas[0].startswith("https://www.mercadopago.com.mx/") and len(await pagos(a)) == 1 and len(m.mp) == 1
    orden = (await pagos(a))[0]["orden"]
    assert (await aviso_mp(orden)).json() == {"resultado": "sin_cambio"} and not (await pedido(a))["pagado"]
    r = await c.get(f"{PUBLICA}/pagar/{a}/regreso/mercadopago")
    assert r.status_code == 303 and r.headers["location"] == f"/pagar/{a}?n=1&via=mercadopago"
    assert "Estamos confirmando tu pago" in (await c.get(PUBLICA + r.headers["location"])).text
    paga_mp(orden)
    assert (await aviso_mp(orden, b"otra")).status_code == 401 and not (await pedido(a))["pagado"]
    assert sorted(x.json()["resultado"] for x in await asyncio.gather(*(aviso_mp(orden) for _ in range(4)))) == ["pagado"] + ["ya_aplicado"] * 3
    p = await pedido(a)
    assert p["pagado"] and p["pago_referencia"] == orden and p["pago_metodo"] == "PRUEBA mercadopago · visa", p
    assert "Recibimos tu pago" in (await c.get(f"{PUBLICA}/pagar/{a}")).text and await clic(a, "paypal") == f"/pagar/{a}"
    assert (await aviso_mp("ORD123456789")).json() == {"resultado": "orden_desconocida"} and (await aviso_mp(orden, tipo="payment")).json() == {"resultado": "ignorado"}
    print("ok mercado pago")

    # 3) Aunque nadie avise, basta con que el cliente regrese
    b, _ = await nuevo(c)
    await clic(b, "mercadopago")
    paga_mp((await pagos(b))[0]["orden"])
    await c.get(f"{PUBLICA}/pagar/{b}/regreso/mercadopago")
    assert (await pedido(b))["pagado"]
    # …y si ni regresa ni avisan, el repaso lo encuentra
    d, _ = await nuevo(c)
    await clic(d, "mercadopago")
    paga_mp((await pagos(d))[0]["orden"])
    assert await cobros.repasar() == 0
    await sql(c, f"update pagos set creado = now() - interval '10 minutes' where pedido = '{d}'")
    assert await cobros.repasar() == 1 and (await pedido(d))["pagado"]
    print("ok regreso y repaso")

    # 4) PayPal: se cobra una sola vez aunque lleguen juntos el aviso y el regreso
    e, _ = await nuevo(c)
    liga = await clic(e, "paypal")
    pp = liga.split("=")[-1]
    assert liga.startswith("https://www.sandbox.paypal.com/")
    await c.get(f"{PUBLICA}/pagar/{e}/regreso/paypal?token={pp}")
    assert not m.capturas                                                          # sin aprobar, no se cobra
    m.pp[pp]["status"] = "APPROVED"
    assert (await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": pp}, "mala")).status_code == 401 and not m.capturas
    await asyncio.gather(aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": pp}), c.get(f"{PUBLICA}/pagar/{e}/regreso/paypal?token={pp}"),
                         aviso_pp("PAYMENT.CAPTURE.COMPLETED", {"id": "C", "supplementary_data": {"related_ids": {"order_id": pp}}}))
    assert m.capturas == [pp] and (await pedido(e))["pagado"] and (await pedido(e))["pago_metodo"] == "PRUEBA paypal · paypal"
    assert (await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": "AJENA-00001"})).json() == {"resultado": "orden_desconocida"}
    assert (await aviso_pp("BILLING.PLAN.CREATED", {})).json() == {"resultado": "ignorado"}
    print("ok paypal")

    # 5) Dos ligas abiertas: al pagar una se cierra la otra, y PayPal no cobra si ya pagó
    f, _ = await nuevo(c)
    await clic(f, "mercadopago")
    ppf = (await clic(f, "paypal")).split("=")[-1]
    mpf = (await pagos(f))[0]["orden"]
    m.pp[ppf]["status"] = "APPROVED"
    paga_mp(mpf)
    await aviso_mp(mpf)
    assert (await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": ppf})).json() == {"resultado": "cancelado"} and ppf not in m.capturas
    g, _ = await nuevo(c)
    await clic(g, "mercadopago")
    ppg = (await clic(g, "paypal")).split("=")[-1]
    m.pp[ppg]["status"] = "APPROVED"
    await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": ppg})
    assert m.cancelados[-1] == (await pagos(g))[0]["orden"] and (await pedido(g))["pagado"]
    print("ok sin pagos dobles")

    # 6) Rechazos: la tarjeta no pasa y se puede intentar otra vez
    h, _ = await nuevo(c)
    pph = (await clic(h, "paypal")).split("=")[-1]
    m.pp[pph]["status"], m.rechaza = "APPROVED", "INSTRUMENT_DECLINED"
    r = await c.get(f"{PUBLICA}/pagar/{h}/regreso/paypal", follow_redirects=True)
    m.rechaza = ""
    assert "Ese pago no pasó" in r.text and not (await pedido(h))["pagado"] and (await clic(h, "paypal")).split("=")[-1] != pph
    # 7) Devoluciones y disputas
    assert (await aviso_pp("PAYMENT.CAPTURE.REVERSED", {"id": "R", "custom_id": m.pp[ppg]["purchase_units"][0]["custom_id"]})).json() == {"resultado": "contracargo"}
    assert not (await pedido(g))["pagado"]
    m.pp[pp]["purchase_units"][0]["payments"]["captures"][0]["status"] = "REFUNDED"
    assert (await aviso_pp("PAYMENT.CAPTURE.REFUNDED", {"id": "R", "supplementary_data": {"related_ids": {"order_id": pp}}})).json() == {"resultado": "devuelto"}
    assert not (await pedido(e))["pagado"]
    print("ok rechazos, devoluciones y disputas")

    # 8) Pagó de menos: no se da por pagado
    k, fk = await nuevo(c)
    await clic(k, "mercadopago")
    ok = (await pagos(k))[0]["orden"]
    paga_mp(ok, "1.00")
    assert (await aviso_mp(ok)).json() == {"resultado": "revisar"} and not (await pedido(k))["pagado"]
    assert (await sql(c, f"select pago from panel_pagos where folio = '{fk}'"))[0]["pago"].startswith("REVISAR")
    # 9) En modo de prueba no se le cobra a un cliente real
    z, _ = await nuevo(c, "Mariana Prueba López", de_prueba=False)
    assert await clic(z, "mercadopago") == f"/pagar/{z}" and not await pagos(z) and "todavía no está disponible" in (await c.get(f"{PUBLICA}/pagar/{z}")).text
    # 10) Proveedor caído: el cliente ve un mensaje claro, el aviso pide que lo repitan, y al volver todo sigue
    q, _ = await nuevo(c)
    m.caido = "todo"
    assert await clic(q, "mercadopago") == f"/pagar/{q}?aviso=falla" and "No pudimos abrir el pago" in (await c.get(f"{PUBLICA}/pagar/{q}?aviso=falla")).text
    assert (await aviso_mp(ok)).status_code == 503 and (await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": pph})).status_code == 503
    m.caido = ""
    assert (await clic(q, "mercadopago")).startswith("https://www.mercadopago") and len(await pagos(q)) == 1
    print("ok montos raros, modo de prueba y caídas")

    # 11) Pagó en Mercado Pago, pero todavía no lo sabemos: ni la página lo engaña ni PayPal le cobra otra vez
    async def ver(i, extra=""):
        return (await c.get(f"{PUBLICA}/pagar/{i}{extra}", follow_redirects=True)).text
    s1, _ = await nuevo(c)
    await clic(s1, "mercadopago")
    pps = (await clic(s1, "paypal")).split("=")[-1]
    m.pp[pps]["status"], m.rechaza = "APPROVED", "INSTRUMENT_DECLINED"
    assert "Ese pago no pasó" in await ver(s1, "/regreso/paypal")
    m.rechaza = ""
    await clic(s1, "mercadopago")                              # misma liga de antes, y ahora sí paga
    mps = next(x["orden"] for x in await pagos(s1) if x["proveedor"] == "mercadopago")
    paga_mp(mps)
    m.caido = "mp"
    vuelta = await ver(s1, "/regreso/mercadopago")
    assert "Estamos confirmando tu pago" in vuelta and "no se te cobró" not in vuelta and 'http-equiv="refresh"' in vuelta
    pps = (await clic(s1, "paypal")).split("=")[-1]            # insiste con PayPal mientras Mercado Pago no contesta
    m.pp[pps]["status"] = "APPROVED"
    assert (await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": pps})).status_code == 503 and pps not in m.capturas
    m.caido = ""
    assert (await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": pps})).json() == {"resultado": "cancelado"} and pps not in m.capturas
    assert (await pedido(s1))["pagado"] and (await pedido(s1))["pago_referencia"] == mps
    # …y abrir la liga de siempre, o pedir otra, también pregunta primero
    for como in ("abre", "clic"):
        s2, _ = await nuevo(c)
        await clic(s2, "mercadopago")
        paga_mp((await pagos(s2))[0]["orden"])
        await sql(c, f"update pagos set creado = now() - interval '1 minute' where pedido = '{s2}' returning id")
        assert "Recibimos tu pago" in await ver(s2) if como == "abre" else await clic(s2, "paypal") == f"/pagar/{s2}"
        assert (await pedido(s2))["pagado"]
    # …también si antes le rechazaron otra tarjeta en esa misma liga
    for como in ("abre", "clic"):
        s2, _ = await nuevo(c)
        await clic(s2, "mercadopago")
        mp2 = (await pagos(s2))[0]["orden"]
        m.mp[mp2].update(status="failed", status_detail="rejected_by_issuer")
        await aviso_mp(mp2)
        assert (await pagos(s2))[0]["estado"] == "fallido"
        paga_mp(mp2)
        await sql(c, f"update pagos set revisado = now() - interval '1 minute' where pedido = '{s2}' returning id")
        assert "Recibimos tu pago" in await ver(s2) if como == "abre" else await clic(s2, "mercadopago") == f"/pagar/{s2}"
        assert (await pedido(s2))["pagado"] and len(await pagos(s2)) == 1
    print("ok pago hecho pero sin aviso")

    # 12) Supabase se cae cuando el cliente regresa: no se le asegura que no pagó
    s3, _ = await nuevo(c)
    await clic(s3, "mercadopago")
    paga_mp((await pagos(s3))[0]["orden"])
    bueno, cobros.base.c = cobros.base.c, httpx.AsyncClient(base_url="http://127.0.0.1:9/rest/v1/")
    r = await c.get(f"{PUBLICA}/pagar/{s3}/regreso/mercadopago", follow_redirects=True)
    assert r.status_code == 503 and "no pagues otra vez" in r.text and "no se te cobró" not in r.text and f"/pagar/{s3}/regreso/mercadopago" in r.text
    await cobros.base.c.aclose()
    cobros.base.c = bueno
    assert "Recibimos tu pago" in await ver(s3, "/regreso/mercadopago")
    # Se guardó el pago pero se perdió la respuesta (o hubo un reinicio): la otra liga se cierra en el siguiente repaso
    s4, f4 = await nuevo(c)
    await clic(s4, "mercadopago")
    mp4 = (await pagos(s4))[0]["orden"]
    pp4 = (await clic(s4, "paypal")).split("=")[-1]
    m.pp[pp4]["status"] = "APPROVED"
    await pp_capturar(pp4)
    await sql(c, f"select pago_aplicar('{pp4}', 'pagado', '{f4}', 'MXN', 1798, 1798)")
    assert mp4 not in m.cancelados
    await aviso_pp("PAYMENT.CAPTURE.COMPLETED", {"id": "C", "supplementary_data": {"related_ids": {"order_id": pp4}}})
    assert mp4 in m.cancelados
    # Cambió el precio: al pedir la liga nueva, la vieja deja de poderse pagar
    s5, f5 = await nuevo(c)
    await clic(s5, "mercadopago")
    mp5 = (await pagos(s5))[0]["orden"]
    await sql(c, f"update pedidos set total_mxn = 1500 where id = '{s5}' returning id")
    await clic(s5, "mercadopago")
    assert mp5 in m.cancelados and m.mp[(await pagos(s5))[-1]["orden"]]["total_amount"] == "1500.00"
    # Aviso de PayPal que solo trae nuestro número de factura
    s6, _ = await nuevo(c)
    pp6 = (await clic(s6, "paypal")).split("=")[-1]
    m.pp[pp6]["status"] = "APPROVED"
    await ver(s6, "/regreso/paypal")
    assert (await pedido(s6))["pagado"]
    assert (await aviso_pp("PAYMENT.CAPTURE.REVERSED", {"id": "R", "invoice_id": m.pp[pp6]["purchase_units"][0]["invoice_id"]})).json() == {"resultado": "contracargo"}
    print("ok caída de la base, reinicios, cambio de precio")

    # 13) Abuso: muchas visitas o avisos inventados no llegan al proveedor ni traban el pedido
    s7, _ = await nuevo(c)
    await clic(s7, "mercadopago")
    antes = m.consultas
    await asyncio.gather(*(c.get(f"{PUBLICA}/pagar/{s7}/regreso/mercadopago") for _ in range(60)))
    assert m.consultas - antes <= 2, m.consultas - antes
    pp7 = (await clic(s7, "paypal")).split("=")[-1]
    antes = m.firmas
    codigos = [(await aviso_pp("CHECKOUT.ORDER.APPROVED", {"id": pp7}, "mala")).status_code for _ in range(30)]
    assert m.firmas - antes == 10 and set(codigos) == {401, 503}
    for malo in ({"supplementary_data": "x"}, {"supplementary_data": {"related_ids": "x"}}, {"supplementary_data": {"related_ids": {"order_id": {"a": 1}}}}):
        assert (await aviso_pp("PAYMENT.CAPTURE.X", malo)).json() == {"resultado": "orden_desconocida"}, malo
    assert (await c.post(f"{PUBLICA}/avisos/paypal", content=b'{"a":' * 10_000)).status_code == 400
    otra_ip = {"x-forwarded-for": "1.1.1.1, 9.9.9.9"}
    r = [(await c.post(f"{PUBLICA}/pagar/{a}/paypal", headers=otra_ip)).headers["location"] for _ in range(22)]
    assert r[19] == f"/pagar/{a}" and r[20] == f"/pagar/{a}?aviso=falla"
    print("ok abuso")

    # 14) Avisos basura
    assert (await c.post(f"{PUBLICA}/avisos/paypal", content=b"no-json")).status_code == 400
    assert (await c.post(f"{PUBLICA}/avisos/paypal", content=b"[" * 300_000)).status_code == 413
    assert (await c.post(f"{PUBLICA}/avisos/mercadopago", json={"type": "order", "data": {"id": ok}})).status_code == 401
    print("ok basura")

    # 15) 2x1 de apertura: un solo cobro, por el par más caro y con el título del 2x1. El 2.º par (folio …-2) nunca se
    #     cobra y queda pagado (o deja de estarlo) junto con el principal.
    await con_2x1(c)

    async def igual_que_el_principal(i, h):
        p, q = await pedido(i), await pedido(h)
        assert (q["pagado"], q["pagado_en"], q["pago_metodo"], q["pago_referencia"]) == (p["pagado"], p["pagado_en"], p["pago_metodo"], p["pago_referencia"]), (p, q)
        assert q["total_mxn"] == 0 and q["pedido_principal"] == i and not await pagos(h)
        return p

    x, rx, hx = await nuevo_2x1(c, "clasica", "deportiva")
    assert rx["total"] == 1998 and not rx["gratis"]                      # el precio de la Deportiva, no la suma
    h = (await c.get(f"{PUBLICA}/pagar/{x}")).text
    assert "Plantilla Clásica + Plantilla Deportiva" in h and "2x1 de apertura" in h and "$1,998 MXN" in h and h.count("<form") == 2
    # La liga del 2.º par manda al principal, y ni con clics directos se abre un cobro.
    h = (await c.get(f"{PUBLICA}/pagar/{hx}")).text
    assert "<form" not in h and f"El folio {rx['folio2']} es el 2.º par de tu pedido {rx['folio']}" in h and "$" not in h.split("<dl>")[1]
    for prov in ("mercadopago", "paypal"):
        assert await clic(hx, prov) == f"/pagar/{hx}"
    assert not await pagos(hx) and not await sql(c, f"select 1 from panel_pagos where folio = '{rx['folio2']}'")
    # Mercado Pago: una sola línea con el título del 2x1, por 1998.
    o = (await clic(x, "mercadopago")).split("=")[-1]
    assert m.mp[o]["total_amount"] == "1998.00" and m.mp[o]["description"] == f"Pedido {rx['folio']}, 2x1 de apertura (2 pares)"
    assert m.mp[o]["items"] == [{"title": f"2x1 de apertura: Plantilla Clásica + Plantilla Deportiva ORTOSTEP, pedido {rx['folio']}",
                                 "external_code": "clasica+deportiva", "unit_price": "1998.00", "quantity": 1}], m.mp[o]["items"]
    assert [f["monto_mxn"] for f in await pagos(x)] == [1998]
    paga_mp(o, "1998.00")
    assert (await aviso_mp(o)).json() == {"resultado": "pagado"}
    p = await igual_que_el_principal(x, hx)
    assert p["pagado"] and p["pago_referencia"] == o and p["pago_metodo"] == "PRUEBA mercadopago · visa"
    assert "Recibimos tu pago" in await ver(x) and "<form" not in await ver(hx)
    # Pagar solo lo del par más barato no lo da por pagado: ni al principal ni al 2.º par.
    y, _, hy = await nuevo_2x1(c, "deportiva", "clasica")
    oy = (await clic(y, "mercadopago")).split("=")[-1]
    paga_mp(oy, "1798.00")
    assert (await aviso_mp(oy)).json() == {"resultado": "revisar"} and not (await igual_que_el_principal(y, hy))["pagado"]
    # PayPal: Deportiva + Clásica, en el orden en que los eligió; cobra 1998 una sola vez.
    z, rz, hz = await nuevo_2x1(c, "deportiva", "clasica")
    ppz = (await clic(z, "paypal")).split("=")[-1]
    u = m.pp[ppz]["purchase_units"][0]
    assert u["amount"] == {"currency_code": "MXN", "value": "1998.00"} and len(u["description"]) <= 127
    assert u["description"] == f"2x1 de apertura: Plantilla Deportiva + Plantilla Clásica ORTOSTEP, pedido {rz['folio']}"
    m.pp[ppz]["status"] = "APPROVED"
    assert "Recibimos tu pago" in await ver(z, "/regreso/paypal") and m.capturas.count(ppz) == 1
    p = await igual_que_el_principal(z, hz)
    assert p["pagado"] and p["pago_referencia"] == ppz and p["pago_metodo"] == "PRUEBA paypal · paypal"
    # Si se devuelve el pago, el 2.º par deja de estar pagado junto con el principal.
    m.pp[ppz]["purchase_units"][0]["payments"]["captures"][0]["status"] = "REFUNDED"
    assert (await aviso_pp("PAYMENT.CAPTURE.REFUNDED", {"id": "R", "supplementary_data": {"related_ids": {"order_id": ppz}}})).json() == {"resultado": "devuelto"}
    assert not (await igual_que_el_principal(z, hz))["pagado"]
    # Dos pares iguales: un solo precio, el de ese par.
    w, rw, hw = await nuevo_2x1(c, "clasica", "clasica")
    ow = (await clic(w, "mercadopago")).split("=")[-1]
    assert rw["total"] == 1798 and m.mp[ow]["total_amount"] == "1798.00"
    assert m.mp[ow]["items"][0]["title"] == f"2 pares de Plantilla Clásica (2x1) ORTOSTEP, pedido {rw['folio']}"
    paga_mp(ow)
    await c.get(f"{PUBLICA}/pagar/{w}/regreso/mercadopago")
    assert (await igual_que_el_principal(w, hw))["pagado"]
    print("ok 2x1 de apertura")
    print("TODO BIEN")


if __name__ == "__main__":
    logging.getLogger("ortostep").setLevel(logging.ERROR)
    asyncio.run(principal("--servir" in sys.argv))
