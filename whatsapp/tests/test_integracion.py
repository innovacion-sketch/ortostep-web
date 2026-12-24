"""Prueba completa sin mandar nada: el servicio real + los SQL reales (Postgres embebido) +
un Twilio y un Claude simulados.

Uso (en la carpeta whatsapp):
    cd ../supabase/pruebas && npm install && cd ../../whatsapp
    .venv/Scripts/python tests/test_integracion.py
Con --servir deja todo abierto en http://127.0.0.1:8123/panel/ (contraseña: panel-de-prueba) para ver el panel,
y la página de logística en http://127.0.0.1:8123/logistica/ (contraseña: logistica-de-prueba) con pedidos de ejemplo.
"""
import asyncio
import dataclasses
import json
import logging
import os
import re
import subprocess
import sys
import time
import uuid
from datetime import date
from pathlib import Path

AQUI = Path(__file__).parent
sys.path.insert(0, str(AQUI.parent))

import anthropic  # noqa: E402
import httpx  # noqa: E402
import uvicorn  # noqa: E402
from fastapi import FastAPI, Request  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from twilio.request_validator import RequestValidator  # noqa: E402

from ortostep_whatsapp.app import crear_app, mensaje_amazon, recordatorio_amazon  # noqa: E402
from ortostep_whatsapp.config import Config  # noqa: E402
from ortostep_whatsapp.conocimiento import describir_pedidos  # noqa: E402
from ortostep_whatsapp.twilio_canal import ErrorDeEnvio  # noqa: E402

# Con PUERTOS=54498,54497,8223 corre al mismo tiempo que otra copia abierta con --servir.
P_BASE, P_IA, P_APP = (int(x) for x in os.environ.get("PUERTOS", "54398,54397,8123").split(","))
NUMERO, TOKEN, PUBLICA, CLAVE = "+525500001111", "token-de-prueba", "https://wa.ejemplo.mx", "panel-de-prueba"
CLAVE_LOG = "logistica-de-prueba"
SID_ENVIADO, SID_ENTREGADO = "HX" + "0123456789abcdef" * 2, "HX" + "fedcba9876543210" * 2
ENTREGA = {"calle": "Av. Juárez 120, int. 4", "colonia": "Centro", "cp": "06000", "ciudad": "Ciudad de México", "estado": "CDMX",
           "referencias": "Portón <b>verde</b>"}
ANA, BETO = "+5215512345678", "+5213312345678"

# ---------- Claude simulado: revisa que la petición esté bien formada y contesta según el último mensaje ----------
ia, peticiones = FastAPI(), []


def mensaje(contenido, fin="end_turn"):
    return {"id": "msg_x", "type": "message", "role": "assistant", "model": "claude-haiku-5-5", "content": contenido, "stop_reason": fin,
            "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}


@ia.post("/v1/messages")
async def responder(request: Request):
    d = await request.json()
    peticiones.append(d)
    roles = [m["role"] for m in d["messages"]]
    assert roles[0] == "user" and roles[-1] == "user" and all(a != b for a, b in zip(roles, roles[1:])), roles
    assert "temperature" not in d and d["output_config"] == {"effort": "medium"} and d["system"][0]["cache_control"]
    ultimo = d["messages"][-1]["content"]
    if isinstance(ultimo, list):  # resultado de una herramienta
        r = ultimo[0]["content"]
        return mensaje([{"type": "text", "text": f"Según el sistema: {r}" if "folio" in r else "Una persona te contestará por aquí."}])
    t = ultimo.lower().splitlines()[-1]
    if "lento" in t:
        await asyncio.sleep(1.2)
    if "truena" in t:
        return JSONResponse({"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}, 401)
    if "niega" in t:
        return mensaje([], "refusal")
    if "mi pedido" in t:
        return mensaje([{"type": "thinking", "thinking": "", "signature": "abc"}, {"type": "tool_use", "id": "t1", "name": "consultar_mi_pedido", "input": {}}], "tool_use")
    if "persona" in t or "imagen" in t:
        return mensaje([{"type": "text", "text": "(no se envía)"}, {"type": "tool_use", "id": "t2", "name": "pasar_a_persona", "input": {"motivo": "Pide hablar con alguien"}}], "tool_use")
    return mensaje([{"type": "text", "text": f"**Eco**: {ultimo}"}])


# ---------- Twilio simulado ----------
class TwilioFalso:
    def __init__(self):
        self.enviados, self.error = [], None
        self.plantillas, self.error_plantilla = [], None   # avisos automáticos (plantillas de Twilio)

    async def enviar(self, tel, texto):
        if self.error:
            raise ErrorDeEnvio(self.error)
        self.enviados.append((tel, texto))
        return f"SMsale{len(self.enviados)}", "queued"

    async def enviar_plantilla(self, tel, content_sid, variables):
        if self.error_plantilla:
            raise self.error_plantilla
        assert all(isinstance(k, str) and isinstance(v, str) and v and "\n" not in v for k, v in variables.items()), variables
        self.plantillas.append((tel, content_sid, dict(variables)))
        return f"SMaviso{len(self.plantillas)}"

    async def descargar(self, url, maximo=0):
        return b"\x89PNG", "image/png"


def servir(app, puerto):
    s = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=puerto, log_level="warning"))
    return s, asyncio.create_task(s.serve())


async def hasta(condicion, que, segundos=8.0):
    fin = time.monotonic() + segundos
    while time.monotonic() < fin:
        r = condicion()
        if asyncio.iscoroutine(r):
            r = await r
        if r:
            return r
        await asyncio.sleep(0.05)
    raise AssertionError(f"no pasó a tiempo: {que}")


def funciones_de(pagina: str, *nombres: str) -> str:
    """Saca funciones de panel.js o logistica.js para probarlas con node, sin abrir un navegador. «const X =» saca esa
    constante: su línea o, si la línea termina abriendo un {, hasta cerrarlo."""
    codigo = (AQUI.parent / "ortostep_whatsapp" / pagina / f"{pagina}.js").read_text(encoding="utf-8")
    partes = []
    for nombre in nombres:
        inicio, nivel = codigo.index(nombre if nombre.startswith("const ") else f"function {nombre}("), 0
        linea = codigo[inicio:codigo.index("\n", inicio)].rstrip()
        if nombre.startswith("const ") and not linea.endswith("{"):
            partes.append(linea)
            continue
        desde = inicio + len(linea) - 1 if nombre.startswith("const ") else codigo.index("{", inicio)
        for i in range(desde, len(codigo)):
            nivel += {"{": 1, "}": -1}.get(codigo[i], 0)
            if nivel == 0:
                partes.append(codigo[inicio:i + 1])
                break
    return "\n".join(partes)


def funciones_del_panel(*nombres: str) -> str:
    return funciones_de("panel", *nombres)


def probar_en_node(js: str):
    r = subprocess.run(["node", "-"], input=js, capture_output=True, text=True, encoding="utf-8", timeout=30)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


async def principal(solo_servir: bool):
    nodo = subprocess.Popen(["node", "servidor_local.mjs", str(P_BASE)], cwd=AQUI.parent.parent / "supabase" / "pruebas")
    tw = TwilioFalso()
    cfg = Config(supabase_url=f"http://127.0.0.1:{P_BASE}", supabase_clave="sb_secret_prueba", anthropic_clave="x", modelo="claude-haiku-5-5", esfuerzo="medium",
                 twilio_sid="AC" + "0" * 32, twilio_token=TOKEN, twilio_numero=NUMERO, url_publica=PUBLICA, panel_clave=CLAVE,
                 logistica_clave=CLAVE_LOG, groq_clave="", avisos_url="", espera=0.3, espera_maxima=1.0, max_respuestas_dia=12)
    cliente = anthropic.AsyncAnthropic(api_key="x", base_url=f"http://127.0.0.1:{P_IA}", max_retries=0)
    app = crear_app(cfg, twilio=tw, cliente_ia=cliente)
    s_ia, t_ia = servir(ia, P_IA)
    s_app = t_app = None
    c = httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_APP}", timeout=20)
    bd = httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_BASE}", headers={"apikey": "sb_secret_prueba"}, timeout=20)
    n = 0

    async def sql(q):
        r = await bd.post("/sql", json={"sql": q})
        assert r.status_code == 200, r.text
        return r.json()

    async def lista():
        try:
            return (await bd.get("/rest/v1/ajustes", params={"select": "clave", "limit": "1"})).status_code == 200
        except httpx.HTTPError:
            return False

    async def twilio_manda(datos, ruta="/webhooks/twilio/whatsapp", firma=None):
        f = firma or RequestValidator(TOKEN).compute_signature(PUBLICA + ruta, datos)
        return await c.post(ruta, data=datos, headers={"X-Twilio-Signature": f})

    async def escribe(tel, texto, sid=None, **mas):
        nonlocal n
        n += 1
        return await twilio_manda({"From": f"whatsapp:{tel}", "To": f"whatsapp:{NUMERO}", "Body": texto, "MessageSid": sid or f"SMentra{n}",
                                   "ProfileName": "Ana" if tel == ANA else "Beto", "NumMedia": "0", **mas})

    async def panel(metodo, ruta, **kw):
        return await c.request(metodo, "/panel/api/" + ruta, headers={"X-Panel": "1"}, **kw)

    async def conv(tel):
        return (await sql(f"select * from wa_conversaciones where telefono = '{tel}'"))[0]

    async def nuevo_pedido(pid, producto, nombre, tel, segundo=None, pagado=True, estado="stl_listo", estado2="stl_listo",
                           prueba=False, entrega=None, talla="26", cupon=None):
        """Un pedido como los de la página, ya pagado y con su diseño terminado (o en el estado que se diga).
        cupon: el código que escribió el cliente (por ejemplo, el de su pedido de Amazon)."""
        d = {"nombre": nombre, "whatsapp": tel, "entrega": ENTREGA if entrega is None else entrega, "medidas": {"talla_mx": talla}}
        if segundo:
            d["segundo_par"] = {"producto": segundo}
        con_codigo = f", '{cupon}'" if cupon else ""
        r = (await sql(f"select crear_pedido('{pid}', '{producto}', '{json.dumps(d, ensure_ascii=False)}', '{{}}'{con_codigo}) as r"))[0]["r"]
        await sql(f"update pedidos set pagado = {str(pagado).lower()}, pagado_en = {'now()' if pagado else 'null'}, "
                  f"de_prueba = {str(prueba).lower()}, estado = '{estado}' where id = '{pid}'")
        if segundo:
            await sql(f"update pedidos set estado = '{estado2}' where pedido_principal = '{pid}'")
        return r["folio"]

    web = httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_BASE}", headers={"apikey": "sb_publishable_prueba"}, timeout=20)

    async def anon(funcion, **args):
        """Una función como la llama la página pública (sin la clave del servidor)."""
        r = await web.post("/rest/v1/rpc/" + funcion, json=args)
        assert r.status_code == 200, r.text
        return r.json()

    async def crear_doctor(nombre, correo, tel, registrar=True, aprobar=True):
        """Un doctor que se registra en la página; con aprobar, el dueño lo acepta y él crea su contraseña."""
        if registrar:
            await anon("doctor_registrar", p_datos={"nombre": nombre, "cedula": "1234567", "especialidad": "Podología", "consultorio": "Consultorio Centro",
                                                    "correo": correo, "whatsapp": tel, "direccion": ENTREGA, "acepto": True})
        id_dr = (await sql(f"select id from doctores where correo = '{correo}'"))[0]["id"]
        if not aprobar:
            return {"id": id_dr}
        liga = (await sql(f"select doctor_decidir(id, 'aprobar', null, doctor_ficha_version(d)) as r from doctores d where id = '{id_dr}'"))[0]["r"]["liga"].split("#liga=")[1]
        return {"id": id_dr, **(await anon("doctor_activar", p_liga=liga, p_clave="doctor-de-prueba"))}

    def pedido_doctor(cliente, a="cliente", total=1000):
        return {"total": total, "cliente": {"nombre": cliente, "edad": "45", "sexo": "Mujer", "peso_kg": "70", "estatura_cm": "165"}, "talla": "25.5", "uso": "Todos los días",
                "calzado": "Tenis", "permiso": True, "envio": {"a": a, "recibe": "Pedro Recibe", "telefono": "3311112222", "direccion": ENTREGA},
                "receta": {"derecho": {"arco": "medio", "cuna": "interna", "cuna_largo": "corrida", "cuna_mm": "4", "barra": True}, "izquierdo": {"arco": "alto", "alza_mm": "6"},
                           "densidad": "intermedia", "indicaciones": "Descargar el primer dedo del pie derecho."}}

    async def ejemplos_de_doctores():
        """Doctores y pedidos en cada paso (para --servir)."""
        await sql("update ajustes set valor = '999' where clave = 'doctor_precio_clasica'")
        await sql("update ajustes set valor = '1199' where clave = 'doctor_precio_deportiva'")
        await sql("update ajustes set valor = 'https://pagos.ejemplo.mx' where clave = 'pagos_url'")
        for tel in ("5512340099", "5512340022"):   # se equivocó y se registró otra vez
            await crear_doctor("Dr. Ernesto Por Aprobar", "ernesto@ejemplo.mx", tel, aprobar=False)
        dr = await crear_doctor("Dra. Laura Prueba", "laura@ejemplo.mx", "5512340021")
        for cliente, pasos, a in (("Rosa Por Revisar", ["pagar"], "cliente"), ("Mario Devuelto", ["devolver"], "consultorio"), ("Elena Sin Pagar", ["aceptar"], "cliente"),
                                  ("Hugo En Diseño", ["aceptar", "pagar"], "consultorio"), ("Nora Diseño Detenido", ["aceptar", "pagar", "ficha", "rechazado"], "consultorio"), ("Irma Falta Receta", ["aceptar", "pagar", "stl"], "cliente"),
                                  ("Omar Por Revisar Envío", ["aceptar", "pagar", "stl", "aplicada"], "cliente")):
            pid = str(uuid.uuid4())
            r = await anon("doctor_crear_pedido", p_token=dr["token"], p_id=pid, p_producto="clasica", p_datos=pedido_doctor(cliente, a, 999), p_archivos={})
            for paso in pasos:
                await sql({"pagar": f"select marcar_pagado('{r['folio']}', 'transferencia', 'x')", "stl": f"update pedidos set estado = 'stl_listo' where id = '{pid}'",
                           "ficha": f"insert into disenos (pedido, version, estado, requiere_revision, banderas, ficha) values ('{pid}', 1, 'en_cola_diseno', false, '[]', '{{}}')",
                           "rechazado": f"select marcar_diseno_rechazado('{pid}', 1, 'La receta pide dos cuñas distintas en el mismo pie.')"}
                          .get(paso, f"select doctor_receta('{pid}', '{paso}', 'La foto de la receta está borrosa.', doctor_version(p)) from pedidos p where id = '{pid}'"))

    async def ejemplos_de_logistica():
        """Pedidos de ejemplo en cada pestaña de la página de logística (para --servir)."""
        cdmx = {"calle": "Calle Pino 45", "colonia": "Del Valle", "cp": "03100", "ciudad": "Ciudad de México", "estado": "CDMX",
                "referencias": "Entre Amores y Adolfo Prieto, portón negro"}
        gdl = {"calle": "Av. Vallarta", "colonia": "Americana", "ciudad": "Guadalajara", "estado": "Jalisco"}   # sin número ni CP
        f = {}
        for clave, args, kw in (
                ("revisar1", ("c0000000-0000-0000-0000-000000000001", "clasica", "María Guadalupe Hernández", "5512340001"), {"entrega": cdmx}),
                ("revisar2", ("c0000000-0000-0000-0000-000000000002", "clasica", "JOSÉ LUIS MARTÍNEZ", "5512340002"), {"segundo": "deportiva"}),
                ("revisar3", ("c0000000-0000-0000-0000-000000000003", "deportiva", "Rosa Elena Díaz", "3312340003"), {"entrega": gdl, "talla": "24"}),
                ("guia", ("c0000000-0000-0000-0000-000000000004", "clasica", "Carlos Pérez", "5512340004"), {"entrega": cdmx}),
                ("camino1", ("c0000000-0000-0000-0000-000000000005", "deportiva", "Ana Sofía Ramírez", "5512340005"), {}),
                ("camino2", ("c0000000-0000-0000-0000-000000000006", "clasica", "Luis Torres", "8112340006"), {"segundo": "clasica"}),
                ("camino3", ("c0000000-0000-0000-0000-000000000007", "clasica", "Fernanda Ríos", "5512340007"), {}),
                ("entregado", ("c0000000-0000-0000-0000-000000000008", "clasica", "Patricia Gómez", "5512340008"), {"entrega": cdmx}),
                ("diseno1", ("c0000000-0000-0000-0000-000000000009", "clasica", "Beatriz Luna", "5512340009"), {"estado": "ficha_lista"}),
                ("diseno2", ("c0000000-0000-0000-0000-00000000000a", "clasica", "Jorge Salas", "5512340010"),
                 {"segundo": "deportiva", "estado2": "disenado"}),
                ("prueba", ("c0000000-0000-0000-0000-00000000000b", "clasica", "PEDIDO DE PRUEBA", "5500000000"), {"prueba": True})):
            f[clave] = await nuevo_pedido(str(uuid.uuid4()), *args[1:], **kw)   # folios como los de verdad

        async def paso(q):
            await sql(q)

        for clave in ("camino1", "camino2", "camino3", "entregado"):
            await paso(f"select logistica_revisar('{f[clave]}', 'Lupita', null)")
        await paso(f"select logistica_revisar('{f['guia']}', 'Lupita', 'Confirmé con el cliente el número interior')")
        await paso(f"select logistica_enviado('{f['camino1']}', 'DHL', 'JD0146000062', "
                   "'https://www.dhl.com/mx-es/home/rastreo.html?submit=1&tracking-id=JD0146000062', 'Lupita')")
        await paso(f"select logistica_enviado('{f['camino2']}', 'Estafeta', '8055241528464720099314', null, 'Pepe')")
        await paso(f"select logistica_enviado('{f['camino3']}', 'Paquetexpress', '141516171819', null, 'Pepe')")
        await paso(f"select logistica_enviado('{f['entregado']}', 'FedEx', '771234567890', null, 'Lupita')")
        await paso(f"select logistica_entregado('{f['entregado']}', 'Pepe')")
        # Que se vea cada estado del aviso: uno se mandó, otro falló, otro espera.
        await sql("update avisos a set estado = 'enviado', enviado_en = now(), twilio_sid = 'SMejemplo1' from pedidos p "
                  f"where p.id = a.pedido and p.folio = '{f['camino2']}'")
        await sql("update avisos a set estado = 'fallido', intentos = 1, error = 'Ese número no tiene WhatsApp.' from pedidos p "
                  f"where p.id = a.pedido and p.folio = '{f['camino3']}'")
        await sql("update avisos a set estado = 'enviado', enviado_en = now(), twilio_sid = 'SMejemplo2' from pedidos p "
                  f"where p.id = a.pedido and p.folio = '{f['entregado']}' and a.tipo = 'pedido_enviado'")
        # Amazon (schema_v12): un código sin usar y tres pedidos de Amazon (por revisar, listo para guía y en camino).
        await sql("select amazon_crear_codigo('702-1111111-1111111', 'clasica', 'Lupita')")
        amz = {}
        for clave, numero, producto, nombre, tel in (("amz_revisar", "702-3333333-3333333", "clasica", "Mónica Amazon", "5512340012"),
                                                     ("amz_guia", "702-2222222-2222222", "deportiva", "Raúl Amazon", "5512340013"),
                                                     ("amz_camino", "702-4444444-4444444", "clasica", "Sara Amazon", "5512340014")):
            codigo = (await sql(f"select amazon_crear_codigo('{numero}', '{producto}', 'Pepe') as r"))[0]["r"]["codigo"]
            amz[clave] = await nuevo_pedido(str(uuid.uuid4()), producto, nombre, tel, pagado=False, cupon=codigo)
        for clave in ("amz_guia", "amz_camino"):
            await paso(f"select logistica_revisar('{amz[clave]}', 'Lupita', null)")
        await paso(f"select logistica_enviado('{amz['amz_camino']}', 'Amazon', 'MX0123456789', null, 'Lupita')")

    def ok(que):
        print("✓", que)

    try:
        await hasta(lista, "arrancar la base", 40)
        # El 2x1 vale en toda la prueba sin depender de la fecha real (antes de que el servicio lea los ajustes).
        await sql("update ajustes set valor = '2099-12-31' where clave = 'promo_2x1_hasta'")
        s_app, t_app = servir(app, P_APP)
        await hasta(lambda: s_app.started, "arrancar el servicio")

        if solo_servir:
            await sql("""select crear_pedido('a0000000-0000-0000-0000-000000000001', 'clasica',
                         '{"nombre":"ANA LÓPEZ","whatsapp":"5512345678","segundo_par":{"producto":"deportiva"}}', '{}')""")
            await escribe(ANA, "Hola, ¿cuánto cuestan las plantillas?")
            await asyncio.sleep(1)
            await escribe(ANA, "Quiero hablar con una persona, por favor")
            await escribe(BETO, "¿Cuánto tarda en llegar?")
            await ejemplos_de_logistica()
            await ejemplos_de_doctores()
            print("Doctor de prueba: laura@ejemplo.mx (contraseña: doctor-de-prueba)", flush=True)
            print(f"Panel en http://127.0.0.1:{P_APP}/panel/ (contraseña: {CLAVE})", flush=True)
            print(f"Logística en http://127.0.0.1:{P_APP}/logistica/ (contraseña: {CLAVE_LOG})", flush=True)
            await asyncio.Event().wait()

        s = (await c.get("/salud")).json()
        assert s["listo"] and not s["faltan"] and s["base_de_datos"] == "ok" and s["tablero"] == "ok", s
        assert s["logistica_y_avisos_automaticos"] == "ok" and s["pagina_logistica"] is True, s
        assert s["pedidos_de_amazon"] == "ok", s
        assert CLAVE_LOG not in json.dumps(s) and CLAVE not in json.dumps(s)
        ok("/salud dice que está listo (también logística, avisos automáticos y pedidos de Amazon)")

        r = await twilio_manda({"From": f"whatsapp:{ANA}", "To": f"whatsapp:{NUMERO}", "Body": "hola"}, firma="falsa")
        assert r.status_code == 403 and not await sql("select 1 from wa_mensajes")
        ok("rechaza un mensaje que no firmó Twilio")
        await twilio_manda({"From": f"whatsapp:{ANA}", "To": "whatsapp:+5255999", "Body": "hola", "MessageSid": "SMotro"})
        assert not await sql("select 1 from wa_mensajes")
        ok("ignora mensajes para otro número")

        for t in ("hola", "una pregunta", "¿cuánto cuesta?"):
            r = await escribe(ANA, t)
            assert r.status_code == 200 and "<Response/>" in r.text
        await hasta(lambda: tw.enviados, "contestar")
        await asyncio.sleep(0.6)
        assert tw.enviados == [(ANA, "*Eco*: hola\nuna pregunta\n¿cuánto cuesta?")], tw.enviados
        ok("tres mensajes seguidos se contestan una sola vez, sin doble asterisco")
        await escribe(ANA, "hola", sid="SMentra1")
        await asyncio.sleep(0.7)
        assert len(tw.enviados) == 1
        ok("un mensaje repetido por Twilio no se contesta otra vez")
        sistema = peticiones[-1]["system"][0]["text"]
        assert "$1,798 MXN" in sistema and "5 a 7 días hábiles" in sistema and "{" not in sistema
        assert "ORTOSTEP también vende en Amazon México" in sistema
        ok("el asistente recibe los precios y tiempos de la tabla (y sabe que también se vende en Amazon)")
        # El 2x1 va en la nota de cada turno (system[1]), nunca en el texto que se guarda en caché (system[0]).
        nota = peticiones[-1]["system"][1]["text"]
        assert "2x1" not in sistema and "cache_control" not in peticiones[-1]["system"][1]
        assert "<promocion>\n2x1 de apertura (vale ahora)" in nota and "31 de diciembre de 2099" in nota, nota
        assert "2 pares de Plantilla Clásica, $1,798 MXN" in nota and "1 par de cada una, $1,998 MXN" in nota, nota
        ok("el 2x1 va en la nota del turno con los precios de la tabla, no en el texto en caché")

        r = await sql("""select crear_pedido('a0000000-0000-0000-0000-000000000001', 'clasica',
                         '{"nombre":"ANA LÓPEZ","whatsapp":"5512345678","segundo_par":{"producto":"deportiva","producto_nombre":"Plantilla Deportiva"}}',
                         '{}') as r""")
        r = r[0]["r"]
        fa = r["folio"]
        assert (r["pares"], r["promo"], r["folio2"], r["total"]) == (2, "2x1_apertura", fa + "-2", 1998), r
        await escribe(ANA, "¿cómo va mi pedido?")
        await hasta(lambda: len(tw.enviados) == 2, "consultar el pedido")
        dicho = tw.enviados[1][1]
        assert "OS-" in dicho and "esperando_pago" in dicho and "LÓPEZ" not in dicho
        assert peticiones[-1]["messages"][-2]["content"][0]["type"] == "thinking"
        ok("consulta el pedido del número que escribe")
        resultado = json.loads(peticiones[-1]["messages"][-1]["content"][0]["content"])["pedidos"]
        assert [x["folio"] for x in resultado] == [fa], resultado   # el -2 no sale como otro pedido
        assert resultado[0]["producto"] == "2 pares (2x1 de apertura): Plantilla Clásica y Plantilla Deportiva" and resultado[0]["pares"] == 2
        assert (resultado[0]["segundo"]["folio"], resultado[0]["segundo"]["producto"], resultado[0]["segundo"]["etapa"]) == (
            fa + "-2", "Plantilla Deportiva", "esperando_pago"), resultado
        assert resultado[0]["que_decir"].startswith("Los 2 pares van en la misma etapa.") and "2x1 de apertura" in dicho
        ok("en un 2x1, consultar_mi_pedido dice los 2 pares y la etapa de cada uno")
        await escribe(BETO, "¿cómo va mi pedido?")
        await hasta(lambda: len(tw.enviados) == 3, "consultar sin pedido")
        assert "OS-" not in str(peticiones[-1]["messages"][-1]) and "No hay pedidos con este número" in str(peticiones[-1]["messages"][-1])
        ok("otro número no ve ese pedido")

        await escribe(ANA, "quiero hablar con una persona")
        await hasta(lambda: len(tw.enviados) == 4, "pasar a una persona")
        assert tw.enviados[3][1] == "Una persona te contestará por aquí."
        v = await conv(ANA)
        assert v["modo"] == "humano" and v["pendiente"] and v["motivo"] == "Pide hablar con alguien"
        await escribe(ANA, "¿hola?")
        await asyncio.sleep(0.8)
        assert len(tw.enviados) == 4
        ok("al pasar a una persona, el asistente se calla")

        # ---------- Panel ----------
        for metodo, ruta in (("GET", "chats"), ("GET", "ajustes"), ("POST", "probar"), ("GET", "archivo/1"), ("POST", f"chats/{ANA}/borrar"),
                             ("GET", "tablero?dias=30"), ("GET", "pagos-por-revisar"), ("GET", "rapidas"), ("POST", "rapidas"), ("PUT", "rapidas/1"), ("DELETE", "rapidas/1")):
            assert (await panel(metodo, ruta)).status_code == 401, ruta
        assert (await c.post("/panel/api/entrar", json={"clave": "otra"})).status_code == 401
        assert (await c.get("/panel/api/chats", cookies={"ortostep_panel": f"{int(time.time()) + 999}.{'0' * 64}"})).status_code == 401
        c.cookies.clear()
        r = await c.post("/panel/api/entrar", json={"clave": CLAVE})
        g = r.headers["set-cookie"].lower()
        assert r.status_code == 200 and "httponly" in g and "samesite=strict" in g
        c.cookies.set("ortostep_panel", r.headers["set-cookie"].split("ortostep_panel=")[1].split(";")[0], domain="127.0.0.1", path="/panel")
        ok("el panel pide contraseña en todas sus rutas")
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_APP}", timeout=20) as otro:
            def entrar(clave, ip):
                return otro.post("/panel/api/entrar", json={"clave": clave}, headers={"X-Forwarded-For": ip})
            r = await asyncio.gather(*(entrar(f"mala-{i}", "203.0.113.20") for i in range(15)))
            assert [x.status_code for x in r] == [401] * 15 and r[0].json()["detail"] == "Esa contraseña no es."
            r = await entrar(CLAVE, "203.0.113.20")
            assert r.status_code == 429 and "10 minutos" in r.json()["detail"] and "set-cookie" not in r.headers
            assert (await entrar(CLAVE, "203.0.113.21")).status_code == 200
        ok("quien falla 15 veces la contraseña del panel se queda sin intentar, y el dueño entra desde su dirección")
        assert (await c.post(f"/panel/api/chats/{ANA}/borrar")).status_code == 403
        for metodo, ruta in (("POST", "rapidas"), ("PUT", "rapidas/1"), ("DELETE", "rapidas/1")):
            r = await c.request(metodo, "/panel/api/" + ruta, json=None if metodo == "DELETE" else {"atajo": "x", "texto": "y"})
            assert r.status_code == 403, (ruta, r.text)
        assert not await sql("select 1 from wa_respuestas_rapidas where atajo = 'x'")
        ok("otra página no puede usar la sesión abierta")
        ch = (await panel("GET", "chats")).json()
        assert [x["telefono"] for x in ch] == [ANA, BETO] and ch[0]["pendiente"]
        d = (await panel("GET", f"chats/{ANA}")).json()
        assert d["pedidos"][0]["folio"].startswith("OS-") and d["mensajes"][-1]["texto"] == "¿hola?"
        ok("el panel muestra primero a quien espera, con sus pedidos")
        assert d["pedidos"] == [{"folio": fa, "producto": "2 pares (2x1 de apertura): Plantilla Clásica y Plantilla Deportiva",
                                 "fecha_del_pedido": d["pedidos"][0]["fecha_del_pedido"], "etapa": "esperando_pago",
                                 "segundo": {"folio": fa + "-2", "producto": "Plantilla Deportiva", "etapa": "esperando_pago"}}], d["pedidos"]
        # Con la v12 trae además canal (pedidos_por_whatsapp_v4); en un pedido de la página no cambia lo que se ve.
        assert [x["canal"] for x in await app.state.servicio.base.pedidos_de(ANA)] == ["pagina"]
        # Sin la función de la v11 (y entonces sin la v12 ni la v13, que la necesitan), el WhatsApp usa la de la v10 (igual, sin
        # guía); sin esa, la de la v4: sigue funcionando (el -2 se ve como otro pedido).
        await sql("alter function pedidos_por_whatsapp_v5(text) rename to pedidos_por_whatsapp_v5_x")
        assert (await panel("GET", f"chats/{ANA}")).json()["pedidos"] == d["pedidos"]   # solo sin la v13
        await sql("alter function pedidos_por_whatsapp_v4(text) rename to pedidos_por_whatsapp_v4_x")
        await sql("alter function pedidos_por_whatsapp_v3(text) rename to pedidos_por_whatsapp_v3_x")
        try:
            sin_v11 = (await panel("GET", f"chats/{ANA}")).json()["pedidos"]
            await sql("alter function pedidos_por_whatsapp_v2(text) rename to pedidos_por_whatsapp_v2_x")
            try:
                viejos = (await panel("GET", f"chats/{ANA}")).json()["pedidos"]
            finally:
                await sql("alter function pedidos_por_whatsapp_v2_x(text) rename to pedidos_por_whatsapp_v2")
        finally:
            await sql("alter function pedidos_por_whatsapp_v3_x(text) rename to pedidos_por_whatsapp_v3")
            await sql("alter function pedidos_por_whatsapp_v4_x(text) rename to pedidos_por_whatsapp_v4")
            await sql("alter function pedidos_por_whatsapp_v5_x(text) rename to pedidos_por_whatsapp_v5")
        assert sin_v11 == d["pedidos"], sin_v11
        assert sorted((x["folio"], x["producto"]) for x in viejos) == [(fa, "Plantilla Clásica"), (fa + "-2", "Plantilla Deportiva")], viejos
        assert all(set(x) == {"folio", "producto", "fecha_del_pedido", "etapa"} for x in viejos)
        ok("el chat del panel muestra los 2 pares de un 2x1, y sin el SQL v11 o v10 usa la función anterior")
        assert (await panel("POST", f"chats/{ANA}/responder", json={"texto": "Hola Ana, soy Luis"})).status_code == 200
        v = await conv(ANA)
        assert tw.enviados[-1] == (ANA, "Hola Ana, soy Luis") and v["modo"] == "humano" and not v["pendiente"]
        ok("responder desde el panel toma el chat")
        await panel("POST", f"chats/{ANA}/bot")
        await escribe(ANA, "gracias, ¿y el envío?")
        await hasta(lambda: "envío" in tw.enviados[-1][1], "que el asistente retome")
        assert "<nota>Una persona del equipo le escribió al cliente: Hola Ana, soy Luis</nota>" in str(peticiones[-1]["messages"])
        ok("al devolverlo, el asistente retoma y sabe lo que dijo el equipo")
        await panel("POST", f"chats/{ANA}/cerrar")
        await escribe(ANA, "tema nuevo")
        await hasta(lambda: "tema nuevo" in tw.enviados[-1][1], "contestar el tema nuevo")
        assert len(peticiones[-1]["messages"]) == 1
        ok("al cerrar el tema, empieza de cero")

        await sql(f"update wa_conversaciones set ultimo_entrante = now() - interval '25 hours' where telefono = '{BETO}'")
        assert (await panel("POST", f"chats/{BETO}/responder", json={"texto": "hola"})).status_code == 409
        ok("avisa cuando ya pasaron las 24 horas de WhatsApp")

        # ---------- Datos editables ----------
        assert (await panel("PUT", "ajustes/tiempo_envio", json={"valor": "1 a 2 días hábiles"})).status_code == 200
        r = await panel("PUT", "ajustes/precio_clasica", json={"valor": "$1,850"})
        assert r.json()["valor"] == "1850"
        assert (await panel("PUT", "ajustes/precio_clasica", json={"valor": "gratis"})).status_code == 400
        r = await panel("POST", "respuestas", json={"tema": "General", "pregunta": "¿Hacen mayoreo?", "respuesta": "Sí, en {tiempo_envio}"})
        assert r.status_code == 200, r.text
        assert "{tiempo_envoi}" in (await panel("POST", "respuestas", json={"pregunta": "¿X?", "respuesta": "{tiempo_envoi}"})).json()["detail"]
        assert (await panel("PUT", "respuestas/materiales", json={"tema": "x", "pregunta": "¿De qué son?", "respuesta": "TPU", "activa": False})).status_code == 200
        r = await panel("POST", "probar", json={"mensajes": [{"autor": "cliente", "texto": "hola"}]})
        assert r.json() == {"texto": "*Eco*: hola", "motivo": None}, r.text
        sistema = peticiones[-1]["system"][0]["text"]
        assert "1 a 2 días hábiles" in sistema and "$1,850" in sistema and "R: Sí, en 1 a 2 días hábiles" in sistema and "¿De qué son?" not in sistema
        assert (await sql("select precio_de('clasica') as p"))[0]["p"] == 1850
        ok("lo que se edita en el panel se usa al momento, también en el precio de los pedidos")

        # El último día del 2x1 se cambia en Datos: el asistente y la base lo usan al momento, y una fecha mal escrita no se guarda.
        async def promo_en_la_nota():
            r = await panel("POST", "probar", json={"mensajes": [{"autor": "cliente", "texto": "¿tienen promociones?"}]})
            assert r.status_code == 200, r.text
            return peticiones[-1]["system"][1]["text"]

        async def vale_en_la_base():
            return (await sql("select promo_2x1_vigente() as v"))[0]["v"]
        for malo in ("31/12/2026", "2026-02-30", "mañana", "2026-12-31x", "1999-12-31"):
            r = await panel("PUT", "ajustes/promo_2x1_hasta", json={"valor": malo})
            assert r.status_code == 400 and r.json()["detail"].startswith("Escribe la fecha como AAAA-MM-DD"), (malo, r.text)
        assert (await sql("select valor from ajustes where clave = 'promo_2x1_hasta'"))[0]["valor"] == "2099-12-31"
        assert (await panel("PUT", "ajustes/promo_2x1_hasta", json={"valor": " 2020-01-01 "})).json()["valor"] == "2020-01-01"
        assert "2x1" not in await promo_en_la_nota() and not await vale_en_la_base()
        assert (await panel("PUT", "ajustes/promo_2x1_hasta", json={"valor": ""})).status_code == 200
        assert "2x1" not in await promo_en_la_nota() and not await vale_en_la_base()
        assert (await panel("PUT", "ajustes/promo_2x1_hasta", json={"valor": "2099-12-31"})).status_code == 200
        nota = await promo_en_la_nota()
        assert "2x1 de apertura (vale ahora)" in nota and "1 par de cada una, $1,998 MXN" in nota and await vale_en_la_base(), nota
        assert "2 pares de Plantilla Clásica, $1,850 MXN" in nota   # con el precio que se acaba de editar
        ok("el último día del 2x1 se cambia en Datos, el asistente lo sigue al momento y no acepta fechas mal escritas")

        # ---------- Cuando algo sale mal ----------
        antes = len(tw.enviados)
        await escribe(BETO, "truena")
        await hasta(lambda: len(tw.enviados) > antes, "disculparse")
        assert "problema técnico" in tw.enviados[-1][1] and (await conv(BETO))["pendiente"]
        assert (await c.get("/salud")).json()["ultimo_error_ia"] == "AuthenticationError (401)"
        ok("si Claude falla, se disculpa, pasa el chat y /salud lo dice")
        await panel("POST", f"chats/{BETO}/bot")
        await escribe(BETO, "niega")
        await hasta(lambda: len(tw.enviados) > antes + 1, "manejar el rechazo")
        assert (await conv(BETO))["modo"] == "humano"
        ok("si Claude se niega a contestar, pasa a una persona")
        await panel("POST", f"chats/{BETO}/bot")
        tw.error = "Ese número no tiene WhatsApp."
        await escribe(BETO, "hola otra vez")
        await hasta(lambda: sql("select 1 from wa_mensajes where envio = 'failed'"), "guardar el envío fallido")
        await asyncio.sleep(0.3)
        assert "no tiene WhatsApp" in (await conv(BETO))["motivo"]
        tw.error = None
        ok("si Twilio no puede enviar, queda escrito en el chat y pendiente")

        await panel("POST", f"chats/{BETO}/bot")
        antes = len(tw.enviados)
        await escribe(BETO, "lento por favor")
        await asyncio.sleep(0.7)  # el asistente está pensando
        assert (await panel("POST", f"chats/{BETO}/responder", json={"texto": "Yo te atiendo"})).status_code == 200
        await asyncio.sleep(1.5)
        assert [x[1] for x in tw.enviados[antes:]] == ["Yo te atiendo"]
        ok("si una persona contesta mientras el asistente piensa, él ya no contesta")

        await panel("POST", f"chats/{BETO}/bot")
        antes = len(tw.enviados)
        await escribe(BETO, "lento uno")
        await asyncio.sleep(0.7)
        await escribe(BETO, "dos")
        await hasta(lambda: len(tw.enviados) == antes + 2, "contestar los dos")
        assert tw.enviados[-1][1].endswith("dos") and "uno" not in tw.enviados[-1][1], tw.enviados[-2:]
        ok("lo que llega mientras contesta se contesta después, sin repetir lo anterior")

        antes = len(tw.enviados)
        await escribe(ANA, "", NumMedia="1", MediaContentType0="image/png", MediaUrl0="https://api.twilio.com/x/Media/1")
        await hasta(lambda: len(tw.enviados) > antes, "contestar la imagen")
        mid = (await sql("select id from wa_mensajes where tipo = 'imagen'"))[0]["id"]
        r = await panel("GET", f"archivo/{mid}")
        assert r.headers["content-type"] == "image/png" and r.headers["content-disposition"].startswith("inline")
        ok("una imagen se pasa al equipo y se ve en el panel")

        # ---------- Estado de envío ----------
        sid = (await sql("select twilio_sid from wa_mensajes where autor = 'bot' and twilio_sid is not null order by id desc limit 1"))[0]["twilio_sid"]
        envio = lambda: sql(f"select envio from wa_mensajes where twilio_sid = '{sid}'")  # noqa: E731
        for e in ("read", "delivered"):
            assert (await twilio_manda({"MessageSid": sid, "MessageStatus": e}, "/webhooks/twilio/estado")).status_code == 204
            await asyncio.sleep(0.2)
        assert (await envio())[0]["envio"] == "read"
        await twilio_manda({"MessageSid": sid, "MessageStatus": "undelivered", "ErrorCode": "63016"}, "/webhooks/twilio/estado")
        await asyncio.sleep(0.4)
        f = (await sql(f"select envio, envio_error from wa_mensajes where twilio_sid = '{sid}'"))[0]
        assert f["envio"] == "failed" and "24 horas" in f["envio_error"]
        ok("guarda si el mensaje se entregó, se leyó o falló")

        # ---------- Reinicio y tope diario ----------
        await sql(f"""insert into wa_conversaciones (telefono) values ('+5215599999999');
                  """)
        await sql("insert into wa_mensajes (telefono, autor, texto, atendido, creado) values ('+5215599999999', 'cliente', 'me quedé esperando', false, now() - interval '3 minutes')")
        vigia = asyncio.create_task(app.state.servicio.vigilar(0.2))
        await hasta(lambda: any("me quedé esperando" in t for _, t in tw.enviados), "retomar lo pendiente")
        await asyncio.sleep(0.7)
        vigia.cancel()
        assert sum("me quedé esperando" in t for _, t in tw.enviados) == 1
        ok("después de un reinicio, contesta lo que se quedó pendiente, una sola vez")
        await sql("insert into wa_mensajes (telefono, autor, texto) select '+5215599999999', 'bot', 'x' from generate_series(1, 12)")
        antes, llamadas = len(tw.enviados), len(peticiones)
        await escribe("+5215599999999", "otra más")
        await hasta(lambda: len(tw.enviados) > antes, "avisar del tope")
        assert len(peticiones) == llamadas and (await conv("+5215599999999"))["modo"] == "humano"
        ok("con el tope diario, ya no gasta en IA y pasa a una persona")

        # ---------- Resumen (tablero) ----------
        for d in ("", "0", "2", "365", "treinta"):
            r = await panel("GET", f"tablero?dias={d}")
            assert r.status_code == 400 and r.json()["detail"] == "Elige un periodo válido.", (d, r.text)
        assert (await panel("GET", "tablero")).status_code == 400
        ok("el resumen solo acepta los periodos que ofrece el panel")

        async def uno(q):
            return next(iter((await sql(q))[0].values()))

        async def tablero(dias):
            r = await panel("GET", f"tablero?dias={dias}")
            assert r.status_code == 200, r.text
            return r.json()

        # Ya está el 2x1 de Ana sin pagar (Clásica + Deportiva). Se agregan un pedido de 1 par pagado (sin chat antes),
        # un 2x1 pagado (2 Deportivas) y un 2x1 de prueba, que no debe contar en nada (tampoco su -2).
        pa, pb, pc = "a0000000-0000-0000-0000-000000000001", "b0000000-0000-0000-0000-000000000002", "c0000000-0000-0000-0000-000000000003"
        pd = "d0000000-0000-0000-0000-000000000004"
        await sql(f"""select crear_pedido('{pb}', 'deportiva', '{{"nombre":"BRUNO PAZ","whatsapp":"3311112222"}}', '{{}}')""")
        await sql(f"update pedidos set pagado = true, pagado_en = now() where id = '{pb}'")
        await sql(f"""select crear_pedido('{pc}', 'clasica', '{{"nombre":"PEDIDO DE PRUEBA","whatsapp":"5512345678","segundo_par":{{"producto":"clasica"}}}}', '{{}}')""")
        await sql(f"update pedidos set de_prueba = true, pagado = true, pagado_en = now() where id = '{pc}'")
        await sql(f"""select crear_pedido('{pd}', 'deportiva', '{{"nombre":"DIANA RUIZ","whatsapp":"3322223333","segundo_par":{{"producto":"deportiva"}}}}', '{{}}')""")
        await sql(f"update pedidos set pagado = true, pagado_en = now() where id = '{pd}'")
        venta, venta_d, total_a = (await uno(f"select total_mxn from pedidos where id = '{pb}'"), await uno(f"select total_mxn from pedidos where id = '{pd}'"),
                                   await uno(f"select total_mxn from pedidos where id = '{pa}'"))
        fb, fd = await uno(f"select folio from pedidos where id = '{pb}'"), await uno(f"select folio from pedidos where id = '{pd}'")
        assert (venta, venta_d, total_a) == (1998, 1998, 1998)   # 2 Deportivas: el precio de 1; Clásica + Deportiva: el de la Deportiva
        assert await sql(f"select pagado, de_prueba, total_mxn from pedidos where pedido_principal in ('{pc}', '{pd}') order by folio") == [
            {"pagado": True, "de_prueba": True, "total_mxn": 0}, {"pagado": True, "de_prueba": False, "total_mxn": 0}]
        await asyncio.sleep(0.5)  # que termine de guardarse lo anterior

        esperado = {
            "personas": await uno("select count(distinct telefono) from wa_mensajes where autor = 'cliente'"),
            "personas_nuevas": await uno("select count(*) from wa_conversaciones"),
            "recibidos": await uno("select count(*) from wa_mensajes where autor = 'cliente'"),
            "del_asistente": await uno("select count(*) from wa_mensajes where autor = 'bot'"),
            "del_equipo": await uno("select count(*) from wa_mensajes where autor = 'asesor'"),
            "no_entregados": await uno("select count(*) from wa_mensajes where autor in ('bot', 'asesor') and envio in ('failed', 'undelivered')"),
            "pases": await uno("select count(*) from wa_eventos where tipo = 'pase_a_persona'"),
            "solo_asistente": await uno("""select count(distinct m.telefono) from wa_mensajes m where m.autor = 'cliente'
                                           and not exists (select 1 from wa_eventos e where e.telefono = m.telefono)"""),
            "esperando_ahora": await uno("select count(*) from wa_conversaciones where pendiente"),
            "pases_sin_respuesta": await uno("""select count(*) from wa_eventos e where not exists (select 1 from wa_mensajes m
                                                where m.telefono = e.telefono and m.autor = 'asesor' and m.creado >= e.creado)"""),
        }
        t = await tablero(30)
        w, p = t["whatsapp"], t["pedidos"]
        assert {k: w[k] for k in esperado} == esperado, (w, esperado)
        assert esperado["pases"] >= 5 and esperado["no_entregados"] >= 1 and esperado["pases_sin_respuesta"] >= 1
        assert isinstance(w["respuesta_equipo_min"], (int, float)) and w["respuesta_equipo_min"] >= 0, w
        assert "Pide hablar con alguien" in [x["motivo"] for x in await sql(f"select motivo from wa_eventos where telefono = '{ANA}'")]
        ok("el resumen cuenta bien los mensajes, los pases a una persona y quién espera")

        dias = [date.fromisoformat(x["dia"]) for x in t["por_dia"]]
        assert t["dias"] == 30 and len(dias) == 30 and len(t["por_hora"]) == 24
        assert all((b - a).days == 1 for a, b in zip(dias, dias[1:])) and t["por_dia"][0]["dia"] == t["desde"] and t["por_dia"][-1]["dia"] == t["hasta"]
        assert t["hasta"] == await uno("select to_char(now() at time zone 'America/Mexico_City', 'YYYY-MM-DD')")
        assert sum(t["por_hora"]) == w["recibidos"] == sum(x["recibidos"] for x in t["por_dia"])
        assert sum(x["respondidos"] for x in t["por_dia"]) == w["del_asistente"] + w["del_equipo"]
        assert sum(x["pedidos"] for x in t["por_dia"]) == p["nuevos"]
        veces = {x["motivo"]: x["veces"] for x in t["motivos"]}
        assert len(t["motivos"]) <= 8 and veces["Pide hablar con alguien"] == await uno("select count(*) from wa_eventos where motivo = 'Pide hablar con alguien'")
        assert [x["veces"] for x in t["motivos"]] == sorted(veces.values(), reverse=True)
        ok("el resumen trae un dato por cada día y por cada hora, y los motivos más comunes")

        # Un 2x1 es 1 pedido (su -2 no cuenta aparte) y su venta es lo que se cobró, en el producto del par que se cobra
        # (el más caro): el de Ana (Clásica + Deportiva) cuenta como pedido de Deportiva.
        # «pares» cuenta cada par que hay que hacer: Ana 2 (Clásica + Deportiva), Bruno 1, Diana 2 (Deportivas).
        assert (p["nuevos"], p["pagados"], p["ventas_mxn"], p["ticket_promedio_mxn"], p["cortesias"], p["cancelados"], p["desde_whatsapp"],
                p["pedidos_2x1"], p["pares"]) == (3, 2, venta + venta_d, round((venta + venta_d) / 2), 0, 0, 1, 2, 5), p
        assert p["amazon"] == 0, p   # wa_tablero_amazon (schema_v12): los pedidos de Amazon van aparte
        assert p["por_producto"] == [{"producto": "clasica", "pedidos": 0, "pagados": 0, "ventas_mxn": 0, "pares": 1},
                                     {"producto": "deportiva", "pedidos": 3, "pagados": 2, "ventas_mxn": venta + venta_d, "pares": 4},
                                     {"producto": "sandalia", "pedidos": 0, "pagados": 0, "ventas_mxn": 0, "pares": 0},
                                     {"producto": "bostoniana", "pedidos": 0, "pagados": 0, "ventas_mxn": 0, "pares": 0}], p["por_producto"]
        etapas = ["esperando_pago", "por_entrar_a_diseno", "en_diseno", "revision", "diseno_terminado", "en_fabricacion", "enviado", "entregado", "cancelado"]
        assert p["por_etapa"] == [{"etapa": e, "pedidos": {"esperando_pago": 1, "por_entrar_a_diseno": 2}.get(e, 0)} for e in etapas], p["por_etapa"]
        assert t["ultimos_pedidos"] == [
            {"folio": fd, "fecha": t["hasta"], "producto": "deportiva", "producto2": "deportiva", "promo": "2x1_apertura", "total_mxn": venta_d,
             "pago": "pagado", "etapa": "por_entrar_a_diseno"},
            {"folio": fb, "fecha": t["hasta"], "producto": "deportiva", "producto2": None, "promo": None, "total_mxn": venta, "pago": "pagado",
             "etapa": "por_entrar_a_diseno"},
            {"folio": fa, "fecha": t["hasta"], "producto": "clasica", "producto2": "deportiva", "promo": "2x1_apertura", "total_mxn": total_a,
             "pago": "pendiente", "etapa": "esperando_pago"}], t["ultimos_pedidos"]
        texto = json.dumps(t, ensure_ascii=False)
        for privado in ("LÓPEZ", "BRUNO", "DIANA", "5512345678", "3311112222", "3322223333"):
            assert privado not in texto, privado
        ok("el resumen cuenta ventas, etapas y pares del 2x1 sin los pedidos de prueba y sin datos personales")

        CARLA = "+5215587654321"
        await escribe(CARLA, "quiero hablar con una persona")
        await hasta(lambda: sql(f"select 1 from wa_mensajes where telefono = '{CARLA}' and autor = 'bot'"), "que el asistente pase a Carla")
        w2 = (await tablero(30))["whatsapp"]
        cambio = {k: w2[k] - w[k] for k in ("personas", "personas_nuevas", "recibidos", "del_asistente", "del_equipo", "pases", "solo_asistente",
                                            "esperando_ahora", "pases_sin_respuesta")}
        assert cambio == {"personas": 1, "personas_nuevas": 1, "recibidos": 1, "del_asistente": 1, "del_equipo": 0, "pases": 1, "solo_asistente": 0,
                          "esperando_ahora": 1, "pases_sin_respuesta": 1}, cambio
        assert await sql(f"select tipo, motivo from wa_eventos where telefono = '{CARLA}'") == [{"tipo": "pase_a_persona", "motivo": "Pide hablar con alguien"}]
        assert (await panel("POST", f"chats/{CARLA}/responder", json={"texto": "Hola Carla, te atiendo yo"})).status_code == 200
        w3 = (await tablero(30))["whatsapp"]
        assert (w3["del_equipo"] - w2["del_equipo"], w3["pases_sin_respuesta"] - w2["pases_sin_respuesta"], w3["esperando_ahora"] - w2["esperando_ahora"]) == (1, -1, -1), w3
        assert w3["respuesta_equipo_min"] is not None and w3["respuesta_equipo_min"] >= 0
        ok("cuando el asistente pasa un chat a una persona, deja un evento y se cuenta en el resumen")

        for d in (1, 7, 90):
            x = await tablero(d)
            assert x["dias"] == d and len(x["por_dia"]) == d and x["hasta"] == t["hasta"] and set(x) == set(t), x.keys()
            assert x["whatsapp"]["recibidos"] <= w3["recibidos"] if d == 1 else x["whatsapp"]["recibidos"] == w3["recibidos"]
        assert (await tablero(1))["desde"] == t["hasta"]
        ok("el resumen funciona con hoy, 7, 30 y 90 días")

        # ---------- Respuestas rápidas ----------
        rapidas = (await panel("GET", "rapidas")).json()
        assert {x["atajo"] for x in rapidas} == {"saludo", "pedido", "precios", "gracias"}, rapidas
        assert all(set(x) == {"id", "atajo", "texto", "texto_listo", "orden"} for x in rapidas)
        assert [(x["orden"], x["atajo"]) for x in rapidas] == sorted((x["orden"], x["atajo"]) for x in rapidas)
        precios = next(x for x in rapidas if x["atajo"] == "precios")
        assert "${precio_clasica}" in precios["texto"] and "Plantilla Clásica $1,850" in precios["texto_listo"], precios
        assert all("{" not in x["texto_listo"] for x in rapidas)
        ok("las respuestas rápidas traen los datos de la pestaña Datos ya puestos")

        r = await panel("POST", "rapidas", json={"atajo": " /Envio Gratis ", "texto": "  Envío gratis; la Clásica cuesta ${precio_clasica}.  "})
        assert r.status_code == 200, r.text
        nueva = r.json()
        assert {k: v for k, v in nueva.items() if k != "id"} == {"atajo": "envio-gratis", "texto": "Envío gratis; la Clásica cuesta ${precio_clasica}.",
                                                                "texto_listo": "Envío gratis; la Clásica cuesta $1,850.", "orden": 100}, nueva
        assert nueva["id"] in [x["id"] for x in (await panel("GET", "rapidas")).json()]
        r = await panel("POST", "rapidas", json={"atajo": "ENVIO-gratis", "texto": "otra"})
        assert r.status_code == 409 and r.json()["detail"] == "Ya hay una respuesta rápida con ese atajo.", r.text
        for atajo in ("envío", "a" * 31, "a" * 200):
            r = await panel("POST", "rapidas", json={"atajo": atajo, "texto": "hola"})
            assert r.status_code == 400 and r.json()["detail"] == "El atajo va en minúsculas, sin espacios ni acentos, por ejemplo: saludo", r.text
        r = await panel("POST", "rapidas", json={"atajo": "precio", "texto": "Cuesta {precio_clasik}"})
        assert r.status_code == 400 and "{precio_clasik}" in r.json()["detail"], r.text
        for texto in ("   ", "x" * 2001, "x" * 6000):
            r = await panel("POST", "rapidas", json={"atajo": "precio", "texto": texto})
            assert r.status_code == 400 and isinstance(r.json()["detail"], str), r.text
        assert not await sql("select 1 from wa_respuestas_rapidas where atajo in ('envío', 'precio')")
        ok("revisa el atajo, el texto y los {datos}, y no deja atajos repetidos")

        assert (await panel("PUT", "ajustes/precio_clasica", json={"valor": "1900"})).status_code == 200
        assert next(x for x in (await panel("GET", "rapidas")).json() if x["id"] == nueva["id"])["texto_listo"].endswith("$1,900.")
        assert (await panel("PUT", "ajustes/precio_clasica", json={"valor": "1850"})).status_code == 200
        r = await panel("PUT", f"rapidas/{nueva['id']}", json={"atajo": "envio", "texto": " El envío es gratis a todo México. "})
        assert r.status_code == 200 and (r.json()["atajo"], r.json()["texto_listo"]) == ("envio", "El envío es gratis a todo México."), r.text
        assert (await panel("PUT", f"rapidas/{nueva['id']}", json={"atajo": "saludo", "texto": "x"})).status_code == 409
        for malo in ("999999", "99999999999999999999", "9223372036854775808", "0", "-1"):   # el segundo y el tercero no caben en la base
            for metodo, cuerpo in (("PUT", {"atajo": "nada", "texto": "x"}), ("DELETE", None)):
                r = await panel(metodo, f"rapidas/{malo}", json=cuerpo)
                assert r.status_code == 404 and r.json()["detail"] == "Esa respuesta rápida no existe.", (metodo, malo, r.text)
        r = await panel("DELETE", f"rapidas/{nueva['id']}")
        assert r.status_code == 200 and r.json()["atajo"] == "envio", r.text
        r = await panel("DELETE", f"rapidas/{nueva['id']}")
        assert r.status_code == 404 and r.json()["detail"] == "Esa respuesta rápida no existe."
        assert {x["atajo"] for x in (await panel("GET", "rapidas")).json()} == {"saludo", "pedido", "precios", "gracias"}
        ok("las respuestas rápidas se agregan, se cambian y se borran desde el panel, y siguen los precios")

        r = probar_en_node(funciones_del_panel("duracion", "barraEscrita") + """
            const cuadro = (value, cursor) => ({ value, selectionStart: cursor, selectionEnd: cursor });
            console.log(JSON.stringify({
              tiempos: [null, 0.4, 59.4, 59.6, 61, 1439.6, 2880].map(duracion),
              barras: [cuadro('Hola /saludo', 9), cuadro('Hola /saludo', 12), cuadro('/pre', 4), cuadro('Hola /sal mundo', 9), cuadro('Hola/sal', 8)].map(barraEscrita)
            }));""")
        assert r["tiempos"] == ["—", "menos de 1 min", "59 min", "1 h", "1 h 1 min", "1 día", "2 días"], r["tiempos"]
        assert r["barras"] == [{"inicio": 5, "fin": 12, "q": "sal"}, {"inicio": 5, "fin": 12, "q": "saludo"}, {"inicio": 0, "fin": 4, "q": "pre"},
                               {"inicio": 5, "fin": 9, "q": "sal"}, None], r["barras"]
        ok("el panel redondea bien el tiempo de respuesta y la respuesta rápida cambia el /atajo completo")

        r = probar_en_node(funciones_del_panel("const PRODUCTOS =", "const ETAPAS =", "productosDe", "pedidoTexto") + """
            console.log(JSON.stringify({
              productos: [{ producto: 'clasica' }, { producto: 'deportiva', producto2: 'clasica' }, { producto: 'clasica', producto2: null },
                          { producto: 'zapato', producto2: 'tenis' }].map(productosDe),
              pedidos: [{ folio: 'OS-1', producto: 'Plantilla Clásica', etapa: 'en_diseno' },
                        { folio: 'OS-2', producto: '2 pares (2x1 de apertura): Plantilla Deportiva y Plantilla Clásica', etapa: 'esperando_pago',
                          segundo: { folio: 'OS-2-2', producto: 'Plantilla Clásica', etapa: 'algo_nuevo' } }].map(pedidoTexto)
            }));""")
        assert r["productos"] == ["Plantilla Clásica", "Plantilla Deportiva + Plantilla Clásica", "Plantilla Clásica", "zapato + tenis"], r
        assert r["pedidos"] == ["OS-1 (Plantilla Clásica, en diseño)",
                                "OS-2 (2 pares (2x1 de apertura): Plantilla Deportiva y Plantilla Clásica, esperando pago) "
                                "y su 2.º par OS-2-2 (Plantilla Clásica, algo nuevo)"], r
        ok("el panel nombra los 2 pares de un 2x1 en Últimos pedidos y en el chat")

        # Sin la v12 el Resumen usa el de la v11 (sin «amazon»). Sin la v9 tampoco hay v12.
        await sql("alter function wa_tablero_amazon(integer) rename to wa_tablero_amazon_x")
        r = await panel("GET", "tablero?dias=7")
        assert r.status_code == 200 and "amazon" not in r.json()["pedidos"] and "cortesias" in r.json()["pedidos"], r.text
        await sql("alter table wa_respuestas_rapidas rename to wa_respuestas_rapidas_x")
        await sql("alter function wa_tablero(integer) rename to wa_tablero_x")
        try:
            for metodo, ruta, cuerpo in (("GET", "rapidas", None), ("GET", "tablero?dias=7", None), ("POST", "rapidas", {"atajo": "x", "texto": "y"}),
                                         ("PUT", "rapidas/1", {"atajo": "x", "texto": "y"}), ("DELETE", "rapidas/1", None)):
                r = await panel(metodo, ruta, json=cuerpo)
                assert r.status_code == 503 and r.json()["detail"] == "Falta ejecutar schema_v9_tablero.sql en Supabase.", (ruta, r.text)
            assert (await panel("GET", "chats")).status_code == 200
        finally:
            await sql("alter table wa_respuestas_rapidas_x rename to wa_respuestas_rapidas")
            await sql("alter function wa_tablero_x(integer) rename to wa_tablero")
            await sql("alter function wa_tablero_amazon_x(integer) rename to wa_tablero_amazon")
        assert (await panel("GET", "rapidas")).status_code == 200 and "amazon" in (await tablero(7))["pedidos"]
        ok("si falta el SQL del tablero, el panel lo dice claro y lo demás sigue funcionando")

        await panel("POST", f"chats/{ANA}/borrar")
        assert not await sql(f"select 1 from wa_mensajes where telefono = '{ANA}'") and await sql("select 1 from pedidos")
        ok("borrar un chat borra sus mensajes y no toca los pedidos")

        # ---------- Logística y avisos automáticos (schema_v11) ----------
        srv = app.state.servicio

        async def hora_de_avisos(de_dia: bool):
            """Los avisos solo salen de 9:00 a 20:00 (aviso_de_dia). La prueba fija «es de día» o «es de noche» para no
            depender de la hora real (la base de la prueba se borra al terminar)."""
            await sql("create or replace function public.aviso_de_dia(p_cuando timestamptz) returns boolean language sql stable "
                      f"set search_path = public as $$ select {'true' if de_dia else 'false'} $$")

        await hora_de_avisos(True)
        log_c = httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_APP}", timeout=20)   # la persona de logística
        nadie = httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_APP}", timeout=20)   # sin sesión
        try:
            async def logistica(metodo, ruta, **kw):
                return await log_c.request(metodo, "/logistica/api/" + ruta, headers={"X-Logistica": "1"}, **kw)

            async def lista_log(pruebas=False):
                r = await logistica("GET", "pedidos" + ("?pruebas=1" if pruebas else ""))
                assert r.status_code == 200, r.text
                return r.json()

            def en(lista, folio):
                return [s for s in ("en_diseno", "por_revisar", "listos_para_guia", "en_camino", "entregados") if any(x["folio"] == folio for x in lista[s])]

            def ficha(lista, folio):
                return next(x for s in ("en_diseno", "por_revisar", "listos_para_guia", "en_camino", "entregados") for x in lista[s] if x["folio"] == folio)

            async def ya_toca(pedido_id, tipo):   # el aviso ya toca mandarlo (sin esperar los 5 o 30 minutos ni el horario de día)
                await sql(f"update avisos set enviar_desde = now() - interval '1 minute' "
                          f"where pedido = '{pedido_id}' and tipo = '{tipo}' and estado = 'pendiente'")

            async def aviso_de(pedido_id, tipo):
                filas = await sql(f"select * from avisos where pedido = '{pedido_id}' and tipo = '{tipo}' order by id")
                return filas[-1] if filas else None

            async def ultimo_mensaje(tel):
                filas = await sql(f"select * from wa_mensajes where telefono = '{tel}' order by id desc limit 1")
                return filas[0] if filas else None

            # La página y sus archivos se sirven; /logistica lleva a /logistica/.
            r = await nadie.get("/logistica")
            assert r.status_code in (302, 307) and r.headers["location"] == "/logistica/"
            r = await nadie.get("/logistica/")
            assert r.status_code == 200 and "Logística · ORTOSTEP" in r.text and "logistica.js" in r.text
            assert "script-src 'self'" in r.headers["content-security-policy"] and r.headers["cache-control"] == "no-store"
            for nombre, tipo in (("logistica.js", "javascript"), ("logistica.css", "css")):
                r = await nadie.get("/logistica/" + nombre)
                assert r.status_code == 200 and tipo in r.headers["content-type"], nombre
            assert (await nadie.get("/logistica/panel.js")).status_code == 404
            ok("la página de logística se sirve con sus archivos")

            # Sin sesión, con la del panel o sin la cabecera: no.
            galleta_panel = c.cookies.get("ortostep_panel")
            assert galleta_panel
            for metodo, ruta in (("GET", "pedidos"), ("POST", "revisar"), ("POST", "enviado"), ("POST", "entregado")):
                cuerpo = None if metodo == "GET" else {"folio": "OS-1", "quien": "x"}
                assert (await nadie.request(metodo, "/logistica/api/" + ruta, headers={"X-Logistica": "1"}, json=cuerpo)).status_code == 401, ruta
                for galleta in (f"ortostep_logistica={galleta_panel}", f"ortostep_panel={galleta_panel}"):
                    r = await nadie.request(metodo, "/logistica/api/" + ruta, headers={"X-Logistica": "1", "Cookie": galleta}, json=cuerpo)
                    assert r.status_code == 401, (ruta, galleta, r.text)
            r = await nadie.post("/logistica/api/entrar", json={"clave": CLAVE})
            assert r.status_code == 401 and "set-cookie" not in r.headers   # la contraseña del panel no abre logística
            ok("logística rechaza a quien no entró, y la sesión o la contraseña del panel no sirven ahí")

            # Contraseñas equivocadas: 10 por dirección cada 15 minutos; otra dirección sigue pudiendo intentar.
            intruso = {"X-Forwarded-For": "198.51.100.7, 203.0.113.9"}
            r = await asyncio.gather(*(nadie.post("/logistica/api/entrar", json={"clave": f"mala-{i}"}, headers=intruso) for i in range(10)))
            assert [x.status_code for x in r] == [401] * 10 and r[0].json()["detail"] == "Esa contraseña no es."
            r = await nadie.post("/logistica/api/entrar", json={"clave": CLAVE_LOG}, headers=intruso)
            assert r.status_code == 429 and "15 minutos" in r.json()["detail"] and "set-cookie" not in r.headers
            assert (await nadie.post("/logistica/api/entrar", json={"clave": "otra"}, headers={"X-Forwarded-For": "203.0.113.10"})).status_code == 401
            # Con IPv6 no se puede saltar el límite cambiando de dirección: cuenta todo el bloque /64 (el del celular).
            r = await asyncio.gather(*(nadie.post("/logistica/api/entrar", json={"clave": f"mala6-{i}"},
                                                  headers={"X-Forwarded-For": f"2806:10ae:7:1234::{i + 1:x}"}) for i in range(10)))
            assert [x.status_code for x in r] == [401] * 10
            r = await nadie.post("/logistica/api/entrar", json={"clave": CLAVE_LOG}, headers={"X-Forwarded-For": "2806:10ae:7:1234:abcd::99"})
            assert r.status_code == 429 and "set-cookie" not in r.headers
            assert (await nadie.post("/logistica/api/entrar", json={"clave": "otra"}, headers={"X-Forwarded-For": "2806:10ae:7:9999::1"})).status_code == 401
            r = await log_c.post("/logistica/api/entrar", json={"clave": f"  {CLAVE_LOG} "})
            g = r.headers["set-cookie"].lower()
            assert r.status_code == 200 and "ortostep_logistica=" in g and "httponly" in g and "samesite=strict" in g and "path=/logistica" in g, g
            galleta_log = r.headers["set-cookie"].split("ortostep_logistica=")[1].split(";")[0]
            log_c.cookies.set("ortostep_logistica", galleta_log, domain="127.0.0.1", path="/logistica")
            ok("logística limita los intentos por dirección y entra con su propia contraseña y su propia sesión")

            # La sesión de logística no abre el panel, y sin la cabecera X-Logistica no se puede cambiar nada.
            assert (await nadie.get("/panel/api/chats", headers={"Cookie": f"ortostep_panel={galleta_log}"})).status_code == 401
            assert (await nadie.get("/panel/api/chats", headers={"Cookie": f"ortostep_logistica={galleta_log}"})).status_code == 401
            assert (await log_c.post("/logistica/api/revisar", json={"folio": "OS-1", "quien": "x"})).status_code == 403
            ok("la sesión de logística no abre el panel y otra página no puede usarla")

            # Pedidos: A, 1 par; B, 2x1 con el 2.º par sin autorizar; P, de prueba; N, sin pagar; D, 2x1 completo.
            ia_, ib, ip_, in_, id_ = (f"{x}1000000-0000-0000-0000-00000000000{n}" for n, x in enumerate("abcde", 1))
            fla = await nuevo_pedido(ia_, "clasica", "LUCÍA FERNÁNDEZ", "5511112222")
            flb = await nuevo_pedido(ib, "clasica", "Bruno Díaz", "5522223333", segundo="deportiva", estado2="disenado")
            flp = await nuevo_pedido(ip_, "deportiva", "PEDIDO DE PRUEBA", "5599990000", prueba=True)
            fln = await nuevo_pedido(in_, "clasica", "Nadia Sin Pago", "5588887777", pagado=False)
            fld = await nuevo_pedido(id_, "deportiva", "Diana Ruiz", "5533334444", segundo="deportiva")

            l = await lista_log()
            assert en(l, fla) == ["por_revisar"] and en(l, flb) == ["en_diseno"] and en(l, fld) == ["por_revisar"], l
            assert not en(l, flp) and not en(l, fln)
            assert en(await lista_log(True), flp) == ["por_revisar"] and not en(await lista_log(True), fln)
            a = ficha(l, fla)
            assert a["nombre"] == "LUCÍA FERNÁNDEZ" and a["whatsapp"] == "5511112222" and a["direccion"] == ENTREGA and a["talla"] == "26"
            assert a["pago"] == "pagado" and a["pares"] == 1 and a["segundo"] is None
            b = ficha(l, flb)
            assert b["pares"] == 2 and b["segundo"]["folio"] == flb + "-2" and not b["segundo"]["diseno_terminado"]
            assert l["avisos"] == {"encendidos": False, "plantilla_pedido_enviado": False, "plantilla_pedido_entregado": False}, l["avisos"]
            ok("logística lista los pedidos por pestaña: sin los de prueba (salvo que se pidan) ni los que no están pagados")

            # Errores claros, tal como los escribe la base.
            for ruta, cuerpo, dice in (
                    ("revisar", {"folio": flb, "quien": "Lupita"}, f"Falta terminar el diseño del 2.º par (folio {flb}-2)"),
                    ("revisar", {"folio": fla, "quien": "  "}, "Escribe tu nombre"),
                    ("revisar", {"folio": "OS-NO-EXISTE", "quien": "Lupita"}, "No existe el pedido OS-NO-EXISTE"),
                    ("revisar", {"folio": fln, "quien": "Lupita"}, "no está pagado"),
                    ("enviado", {"folio": fla, "quien": "Lupita", "paqueteria": "DHL", "guia": "JD0146000062"}, "Primero revisa los datos"),
                    ("entregado", {"folio": fla, "quien": "Lupita"}, "todavía no está marcado como enviado")):
                r = await logistica("POST", ruta, json=cuerpo)
                assert r.status_code == 400 and dice in r.json()["detail"], (ruta, cuerpo, r.text)
            assert (await logistica("POST", "revisar", json={"quien": "x"})).status_code == 422
            ok("logística explica cada error (por ejemplo, un 2x1 sin el diseño del 2.º par)")

            r = await logistica("POST", "revisar", json={"folio": fla.lower(), "quien": "Lupita", "nota": "Confirmé el CP"})
            assert r.status_code == 200 and r.json()["seccion"] == "listos_para_guia" and r.json()["envio_revisado_por"] == "Lupita", r.text
            for cambio, dice in (({"guia": "JD$01"}, "número de guía"), ({"guia": "GUÍA12345"}, "número de guía"),
                                 ({"rastreo_url": "http://dhl.com/x"}, "https://"), ({"rastreo_url": "javascript:alert(1)"}, "https://"),
                                 ({"paqueteria": " "}, "paquetería"), ({"quien": ""}, "Escribe tu nombre"),
                                 ({"rastreo_url": "https://www.dhl.com.pago-aduana.example/mx"}, "debe ser de la página de la paquetería (dhl.com,"),
                                 ({"rastreo_url": "https://www.dhl.com@pago.example/"}, "debe ser de la página de la paquetería"),
                                 ({"paqueteria": "DHL. Paga la aduana en bit.ly/x"}, "solo lleva letras, números, espacios"),
                                 ({"guia": "JD.0146/000062"}, "El número de guía debe tener de 4 a 40 caracteres")):
                r = await logistica("POST", "enviado", json={"folio": fla, "quien": "Lupita", "paqueteria": "DHL", "guia": "JD0146000062", **cambio})
                assert r.status_code == 400 and dice in r.json()["detail"], (cambio, r.text)
            assert not await sql(f"select 1 from avisos where pedido = '{ia_}'")
            liga_dhl = "https://www.dhl.com/mx-es/home/rastreo.html?submit=1&tracking-id=JD0146000062"
            r = await logistica("POST", "enviado", json={"folio": fla, "quien": "Lupita", "paqueteria": "DHL", "guia": " JD0146 000062 ",
                                                         "rastreo_url": liga_dhl})
            a = r.json()
            assert r.status_code == 200 and a["seccion"] == "en_camino" and a["guia"] == "JD0146000062" and a["enviado_por"] == "Lupita", r.text
            token = a["rastreo_token"]
            assert re.fullmatch(r"[0-9a-f]{32}", token) and a["liga_rastreo"] == "https://ortostep.com.mx/rastreo/" + token
            assert a["avisos"]["pedido_enviado"]["estado"] == "pendiente" and a["avisos"]["pedido_enviado"]["guia"] == "JD0146000062"
            assert en(await lista_log(), fla) == ["en_camino"]
            ok("revisar y capturar la guía lo pasan a «En camino» con su liga de rastreo y su aviso pendiente")

            # Otra persona toca «Marcar enviado» en el mismo pedido: con la misma guía no cambia nada; con otra, no se deja.
            r = await logistica("POST", "enviado", json={"folio": fla, "quien": "Pepe", "paqueteria": "DHL", "guia": "JD0146000062"})
            assert r.status_code == 200 and r.json()["enviado_por"] == "Lupita" and r.json()["rastreo_url"] == liga_dhl, r.text
            r = await logistica("POST", "enviado", json={"folio": fla, "quien": "Pepe", "paqueteria": "FedEx", "guia": "771234567890"})
            assert r.status_code == 400 and r.json()["detail"].startswith(f"El pedido {fla} ya lo marcó enviado Lupita el "), r.text
            assert "con la guía JD0146000062 (DHL)" in r.json()["detail"] and "«Corregir guía»" in r.json()["detail"], r.text
            assert len(await sql(f"select 1 from avisos where pedido = '{ia_}'")) == 1 and ficha(await lista_log(), fla)["guia"] == "JD0146000062"
            r = await logistica("POST", "enviado", json={"folio": fld, "quien": "Pepe", "paqueteria": "DHL", "guia": "JD0146000099", "corregir": True})
            assert r.status_code == 400 and "ya no está en camino" in r.json()["detail"], r.text
            ok("«Marcar enviado» dos veces no cambia la guía (dice quién la capturó); «Corregir guía» solo sirve en «En camino»")

            # Mientras los avisos estén apagados (o falte la plantilla), no sale nada.
            await ya_toca(ia_, "pedido_enviado")
            await srv.mandar_avisos()
            assert tw.plantillas == [] and (await aviso_de(ia_, "pedido_enviado"))["estado"] == "pendiente"
            assert (await panel("PUT", "ajustes/avisos_whatsapp", json={"valor": " Sí "})).json()["valor"] == "si"
            await srv.mandar_avisos()
            assert tw.plantillas == [] and (await aviso_de(ia_, "pedido_enviado"))["estado"] == "pendiente"
            ok("con los avisos apagados, o encendidos pero sin plantilla, no se manda nada y el aviso espera")

            # El panel muestra y edita el interruptor y las plantillas (con mensajes claros si están mal escritas).
            ajustes = {x["clave"]: x for x in (await panel("GET", "ajustes")).json()}
            assert all(not ajustes[k]["publico"] and ajustes[k]["descripcion"] for k in ("avisos_whatsapp", "plantilla_pedido_enviado", "plantilla_pedido_entregado"))
            for clave, malo, dice in (("avisos_whatsapp", "tal vez", "Escribe si o no."), ("plantilla_pedido_enviado", "HX123", "Pega el Content SID"),
                                      ("plantilla_pedido_entregado", "MG" + "a" * 32, "Pega el Content SID")):
                r = await panel("PUT", f"ajustes/{clave}", json={"valor": malo})
                assert r.status_code == 400 and r.json()["detail"].startswith(dice), (clave, r.text)
            r = await panel("PUT", "ajustes/plantilla_pedido_enviado", json={"valor": "  hx" + SID_ENVIADO[2:].upper() + " "})
            assert r.json()["valor"] == SID_ENVIADO, r.text
            assert (await panel("PUT", "ajustes/plantilla_pedido_entregado", json={"valor": SID_ENTREGADO})).status_code == 200
            assert (await panel("PUT", "ajustes/avisos_whatsapp", json={"valor": "NO"})).json()["valor"] == "no"
            await srv.mandar_avisos()
            assert tw.plantillas == []
            assert (await lista_log())["avisos"] == {"encendidos": False, "plantilla_pedido_enviado": True, "plantilla_pedido_entregado": True}
            assert "HX" not in json.dumps(await lista_log())   # la página nunca ve los Content SID
            assert (await panel("PUT", "ajustes/avisos_whatsapp", json={"valor": "si"})).status_code == 200
            ok("el panel edita el interruptor y las plantillas, y no acepta valores mal escritos")

            dominios = ajustes["dominios_rastreo"]
            assert not dominios["publico"] and "dhl.com" in dominios["valor"] and "estafeta.com" in dominios["valor"] and dominios["descripcion"]
            r = await panel("PUT", "ajustes/dominios_rastreo", json={"valor": " DHL.com  fedex.com,,estafeta.com\nnueva-paqueteria.mx "})
            assert r.status_code == 200 and r.json()["valor"] == "dhl.com, fedex.com, estafeta.com, nueva-paqueteria.mx", r.text
            for malo in ("https://dhl.com", "dhl.com/rastreo", "dhl"):
                r = await panel("PUT", "ajustes/dominios_rastreo", json={"valor": malo})
                assert r.status_code == 400 and r.json()["detail"].startswith("Escribe solo el dominio"), (malo, r.text)
            assert (await panel("PUT", "ajustes/dominios_rastreo", json={"valor": dominios["valor"]})).json()["valor"] == dominios["valor"]
            ok("el panel edita las páginas de paquetería que se aceptan como liga de rastreo")

            # De noche (fuera de 9:00 a 20:00) no sale nada aunque ya toque y esté encendido.
            await hora_de_avisos(False)
            try:
                await srv.mandar_avisos()
                assert tw.plantillas == [] and (await aviso_de(ia_, "pedido_enviado"))["estado"] == "pendiente"
            finally:
                await hora_de_avisos(True)
            ok("de noche no sale ningún aviso aunque ya toque: espera a las 9:00")

            # Encendidos: sale la plantilla con sus datos, se crea el chat (no había) y queda escrito como aviso automático.
            await srv.mandar_avisos()
            LUCIA = "+5215511112222"
            assert tw.plantillas == [(LUCIA, SID_ENVIADO, {"1": "Lucía", "2": fla, "3": "DHL", "4": "JD0146000062", "5": token})], tw.plantillas
            av = await aviso_de(ia_, "pedido_enviado")
            assert av["estado"] == "enviado" and av["twilio_sid"] == "SMaviso1" and av["intentos"] == 1 and av["enviado_en"], av
            ch = await conv(LUCIA)
            assert ch["nombre"] == "Lucía Fernández" and ch["modo"] == "bot" and not ch["pendiente"], ch
            msj = await ultimo_mensaje(LUCIA)
            assert msj["autor"] == "sistema" and msj["twilio_sid"] == "SMaviso1" and msj["envio"] == "queued"
            assert msj["texto"] == (f"Hola Lucía, tu pedido {fla} de ORTOSTEP ya va en camino con DHL. Tu número de guía es JD0146000062. "
                                    "Puedes seguir tu envío con el botón de abajo. Si tienes alguna duda, responde a este mensaje."
                                    f"\n\nBotón «Rastrear envío»: https://ortostep.com.mx/rastreo/{token}"), msj["texto"]
            await srv.mandar_avisos()
            assert len(tw.plantillas) == 1   # no se repite
            d = (await panel("GET", f"chats/{LUCIA}")).json()
            assert d["mensajes"][-1]["autor"] == "sistema" and d["pedidos"][0]["etapa"] == "enviado", d
            assert ficha(await lista_log(), fla)["avisos"]["pedido_enviado"]["estado"] == "enviado"
            ok("con los avisos encendidos sale la plantilla con el ContentSid y los datos correctos, una sola vez, y queda en el chat")

            # El cliente pregunta por su pedido: el asistente tiene la paquetería, la guía y la liga, y sabe del aviso.
            antes = len(tw.enviados)
            await escribe(LUCIA, "¿cómo va mi pedido?")
            await hasta(lambda: len(tw.enviados) > antes, "contestar con la guía")
            await asyncio.sleep(0.3)
            dicho = "".join(t for _, t in tw.enviados[antes:])
            assert "JD0146000062" in dicho and "DHL" in dicho and f"https://ortostep.com.mx/rastreo/{token}" in dicho and "LUCÍA" not in dicho, dicho
            assert "<nota>Se le mandó este aviso automático por WhatsApp: Hola Lucía" in json.dumps(peticiones[-2]["messages"], ensure_ascii=False)
            ok("al preguntar «¿cómo va mi pedido?», el asistente da la paquetería, la guía y la liga de rastreo")

            # La liga de rastreo: lleva a la paquetería; sin liga, muestra la guía sin datos personales; si no existe, 404.
            r = await nadie.get(f"/rastreo/{token}")
            assert r.status_code == 302 and r.headers["location"] == liga_dhl
            assert "default-src 'none'" in r.headers["content-security-policy"]
            assert (await nadie.get(f"/rastreo/{token.upper()}")).status_code == 302
            for malo in ("0" * 32, "no-es-un-codigo", "abc", "f" * 65):
                r = await nadie.get(f"/rastreo/{malo}")
                assert r.status_code == 404 and "No encontramos este envío" in r.text and r.headers["content-type"].startswith("text/html"), malo
            assert (await nadie.get("/rastreo/")).status_code == 404
            r = await nadie.get("/rastreo/9f1c2b3a4d5e6f708192a3b4c5d6e7f8")   # el ejemplo que revisa Meta en la plantilla
            assert r.status_code == 200 and "página de ejemplo" in r.text and "JD0146000062" in r.text, r.text[:300]
            ok("/rastreo/<código> lleva a la página de la paquetería; un código que no existe da una página amable; "
               "el ejemplo de la plantilla abre")

            # Twilio avisa después que el aviso no llegó: queda fallido y el chat pasa a una persona (una sola vez).
            r = await twilio_manda({"MessageSid": "SMaviso1", "MessageStatus": "failed", "ErrorCode": "63003"}, "/webhooks/twilio/estado")
            assert r.status_code == 204
            await hasta(lambda: sql("select 1 from avisos where twilio_sid = 'SMaviso1' and estado = 'fallido'"), "marcar el aviso fallido")
            await hasta(lambda: sql(f"select 1 from wa_conversaciones where telefono = '{LUCIA}' and pendiente"), "pasar el chat a una persona")
            ch, av = await conv(LUCIA), await aviso_de(ia_, "pedido_enviado")
            assert ch["modo"] == "humano" and ch["motivo"].startswith(f"No le llegó el aviso automático «va en camino» del pedido {fla}"), ch
            assert "no tiene WhatsApp" in ch["motivo"] and "no tiene WhatsApp" in av["error"]
            assert (await sql("select envio from wa_mensajes where twilio_sid = 'SMaviso1'"))[0]["envio"] == "failed"
            await twilio_manda({"MessageSid": "SMaviso1", "MessageStatus": "undelivered", "ErrorCode": "63003"}, "/webhooks/twilio/estado")
            await asyncio.sleep(0.5)
            assert len(await sql(f"select 1 from wa_eventos where telefono = '{LUCIA}'")) == 1   # no se cuenta dos veces
            assert ficha(await lista_log(), fla)["avisos"]["pedido_enviado"]["estado"] == "fallido"
            ok("si Twilio avisa que el aviso no llegó, queda fallido en la página de logística y el chat pasa a una persona")

            # Entregado: sale el aviso de gracias con el video.
            r = await logistica("POST", "entregado", json={"folio": fla, "quien": "Pepe"})
            assert r.status_code == 200 and r.json()["seccion"] == "entregados" and r.json()["entregado_por"] == "Pepe", r.text
            assert (await logistica("POST", "entregado", json={"folio": fla, "quien": "Otra"})).json()["entregado_por"] == "Pepe"   # repetirlo no cambia nada
            await ya_toca(ia_, "pedido_entregado")
            await srv.mandar_avisos()
            assert tw.plantillas[-1] == (LUCIA, SID_ENTREGADO, {"1": "Lucía", "2": fla}), tw.plantillas
            msj = await ultimo_mensaje(LUCIA)
            assert msj["autor"] == "sistema" and msj["texto"].startswith(f"[Video de usos y cuidados]\nHola Lucía, tu pedido {fla} de ORTOSTEP aparece como entregado.")
            assert (await aviso_de(ia_, "pedido_entregado"))["estado"] == "enviado" and en(await lista_log(), fla) == ["entregados"]
            r = await nadie.get(f"/rastreo/{token}")
            assert r.status_code == 302 and r.headers["location"] == liga_dhl
            ok("al marcarlo entregado sale el aviso de gracias con el video")

            # 2x1 (D): su chat ya existía con +52 (sin el 1) y lo atiende una persona: el aviso va a ese chat y no cambia quién lo atiende.
            DIANA = "+525533334444"
            await sql(f"insert into wa_conversaciones (telefono, nombre, modo, humano_desde) values ('{DIANA}', 'Diana', 'humano', now())")
            assert (await logistica("POST", "revisar", json={"folio": fld, "quien": "Lupita"})).status_code == 200
            # La guía de Lucía (otro cliente) seguía copiada: no se acepta.
            r = await logistica("POST", "enviado", json={"folio": fld, "quien": "Lupita", "paqueteria": "DHL", "guia": "jd0146000062"})
            assert r.status_code == 400 and r.json()["detail"] == (f"Esa guía ya está en el pedido {fla} (de otro cliente): "
                                                                     "revisa que copiaste la guía correcta"), r.text
            r1 = await logistica("POST", "enviado", json={"folio": fld, "quien": "Lupita", "paqueteria": "Estafeta", "guia": "8055241528464720099314"})
            assert r1.status_code == 200 and r1.json()["rastreo_url"] is None, r1.text
            # Se equivocaron de guía antes de que saliera el aviso: el de la guía vieja se cancela y sale solo el de la nueva.
            r = await logistica("POST", "enviado", json={"folio": fld, "quien": "Pepe", "paqueteria": "Estafeta", "guia": "8055241528464720099315"})
            assert r.status_code == 400 and "ya lo marcó enviado Lupita" in r.json()["detail"], r.text   # sin «Corregir guía», no
            r = await logistica("POST", "enviado", json={"folio": fld, "quien": "Pepe", "paqueteria": "Estafeta", "guia": "8055241528464720099315",
                                                         "corregir": True})
            assert r.status_code == 200 and r.json()["guia"] == "8055241528464720099315" and r.json()["enviado_en"] == r1.json()["enviado_en"], r.text
            assert r.json()["enviado_por"] == "Pepe" and r.json()["avisos"]["va_en_camino_mandados"] == 0, r.text
            estados = {x["clave"]: x["estado"] for x in await sql(f"select clave, estado from avisos where pedido = '{id_}'")}
            assert estados == {"8055241528464720099314": "cancelado", "8055241528464720099315": "pendiente"}, estados
            await ya_toca(id_, "pedido_enviado")
            n_antes = len(tw.plantillas)
            await srv.mandar_avisos()
            assert tw.plantillas[n_antes:] == [(DIANA, SID_ENVIADO, {"1": "Diana", "2": f"{fld} y {fld}-2 (2 pares)", "3": "Estafeta",
                                                                     "4": "8055241528464720099315", "5": r.json()["rastreo_token"]})], tw.plantillas
            assert (await conv(DIANA))["modo"] == "humano" and not await sql("select 1 from wa_conversaciones where telefono = '+5215533334444'")
            pagina = await nadie.get(f"/rastreo/{r.json()['rastreo_token']}")
            assert pagina.status_code == 200 and "8055241528464720099315" in pagina.text and "Estafeta" in pagina.text, pagina.text
            assert f"{fld} y {fld}-2 (2 pares)" in pagina.text and "default-src 'none'" in pagina.headers["content-security-policy"]
            for privado in ("Diana", "DIANA", "Juárez", "5533334444", "Centro", "verde"):
                assert privado not in pagina.text, privado
            ok("en un 2x1 el aviso lleva los 2 folios, va al chat que ya existía (+52) y la guía corregida sustituye a la anterior")
            ok("sin liga de la paquetería, /rastreo/<código> muestra la paquetería y la guía, sin datos personales")

            # Errores de Twilio al mandar: uno que no se arregla reintentando → fallido y el chat a una persona; otro → se reintenta.
            ie, iff = "e1000000-0000-0000-0000-000000000006", "f1000000-0000-0000-0000-000000000007"
            fle, flf = await nuevo_pedido(ie, "clasica", "Elena", "5544445555"), await nuevo_pedido(iff, "clasica", "Fer", "5566667777")
            for folio, guia in ((fle, "771200000001"), (flf, "771200000002")):
                assert (await logistica("POST", "revisar", json={"folio": folio, "quien": "Lupita"})).status_code == 200
                assert (await logistica("POST", "enviado", json={"folio": folio, "quien": "Lupita", "paqueteria": "FedEx", "guia": guia})).status_code == 200
            tw.error_plantilla = ErrorDeEnvio("Ese número no tiene WhatsApp.", "63003")
            await ya_toca(ie, "pedido_enviado")
            await srv.mandar_avisos()
            av = await aviso_de(ie, "pedido_enviado")
            assert av["estado"] == "fallido" and av["error"] == "Ese número no tiene WhatsApp." and av["intentos"] == 1, av
            ch = await conv("+5215544445555")
            assert ch["pendiente"] and ch["modo"] == "humano" and f"«va en camino» del pedido {fle}" in ch["motivo"], ch
            msj = await ultimo_mensaje("+5215544445555")
            assert msj["autor"] == "sistema" and msj["envio"] == "failed" and msj["envio_error"] == "Ese número no tiene WhatsApp." and msj["twilio_sid"] is None
            tw.error_plantilla = ErrorDeEnvio("Se llegó al límite de mensajes por segundo. Intenta de nuevo.", "63018")
            await ya_toca(iff, "pedido_enviado")
            await srv.mandar_avisos()
            tw.error_plantilla = None
            av = await aviso_de(iff, "pedido_enviado")
            assert av["estado"] == "pendiente" and av["intentos"] == 1 and "límite" in av["error"], av
            assert (await sql(f"select enviar_desde > now() as despues from avisos where id = {av['id']}"))[0]["despues"]
            assert not await sql("select 1 from wa_conversaciones where telefono = '+5215566667777' and pendiente")
            assert not await sql("select 1 from wa_mensajes where telefono = '+5215566667777'")
            ok("si Twilio no acepta el aviso: con un error definitivo queda fallido y pasa a una persona; si no, se reintenta después")

            # Con el interruptor apagado no sale nada aunque ya toque.
            await panel("PUT", "ajustes/avisos_whatsapp", json={"valor": "no"})
            await ya_toca(iff, "pedido_enviado")
            n_antes = len(tw.plantillas)
            await srv.mandar_avisos()
            assert len(tw.plantillas) == n_antes and (await aviso_de(iff, "pedido_enviado"))["estado"] == "pendiente"
            assert (await lista_log())["avisos"]["encendidos"] is False
            ok("con el interruptor en «no» no se manda ningún aviso")

            # Twilio avisa que el aviso falló ANTES de que el servicio alcanzara a anotar su identificador (pasa cuando
            # Twilio contesta muy rápido): igual queda fallido, el pase dice el folio y se cuenta una sola vez.
            ig = "a2000000-0000-0000-0000-000000000008"
            flg = await nuevo_pedido(ig, "clasica", "Gabriela Prisa", "5577778888")
            assert (await logistica("POST", "revisar", json={"folio": flg, "quien": "Lupita"})).status_code == 200
            assert (await logistica("POST", "enviado", json={"folio": flg, "quien": "Lupita", "paqueteria": "DHL", "guia": "JD0146000777"})).status_code == 200
            av = await aviso_de(ig, "pedido_enviado")
            await sql(f"update avisos set estado = 'enviando', intentos = 1, tomado_en = now() where id = {av['id']}")   # el servicio lo tomó
            GABY = "+5215577778888"
            await srv.base.crear_chat(GABY, "Gabriela Prisa")
            tarea = asyncio.create_task(srv.actualizar_envio("SMprisa1", "failed", "63003"))   # llega el aviso de Twilio…
            await asyncio.sleep(0.5)
            await srv.base.aviso_resultado(int(av["id"]), True, "SMprisa1")                     # …y después el servicio lo anota
            await srv.base.guardar_saliente(GABY, "sistema", "Hola Gabriela, tu pedido va en camino", "SMprisa1", "queued")
            await asyncio.wait_for(tarea, 15)
            av = await aviso_de(ig, "pedido_enviado")
            assert av["estado"] == "fallido" and "no tiene WhatsApp" in av["error"], av
            ch = await conv(GABY)
            assert ch["pendiente"] and ch["modo"] == "humano" and f"«va en camino» del pedido {flg}" in ch["motivo"], ch
            assert (await sql("select envio from wa_mensajes where twilio_sid = 'SMprisa1'"))[0]["envio"] == "failed"
            assert len(await sql(f"select 1 from wa_eventos where telefono = '{GABY}'")) == 1
            ok("si Twilio avisa que el aviso falló antes de que se anotara, igual queda fallido y el pase dice el folio")

            # Si falta el SQL v11, logística lo dice claro; y si falta LOGISTICA_PASSWORD (o es la del panel), la página está apagada.
            await sql("alter function logistica_pedidos(boolean) rename to logistica_pedidos_x")
            try:
                r = await logistica("GET", "pedidos")
                assert r.status_code == 503 and r.json()["detail"] == "Falta ejecutar schema_v11_logistica_avisos.sql en Supabase.", r.text
            finally:
                await sql("alter function logistica_pedidos_x(boolean) rename to logistica_pedidos")
            for clave_log, dice in (("", "falta LOGISTICA_PASSWORD"), (CLAVE, "distinta de PANEL_PASSWORD"), ("corta", "mínimo 10")):
                otra = crear_app(dataclasses.replace(cfg, logistica_clave=clave_log), twilio=TwilioFalso(), cliente_ia=cliente)
                async with httpx.AsyncClient(transport=httpx.ASGITransport(app=otra), base_url="http://127.0.0.1") as x:
                    for metodo, ruta in (("POST", "entrar"), ("GET", "pedidos")):
                        r = await x.request(metodo, "/logistica/api/" + ruta, json={"clave": clave_log} if metodo == "POST" else None,
                                            headers={"Cookie": f"ortostep_logistica={galleta_log}", "X-Logistica": "1"})
                        assert r.status_code == 503 and dice in r.json()["detail"], (clave_log, ruta, r.text)
                    assert (await x.get("/logistica/")).status_code == 200
                    assert (await x.get("/salud")).json()["pagina_logistica"] is False
            ok("sin LOGISTICA_PASSWORD (o igual a la del panel) la página de logística está apagada y lo dice; sin la v11, también")

            # La página de logística: la liga propuesta de cada paquetería y el texto que verá el cliente.
            nombres = ["  maría\tJOSÉ pérez ", "JOSÉ-LUIS", "123 ana", "", "***", "Ma. Guadalupe Hernández", "MA GUADALUPE", "J. Carmen Ruiz",
                       "Dr. Juan Pérez", "Sra María López", "Lic. José Luis", "Ma. de la Luz", "José Ma.", "Ma.", "Lu", "o'connor smith", "ñandú"]
            r = probar_en_node("const NOMBRES = " + json.dumps(nombres) + ";\n" +
                               funciones_de("logistica", "const TITULOS =", "primerNombre") + "\nconsole.log(JSON.stringify(NOMBRES.map(primerNombre)));")
            en_base = [(await sql("select aviso_primer_nombre('" + n.replace("'", "''") + "') as n"))[0]["n"] for n in nombres]
            assert r == en_base == ["María", "José-Luis", "Ana", "cliente", "cliente", "Guadalupe", "Guadalupe", "Carmen", "Juan", "María", "José",
                                    "Luz", "José", "Ma", "Lu", "O'Connor", "Ñandú"], (r, en_base)
            ok("la página de logística saca el primer nombre igual que la base (sin «Ma.», «J.» ni «Sra»)")
            # De noche la página no promete «unos minutos después»: dice cuándo sale (los avisos salen de 9:00 a 20:00).
            r = probar_en_node(funciones_de("logistica", "const MX =", "fecha", "hora", "diaYHora", "siguienteHorario", "cuandoLlega") + """
                const fuera = ['2030-01-01T13:00:00-06:00', '2030-01-01T09:00:00-06:00', '2030-01-01T20:00:00-06:00', '2030-01-01T20:01:00-06:00',
                               '2030-01-01T23:30:00-06:00', '2030-01-02T05:00:00Z'].map((t) => siguienteHorario(new Date(t)));
                const hoy = new Date(Date.now() + 60000).toISOString();
                console.log(JSON.stringify({ fuera, hoy: diaYHora(hoy).startsWith('hoy a las '), otro: diaYHora('2030-01-05T15:00:00Z'),
                                             llega: [5, 30].map(cuandoLlega) }));""")
            assert r["fuera"] == ["", "", "", "mañana a las 9:00", "mañana a las 9:00", "mañana a las 9:00"], r["fuera"]
            assert r["hoy"] and r["otro"] == "el 5 ene a las 09:00", r
            assert all(x in ("unos 5 minutos después", "unos 30 minutos después") or x.endswith("(de noche no se mandan: salen de 9:00 a 20:00)")
                       for x in r["llega"]), r["llega"]
            ok("de noche la página de logística dice a qué hora sale el WhatsApp (a las 9:00), no «unos minutos después»")
            r = probar_en_node(funciones_de("logistica", "const LIGAS_DE_RASTREO =", "const GUIA =", "ligaPropuesta", "const TITULOS =", "primerNombre",
                                            "const PLANTILLAS =", "const llenar =", "faltantes", "const CONOCIDOS =", "direccionLineas",
                                            "const limpiarNombre =") + """
                console.log(JSON.stringify({
                  ligas: [['DHL', 'JD0146000062'], ['FedEx', '7712 34'], ['Redpack', 'ABC1234'], ['Otra', 'ABC1234'], ['UPS', '1Z999AA10123456784'],
                          ['DHL', 'GUÍA12']].map(([p, g]) => ligaPropuesta(p, g)),
                  nombres: ['  maría\\tJOSÉ pérez ', 'JOSÉ-LUIS', '123 ana', '', '***'].map(primerNombre),
                  texto: llenar(PLANTILLAS.pedido_enviado, { 1: 'Ana', 2: 'OS-1', 3: 'DHL', 4: 'JD01', 5: 'x' }),
                  direccion: direccionLineas({ calle: 'Pino 5', colonia: 'Centro', cp: '06000', ciudad: 'CDMX', estado: 'CDMX', referencias: 'Casa azul',
                                               interior: '3B', raro: { x: 1 } }),
                  faltan: [faltantes({ nombre: 'Ana', whatsapp: '5512345678', direccion: { calle: 'Pino 5', colonia: 'Centro', cp: '06000', ciudad: 'X', estado: 'Y' } }),
                           faltantes({ nombre: ' ', whatsapp: '55123', direccion: { calle: 'Pino', cp: '600' } })]
                }));""")
            assert r["ligas"] == ["https://www.dhl.com/mx-es/home/rastreo.html?submit=1&tracking-id=JD0146000062", "", "", "",
                                  "https://www.ups.com/track?loc=es_MX&tracknum=1Z999AA10123456784&requester=ST/trackdetails", ""], r["ligas"]
            assert r["nombres"] == ["María", "José-Luis", "Ana", "cliente", "cliente"], r["nombres"]
            assert r["texto"].startswith("Hola Ana, tu pedido OS-1 de ORTOSTEP ya va en camino con DHL. Tu número de guía es JD01.")
            assert r["direccion"] == ["Pino 5", "Col. Centro", "CP 06000, CDMX, CDMX", "interior: 3B", "Referencias: Casa azul"], r["direccion"]
            assert r["faltan"] == [[], ["colonia", "ciudad", "estado", "el código postal no tiene 5 números", "la calle no trae número", "nombre",
                                        "el teléfono no tiene 10 números"]], r["faltan"]
            ok("la página de logística propone la liga oficial de rastreo, avisa si falta algo de la dirección y muestra el mensaje como la base")

            # ---------- Pedidos de Amazon (schema_v12) ----------
            AMZ1, AMZ2 = "702-1234567-1234567", "701-7654321-7654321"
            pide_amz = {"amazon_pedido": AMZ1, "producto": "clasica", "quien": "Lupita"}
            for metodo, ruta in (("POST", "amazon/codigo"), ("GET", "amazon/codigos")):
                cuerpo = pide_amz if metodo == "POST" else None
                assert (await nadie.request(metodo, "/logistica/api/" + ruta, headers={"X-Logistica": "1"}, json=cuerpo)).status_code == 401, ruta
                for galleta in (f"ortostep_logistica={galleta_panel}", f"ortostep_panel={galleta_panel}"):
                    r = await nadie.request(metodo, "/logistica/api/" + ruta, headers={"X-Logistica": "1", "Cookie": galleta}, json=cuerpo)
                    assert r.status_code == 401, (ruta, galleta, r.text)
            assert (await log_c.post("/logistica/api/amazon/codigo", json=pide_amz)).status_code == 403   # sin la cabecera X-Logistica
            assert not await sql("select 1 from cupones where amazon_pedido is not null")
            ok("los códigos de Amazon piden la sesión de logística y su cabecera (la sesión del panel no sirve)")

            for cambio, dice in (({"amazon_pedido": "  "}, "Escribe el número de pedido de Amazon (por ejemplo 702-1234567-1234567)"),
                                 ({"amazon_pedido": "702-123456-1234567"}, "El número de pedido de Amazon tiene 17 números"),
                                 ({"amazon_pedido": "702-1234567-12345678"}, "El número de pedido de Amazon tiene 17 números"),
                                 ({"producto": "sandalia"}, "La plantilla debe ser clasica (Plantilla Clásica) o deportiva"),
                                 ({"producto": ""}, "La plantilla debe ser clasica"),
                                 ({"quien": " "}, "Escribe tu nombre"), ({"quien": "x" * 61}, "Tu nombre puede tener hasta 60 letras")):
                r = await logistica("POST", "amazon/codigo", json={**pide_amz, **cambio})
                assert r.status_code == 400 and r.json()["detail"].startswith(dice), (cambio, r.text)
            assert not await sql("select 1 from cupones where amazon_pedido is not null")
            ok("crear el código de Amazon explica cada error (número, plantilla, nombre) y no crea nada")

            r = await logistica("POST", "amazon/codigo", json={"amazon_pedido": " #702 1234567 1234567 ", "producto": "Plantilla Clásica",
                                                               "quien": " Lupita "})
            assert r.status_code == 200, r.text
            c1 = r.json()
            assert (c1["amazon_pedido"], c1["producto"], c1["nuevo"], c1["usado"], c1["folio"]) == (AMZ1, "clasica", True, False, None), c1
            assert re.fullmatch(r"AMZ[A-HJKMNP-Z2-9]{10}", c1["codigo"]) and c1["liga"] == "https://ortostep.com.mx/?codigo=" + c1["codigo"], c1
            assert c1["mensaje"] == mensaje_amazon(c1["liga"], "clasica", AMZ1) and c1["liga"] in c1["mensaje"], c1["mensaje"]
            assert c1["mensaje"].startswith(f"Hola,\n\nPedido de Amazon {AMZ1}: para hacer tu Plantilla Clásica a tu medida"), c1["mensaje"]
            assert c1["recordatorio"] == recordatorio_amazon(c1["liga"], "clasica", AMZ1) and f"Pedido de Amazon {AMZ1}: te recordamos" in c1["recordatorio"]
            # Otra vez (otra persona, sin guiones): el mismo código, no otro. Con la otra plantilla: error y nada cambia.
            r = await logistica("POST", "amazon/codigo", json={"amazon_pedido": "70212345671234567", "producto": "clasica", "quien": "Pepe"})
            assert r.status_code == 200 and r.json()["codigo"] == c1["codigo"] and r.json()["nuevo"] is False, r.text
            assert r.json()["mensaje"] == c1["mensaje"] and r.json()["usado"] is False
            r = await logistica("POST", "amazon/codigo", json={**pide_amz, "producto": "deportiva", "quien": "Pepe"})
            assert r.status_code == 400 and r.json()["detail"].startswith(f"El pedido de Amazon {AMZ1} ya tiene su código para Plantilla Clásica."), r.text
            assert await sql(f"select codigo, producto, creado_por, usos_max, vence from cupones where amazon_pedido = '{AMZ1}'") == [
                {"codigo": c1["codigo"], "producto": "clasica", "creado_por": "Lupita", "usos_max": 1, "vence": None}]
            c2 = (await logistica("POST", "amazon/codigo", json={"amazon_pedido": AMZ2, "producto": "deportiva", "quien": "Pepe"})).json()
            assert c2["nuevo"] and c2["codigo"] != c1["codigo"] and f"Pedido de Amazon {AMZ2}: para hacer tu Plantilla Deportiva" in c2["mensaje"], c2
            ok("el código de Amazon se crea una sola vez por pedido: pedirlo otra vez da el mismo, y con la otra plantilla no se deja")

            r = await logistica("GET", "amazon/codigos")
            assert r.status_code == 200, r.text
            codigos_amz = r.json()["codigos"]
            assert [x["amazon_pedido"] for x in codigos_amz] == [AMZ2, AMZ1], codigos_amz   # el más nuevo primero
            x1 = codigos_amz[1]
            assert (x1["codigo"], x1["producto"], x1["quien"], x1["activo"], x1["usado"], x1["folio"], x1["estado_pedido"], x1["usado_en"]) == (
                c1["codigo"], "clasica", "Lupita", True, False, None, None, None), x1
            assert x1["liga"] == c1["liga"] and x1["mensaje"] == c1["mensaje"] and x1["recordatorio"] == c1["recordatorio"] and x1["creado"], x1
            ok("la lista de códigos de Amazon dice cuáles siguen sin usar, con su liga y el mensaje para el comprador")

            # El comprador hace su escaneo con el código (en minúsculas, y aunque la página mande 2x1): pedido de Amazon, $0, 1 par.
            await panel("PUT", "ajustes/avisos_whatsapp", json={"valor": "si"})   # encendidos: aun así, nada para Amazon
            iz, ih = "a3000000-0000-0000-0000-000000000009", "a4000000-0000-0000-0000-00000000000a"
            ZOE, HUGO = "+5215590001111", "+5215591112222"
            flz = await nuevo_pedido(iz, "clasica", "Zoe Amazon", "5590001111", segundo="clasica", pagado=False, cupon=c1["codigo"].lower())
            flh = await nuevo_pedido(ih, "deportiva", "Hugo Página", "5591112222")
            l = await lista_log()
            z, h = ficha(l, flz), ficha(l, flh)
            assert (z["canal"], z["amazon_pedido"], z["pares"], z["segundo"], z["pago"], z["total_mxn"]) == ("amazon", AMZ1, 1, None, "cortesia", 0), z
            assert (h["canal"], h["amazon_pedido"]) == ("pagina", None) and en(l, flz) == en(l, flh) == ["por_revisar"], h
            assert all(x["canal"] == "pagina" and x["amazon_pedido"] is None for s in ("por_revisar", "listos_para_guia", "en_camino", "entregados")
                       for x in l[s] if x["folio"] != flz), l
            r = await logistica("POST", "amazon/codigo", json={**pide_amz, "quien": "Pepe"})
            assert (r.json()["usado"], r.json()["folio"], r.json()["liga"], r.json()["mensaje"], r.json()["nuevo"]) == (True, flz, None, None, False), r.text
            ok("el pedido hecho con el código de Amazon llega a logística con canal «amazon» y su número (1 par, $0); los demás, «pagina»")

            # El Resumen del panel no lo cuenta como cortesía sino como pedido de Amazon, y el asistente sabe que es de Amazon.
            t = await tablero(1)
            assert t["pedidos"]["amazon"] == 1 and t["pedidos"]["cortesias"] == await uno(
                "select count(*) from pedidos where gratis and canal <> 'amazon' and not de_prueba and pedido_principal is null "
                "and creado >= (now() at time zone 'America/Mexico_City')::date::timestamp at time zone 'America/Mexico_City'"), t["pedidos"]
            pago_de = {x["folio"]: x["pago"] for x in t["ultimos_pedidos"]}
            assert pago_de[flz] == "amazon" and pago_de[flh] != "amazon", pago_de
            del_bot = await srv.base.pedidos_de(ZOE)
            assert [(x["folio"], x["canal"]) for x in del_bot] == [(flz, "amazon")], del_bot
            assert describir_pedidos(del_bot)[0]["que_decir"].startswith("Lo compró en Amazon México"), describir_pedidos(del_bot)
            assert [x["canal"] for x in await srv.base.pedidos_de(HUGO)] == ["pagina"]
            ok("el Resumen cuenta el pedido de Amazon aparte (no como cortesía) y el asistente sabe que se compró en Amazon")

            # Logística lo revisa, lo marca enviado (guía de la etiqueta de Amazon) y entregado: nunca nace un aviso por WhatsApp.
            # Un pedido de la página que va igual sí lleva los suyos.
            for folio, guia in ((flz, "MX0123456789"), (flh, "JD0146000555")):
                assert (await logistica("POST", "revisar", json={"folio": folio, "quien": "Lupita"})).status_code == 200
                r = await logistica("POST", "enviado", json={"folio": folio, "quien": "Lupita", "paqueteria": "Amazon" if folio == flz else "DHL",
                                                             "guia": guia})
                assert r.status_code == 200 and r.json()["seccion"] == "en_camino", r.text
                if folio == flz:
                    assert (r.json()["canal"], r.json()["amazon_pedido"], r.json()["paqueteria"]) == ("amazon", AMZ1, "Amazon"), r.text
                    assert r.json()["avisos"]["pedido_enviado"] is None and r.json()["avisos"]["va_en_camino_mandados"] == 0, r.text
            assert not await sql(f"select 1 from avisos where pedido = '{iz}'")
            assert (await aviso_de(ih, "pedido_enviado"))["estado"] == "pendiente"
            await ya_toca(ih, "pedido_enviado")
            n_antes = len(tw.plantillas)
            await srv.mandar_avisos()
            mandados_a = [x[0] for x in tw.plantillas[n_antes:]]
            assert HUGO in mandados_a and ZOE not in mandados_a, mandados_a
            for folio in (flz, flh):
                r = await logistica("POST", "entregado", json={"folio": folio, "quien": "Pepe"})
                assert r.status_code == 200 and r.json()["seccion"] == "entregados", r.text
            assert not await sql(f"select 1 from avisos where pedido = '{iz}'") and (await aviso_de(ih, "pedido_entregado"))["estado"] == "pendiente"
            await ya_toca(ih, "pedido_entregado")
            n_antes = len(tw.plantillas)
            await srv.mandar_avisos()
            assert HUGO in [x[0] for x in tw.plantillas[n_antes:]] and ZOE not in [x[0] for x in tw.plantillas], tw.plantillas[n_antes:]
            assert not await sql(f"select 1 from wa_mensajes where telefono = '{ZOE}'") and not await sql(f"select 1 from wa_conversaciones where telefono = '{ZOE}'")
            z = ficha(await lista_log(), flz)
            assert z["avisos"] == {"va_en_camino_mandados": 0, "pedido_enviado": None, "pedido_entregado": None}, z["avisos"]
            ok("un pedido de Amazon se revisa, se envía y se entrega sin ningún aviso por WhatsApp (con los avisos encendidos); "
               "los de la página sí salen")

            # Si alguien vuelve a ejecutar la v11 después de la v12, la base podría dar un aviso de un pedido de Amazon: el
            # servicio pregunta cuáles son de Amazon (amazon_avisos_descartar) y no lo manda.
            await sql("alter table avisos disable trigger avisos_sin_amazon")
            try:
                await sql(f"insert into avisos (pedido, tipo, clave, telefono, variables, enviar_desde) values ('{iz}', 'pedido_entregado', "
                          f"'v11-otra-vez', '{ZOE}', '{{\"1\": \"Zoe\"}}', now() - interval '1 minute')")
            finally:
                await sql("alter table avisos enable trigger avisos_sin_amazon")
            n_antes = len(tw.plantillas)
            await srv.mandar_avisos()
            assert ZOE not in [x[0] for x in tw.plantillas], tw.plantillas[n_antes:]
            assert [(a["estado"], a["error"]) for a in await sql(f"select estado, error from avisos where pedido = '{iz}'")] == [
                ("cancelado", "Pedido de Amazon: Amazon le avisa al comprador")]
            await sql(f"delete from avisos where pedido = '{iz}'")
            ok("aunque la base diera un aviso de un pedido de Amazon (la v11 otra vez), el servicio no lo manda y queda cancelado")

            x1 = next(x for x in (await logistica("GET", "amazon/codigos")).json()["codigos"] if x["amazon_pedido"] == AMZ1)
            assert (x1["usado"], x1["folio"], x1["estado_pedido"], x1["liga"], x1["mensaje"]) == (True, flz, "entregado", None, None), x1
            assert x1["usado_en"]
            for dias, estado in (("1", 200), ("3650", 200), ("0", 400), ("3651", 400), ("9999", 400), ("treinta", 400)):
                r = await logistica("GET", f"amazon/codigos?dias={dias}")
                assert r.status_code == estado, (dias, r.text)
                if estado == 400:
                    assert r.json()["detail"] == "Periodo no válido: de 1 a 3650 días", (dias, r.text)
            # Un código apagado (Amazon canceló el pedido) ya no da liga ni mensaje, y pedirlo otra vez lo explica.
            await sql(f"select apagar_cortesia('{c2['codigo']}')")
            x2 = next(x for x in (await logistica("GET", "amazon/codigos")).json()["codigos"] if x["amazon_pedido"] == AMZ2)
            assert (x2["activo"], x2["usado"], x2["liga"], x2["mensaje"]) == (False, False, None, None), x2
            r = await logistica("POST", "amazon/codigo", json={"amazon_pedido": AMZ2, "producto": "deportiva", "quien": "Pepe"})
            assert r.status_code == 400 and r.json()["detail"].startswith(f"El código del pedido de Amazon {AMZ2} está apagado o venció"), r.text
            ok("la lista de códigos de Amazon dice con qué folio se usó cada uno y en qué va el pedido; un código apagado ya no da mensaje")

            # Sin el SQL v12, la pestaña de Amazon dice qué falta y lo demás de logística sigue igual.
            await sql("alter function amazon_crear_codigo(text, text, text) rename to amazon_crear_codigo_x")
            await sql("alter function amazon_codigos(integer) rename to amazon_codigos_x")
            try:
                for metodo, ruta, cuerpo in (("POST", "amazon/codigo", pide_amz), ("GET", "amazon/codigos", None)):
                    r = await logistica(metodo, ruta, json=cuerpo)
                    assert r.status_code == 503 and r.json()["detail"] == "Falta ejecutar schema_v12_amazon.sql en Supabase.", (ruta, r.text)
                assert (await logistica("GET", "pedidos")).status_code == 200
            finally:
                await sql("alter function amazon_crear_codigo_x(text, text, text) rename to amazon_crear_codigo")
                await sql("alter function amazon_codigos_x(integer) rename to amazon_codigos")
            ok("sin el SQL v12, crear o ver códigos de Amazon dice «Falta ejecutar schema_v12_amazon.sql» y lo demás sigue funcionando")

            # Lo que hace la página con esos datos (sin navegador): el número, la búsqueda y el estado de cada código.
            r = probar_en_node(funciones_de("logistica", "numeroAmazon", "const esAmazon =", "coincideCodigo", "const MX =", "fecha",
                                            "const ESTADOS =", "const estadoPedido =", "estadoCodigo", "diasDesde", "const DIAS_PARA_RECORDAR =",
                                            "coincide") + """
                const c = { amazon_pedido: '702-1234567-1234567', codigo: 'AMZABCDEFGH23', folio: 'OS-261221-ABCDE', quien: 'Lupita' };
                const p = { folio: 'OS-1', nombre: 'Zoe', whatsapp: '5590001111', canal: 'amazon', amazon_pedido: '702-1234567-1234567' };
                console.log(JSON.stringify({
                  numeros: ['702-1234567-1234567', ' 702 1234567 1234567 ', '#70212345671234567', '702-123456-1234567', '', null,
                            '7021234567123456789'].map(numeroAmazon),
                  amazon: [{ canal: 'amazon' }, { canal: 'pagina' }, {}, null].map(esAmazon),
                  codigos: ['', '1234567', 'amzabc', 'os-261221', 'lupita', '9999', 'zz'].map((q) => coincideCodigo(c, q)),
                  pedidos: ['702-1234567', '70212345', '9999', 'zoe'].map((q) => coincide(p, q)),
                  estados: [{ usado: true, folio: 'OS-1', estado_pedido: 'enviado', usado_en: null }, { usado: false, activo: false },
                            { usado: false, activo: true, liga: null }, { usado: false, activo: true, liga: 'https://x' }].map(estadoCodigo)
                }));""")
            assert r["numeros"] == [AMZ1, AMZ1, AMZ1, "", "", "", ""], r["numeros"]
            assert r["amazon"] == [True, False, False, False] and r["codigos"] == [True, True, True, True, True, False, False], r
            assert r["pedidos"] == [True, True, False, True], r["pedidos"]
            assert [x[:2] for x in r["estados"]] == [["Usado", "usado"], ["Apagado", "apagado"], ["Vencido", "apagado"], ["Sin usar", "sin-usar"]], r
            assert r["estados"][0][2] == "Ya hizo su escaneo: pedido OS-1 (enviado).", r["estados"]
            assert not any(w in x[2].lower() for x in r["estados"] for w in ("dolor", "médic", "pacient", "diagnóstic", "cupón")), r["estados"]
            ok("la página de logística acomoda el número de Amazon, lo encuentra al buscar y dice el estado de cada código")
        finally:
            await log_c.aclose()
            await nadie.aclose()

        # ---------- Doctores (schema_v13): la página como anónimo, el dueño en el panel ----------
        dr = await crear_doctor("Dra. Laura Prueba", "laura@ejemplo.mx", "5512340021", aprobar=False)
        r = (await panel("GET", "doctores")).json()
        assert [d["estado"] for d in r["doctores"]] == ["pendiente"] and r["precios"] == {"clasica": None, "deportiva": None}, r
        for metodo, ruta, cuerpo in (("GET", "doctores", None), ("POST", f"doctores/{dr['id']}/decidir", {"accion": "aprobar"}),
                                     ("POST", f"doctores/pedidos/{dr['id']}/receta", {"accion": "aceptar"}),
                                     ("GET", f"doctores/pedidos/{dr['id']}/archivo/receta-a1", None)):
            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_APP}") as otro:   # sin la contraseña del panel
                assert (await otro.request(metodo, "/panel/api/" + ruta, json=cuerpo, headers={"X-Panel": "1"})).status_code == 401, ruta
        assert (await c.post(f"/panel/api/doctores/{dr['id']}/decidir", json={"accion": "aprobar"})).status_code == 403   # sin la cabecera
        assert (await panel("POST", f"doctores/{dr['id']}/decidir", json={"accion": "borrar"})).status_code == 400
        assert (await panel("POST", "doctores/no-es-un-id/decidir", json={"accion": "aprobar"})).status_code == 422
        r2 = await panel("POST", f"doctores/{dr['id']}/decidir", json={"accion": "aprobar", "version": "otra"})
        assert r2.status_code == 400 and "cambiaron mientras los revisabas" in r2.json()["detail"], r2.text
        r = await panel("PUT", "ajustes/doctor_precio_clasica", json={"valor": "mil"})
        assert r.status_code == 400 and "precio de doctor" in r.json()["detail"], r.text
        r = await panel("PUT", "ajustes/doctor_precio_clasica", json={"valor": "$1,000 "})
        assert r.status_code == 200 and r.json()["valor"] == "1000", r.text
        dr = await crear_doctor("Dra. Laura Prueba", "laura@ejemplo.mx", "5512340021", registrar=False)
        ok("el panel aprueba doctores y pone su precio; sin la contraseña del panel no se puede")

        pid = str(uuid.uuid4())
        for nombre, tipo, datos in ((f"doctores/{pid}/receta-a1.pdf", "application/pdf", b"%PDF-1.4 prueba"), (f"doctores/{pid}/pie-b2.jpg", "image/jpeg", b"<script>no soy foto</script>")):
            assert (await web.post(f"/storage/v1/object/expedientes/{nombre}", content=datos, headers={"Content-Type": tipo})).status_code == 200
        assert (await web.post(f"/storage/v1/object/expedientes/doctores/{pid}/x.html", content=b"x", headers={"Content-Type": "text/html"})).status_code == 400
        assert (await web.get(f"/storage/v1/object/authenticated/expedientes/doctores/{pid}/receta-a1.pdf")).status_code == 400   # la página no los lee
        r = await anon("doctor_crear_pedido", p_token=dr["token"], p_id=pid, p_producto="clasica", p_datos=pedido_doctor("Cliente <b>De Prueba</b>"),
                       p_archivos={"receta-a1": f"doctores/{pid}/receta-a1.pdf", "pie-b2": f"doctores/{pid}/pie-b2.jpg"})
        assert r["etapa"] == "por_pagar" and r["total"] == 1000, r
        r = await panel("GET", f"doctores/pedidos/{pid}/archivo/receta-a1")
        assert r.status_code == 200 and r.content == b"%PDF-1.4 prueba" and r.headers["content-type"] == "application/pdf", r.text
        assert r.headers["content-disposition"].startswith("inline") and r.headers["cache-control"] == "no-store"
        r = await panel("GET", f"doctores/pedidos/{pid}/archivo/pie-b2")
        assert r.headers["content-type"] == "image/jpeg" and r.headers["x-content-type-options"] == "nosniff"   # nunca se abre como página
        for malo in ("receta-zz", "..%2f..%2fx", "otra-a1", "RECETA-a1"):
            assert (await panel("GET", f"doctores/pedidos/{pid}/archivo/{malo}")).status_code == 404, malo
        r = (await panel("GET", "doctores")).json()
        assert [(p["paso"], p["cliente"]["nombre"], len(p["archivos"])) for p in r["pedidos"]] == [("por_revisar", "Cliente <b>De Prueba</b>", 2)], r["pedidos"]
        ok("la receta sube desde la página y solo se abre en el panel, como foto o PDF")

        async def version(id_p):
            return next(p["version"] for p in (await panel("GET", "doctores")).json()["pedidos"] if p["id"] == id_p)
        leida = await version(pid)
        r = await panel("POST", f"doctores/pedidos/{pid}/receta", json={"accion": "devolver", "nota": " ", "version": leida})
        assert r.status_code == 400 and "qué debe corregir" in r.json()["detail"], r.text
        suya = (await anon("doctor_inicio", p_token=dr["token"]))["pedidos"][0]["version"]
        await anon("doctor_corregir_pedido", p_token=dr["token"], p_id=pid, p_datos={**pedido_doctor("Cliente <b>De Prueba</b>"), "talla": "26"}, p_archivos=None, p_version=suya)
        for vieja in (leida, None):   # el doctor la cambió después de que la leyeron en el panel
            r = await panel("POST", f"doctores/pedidos/{pid}/receta", json={"accion": "aceptar", "version": vieja})
            assert r.status_code == 400 and "cambió mientras lo revisabas" in r.json()["detail"], r.text
        r = await panel("POST", f"doctores/{dr['id']}/decidir", json={"accion": "whatsapp", "nota": "123"})
        assert r.status_code == 400 and "10 números" in r.json()["detail"], r.text
        r = await panel("POST", f"doctores/{dr['id']}/decidir", json={"accion": "whatsapp", "nota": "55 1234 0021"})
        assert r.status_code == 400 and "ya es el WhatsApp" in r.json()["detail"], r.text
        for tel in ("55 1234 0029", "55 1234 0021"):
            r = await panel("POST", f"doctores/{dr['id']}/decidir", json={"accion": "whatsapp", "nota": tel})
            assert r.status_code == 200 and r.json()["whatsapp"] == tel.replace(" ", "") and r.json()["liga"] is None, r.text
        ok("nadie acepta en el panel una receta que el doctor cambió después; el WhatsApp mal escrito se corrige")
        r = await panel("POST", f"doctores/pedidos/{pid}/receta", json={"accion": "aceptar", "version": await version(pid)})
        assert r.status_code == 200 and r.json()["estado"] == "esperando_receta" and r.json()["pagado"] is False, r.text
        folio_dr = r.json()["folio"]
        await sql(f"select marcar_pagado('{folio_dr}', 'transferencia', 'x')")
        assert (await sql(f"select estado from pedidos where id = '{pid}'"))[0]["estado"] == "nuevo"
        await sql(f"update pedidos set estado = 'stl_listo' where id = '{pid}'")
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{P_APP}", timeout=20) as lo:
            assert (await lo.post("/logistica/api/entrar", json={"clave": CLAVE_LOG})).status_code == 200
            revisar = {"folio": folio_dr, "quien": "Lupita"}
            r = await lo.post("/logistica/api/revisar", json=revisar, headers={"X-Logistica": "1"})
            assert r.status_code == 400 and "ya lleva la receta" in r.json()["detail"], r.text
            assert (await panel("POST", f"doctores/pedidos/{pid}/receta", json={"accion": "aplicada", "version": await version(pid)})).status_code == 200
            r = await lo.post("/logistica/api/revisar", json=revisar, headers={"X-Logistica": "1"})
            assert r.status_code == 200, r.text
            p = next(x for x in (await lo.get("/logistica/api/pedidos")).json()["listos_para_guia"] if x["folio"] == folio_dr)
            assert p["canal"] == "doctor" and p["nombre"] == "Dra. Laura Prueba" and p["direccion"]["recibe"] == "Pedro Recibe", p
        ok("un pedido de doctor pasa a diseño ya pagado y aceptado, y a logística cuando el diseño lleva la receta")

        antes = len(peticiones)
        await escribe("+5215512340021", "¿cómo va mi pedido?")
        await hasta(lambda: len(peticiones) >= antes + 2, "consultar el pedido del doctor")
        todo = json.dumps(peticiones[antes:], ensure_ascii=False)
        assert folio_dr in todo and "Lo pidió como doctor" in todo and "doctor_precio" not in todo and "1,000" not in todo, todo[-1500:]
        ok("el asistente sabe que es un pedido de doctor y nunca recibe los precios de doctor")

        # Cancelar desde el panel (schema_v14): solo antes de entrar a diseño y con lo que se leyó.
        pid2 = str(uuid.uuid4())
        folio2 = (await anon("doctor_crear_pedido", p_token=dr["token"], p_id=pid2, p_producto="clasica", p_datos=pedido_doctor("Quiere Cancelar"), p_archivos={}))["folio"]
        r = await panel("POST", f"doctores/pedidos/{pid2}/receta", json={"accion": "cancelar", "version": "otra"})
        assert r.status_code == 400 and "cambió mientras lo revisabas" in r.json()["detail"], r.text
        r = await panel("POST", f"doctores/pedidos/{pid}/receta", json={"accion": "cancelar", "version": await version(pid)})
        assert r.status_code == 400 and "ya entró a diseño" in r.json()["detail"], r.text
        r = await panel("POST", f"doctores/pedidos/{pid2}/receta", json={"accion": "cancelar", "version": await version(pid2)})
        assert r.status_code == 200 and (r.json()["estado"], r.json()["pagado"]) == ("cancelado", False), r.text
        assert [p["id"] for p in (await panel("GET", "doctores")).json()["pedidos"]] == [pid]
        ok("el dueño cancela un pedido de doctor desde el panel, solo si no ha entrado a diseño")

        # Pagos por revisar, de cualquier pedido: el de un doctor que ya estaba pagado a mano y el de uno cancelado (el 2x1 de Ana).
        assert (await panel("GET", "pagos-por-revisar")).json() == []
        await sql(f"update pedidos set estado = 'cancelado' where id = '{pa}'")
        fa = await uno(f"select folio from pedidos where id = '{pa}'")
        for id_p, fp, prov, orden, total in ((pid, folio_dr, "mercadopago", "ORDPRUEBA1", 1000), (pa, fa, "paypal", "PPPRUEBA2", total_a)):
            await sql(f"insert into pagos (pedido, proveedor, prueba, orden, monto_mxn, estado) values ('{id_p}', '{prov}', false, '{orden}', {total}, 'pendiente')")
            assert (await uno(f"select pago_aplicar('{orden}', 'pagado', '{fp}', 'MXN', {total}, {total})"))["resultado"] == "revisar"
        r = (await panel("GET", "pagos-por-revisar")).json()
        assert [(x["folio"], x["nombre"]) for x in r] == [(folio_dr, "Dra. Laura Prueba"), (fa, "ANA LÓPEZ")], r
        assert "ya estaba marcado como pagado a mano" in r[0]["pago"] and "pagó un pedido cancelado" in r[1]["pago"], r
        assert (await panel("GET", "tablero?dias=7")).status_code == 200
        await sql(f"select marcar_pagado('{folio_dr}', 'mercadopago', 'ORDPRUEBA1')")
        assert [x["folio"] for x in (await panel("GET", "pagos-por-revisar")).json()] == [fa]
        await sql("alter view panel_pagos rename to panel_pagos_x")
        assert (await panel("GET", "pagos-por-revisar")).status_code == 502 and (await panel("GET", "tablero?dias=7")).status_code == 200
        await sql("alter view panel_pagos_x rename to panel_pagos")
        ok("el panel dice qué pagos hay que revisar, de cualquier pedido, y se quitan solos al resolverlos")

        js = probar_en_node(funciones_del_panel("const dineroDe =", "vaEn", "const otroRegistro =", "const pideAcceso =", "const queRevisar =") + """
            const nota = 'El 24/12/2026 se registró otra vez. Antes escribió: WhatsApp 5500000001.\\nEl 24/12/2026 se registró otra vez con el WhatsApp 5500000002.'
              + '\\nEl 25/12/2026 se registró otra vez con el WhatsApp 5500000003.', d = { estado: 'aprobado', tiene_clave: false, nota };
            console.log(JSON.stringify({
              dinero: [{ pagado: true, pago: 'en_proceso' }, { pago: 'en_proceso' }, { pago: 'en_revision' }, { pago: null }, {}].map(dineroDe),
              va: [{ estado: 'nuevo' }, { estado: 'ficha_lista' }, { estado: 'stl_listo' }, { estado: 'en_produccion' }, { estado: 'enviado', paqueteria: 'DHL', guia: 'JD1' }, { estado: 'enviado' }].map(vaEn),
              otro: [d, { nota: null }, {}, { nota: nota.split('\\n')[0] }].map((x) => otroRegistro(x) || ''),
              pide: [d, { ...d, tiene_clave: true }, { ...d, estado: 'rechazado' }, { ...d, nota: null }].map(pideAcceso),
              revisar: queRevisar('REVISAR: mercadopago ORD1: pagó dos veces. Devuelve este cobro, no el otro')
            }));""")
        assert js["dinero"] == ["Pagado", "Pago en proceso", "Pago por revisar", "Sin pagar", "Sin pagar"], js
        assert js["va"] == ["en diseño", "en diseño", "en fabricación", "en fabricación", "enviado por DHL, guía JD1", "enviado"], js
        assert js["otro"] == ["5500000003", "", "", ""] and js["pide"] == [True, False, False, False], js
        assert js["revisar"] == "Mercado Pago, orden ORD1: pagó dos veces. Devuelve este cobro, no el otro", js
        ok("el panel dice en qué va el pago y el pedido de un doctor, y nota a quien se registró otra vez (también sin la v14)")

        # ---------- Sin base de datos ----------
        nodo.kill()
        nodo.wait()
        r = await escribe(ANA, "¿hay alguien?")
        assert r.status_code == 200 and "unos minutos" in r.text
        ok("si la base no responde, le pide al cliente intentar más tarde")
        print("\nTodo correcto. No se envió ningún mensaje real.")
    finally:
        nodo.kill()
        for s, t in ((s_app, t_app), (s_ia, t_ia)):
            if s:
                s.should_exit = True
                try:
                    await asyncio.wait_for(t, 15)
                except (TimeoutError, asyncio.CancelledError):
                    pass
        await c.aclose()
        await bd.aclose()
        await web.aclose()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    logging.getLogger("ortostep").setLevel(logging.CRITICAL if "--servir" not in sys.argv else logging.INFO)
    try:
        asyncio.run(principal("--servir" in sys.argv))
    except KeyboardInterrupt:
        pass
