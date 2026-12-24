"""Ficha de diseño: une el expediente del pedido con las métricas de video y produce
las entradas normalizadas, las banderas de revisión y un diseño sugerido por pie.

La ficha es el contrato entre la página y el sistema de diseño de plantillas:
todo en milímetros, grados y porcentajes del largo del pie (desde el talón).
"""
from __future__ import annotations

import copy
import json
import os
from datetime import datetime, timezone

VERSION_FICHA = 1
AQUI = os.path.dirname(os.path.abspath(__file__))

ZONA_TALON = "Talón"
ZONA_ANTEPIE = "Parte delantera de la planta"
ZONA_ARCO = "Arco"
ZONAS_DORSALES = {"Dedos (dorso)", "Empeine", "Tobillo"}
OTRAS_ZONAS_PLANTA = {"Dedos (planta)", ZONA_ANTEPIE, ZONA_ARCO, "Borde externo"}
# Respuestas del paso 6 de la página: primero las de ahora (hablan de comodidad) y luego los
# diagnósticos que se ofrecían hasta el 17 de diciembre de 2026, que siguen en los pedidos de antes.
PLANTA = "Molestia en la planta del pie"
TALON = {"Molestia en el talón", "Fascitis plantar", "Espolón calcáneo"}
ANTEPIE = {"Incomodidad en la parte delantera del pie", "Dolor en la parte delantera del pie"}
ARCO_BAJO = {"Arco muy bajo", "Pie plano"}
ARCO_ALTO = {"Arco muy alto", "Pie cavo"}
# La agrega __main__ cuando el pedido entra a diseño sin pago (supabase/schema_v5_diseno_automatico.sql).
# Va siempre al final de la lista (append): la del 2x1, si hay, queda primero.
BANDERA_SIN_PAGO = {"codigo": "sin_pago", "bloquea": False,
                    "mensaje": "Este pedido entró a diseño sin estar pagado: confirma el pago antes de imprimirlo."}

# «2x1 de apertura» (supabase/schema_v10_2x1_apertura.sql). Cada par es su propio pedido: el principal (el
# que se cobra, folio X) y el hermano (el par 2, $0, folio X-2). Solo cuentan las columnas que escribe
# crear_pedido; nunca lo que mandó el navegador en `datos`. La vigencia la decidió la base al registrar el
# pedido: aquí NO se mira la fecha, para que un reproceso (v2) en enero siga diciendo lo mismo.
PROMO_2X1 = "2x1_apertura"
PRODUCTOS_2X1 = {"clasica": "Plantilla Clásica", "deportiva": "Plantilla Deportiva"}


def _folio_principal_del_hermano(pedido: dict) -> str | None:
    datos = pedido.get("datos") if isinstance(pedido.get("datos"), dict) else {}
    f = datos.get("pedido_principal_folio")          # lo escribe crear_pedido en el hermano
    if isinstance(f, str) and f.strip():
        return f.strip()
    folio = pedido.get("folio")
    if isinstance(folio, str) and folio.endswith("-2") and len(folio) > 2:
        return folio[:-2]
    return None


def promo_2x1(pedido: dict) -> dict | None:
    """Qué par del 2x1 de apertura es este pedido, o None si no es parte de un 2x1.

    - Principal: promo='2x1_apertura', producto2 no nulo, pedido_principal nulo y no gratis.
    - Hermano: pedido_principal no nulo, promo='2x1_apertura' y producto2 nulo.
    Se ignora (None) si es gratis (con cortesía solo hay 1 par), si algún producto no es Clásica o
    Deportiva, o si los datos no cuadran. Nunca mira la fecha."""
    if not isinstance(pedido, dict) or pedido.get("promo") != PROMO_2X1 or pedido.get("gratis"):
        return None
    folio = pedido.get("folio") if isinstance(pedido.get("folio"), str) else None
    producto, producto2, principal = pedido.get("producto"), pedido.get("producto2"), pedido.get("pedido_principal")
    if producto not in PRODUCTOS_2X1:
        return None
    if not principal:
        # Principal: el que se cobra. Su par 2 es el folio hermano «<folio>-2».
        if producto2 not in PRODUCTOS_2X1 or not folio:
            return None
        otro = {"folio": f"{folio}-2", "producto": producto2}
        mensaje = (f"2x1 de apertura: este folio es el par 1 de 2 ({PRODUCTOS_2X1[producto]}). "
                   f"El par 2 ({PRODUCTOS_2X1[producto2]}) es el folio {otro['folio']}. Fabricar 1 par de cada folio.")
        este_par, codigo, folio_principal = 1, "2x1_par_1_de_2", folio
    else:
        # Hermano: el par 2, que no se cobra aparte.
        if producto2 not in (None, ""):
            return None
        folio_principal = _folio_principal_del_hermano(pedido)
        otro = {"folio": folio_principal, "producto": None}     # el producto del principal no viene en esta fila
        mensaje = (f"2x1 de apertura: este folio es el par 2 de 2 ({PRODUCTOS_2X1[producto]}) del pedido "
                   f"{folio_principal or 'principal'}. Se cobra en el pedido principal.")
        este_par, codigo = 2, "2x1_par_2_de_2"
    return {
        "nombre": PROMO_2X1,
        "este_par": este_par,                 # 1 = principal (se cobra), 2 = hermano ($0)
        "pares_en_total": 2,
        "pares_de_este_folio": 1,             # cada folio se diseña y se fabrica como 1 par
        "producto": producto,
        "folio": folio,
        "folio_principal": folio_principal,
        "otro": otro,
        "codigo": codigo,
        "mensaje": mensaje,
    }


def es_de_doctor(pedido: dict) -> bool:
    """Pedido de la página para doctores (schema_v13_doctores.sql). Lo dice la columna, no los `datos`."""
    return isinstance(pedido, dict) and pedido.get("canal") == "doctor"


def banderas_de_receta(datos: dict) -> list[dict]:
    """La receta del doctor para la diseñadora. El diseño automático no la aplica. El sistema de plantillas muestra hasta
    500 letras por bandera, así que una receta larga va en varias: nunca se corta sin avisar."""
    receta = datos.get("receta") if isinstance(datos.get("receta"), dict) else {}
    texto = " ".join(str(receta.get("texto") or "").split()) or "Está en los archivos que subió."
    trozos = []
    while texto:
        corte = len(texto) if len(texto) <= 370 else (texto.rfind(" ", 200, 370) if " " in texto[200:370] else 370)
        trozos.append(texto[:corte].strip())
        texto = texto[corte:].strip()
    n = len(trozos)
    return [{"codigo": "receta_doctor" if i == 1 else f"receta_doctor_{i}", "bloquea": False,
             "mensaje": (f"RECETA DEL DOCTOR{f' ({i} de {n})' if n > 1 else ''}"
                         + (": aplícala a mano, el diseño automático no la lleva. " if i == 1 else ": ") + t
                         + (("" if t.endswith((".", "!", "?")) else ".") + " Si subió fotos o PDF, están en el panel, pestaña Doctores." if i == n else ""))}
            for i, t in enumerate(trozos, 1)]


def zona_exacta(d: dict) -> str:
    """La zona de dolor como la lee la diseñadora: la parte exacta y en qué pie. Las reglas usan el
    nombre general («zona»); los pedidos de antes solo traen ese."""
    nombre = d.get("detalle") or d.get("zona") or ""
    pie = d.get("pie")
    return nombre + (" · los dos pies" if pie == "ambos" else f" · pie {pie}" if pie else "")


def cargar_reglas(ruta_extra: str | None = None) -> dict:
    with open(os.path.join(AQUI, "reglas_default.json"), encoding="utf-8") as f:
        reglas = json.load(f)
    for ruta in [ruta_extra, os.path.join(os.getcwd(), "reglas.json")]:
        if ruta and os.path.exists(ruta):
            with open(ruta, encoding="utf-8") as f:
                _mezclar(reglas, json.load(f))
    return reglas


def _mezclar(base: dict, extra: dict) -> None:
    for k, v in extra.items():
        if isinstance(v, dict) and isinstance(base.get(k), dict):
            _mezclar(base[k], v)
        else:
            base[k] = v


def _num(x) -> float | None:
    try:
        return float(x) if x not in (None, "", "Otra") else None
    except (TypeError, ValueError):
        return None


def _escalon(tabla: list[dict], valor: float, campo: str) -> float:
    elegido = tabla[0][campo]
    for fila in tabla:
        if valor >= fila["desde_kg"]:
            elegido = fila[campo]
    return elegido


def _pie_desde_datos(datos: dict, lado: str, reglas: dict) -> dict:
    m = ((datos.get("medicion_pie") or {}).get(lado)) or {}
    largo_manual = (datos.get("medidas") or {}).get("largo_pie_cm")
    if m.get("ok"):
        pie = {
            "fuente": "foto_sobre_hoja",
            "confianza": m.get("confianza"),
            "hoja": m.get("hoja"),
            "largo_mm": m.get("largo_mm"),
            "ancho_mm": m.get("ancho_mm"),
            "mtp1_pct": m.get("mtp1_pct"),
            "mtp5_pct": m.get("mtp5_pct"),
            "bola_pct": m.get("bola_pct"),
            "contorno_mm": m.get("contorno_mm"),
            "avisos": m.get("avisos") or [],
        }
    else:
        largo = round(float(largo_manual) * 10) if largo_manual else None
        pie = {
            "fuente": "largo_escrito_por_cliente" if largo else "sin_medicion",
            "confianza": "baja",
            "largo_mm": largo,
            # Ancho estimado: 0.38 del largo (aprox. medio en adultos); solo como respaldo.
            "ancho_mm": round(largo * 0.38) if largo else None,
            "mtp1_pct": None, "mtp5_pct": None, "bola_pct": None, "contorno_mm": None,
            "avisos": [m.get("motivo")] if m.get("motivo") else [],
        }
    if pie["ancho_mm"]:
        pie["ancho_talon_mm"] = round(pie["ancho_mm"] * reglas["ancho_talon_proporcion_del_antepie"])
        pie["ancho_talon_es_estimado"] = True
    return pie


def construir_ficha(pedido: dict, metricas: dict | None = None, reglas: dict | None = None) -> dict:
    """pedido: fila de la tabla `pedidos` (con `datos`), metricas: {'marcha': .., 'marcha-lateral': .., 'sentadilla': ..}."""
    reglas = reglas or cargar_reglas()
    datos = pedido.get("datos") or {}
    metricas = metricas or {}
    doctor = es_de_doctor(pedido)
    # Manda la columna que validó el servidor: el par 2 de un 2x1 trae `datos` copiados del principal, y
    # datos.producto lo escribe el navegador. procesar_local no trae columna y usa datos.producto.
    producto = pedido.get("producto") or datos.get("producto")
    peso = float(datos.get("peso_kg") or 0)
    edad = float(datos.get("edad") or 0)
    act = datos.get("actividad") or {}
    salud = [c for c in (datos.get("salud") or []) if c != "Ninguna de las anteriores"]
    dolor = datos.get("dolor") if isinstance(datos.get("dolor"), list) else []
    zonas = {d.get("zona"): d for d in dolor}
    arco = (datos.get("medidas") or {}).get("arco") or "No sé"

    pies = {lado: _pie_desde_datos(datos, lado, reglas) for lado in ("derecho", "izquierdo")}

    # ---------- banderas ----------
    b = reglas["bloqueos"]
    banderas: list[dict] = []

    # Qué banderas detienen el pedido lo decide reglas["banderas_que_bloquean"] (por prefijo de código).
    # Decisión del usuario (2026-11-26): que todos los pedidos pasen a diseño; las banderas se
    # muestran a la diseñadora, que valida cada caso. Solo bloquea la falta de talla.
    que_bloquean = reglas.get("banderas_que_bloquean")

    def bandera(codigo: str, mensaje: str, bloquea: bool) -> None:
        if que_bloquean is not None:
            bloquea = any(codigo == c or codigo.startswith(c + "_") for c in que_bloquean)
        banderas.append({"codigo": codigo, "mensaje": mensaje, "bloquea": bloquea})

    if b.get("diabetes") and "Diabetes" in salud:
        bandera("diabetes", "Diabetes: revisión obligatoria (IWGDF). Confirmar sensibilidad, circulación, úlceras previas y deformidades; diseño de contacto total con capa superior suave.", True)
    max_dolor = max([int(d.get("intensidad") or 0) for d in dolor] or [0])
    if max_dolor >= b.get("dolor_maximo_igual_o_mayor", 99):
        bandera("dolor_intenso", f"Dolor o incomodidad de {max_dolor}/10: valorar si requiere atención médica antes de la plantilla.", True)
    if edad and edad < b.get("edad_menor_a", 0):
        bandera("menor", f"Paciente de {int(edad)} años: diseño pediátrico a criterio del ortesista.", True)
    if b.get("cirugia_previa") and any(c.startswith("Cirugías") for c in salud):
        bandera("cirugia", "Cirugías o lesiones previas: revisar la nota del cliente.", True)
    if b.get("dolor_dorsal_o_tobillo") and ZONAS_DORSALES & set(zonas):
        bandera("dolor_dorsal", "Dolor o incomodidad en dorso, empeine o tobillo: una plantilla puede no resolverlo; revisar.", True)
    if b.get("medicion_faltante_o_baja_confianza") and not doctor:   # el doctor no hace el escaneo: manda talla y receta
        for lado, p in pies.items():
            if p["fuente"] != "foto_sobre_hoja" or p.get("confianza") == "baja":
                bandera(f"medicion_{lado}", f"Medición del pie {lado} faltante o de baja confianza ({p['fuente']}). Verificar con las fotos.", True)
    l1, l2 = pies["derecho"].get("largo_mm"), pies["izquierdo"].get("largo_mm")
    if l1 and l2 and abs(l1 - l2) > b.get("diferencia_largo_pies_mm", 99):
        bandera("asimetria_largo", f"Diferencia de largo entre pies de {abs(l1 - l2)} mm: verificar fotos (posible error de toma o asimetría real).", True)
    talla_cm = _num((datos.get("medidas") or {}).get("talla_mx"))
    if not talla_cm or not (15 <= talla_cm <= 35):
        bandera("sin_talla", "Falta la talla de calzado o está fuera de 15–35 (eligió «Otra talla»): contactar al cliente para confirmarla.", True)
    lmin, lmax = reglas.get("rango_talla_menos_pie_mm", [5, 22])
    for lado, p in pies.items():
        if talla_cm and p.get("largo_mm") and p["fuente"] == "foto_sobre_hoja":
            dif = talla_cm * 10 - p["largo_mm"]
            if dif < lmin:
                bandera(f"talla_corta_{lado}", f"Talla {talla_cm:g} contra pie {lado} de {p['largo_mm']} mm (diferencia {dif:.0f} mm): la talla parece corta; lo usual es {lmin} a {lmax} mm por encima del pie. Confirmar talla con el cliente.", True)
            elif dif > lmax:
                bandera(f"talla_larga_{lado}", f"Talla {talla_cm:g} contra pie {lado} de {p['largo_mm']} mm (diferencia {dif:.0f} mm): la talla parece grande para el pie. Confirmar talla o medición.", True)
    if "Juanetes" in salud:
        bandera("juanetes", "Juanetes: considerar alivio bajo la 1.ª cabeza metatarsal y calzado con espacio; las revisiones favorecen separadores de dedos.", False)
    if "Molestia en el tobillo o en la pierna" in salud:
        bandera("tobillo_pierna", "Molestia en el tobillo o en la pierna: preguntar en qué parte y desde cuándo (Aquiles, tibial posterior, peroneos) para decidir talonera o soporte.", False)
    if "Tendinitis" in salud:
        bandera("tendinitis", "Tendinitis: confirmar cuál tendón (Aquiles, tibial posterior, peroneos) para decidir talonera o soporte.", False)

    # ---------- métricas útiles para el diseño ----------
    fppa = {}
    sent = (metricas.get("sentadilla") or {}).get("metricas") or {}
    for lado in ("derecho", "izquierdo"):
        if lado in sent:
            fppa[lado] = sent[lado].get("fppa_grados")
    # ---------- validación de los videos en el servidor ----------
    # La página ya los revisó al subirlos; aquí se confirma con el modelo completo y todos los cuadros.
    # Solo se exigen los videos que el pedido dice traer (archivos), para no marcar pedidos de prueba sin videos.
    archivos = {} if doctor else pedido.get("archivos") or {}
    nombres = {"marcha-lateral": "caminando de lado", "marcha": "caminando de frente"}
    # La prueba de movimiento es opcional (decisión del usuario, 2026-12-14: a las personas
    # mayores les cuesta). Si falta o no se pudo medir, se diseña sin el dato de la rodilla y
    # el pedido sigue; por eso sus banderas no empiezan con "video".
    if archivos:
        m = metricas.get("sentadilla")
        if not any(archivos.get(k) for k in ("sentadilla", "sentadilla-der", "sentadilla-izq")):
            bandera("prueba_movimiento_no_hecha", "El cliente no hizo la prueba de movimiento: se diseña sin el dato de alineación de rodilla.", False)
        elif m is None or m.get("error") or not (m.get("metricas") or {}):
            motivo = "no se pudo descargar" if m is None else (m.get("error") or "no se detectó la sentadilla")
            bandera("prueba_movimiento_sin_dato", f"La prueba de movimiento no se pudo medir ({motivo}): se diseña sin el dato de alineación de rodilla.", False)
        elif m.get("faltan"):
            # Versión completa (un video por pierna) con una pierna sin medir.
            for lado, motivo in m["faltan"].items():
                bandera(f"prueba_movimiento_sin_{lado}", f"La prueba de movimiento no se midió en la pierna {lado} ({motivo}): esa pierna se diseña sin el dato de alineación de rodilla.", False)
    for tipo, nombre in nombres.items():
        if not archivos:
            break
        m = metricas.get(tipo)
        if not archivos.get(tipo) or m is None:
            bandera(f"video_{tipo}_faltante", f"Falta el video {nombre} o no se pudo descargar: pedirlo al cliente.", True)
            continue
        cal = m.get("calidad") or {}
        motivo = m.get("error")
        if not motivo and (cal.get("persona_pct", 1) < 0.5 or cal.get("pies_visibles_pct", 1) < 0.5):
            motivo = f"se ve a la persona en {round(100 * cal.get('persona_pct', 0))} % y sus pies en {round(100 * cal.get('pies_visibles_pct', 0))} % del video"
        if motivo:
            bandera(f"video_{tipo}", f"El video {nombre} no sirve para el análisis ({motivo}). Pedir al cliente que lo repita siguiendo las instrucciones.", True)

    lat = (metricas.get("marcha-lateral") or {}).get("metricas") or {}
    if lat.get("asimetria_tiempo_paso_pct") and lat["asimetria_tiempo_paso_pct"] > 10:
        bandera("asimetria_marcha", f"Asimetría de tiempo de paso de {lat['asimetria_tiempo_paso_pct']} % (vista lateral): revisar video.", False)

    # ---------- diseño sugerido por pie ----------
    marco = set(salud)
    # «Molestia en la planta» no dice en qué parte. Si el dibujo señala otra zona de la planta, o marcó
    # también la parte delantera, eso manda; si no, se trata como talón, igual que «Fascitis plantar».
    planta_talon = PLANTA in marco and not OTRAS_ZONAS_PLANTA & set(zonas) and not ANTEPIE & marco
    dolor_talon = ZONA_TALON in zonas or bool(TALON & marco) or planta_talon
    dolor_antepie = ZONA_ANTEPIE in zonas or bool(ANTEPIE & marco)
    plano = bool(ARCO_BAJO & marco) or arco == "Bajo o plano"
    cavo = bool(ARCO_ALTO & marco) or arco == "Alto"
    diabetes = "Diabetes" in salud

    por_pie = {}
    justif: list[str] = []
    for lado, p in pies.items():
        largo = p.get("largo_mm")
        if not largo:
            por_pie[lado] = None
            continue
        arco_mm = reglas["altura_arco_mm"].get(arco, 13) + _escalon(reglas["ajuste_arco_por_peso"], peso, "mm")
        if cavo:
            arco_mm = max(arco_mm, reglas["altura_arco_mm"]["Alto"])
        arco_mm = min(arco_mm, reglas["altura_arco_max_mm"])
        copa = reglas["copa_talon_mm"]["base"]
        if producto == "deportiva":
            copa = max(copa, reglas["copa_talon_mm"]["deportiva"])
        if dolor_talon:
            copa = max(copa, reglas["copa_talon_mm"]["dolor_talon"])
        poste = 0
        if plano:
            poste = max(poste, reglas["poste_medial_retropie_grados"]["pie_plano"])
        if fppa.get(lado) is not None and fppa[lado] > reglas["umbral_fppa_valgo_grados"]:
            poste = max(poste, reglas["poste_medial_retropie_grados"]["fppa_valgo"])
        poste = min(poste, reglas["poste_medial_retropie_grados"]["maximo"])
        linea_mt = None
        if p.get("mtp1_pct") and p.get("mtp5_pct"):
            linea_mt = (p["mtp1_pct"] + p["mtp5_pct"]) / 2
        linea_mt = linea_mt or reglas["linea_metatarsal_pct_por_defecto"]
        almohadilla = None
        if dolor_antepie and not diabetes:
            a = reglas["almohadilla_metatarsal"]
            centro_mm = linea_mt * largo - reglas["posicion_almohadilla_metatarsal_mm_antes_de_cabezas"] - a["largo_mm"] / 2
            almohadilla = {"centro_desde_talon_mm": round(centro_mm), "centro_pct": round(centro_mm / largo, 3),
                           "altura_mm": a["altura_mm"], "largo_mm": a["largo_mm"], "ancho_mm": a["ancho_mm"]}
        if diabetes:
            poste = 0
            arco_mm = min(arco_mm, reglas["altura_arco_mm"]["Medio"])
        largo_plantilla = (round(talla_cm * 10 + reglas["largo_plantilla_desde_talla_mm"]) if talla_cm
                           else largo + reglas["largo_plantilla_sin_talla_extra_mm"])
        por_pie[lado] = {
            "largo_plantilla_mm": largo_plantilla,
            "largo_plantilla_desde": "talla" if talla_cm else "largo_del_pie",
            "largo_pie_mm": largo,
            "ancho_antepie_mm": p.get("ancho_mm"),
            "ancho_talon_mm": p.get("ancho_talon_mm"),
            "linea_metatarsal_pct": round(linea_mt, 3),
            "altura_arco_mm": arco_mm,
            "pico_arco_pct": reglas.get("pico_arco_pct", 0.42),
            "copa_talon_mm": copa,
            "poste_medial_retropie_grados": poste,
            "almohadilla_metatarsal": almohadilla,
            "talon_suave": bool(dolor_talon),
            "soporte_lateral": bool(cavo),
            "espesor_base_mm": reglas["espesor_base_mm"].get(producto, 3.0),
            "contorno_pie_mm": p.get("contorno_mm"),
        }
    if plano:
        justif.append("Arco bajo o pie plano: poste medial de retropié.")
    if cavo:
        justif.append("Arco alto o pie cavo: arco relleno y soporte lateral; más amortiguación.")
    if dolor_talon:
        justif.append("Molestia en el talón o en la planta: copa de talón más profunda y zona de talón más suave. Nota: si ya le diagnosticaron fascitis, la guía JOSPT 2023 no recomienda la plantilla como tratamiento aislado.")
    if dolor_antepie and not diabetes:
        justif.append("Incomodidad en el antepié: almohadilla metatarsal unos 8 mm antes de la línea de cabezas metatarsales.")
    if any(v is not None and v > reglas["umbral_fppa_valgo_grados"] for v in fppa.values()):
        justif.append(f"FPPA de rodilla mayor a {reglas['umbral_fppa_valgo_grados']}° en la sentadilla: poste medial leve (tamizaje 2D).")
    if diabetes:
        justif.append("Diabetes: sin postes ni almohadilla automática; contacto total y capa superior suave; requiere revisión.")

    relleno = _escalon(reglas["relleno_tpu_pct"], peso, "pct")
    if producto == "deportiva":
        relleno += reglas["relleno_extra_deportiva_pct"]
    if cavo:
        relleno -= 5
    impresion = {
        "material": "TPU 95A",
        "patron_relleno": "giroide",
        "relleno_pct": relleno,
        "relleno_zona_talon_pct": reglas["relleno_zona_talon_suave_pct"] if dolor_talon else None,
        "perimetros": 2, "capa_superior_inferior_mm": 0.6, "altura_capa_mm": 0.2,
    }

    # ---------- 2x1 de apertura ----------
    # En la POSICIÓN 0 y con código corto: el sistema de plantillas recorta a 20 banderas y su cabecera
    # muestra pocos caracteres. No bloquea nunca (no pasa por bandera(), que aplica banderas_que_bloquean).
    promo = promo_2x1(pedido)
    if promo:
        banderas.insert(0, {"codigo": promo["codigo"], "mensaje": promo["mensaje"], "bloquea": False})
        justif.insert(0, promo["mensaje"])

    if doctor:
        receta = banderas_de_receta(datos)
        banderas[:0] = receta
        justif.insert(0, "Pedido de doctor: manda su receta, no estas sugerencias. " + receta[0]["mensaje"])

    bloquea = any(x["bloquea"] for x in banderas)
    return {
        "version_ficha": VERSION_FICHA,
        "generada": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "pedido": {
            "id": pedido.get("id"), "folio": pedido.get("folio"), "producto": producto,
            "color": datos.get("color"), "talla_mx": (datos.get("medidas") or {}).get("talla_mx"),
            "promo": promo,                   # informativo; None si no es parte de un 2x1
        },
        "paciente": {
            "edad": edad or None, "sexo": datos.get("sexo"), "peso_kg": peso or None, "estatura_cm": datos.get("estatura_cm"),
            "uso": act.get("uso"), "deporte": act.get("deporte"), "frecuencia": act.get("frecuencia"),
            "horas_de_pie": act.get("horas_de_pie"), "calzado": act.get("calzado"), "ancho_autodeclarado": act.get("ancho"),
        },
        "pies": pies,
        "clinica": {"arco_autodeclarado": arco, "condiciones": salud, "dolor": dolor, "nota_salud": datos.get("salud_nota"), "objetivo": datos.get("objetivo")},
        "marcha": metricas,
        "banderas": banderas,
        "requiere_revision": bloquea,
        "estado_sugerido": "requiere_revision" if bloquea else "listo_para_disenar",
        "diseno_sugerido": {
            "por_pie": por_pie,
            "impresion": impresion,
            "justificacion": justif,
            "nota": "Parámetros por defecto configurables (reglas.json), basados en opinión experta y evidencia limitada. El ortesista decide.",
        },
    }


def ficha_sin_contornos(ficha: dict) -> dict:
    """Copia ligera para guardar en la base de datos (sin los contornos en mm)."""
    f = copy.deepcopy(ficha)
    for p in f["pies"].values():
        p.pop("contorno_mm", None)
    for p in (f["diseno_sugerido"]["por_pie"] or {}).values():
        if p:
            p.pop("contorno_pie_mm", None)
    return f
