"""La página donde el cliente elige cómo pagar. HTML simple, sin JavaScript."""
from __future__ import annotations

from html import escape
from urllib.parse import quote, urlsplit

from .config import Config
from .proveedores import NOMBRES, PROMOS

CSS = """
:root{--navy:#2B2D42;--teal:#0E7C7B;--teal-dark:#0A6564;--teal-texto:#0E7C7B;--bg:#F4F9F9;--ink:#23253A;--soft:#4B4E63;--line:#DCE9E9;--card:#fff;--barra:#fff;
--ok-bg:#EAF4F4;--warn-bg:#FDF6E3;--warn-line:#C98A1B;--warn-ink:#7A5208;--err-bg:#FDECEC;--err-line:#E5A3A3;--err-ink:#7C1F1F}
@media (prefers-color-scheme:dark){:root{--bg:#171927;--ink:#F2F4F7;--soft:#C6C9D6;--line:#333650;--card:#22243A;--barra:#2B2D42;--teal-texto:#9FE0DE;--ok-bg:#1E3338;
--warn-bg:#33301C;--warn-line:#8A6D1F;--warn-ink:#F1D9A0;--err-bg:#3A2226;--err-line:#7A444C;--err-ink:#F3C1C6}}
*{box-sizing:border-box}
body{margin:0;font-family:Manrope,system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink);line-height:1.5;-webkit-font-smoothing:antialiased}
main{max-width:460px;margin:0 auto;padding:28px 18px 40px}
header{background:var(--barra);border-bottom:1px solid var(--line);padding:12px 18px}
.logo{display:block;height:44px;width:auto;margin:0 auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:24px 20px;box-shadow:0 10px 30px rgba(43,45,66,.08)}
h1{font-size:1.45rem;line-height:1.25;margin:0 0 8px;text-wrap:balance}
p{margin:0 0 14px;color:var(--soft)}
dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;margin:18px 0 22px;padding:16px 0;border-block:1px solid var(--line)}
dt{color:var(--soft)}
dd{margin:0;text-align:right;font-weight:700;overflow-wrap:anywhere}
.total{font-size:1.2rem}
form{margin:0 0 12px}
.btn{display:block;width:100%;min-height:56px;padding:11px 16px;border-radius:14px;border:2px solid var(--teal);background:var(--teal);color:#fff;font-family:inherit;font-weight:800;font-size:1.05rem;line-height:1.25;text-align:center;text-decoration:none;cursor:pointer}
.btn small{display:block;font-weight:600;font-size:.84rem;margin-top:2px}
.btn:hover{background:var(--teal-dark);border-color:var(--teal-dark)}
.btn.sec{background:transparent;color:var(--teal-texto)}
.btn.sec:hover{background:var(--ok-bg)}
:focus-visible{outline:3px solid #2EA8A5;outline-offset:2px}
.aviso{border-radius:12px;padding:12px 14px;margin:0 0 16px;border:1px solid var(--warn-line);background:var(--warn-bg);color:var(--warn-ink);font-weight:600}
.aviso.mal{border-color:var(--err-line);background:var(--err-bg);color:var(--err-ink)}
.nota{font-size:.9rem;margin:16px 0 0}
.otra{display:inline-block;padding:10px 0;color:var(--teal-texto);font-weight:700}
.listo{width:60px;height:60px;border-radius:50%;background:var(--ok-bg);color:var(--teal-texto);display:grid;place-items:center;margin:0 0 16px}
summary{cursor:pointer;font-weight:700;color:var(--teal-texto);padding:10px 0}
"""
PALOMA = ('<div class="listo" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
          'stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg></div>')


def pesos(n: int) -> str:
    return f"${n:,} MXN"


class Pagina:
    def __init__(self, cfg: Config, proveedores: list[str]):
        self.cfg, self.proveedores = cfg, proveedores

    # ---------- piezas ----------
    def _hoja(self, titulo: str, cuerpo: str, refrescar: str = "", cada: int = 6) -> str:
        salto = f'<meta http-equiv="refresh" content="{cada};url={escape(refrescar)}">' if refrescar else ""
        prueba = '<p class="aviso">Modo de prueba: no se cobra dinero real.</p>' if self.cfg.prueba else ""
        logo = escape(self.cfg.pagina)
        return (f'<!doctype html><html lang="es-MX"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
                f'<meta name="robots" content="noindex">{salto}<title>{escape(titulo)} · ORTOSTEP</title><style>{CSS}</style></head><body><header>'
                f'<a href="{logo}"><picture><source srcset="{logo}/assets/img/logo-oscuro.png" media="(prefers-color-scheme:dark)">'
                f'<img class="logo" src="{logo}/assets/img/logo.png" alt="ORTOSTEP"></picture></a></header><main>'
                f'<div class="card">{prueba}{cuerpo}</div></main></body></html>')

    def _wa(self, texto: str) -> str:
        return f"https://wa.me/{escape(self.cfg.whatsapp)}?text={quote(texto)}"

    @staticmethod
    def _datos(v: dict) -> str:
        nombre = lambda p: escape(NOMBRES.get(p, str(p or "")))  # noqa: E731
        promo = escape(PROMOS.get(v.get("promo") or "", PROMOS["2x1_apertura"]))
        principal = v.get("pedido_principal_folio")
        filas = f'<dt>Folio</dt><dd>{escape(str(v.get("folio") or ""))}</dd>'
        if v.get("producto2"):        # 2x1: dos pares, un solo cobro por el más caro
            filas += f'<dt>Productos</dt><dd>{nombre(v.get("producto"))} + {nombre(v["producto2"])}</dd><dt>Promoción</dt><dd>{promo}</dd>'
        else:
            filas += f'<dt>Producto</dt><dd>{nombre(v.get("producto"))}</dd>'
        if principal:                 # el 2.º par de un 2x1: no tiene total propio
            filas += f'<dt>Promoción</dt><dd>{promo} (2.º par)</dd><dt>Se paga en</dt><dd>el pedido {escape(str(principal))}</dd>'
        else:
            filas += f'<dt>Total</dt><dd class="total">{pesos(v["total"])}</dd>'
        return f"<dl>{filas}</dl>"

    def _botones(self, pedido: str, folio: str) -> str:
        b, aqui = "", f"/pagar/{pedido}"
        if "mercadopago" in self.proveedores:
            b += (f'<form method="post" action="{aqui}/mercadopago"><button class="btn">Pagar con tarjeta u OXXO'
                  '<small>Con Mercado Pago</small></button></form>')
        if "paypal" in self.proveedores:
            b += f'<form method="post" action="{aqui}/paypal"><button class="btn{" sec" if b else ""}">Pagar con PayPal</button></form>'
        return b + (f'<a class="otra" href="{self._wa(f"Hola, quiero pagar mi pedido {folio} por transferencia.")}" target="_blank" '
                    'rel="noopener">Prefiero pagar por transferencia</a>')

    def _fin(self, titulo: str, texto: str, v: dict | None = None, paloma: bool = False, ayuda: str = "", refrescar: str = "", cada: int = 6) -> str:
        boton = (f'<a class="btn" href="{self._wa(ayuda)}" target="_blank" rel="noopener">Escribir por WhatsApp</a>' if ayuda
                 else f'<a class="btn sec" href="{escape(self.cfg.pagina)}/doctores/">Volver a mis pedidos</a>' if v and v.get("canal") == "doctor"
                 else f'<a class="btn sec" href="{escape(self.cfg.pagina)}">Ir a la página de ORTOSTEP</a>')
        return self._hoja(titulo, f'{PALOMA if paloma else ""}<h1>{escape(titulo)}</h1><p>{escape(texto)}</p>{self._datos(v) if v else ""}{boton}', refrescar, cada)

    # ---------- páginas ----------
    def segundo_par(self, v: dict) -> str:
        """El folio …-2 de un 2x1. Nunca lleva botones de pago: ese par se paga en el pedido principal."""
        folio, principal = str(v.get("folio") or ""), str(v["pedido_principal_folio"])
        return self._fin("Este es el 2.º par de tu pedido",
                         f"El folio {folio} es el 2.º par de tu pedido {principal} (2x1 de apertura) y no se paga aparte: "
                         f"el pago del pedido {principal} cubre los dos pares. Si ya lo pagaste, no tienes que hacer nada más; "
                         "si no, usa la liga de pago de ese pedido o escríbenos y te la mandamos.",
                         v, ayuda=f"Hola, tengo una duda sobre el pago de mi pedido {principal} (2x1 de apertura).")

    def pedido(self, pedido: str, v: dict, volvio: int = 0, via: str = "", aviso: str = "") -> str:
        s, folio = v["situacion"], v.get("folio", "")
        if v.get("pedido_principal_folio"):
            return self.segundo_par(v)
        if s == "pagado":
            # El doctor sigue su pedido en su cuenta, que quedó abierta en otra pestaña (schema_v14: «canal»).
            texto = ("Gracias. Tu pedido ya está pagado. En tus pedidos ves en qué va y si falta corregir algo de la receta. Ya puedes cerrar esta pestaña."
                     if v.get("canal") == "doctor" else "Gracias. Tu pedido ya está pagado y te escribiremos por WhatsApp en cada etapa.")
            return self._fin("Recibimos tu pago", texto, v, paloma=True)
        if s == "gratis":
            return self._fin("No tienes que pagar nada", "Tu código cubre todo el pedido.", {**v, "total": 0}, paloma=True)
        if s == "cancelado":
            return self._fin("Este pedido está cancelado", "Si crees que es un error, escríbenos con tu folio.", v,
                             ayuda=f"Hola, mi pedido {folio} aparece cancelado.")
        if s == "solo_pruebas":
            return self._fin("El pago en línea todavía no está disponible", "Escríbenos por WhatsApp y te mandamos las opciones de pago.", v,
                             ayuda=f"Hola, quiero pagar mi pedido {folio}.")
        if s == "en_revision":
            return self._fin("Recibimos un pago y lo estamos revisando", "No pagues otra vez. Te escribiremos por WhatsApp; si tienes dudas, mándanos tu folio.", v,
                             ayuda=f"Hola, ya pagué mi pedido {folio} y la página dice que lo están revisando.")
        if not self.proveedores:
            return self._fin("El pago en línea no está disponible por ahora", "Escríbenos por WhatsApp y te mandamos las opciones de pago.", v,
                             ayuda=f"Hola, quiero pagar mi pedido {folio}.")
        ultimos = v.get("ultimos") or {}
        ultimo, mensaje, refrescar = ultimos.get(via), "", ""      # en qué quedó lo último de la forma de pago de la que regresa
        if aviso == "falla":
            mensaje = '<p class="aviso mal" role="alert">No pudimos abrir el pago. Intenta de nuevo en un momento o usa otra forma de pago.</p>'
        elif volvio and ultimo in ("fallido", "cancelado"):
            # En Mercado Pago pudo pagar después con otra tarjeta, y a veces no se alcanza a preguntar: no se le asegura.
            texto = ("Ese pago no pasó y no se te cobró. Intenta de nuevo o usa otra forma de pago." if via == "paypal" else
                     "Ese pago no pasó. Si ya pagaste con otra tarjeta, no pagues otra vez: puede tardar unos minutos en aparecer aquí. "
                     "Si no, intenta de nuevo o usa otra forma de pago.")
            mensaje = f'<p class="aviso mal" role="alert">{texto}</p>'
        elif volvio and ultimo == "creado":
            if volvio < 5:
                mensaje = '<p class="aviso" role="status">Estamos confirmando tu pago. Esta página se actualiza sola.</p>'
                refrescar = f"/pagar/{pedido}/regreso/{via}?n={volvio + 1}"
            else:
                mensaje = ('<p class="aviso" role="status">Todavía no vemos tu pago. Si ya pagaste, no pagues otra vez: '
                           'en unos minutos vuelve a abrir esta página.</p>')
        elif "creado" in ultimos.values():
            mensaje = '<p class="aviso" role="status">Si ya pagaste, no pagues otra vez: puede tardar unos minutos en aparecer aquí.</p>'
        if s == "pendiente":
            p = v.get("pendiente") or {}
            ficha = p.get("proveedor") == "mercadopago"
            texto = ("Si elegiste pagar en efectivo, ve a la tienda con tu ficha antes de que venza. "
                     "Cuando se acredite, aquí lo verás como pagado." if ficha else
                     "PayPal está revisando tu pago. Cuando lo apruebe, aquí lo verás como pagado.")
            # Sin la dirección de la ficha, la base da la liga con la que se abrió el cobro. Esa ya no sirve: al terminar, Mercado Pago
            # contesta «No se puede continuar con este pago».
            directa = bool(p.get("liga")) and not urlsplit(p["liga"]).path.startswith("/checkout/")
            if ficha and directa:
                ver = f'<a class="btn sec" href="{escape(p["liga"])}" rel="noopener noreferrer">Ver mi ficha o mi pago</a>'
            elif ficha:
                ver = ("<p>¿Perdiste tu ficha? Mercado Pago también la manda al correo que escribiste al pagar. "
                       "Si no te llegó, saca otra aquí abajo y tira la anterior.</p>")
            else:
                ver = ""
            # Una ficha de OXXO se puede abandonar; un pago que PayPal está revisando ya se hizo.
            otra = (f'<details><summary>{"Quiero pagar de otra forma" if directa else "Sacar otra ficha o pagar de otra forma"}</summary>'
                    '<p>Hazlo solo si no vas a terminar el pago anterior, '
                    f'para que no pagues dos veces.</p>{self._botones(pedido, folio)}</details>' if ficha else "")
            return self._hoja("Tu pago está en proceso", f'<h1>Tu pago está en proceso</h1>{mensaje}<p>{texto}</p>{self._datos(v)}{ver}{otra}', refrescar)
        sitios = " o de ".join({"mercadopago": "Mercado Pago", "paypal": "PayPal"}[p] for p in self.proveedores)
        return self._hoja("Paga tu pedido", f'<h1>Paga tu pedido</h1>{mensaje}{self._datos(v)}{self._botones(pedido, folio)}'
                          f'<p class="nota">Pagas en la página de {sitios}. ORTOSTEP no ve ni guarda los datos de tu tarjeta.</p>', refrescar)

    def no_existe(self) -> str:
        return self._fin("No encontramos este pedido", "Revisa que la liga esté completa o escríbenos con tu folio.", ayuda="Hola, mi liga de pago no abre.")

    def con_falla(self, pedido: str, via: str = "") -> str:
        """Aquí no se sabe si pagó: no se le asegura nada. Si venía de pagar, la página se vuelve a cargar sola."""
        otra_vez = f"/pagar/{pedido}/regreso/{via}" if via else f"/pagar/{pedido}"
        return self._fin("No pudimos cargar tu pedido", "Es una falla nuestra. Si ya pagaste, no pagues otra vez: en unos minutos lo verás aquí.",
                         ayuda="Hola, mi liga de pago no abre.", refrescar=otra_vez, cada=15)
