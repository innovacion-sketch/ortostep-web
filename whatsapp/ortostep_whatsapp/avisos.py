"""Avisos automáticos al cliente por WhatsApp: «tu pedido va en camino» y «tu pedido se entregó».

La cola vive en Supabase (tabla avisos, schema_v11_logistica_avisos.sql). Este archivo solo sabe:
  · el texto de cada plantilla de Twilio (el mismo de whatsapp/plantillas_twilio.md), para guardar en el chat lo
    que recibió el cliente;
  · cómo limpiar los datos ({{1}}, {{2}}…) para que WhatsApp los acepte;
  · con qué números buscar el chat del cliente.
Si cambias el texto de una plantilla en Twilio, cámbialo también aquí, en plantillas_twilio.md y en logistica.js.
"""
from __future__ import annotations

import re

LIGA_RASTREO = "https://ortostep.com.mx/rastreo/"

PLANTILLAS = {
    "pedido_enviado": {
        "nombre": "ortostep_pedido_enviado",
        "cuerpo": ("Hola {{1}}, tu pedido {{2}} de ORTOSTEP ya va en camino con {{3}}. Tu número de guía es {{4}}. "
                   "Puedes seguir tu envío con el botón de abajo. Si tienes alguna duda, responde a este mensaje."),
        "boton": "Rastrear envío",
        "liga": LIGA_RASTREO + "{{5}}",
        "variables": ("1", "2", "3", "4", "5"),
        "motivo": "«va en camino» del pedido {folio} (con su paquetería y su guía)",
    },
    "pedido_entregado": {
        "nombre": "ortostep_pedido_entregado",
        "cuerpo": ("Hola {{1}}, tu pedido {{2}} de ORTOSTEP aparece como entregado. Gracias por tu compra. "
                   "En este video te mostramos cómo usar y cuidar tus plantillas. Si notas presión o incomodidad, "
                   "o algo no llegó bien, responde a este mensaje y te ayudamos."),
        "video": True,
        "variables": ("1", "2"),
        "motivo": "«se entregó» del pedido {folio} (con el video de usos y cuidados)",
    },
}

# Lo que va si un dato llega vacío (WhatsApp rechaza un dato vacío).
_RELLENO = {"1": "cliente", "3": "la paquetería"}
_INVISIBLES = re.compile("[\u200b-\u200d\u2060\ufeff]")
_ESPACIOS = re.compile(r"[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+")
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def limpiar_variable(valor, maximo: int = 200) -> str:
    """Un dato de plantilla como lo acepta WhatsApp: sin saltos de línea, tabuladores ni espacios seguidos."""
    texto = _INVISIBLES.sub("", "" if valor is None else str(valor))
    texto = _ESPACIOS.sub(" ", _CONTROL.sub(" ", texto)).strip()
    return texto[:maximo].strip()


def limpiar_variables(variables: dict | None, tipo: str | None = None) -> dict[str, str]:
    """{"1": …, "2": …} limpios, en orden y sin vacíos. Si se sabe el tipo, van exactamente los datos de su plantilla."""
    variables = variables if isinstance(variables, dict) else {}
    claves = PLANTILLAS[tipo]["variables"] if tipo in PLANTILLAS else sorted(
        (k for k in variables if str(k).isdigit()), key=int)
    return {str(k): limpiar_variable(variables.get(str(k))) or _RELLENO.get(str(k), "-") for k in claves}


def _poner(texto: str, variables: dict[str, str]) -> str:
    return re.sub(r"\{\{(\d+)\}\}", lambda m: variables.get(m[1], m[0]), texto)


def texto_del_aviso(tipo: str, variables: dict) -> str:
    """El mensaje tal como lo ve el cliente (para el chat del panel y para el asistente)."""
    p = PLANTILLAS.get(tipo)
    if not p:
        return f"Aviso automático ({tipo})."
    v = limpiar_variables(variables, tipo)
    texto = _poner(p["cuerpo"], v)
    if p.get("boton"):
        texto += f"\n\nBotón «{p['boton']}»: {_poner(p['liga'], v)}"
    if p.get("video"):
        texto = "[Video de usos y cuidados]\n" + texto
    return texto


# Errores de Twilio que en un aviso no son del cliente sino de la plantilla: qué revisar (además de avisarle al cliente).
# 63016 dice «pasaron más de 24 horas», pero un aviso se manda con plantilla y una plantilla aprobada sí se puede
# mandar después de 24 horas: si sale, Twilio no lo mandó como plantilla.
_REVISAR = {
    "63016": ("Un aviso con plantilla sí se puede mandar después de 24 horas: revisa en Twilio que la plantilla esté "
              "aprobada y que su HX… en la pestaña Datos del panel sea el correcto."),
}


def motivo_de_falla(tipo: str, folio: str, error: str, codigo: str | int | None = "") -> str:
    """Por qué el chat pasa a una persona cuando un aviso no llegó."""
    que = PLANTILLAS.get(tipo, {}).get("motivo", "del pedido {folio}").format(folio=folio or "")
    error = (error or "Twilio no lo pudo entregar.").strip()
    revisar = _REVISAR.get(str(codigo or "").strip())
    extra = f" {revisar}" if revisar else ""
    return f"No le llegó el aviso automático {que}: {error} Avísale por aquí o por otro medio.{extra}"[:480]


def variantes_telefono(tel: str) -> list[str]:
    """+5215512345678 y +525512345678 son el mismo celular de México (WhatsApp usa uno u otro)."""
    m = re.fullmatch(r"\+521?(\d{10})", tel or "")
    return [f"+521{m[1]}", f"+52{m[1]}"] if m else [tel]
