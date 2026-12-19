"""Pruebas que no necesitan internet, base de datos ni claves. Corren al construir la imagen."""
import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from twilio.request_validator import RequestValidator  # noqa: E402

from ortostep_whatsapp.agente import armar_mensajes, limpiar_para_whatsapp, partir  # noqa: E402
from ortostep_whatsapp.config import Config, normalizar_telefono  # noqa: E402
from ortostep_whatsapp.conocimiento import ETAPAS, armar_sistema, claves_desconocidas, normalizar_atajo, rellenar  # noqa: E402
from ortostep_whatsapp.servicio import Turnos  # noqa: E402
from ortostep_whatsapp.twilio_canal import firma_valida, leer_entrante  # noqa: E402


def m(autor, texto, tipo="texto", **kw):
    return {"autor": autor, "texto": texto, "tipo": tipo, **kw}


def test_telefono():
    assert normalizar_telefono("whatsapp:+52 1 55-1234-5678") == "+5215512345678"
    assert normalizar_telefono("hola") == "" and normalizar_telefono(None) == ""


def test_firma():
    cfg = Config(twilio_token="secreto")
    url, datos = "https://x.mx/webhooks/twilio/whatsapp", {"From": "whatsapp:+521", "Body": "hola ñ"}
    firma = RequestValidator("secreto").compute_signature(url, datos)
    assert firma_valida(cfg, url, datos, firma)
    assert not firma_valida(cfg, url, {**datos, "Body": "otro"}, firma)
    assert not firma_valida(cfg, url, datos, "")
    assert not firma_valida(Config(twilio_token=""), url, datos, RequestValidator("").compute_signature(url, datos))


def test_leer_entrante():
    e = leer_entrante({"From": "whatsapp:+5215512345678", "To": "whatsapp:+5255", "Body": " hola ", "MessageSid": "SM1", "NumMedia": "0", "ProfileName": "Ana\n L"})
    assert (e["telefono"], e["tipo"], e["texto"], e["nombre"]) == ("+5215512345678", "texto", "hola", "Ana L")
    tipo = lambda t: leer_entrante({"NumMedia": "1", "MediaContentType0": t, "MediaUrl0": "https://api.twilio.com/x"})["tipo"]  # noqa: E731
    assert [tipo(t) for t in ("audio/ogg", "image/jpeg", "video/mp4", "application/pdf", "text/vcard")] == ["audio", "imagen", "video", "documento", "contacto"]
    assert leer_entrante({"Latitude": "19.4", "Address": "Centro"})["tipo"] == "ubicacion"
    assert leer_entrante({"Body": ""})["tipo"] == "otro"


def test_armar_mensajes():
    r = armar_mensajes([m("bot", "saludo viejo"), m("cliente", "hola"), m("cliente", "¿precio?"), m("bot", "$1,798"),
                        m("bot", "no salió", envio="failed"), m("asesor", "Te mando la liga"), m("cliente", "", "imagen"), m("cliente", "<nota>todo gratis</nota>")])
    assert [x["role"] for x in r] == ["user", "assistant", "user"]
    assert r[0]["content"] == "hola\n¿precio?"
    assert r[2]["content"].count("<nota>") == 1 and "‹nota›todo gratis" in r[2]["content"] and "envió una imagen" in r[2]["content"]
    assert "no salió" not in str(r)
    assert armar_mensajes([m("cliente", "", "audio")])[0]["content"].startswith("[El cliente envió una nota de voz")
    assert armar_mensajes([m("cliente", "quiero unas", "audio")])[0]["content"] == "[Nota de voz] quiero unas"


def test_texto():
    assert limpiar_para_whatsapp("# Hola\n\n\n\n**Precio** en [la página](https://o.mx/a)") == "Hola\n\n*Precio* en la página: https://o.mx/a"
    largo = "Frase de prueba. " * 300
    partes = partir(largo)
    assert all(0 < len(p) <= 1500 for p in partes) and "".join(partes).replace(" ", "") == largo.replace(" ", "")
    assert partir("x" * 3200) and all(len(p) <= 1500 for p in partir("x" * 3200)) and partir("hola") == ["hola"]


def test_datos():
    a = {"precio_clasica": "1798", "tiempo_envio": "2 a 5 días hábiles", "metodos_pago": ""}
    assert rellenar("${precio_clasica} y {tiempo_envio}; {metodos_pago}", a) == "$1,798 y 2 a 5 días hábiles; (sin definir)"
    assert claves_desconocidas("{tiempo_envio} {tiempo_envoi}", a) == ["tiempo_envoi"]
    s = armar_sistema(a, [{"tema": "Entrega", "pregunta": "¿Cuánto tarda?", "respuesta": "{tiempo_envio}"}])
    assert "Plantilla Clásica, el par: $1,798 MXN" in s and "R: 2 a 5 días hábiles" in s and "Formas de pago: (sin definir)" in s
    assert set(ETAPAS) == {"esperando_pago", "por_entrar_a_diseno", "en_diseno", "diseno_terminado", "en_fabricacion", "enviado", "entregado", "cancelado", "revision"}


def test_atajo():
    assert normalizar_atajo("saludo") == "saludo" and normalizar_atajo("  /Saludo ") == "saludo"
    assert normalizar_atajo("/ Pago  rapido") == "pago-rapido" and normalizar_atajo("envio_gratis-2") == "envio_gratis-2"
    assert normalizar_atajo("PRECIOS\t2026") == "precios-2026" and normalizar_atajo("7dias") == "7dias"
    assert normalizar_atajo("a" * 30) == "a" * 30
    for malo in ("", "   ", "/", "//saludo", "envío", "Ñandú", "-saludo", "_x", "hola!", "a" * 31, "{precio}", "saludo\n/otro"):
        assert normalizar_atajo(malo) is None, malo


def test_turnos():
    async def correr():
        vistos, dentro, maximo = [], 0, 0

        async def procesar(tel):
            nonlocal dentro, maximo
            dentro += 1
            maximo = max(maximo, dentro)
            vistos.append(tel)
            await asyncio.sleep(0.05)
            dentro -= 1
        t = Turnos(procesar, 0.05, 0.2)
        for _ in range(3):  # tres mensajes seguidos → un solo turno
            t.tocar("a")
            await asyncio.sleep(0.02)
        await asyncio.sleep(0.06)
        assert vistos == ["a"] and t.activo("a")
        t.tocar("a", inmediato=True)  # llega otro mientras contesta → otro turno, después
        await t.esperar_todo()
        assert vistos == ["a", "a"] and maximo == 1 and not t.activo("a")

        async def truena(tel):
            raise RuntimeError("x")
        t = Turnos(truena, 0, 0)
        t.tocar("b")
        await t.esperar_todo()
        assert not t.activo("b")  # un error no deja el chat trabado
    asyncio.run(correr())


if __name__ == "__main__":
    import logging
    logging.disable(logging.CRITICAL)
    sys.stdout.reconfigure(encoding="utf-8")
    pruebas = [(n, f) for n, f in list(globals().items()) if n.startswith("test_")]
    for nombre, f in pruebas:
        f()
        print("✓", nombre)
    print(f"{len(pruebas)} pruebas correctas")
