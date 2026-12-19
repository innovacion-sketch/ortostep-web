"""Configuración del servicio. Todo llega por variables de entorno (Easypanel → Environment).

Las claves nunca van en el repositorio: es público.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field


def _txt(nombre: str, defecto: str = "") -> str:
    return (os.environ.get(nombre) or defecto).strip()


def _entero(nombre: str, defecto: int) -> int:
    try:
        return int(_txt(nombre) or defecto)
    except ValueError:
        return defecto


INCOMPLETA = " (cópiala completa: trae puntos, acentos o espacios)"


def buena(v: str) -> bool:
    """¿La clave se copió completa? Los paneles la muestran con puntos («APP_USR-••••») y así no sirve."""
    return bool(v) and v.isascii() and v.isprintable() and " " not in v


@dataclass(frozen=True)
class Config:
    supabase_url: str = field(default_factory=lambda: _txt("SUPABASE_URL").rstrip("/"))
    supabase_clave: str = field(default_factory=lambda: _txt("SUPABASE_SECRET_KEY"), repr=False)
    url_publica: str = field(default_factory=lambda: _txt("PUBLIC_BASE_URL").rstrip("/"))
    pagina: str = field(default_factory=lambda: _txt("PAGINA_URL", "https://ortostep.com.mx").rstrip("/"))
    whatsapp: str = field(default_factory=lambda: _txt("WHATSAPP", "5215666984094"))
    # «prueba» (no se mueve dinero) o «real». Cualquier otra cosa cuenta como prueba.
    modo: str = field(default_factory=lambda: _txt("PAGOS_MODO", "prueba").lower())
    # Mercado Pago
    mp_token: str = field(default_factory=lambda: _txt("MP_ACCESS_TOKEN"), repr=False)
    mp_firma: str = field(default_factory=lambda: _txt("MP_WEBHOOK_SECRET"), repr=False)
    mp_msi: int = field(default_factory=lambda: _entero("MP_MESES_SIN_INTERESES", 0))
    # PayPal
    pp_cliente: str = field(default_factory=lambda: _txt("PAYPAL_CLIENT_ID"), repr=False)
    pp_secreto: str = field(default_factory=lambda: _txt("PAYPAL_CLIENT_SECRET"), repr=False)
    pp_webhook: str = field(default_factory=lambda: _txt("PAYPAL_WEBHOOK_ID"))
    # Solo para las pruebas automáticas: direcciones de los proveedores simulados.
    mp_api: str = "https://api.mercadopago.com"
    pp_api: str = ""

    @property
    def prueba(self) -> bool:
        return self.modo != "real"

    @property
    def paypal_api(self) -> str:
        return self.pp_api or ("https://api-m.sandbox.paypal.com" if self.prueba else "https://api-m.paypal.com")

    @property
    def con_mercadopago(self) -> bool:
        return buena(self.mp_token) and buena(self.mp_firma)

    @property
    def con_paypal(self) -> bool:
        return buena(self.pp_cliente) and buena(self.pp_secreto) and buena(self.pp_webhook)

    def faltan(self) -> list[str]:
        """Nombres de las variables que faltan o están mal (nunca sus valores)."""
        f = []
        if not self.supabase_url.startswith("http"):
            f.append("SUPABASE_URL")
        if not self.supabase_clave:
            f.append("SUPABASE_SECRET_KEY")
        elif self.supabase_clave.startswith("sb_publishable_"):
            f.append("SUPABASE_SECRET_KEY (pusiste la pública; va la secreta, sb_secret_)")
        elif not buena(self.supabase_clave):
            f.append("SUPABASE_SECRET_KEY" + INCOMPLETA)
        if not self.url_publica.startswith("https://"):
            f.append("PUBLIC_BASE_URL (empieza con https://)")
        if self.modo not in ("prueba", "real"):
            f.append("PAGOS_MODO (escribe prueba o real; mientras tanto cuenta como prueba)")
        mp = {"MP_ACCESS_TOKEN": self.mp_token, "MP_WEBHOOK_SECRET": self.mp_firma}
        pp = {"PAYPAL_CLIENT_ID": self.pp_cliente, "PAYPAL_CLIENT_SECRET": self.pp_secreto, "PAYPAL_WEBHOOK_ID": self.pp_webhook}
        # Un proveedor sin ninguna clave está apagado a propósito; a medias, es un error.
        if not any(mp.values()) and not any(pp.values()):
            f.append("las claves de Mercado Pago o las de PayPal")
        for grupo in (mp, pp):
            if any(grupo.values()):
                f += [n + (INCOMPLETA if v else "") for n, v in grupo.items() if not buena(v)]
        return f
