"""Configuración del servicio. Todo llega por variables de entorno (Easypanel → Environment).

Las claves nunca van en el repositorio: es público.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field


def _txt(nombre: str, defecto: str = "") -> str:
    return (os.environ.get(nombre) or defecto).strip()


def _num(nombre: str, defecto: float) -> float:
    try:
        return float(_txt(nombre) or defecto)
    except ValueError:
        return defecto


def normalizar_telefono(valor: str) -> str:
    """«whatsapp:+52 1 55 1234 5678» → «+5215512345678». Vacío si no parece un teléfono."""
    digitos = re.sub(r"\D", "", valor or "")
    return f"+{digitos}" if 8 <= len(digitos) <= 15 else ""


@dataclass(frozen=True)
class Config:
    supabase_url: str = field(default_factory=lambda: _txt("SUPABASE_URL").rstrip("/"))
    supabase_clave: str = field(default_factory=lambda: _txt("SUPABASE_SECRET_KEY"), repr=False)
    anthropic_clave: str = field(default_factory=lambda: _txt("ANTHROPIC_API_KEY"), repr=False)
    modelo: str = field(default_factory=lambda: _txt("ANTHROPIC_MODEL", "claude-haiku-5-5"))
    esfuerzo: str = field(default_factory=lambda: _txt("ANTHROPIC_EFFORT", "medium"))
    twilio_sid: str = field(default_factory=lambda: _txt("TWILIO_ACCOUNT_SID"))
    twilio_token: str = field(default_factory=lambda: _txt("TWILIO_AUTH_TOKEN"), repr=False)
    twilio_numero: str = field(default_factory=lambda: normalizar_telefono(_txt("TWILIO_WHATSAPP_FROM")))
    url_publica: str = field(default_factory=lambda: _txt("PUBLIC_BASE_URL").rstrip("/"))
    panel_clave: str = field(default_factory=lambda: _txt("PANEL_PASSWORD"), repr=False)
    # Opcionales
    # Contraseña de la página de logística (/logistica/), para quien hace las guías. Vacía: la página está apagada.
    logistica_clave: str = field(default_factory=lambda: _txt("LOGISTICA_PASSWORD"), repr=False)
    groq_clave: str = field(default_factory=lambda: _txt("GROQ_API_KEY"), repr=False)
    avisos_url: str = field(default_factory=lambda: _txt("AVISOS_WEBHOOK_URL"), repr=False)
    espera: float = field(default_factory=lambda: _num("ESPERA_SEGUNDOS", 4.0))
    espera_maxima: float = field(default_factory=lambda: _num("ESPERA_MAXIMA_SEGUNDOS", 15.0))
    max_respuestas_dia: int = field(default_factory=lambda: int(_num("MAX_RESPUESTAS_DIA", 60)))

    def faltan(self) -> list[str]:
        """Nombres de las variables obligatorias que faltan o están mal (nunca sus valores)."""
        f = []
        if not self.supabase_url.startswith("http"):
            f.append("SUPABASE_URL")
        if not self.supabase_clave:
            f.append("SUPABASE_SECRET_KEY")
        elif self.supabase_clave.startswith("sb_publishable_"):
            f.append("SUPABASE_SECRET_KEY (pusiste la pública; va la secreta, sb_secret_)")
        if not self.anthropic_clave:
            f.append("ANTHROPIC_API_KEY")
        if not re.fullmatch(r"AC[0-9a-fA-F]{32}", self.twilio_sid):
            f.append("TWILIO_ACCOUNT_SID (empieza con AC)")
        if not self.twilio_token:
            f.append("TWILIO_AUTH_TOKEN")
        if not self.twilio_numero:
            f.append("TWILIO_WHATSAPP_FROM")
        if not self.url_publica.startswith("https://"):
            f.append("PUBLIC_BASE_URL (empieza con https://)")
        if len(self.panel_clave) < 10:
            f.append("PANEL_PASSWORD (mínimo 10 caracteres)")
        return f

    def logistica_apagada(self) -> str:
        """Por qué la página de logística está apagada ("" si está lista). Es opcional: no cuenta en faltan()."""
        if not self.logistica_clave:
            return "La página de logística está apagada: falta LOGISTICA_PASSWORD en las variables del servicio."
        if len(self.logistica_clave) < 10:
            return "La página de logística está apagada: LOGISTICA_PASSWORD necesita mínimo 10 caracteres."
        if self.logistica_clave == self.panel_clave:
            # Con la misma contraseña, quien hace las guías podría entrar al panel (chats y datos del negocio).
            return "La página de logística está apagada: LOGISTICA_PASSWORD debe ser distinta de PANEL_PASSWORD."
        return ""
