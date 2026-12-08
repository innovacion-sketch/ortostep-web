"""Prueba completa sin mandar nada: el servicio real + los SQL reales (Postgres embebido) +
un Twilio y un Claude simulados.

Uso (en la carpeta whatsapp):
    cd ../supabase/pruebas && npm install && cd ../../whatsapp
    .venv/Scripts/python tests/test_integracion.py
Con --servir deja todo abierto en http://127.0.0.1:8123/panel/ (contraseña: panel-de-prueba) para ver el panel.
"""
import asyncio
import json
import logging
import subprocess
import sys
import time
from pathlib import Path

AQUI = Path(__file__).parent
sys.path.insert(0, str(AQUI.parent))

import anthropic  # noqa: E402
import httpx  # noqa: E402
import uvicorn  # noqa: E402
from fastapi import FastAPI, Request  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402
from twilio.request_validator import RequestValidator  # noqa: E402

from ortostep_whatsapp.app import crear_app  # noqa: E402
from ortostep_whatsapp.config import Config  # noqa: E402
from ortostep_whatsapp.twilio_canal import ErrorDeEnvio  # noqa: E402

P_BASE, P_IA, P_APP = 54398, 54397, 8123
NUMERO, TOKEN, PUBLICA, CLAVE = "+525500001111", "token-de-prueba", "https://wa.ejemplo.mx", "panel-de-prueba"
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

    async def enviar(self, tel, texto):
        if self.error:
            raise ErrorDeEnvio(self.error)
        self.enviados.append((tel, texto))
        return f"SMsale{len(self.enviados)}", "queued"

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


async def principal(solo_servir: bool):
    nodo = subprocess.Popen(["node", "servidor_local.mjs", str(P_BASE)], cwd=AQUI.parent.parent / "supabase" / "pruebas")
    tw = TwilioFalso()
    cfg = Config(supabase_url=f"http://127.0.0.1:{P_BASE}", supabase_clave="sb_secret_prueba", anthropic_clave="x", modelo="claude-haiku-5-5", esfuerzo="medium",
                 twilio_sid="AC" + "0" * 32, twilio_token=TOKEN, twilio_numero=NUMERO, url_publica=PUBLICA, panel_clave=CLAVE,
                 groq_clave="", avisos_url="", espera=0.3, espera_maxima=1.0, max_respuestas_dia=12)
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

    def ok(que):
        print("✓", que)

    try:
        await hasta(lista, "arrancar la base", 40)
        s_app, t_app = servir(app, P_APP)
        await hasta(lambda: s_app.started, "arrancar el servicio")

        if solo_servir:
            await sql("""select crear_pedido('a0000000-0000-0000-0000-000000000001', 'clasica', '{"nombre":"ANA LÓPEZ","whatsapp":"5512345678"}', '{}')""")
            await escribe(ANA, "Hola, ¿cuánto cuestan las plantillas?")
            await asyncio.sleep(1)
            await escribe(ANA, "Quiero hablar con una persona, por favor")
            await escribe(BETO, "¿Cuánto tarda en llegar?")
            print(f"Panel en http://127.0.0.1:{P_APP}/panel/ (contraseña: {CLAVE})", flush=True)
            await asyncio.Event().wait()

        s = (await c.get("/salud")).json()
        assert s["listo"] and not s["faltan"] and s["base_de_datos"] == "ok", s
        ok("/salud dice que está listo")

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
        ok("el asistente recibe los precios y tiempos de la tabla")

        await sql("""select crear_pedido('a0000000-0000-0000-0000-000000000001', 'clasica', '{"nombre":"ANA LÓPEZ","whatsapp":"5512345678"}', '{}')""")
        await escribe(ANA, "¿cómo va mi pedido?")
        await hasta(lambda: len(tw.enviados) == 2, "consultar el pedido")
        assert "OS-" in tw.enviados[1][1] and "esperando_pago" in tw.enviados[1][1] and "LÓPEZ" not in tw.enviados[1][1]
        assert peticiones[-1]["messages"][-2]["content"][0]["type"] == "thinking"
        ok("consulta el pedido del número que escribe")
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
        for metodo, ruta in (("GET", "chats"), ("GET", "ajustes"), ("POST", "probar"), ("GET", "archivo/1"), ("POST", f"chats/{ANA}/borrar")):
            assert (await panel(metodo, ruta)).status_code == 401, ruta
        assert (await c.post("/panel/api/entrar", json={"clave": "otra"})).status_code == 401
        assert (await c.get("/panel/api/chats", cookies={"ortostep_panel": f"{int(time.time()) + 999}.{'0' * 64}"})).status_code == 401
        c.cookies.clear()
        r = await c.post("/panel/api/entrar", json={"clave": CLAVE})
        g = r.headers["set-cookie"].lower()
        assert r.status_code == 200 and "httponly" in g and "samesite=strict" in g
        c.cookies.set("ortostep_panel", r.headers["set-cookie"].split("ortostep_panel=")[1].split(";")[0], domain="127.0.0.1", path="/panel")
        ok("el panel pide contraseña en todas sus rutas")
        assert (await c.post(f"/panel/api/chats/{ANA}/borrar")).status_code == 403
        ok("otra página no puede usar la sesión abierta")
        ch = (await panel("GET", "chats")).json()
        assert [x["telefono"] for x in ch] == [ANA, BETO] and ch[0]["pendiente"]
        d = (await panel("GET", f"chats/{ANA}")).json()
        assert d["pedidos"][0]["folio"].startswith("OS-") and d["mensajes"][-1]["texto"] == "¿hola?"
        ok("el panel muestra primero a quien espera, con sus pedidos")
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

        await panel("POST", f"chats/{ANA}/borrar")
        assert not await sql(f"select 1 from wa_mensajes where telefono = '{ANA}'") and await sql("select 1 from pedidos")
        ok("borrar un chat borra sus mensajes y no toca los pedidos")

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


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    logging.getLogger("ortostep").setLevel(logging.CRITICAL if "--servir" not in sys.argv else logging.INFO)
    try:
        asyncio.run(principal("--servir" in sys.argv))
    except KeyboardInterrupt:
        pass
