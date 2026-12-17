"""Pruebas sin video real: series de puntos sintéticas con cadencia conocida y una ficha de ejemplo.
Ejecutar:  .venv\\Scripts\\python -m pytest -q   (o)   .venv\\Scripts\\python tests\\test_basico.py
"""
import json
import math
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from ortostep_worker import ficha, marcha, reporte  # noqa: E402

AQUI = os.path.dirname(os.path.abspath(__file__))


def serie_caminando(cadencia=108.0, fps=30.0, dur=12.0, ancho=1920, alto=1080, asim=0.0, t=None):
    """Persona caminando de izquierda a derecha y regresando (vista lateral). t: instantes propios,
    para simular videos con cuadros irregulares."""
    t = np.arange(0, dur, 1 / fps) if t is None else np.asarray(t, dtype=float)
    n = len(t)
    xy = np.full((n, 33, 2), np.nan)
    f_zancada = cadencia / 120.0  # zancadas por segundo
    # Cadera: va y viene (dos tramos), coordenadas normalizadas.
    ida = t < dur / 2
    cx = np.where(ida, 0.15 + 0.7 * (t / (dur / 2)), 0.85 - 0.7 * ((t - dur / 2) / (dur / 2)))
    direc = np.where(ida, 1.0, -1.0)
    fase = 2 * math.pi * f_zancada * t
    amp = 0.06
    for lado, desfase in ((0, 0.0), (1, math.pi + asim)):
        osc = amp * np.sin(fase + desfase)
        tal = cx + direc * osc
        pun = tal + direc * 0.03
        k_tal, k_pun, k_tob = (29, 31, 27) if lado == 0 else (30, 32, 28)
        xy[:, k_tal] = np.stack([tal, np.full(n, 0.9)], 1)
        xy[:, k_pun] = np.stack([pun, np.full(n, 0.9)], 1)
        xy[:, k_tob] = np.stack([tal + direc * 0.01, np.full(n, 0.87)], 1)
    for k, y in ((23, 0.5), (24, 0.5), (25, 0.68), (26, 0.68), (0, 0.15), (11, 0.28), (12, 0.28)):
        xy[:, k] = np.stack([cx, np.full(n, y)], 1)
    vis = np.ones((n, 33))
    return marcha.Serie(t, xy, vis, fps, ancho, alto, n)


def test_cadencia_lateral():
    r = marcha.marcha_lateral(serie_caminando(cadencia=108), estatura_cm=165)
    c = r["metricas"]["cadencia_pasos_min"]
    assert abs(c - 108) < 6, r


def test_cadencia_frontal():
    s = serie_caminando(cadencia=100)
    # En vista frontal, la diferencia vertical entre tobillos oscila con cada paso.
    fase = 2 * math.pi * (100 / 120.0) * s.t
    s.xy[:, 27, 1] = 0.85 + 0.02 * np.sin(fase)
    s.xy[:, 28, 1] = 0.85 - 0.02 * np.sin(fase)
    r = marcha.marcha_frontal(s)
    assert abs(r["metricas"]["cadencia_pasos_min"] - 100) < 6, r


def pedido_ejemplo():
    with open(os.path.join(AQUI, "pedido_ejemplo.json"), encoding="utf-8") as f:
        return json.load(f)


def test_ficha_y_reporte():
    p = pedido_ejemplo()
    f = ficha.construir_ficha(p, {"sentadilla": {"metricas": {"derecho": {"fppa_grados": 14.0}, "izquierdo": {"fppa_grados": 4.0}}}})
    d = f["diseno_sugerido"]["por_pie"]["derecho"]
    assert d["largo_plantilla_mm"] == 265                  # talla 26.5 -> 265 mm (tabla del sistema de diseño)
    assert d["poste_medial_retropie_grados"] >= 2          # FPPA 14° > umbral
    assert d["almohadilla_metatarsal"] is not None          # dolor en antepié
    assert d["copa_talon_mm"] == 15                         # fascitis
    assert not f["requiere_revision"], f["banderas"]
    html = reporte.generar(f)
    assert "Ficha de diseño" in html and "<svg" in html
    # Exportación para el sistema de diseño (formato acordado)
    import copy
    from ortostep_worker import exportacion
    e = exportacion.para_diseno(p, f)
    assert e["producto"]["tipo"] == "DEPORTIVA" and e["producto"]["talla_cm"] == 26.5
    assert e["pies"]["derecho"]["mtf1_pct"] == 0.716
    c = e["pies"]["derecho"]["contorno_mm"]
    assert min(pt[1] for pt in c) == 0 and abs(sum(pt[0] for pt in c if pt[1] == 0)) < 1e-6  # origen en el talón
    assert "Fascitis plantar" in e["autodeclarado"]["condiciones"]
    assert "notas" not in e                                   # lo autodeclarado nunca va a notas
    assert e["producto"]["horma_para_diseno"] == "DEPORTIVA" and e["sucursal"] == "ORTOSTEP"
    assert e["politica_autodeclarado"] == "solo_informativo"
    ps = copy.deepcopy(p); ps["datos"]["producto"] = "sandalia"
    es = exportacion.para_diseno(ps, ficha.construir_ficha(ps))
    assert es["producto"]["tipo"] == "SANDALIA" and es["producto"]["horma_para_diseno"] == "CLASICA" and es["producto"]["soportado_por_sistema_de_diseno"]
    # Dolor: la diseñadora lee la parte exacta y el pie; los pedidos de antes siguen igual.
    assert e["autodeclarado"]["dolor"][0]["zona"] == "Talón"
    pd = copy.deepcopy(p); pd["datos"]["dolor"] = [
        {"zona": "Parte delantera de la planta", "detalle": "Planta, en la base del dedo gordo", "pie": "derecho", "desde": "Más de 1 año", "intensidad": 7, "cuando": []},
        {"zona": "Tobillo", "detalle": "Tendón de Aquiles", "pie": "ambos", "desde": "Menos de 1 mes", "intensidad": 3, "cuando": []}]
    fd = ficha.construir_ficha(pd); ed = exportacion.para_diseno(pd, fd)
    assert [x["zona"] for x in ed["autodeclarado"]["dolor"]] == ["Planta, en la base del dedo gordo · pie derecho", "Tendón de Aquiles · los dos pies"]
    assert fd["diseno_sugerido"]["por_pie"]["derecho"]["almohadilla_metatarsal"] and any(b["codigo"] == "dolor_dorsal" for b in fd["banderas"])
    assert "Tendón de Aquiles · los dos pies 3/10" in reporte.generar(fd)
    m = exportacion.medidas_json(f)
    assert m["right"] == {"footLength": 250, "footWidth": 96}
    # Talla corta para el pie medido: bandera que obliga a revisión.
    import copy
    p3 = copy.deepcopy(p); p3["datos"]["medidas"]["talla_mx"] = "25"
    f3 = ficha.construir_ficha(p3)
    tc = [b for b in f3["banderas"] if b["codigo"].startswith("talla_corta")]
    assert tc and not tc[0]["bloquea"] and not f3["requiere_revision"]   # se informa, no detiene
    # Si se vuelve a configurar como bloqueante, sí detiene.
    r3 = ficha.cargar_reglas(); r3["banderas_que_bloquean"] = ["sin_talla", "talla_corta"]
    assert ficha.construir_ficha(p3, reglas=r3)["requiere_revision"]
    # Con diabetes se bloquea y no se ponen postes automáticos.
    p["datos"]["salud"].append("Diabetes")
    f2 = ficha.construir_ficha(p)
    dia = [b for b in f2["banderas"] if b["codigo"] == "diabetes"]
    assert dia and not dia[0]["bloquea"] and not f2["requiere_revision"]   # visible para la diseñadora, no detiene
    assert f2["diseno_sugerido"]["por_pie"]["derecho"]["poste_medial_retropie_grados"] == 0



def test_respuestas_de_comodidad():
    """La página ya no ofrece diagnósticos: las respuestas nuevas dan el mismo diseño que las de antes."""
    import copy
    base = pedido_ejemplo(); base["datos"].update(dolor="sin dolor", salud=[], producto="clasica"); base["datos"]["medidas"]["arco"] = "Medio"

    def con(*salud, dolor="sin dolor"):
        p = copy.deepcopy(base); p["datos"].update(salud=list(salud), dolor=dolor)
        f = ficha.construir_ficha(p)
        return f["diseno_sugerido"], [b["codigo"] for b in f["banderas"]]

    for antes, ahora in (("Fascitis plantar", "Molestia en la planta del pie"), ("Espolón calcáneo", "Molestia en el talón"), ("Pie plano", "Arco muy bajo"),
                         ("Pie cavo", "Arco muy alto"), ("Dolor en la parte delantera del pie", "Incomodidad en la parte delantera del pie")):
        assert con(antes) == con(ahora) and con(ahora)[0] != con()[0], ahora
    zona = lambda z: [{"zona": z, "detalle": z, "pie": "ambos", "desde": "Menos de 1 mes", "intensidad": 4, "cuando": []}]
    talon = lambda d: d["por_pie"]["derecho"]["talon_suave"]
    planta = "Molestia en la planta del pie"
    assert talon(con(planta)[0]) and talon(con(planta, dolor=zona("Talón"))[0]) and talon(con(planta, dolor=zona("Empeine"))[0])
    for z in ("Parte delantera de la planta", "Arco", "Dedos (planta)", "Borde externo"):   # el dibujo dice en qué parte: manda el dibujo
        assert not talon(con(planta, dolor=zona(z))[0]), z
        assert talon(con("Molestia en el talón", dolor=zona(z))[0]), z
    # La parte delantera también puede venir de la misma lista. Con «Molestia en el talón» el talón siempre cuenta: en eso (y en
    # «planta») convierte la página un «Fascitis plantar» que se quedó a medias, para que dé lo mismo con cualquier dibujo.
    delante = "Incomodidad en la parte delantera del pie"
    for z in ("sin dolor", zona("Empeine")):
        assert con(planta, delante, dolor=z)[0] == con(delante, dolor=z)[0] and not talon(con(planta, delante, dolor=z)[0])
    for z in ("sin dolor", zona("Arco"), zona("Parte delantera de la planta"), zona("Talón")):
        assert con("Fascitis plantar", dolor=z) == con(planta, "Molestia en el talón", dolor=z)
        assert con("Fascitis plantar", "Dolor en la parte delantera del pie", dolor=z) == con(planta, "Molestia en el talón", delante, dolor=z)
    assert "tobillo_pierna" in con("Molestia en el tobillo o en la pierna")[1] and con("Ninguna de las anteriores") == con()


class SupabaseFalso:
    """Simula Supabase para probar el flujo de procesar_pedido sin red."""
    def __init__(self, ultimo=None, automatico=False, falla=None):
        self.ultimo, self.subidos, self.filas, self.estados = ultimo, {}, [], []
        self.automatico, self.falla = automatico, falla
    def descargar(self, ruta, destino):
        assert self.falla, "no debería descargar sin videos"
        import requests
        resp = requests.Response(); resp.status_code = self.falla
        raise requests.HTTPError("falla", response=resp)
    def diseno_automatico(self):
        return self.automatico
    def subir(self, ruta, contenido, tipo):
        self.subidos[ruta] = len(contenido); return ruta
    def ultimo_diseno(self, pedido_id):
        return self.ultimo
    def guardar_diseno(self, fila):
        self.filas.append(fila)
    def marcar_pedido(self, pedido_id, estado):
        self.estados.append(estado)


def test_versiones_al_reprocesar():
    from ortostep_worker.__main__ import procesar_pedido
    reglas = ficha.cargar_reglas()
    p = pedido_ejemplo()
    sb = SupabaseFalso(None)
    r = procesar_pedido(sb, p, reglas)
    assert r["version"] == 1 and r["estado"] == "ficha_lista"
    assert f"{p['id']}/v1/para_diseno.json" in sb.subidos and f"{p['id']}/v1/medidas.json" in sb.subidos
    # Ficha aún no tomada: se reescribe la misma versión.
    sb = SupabaseFalso({"version": 1, "estado": "ficha_lista"})
    assert procesar_pedido(sb, p, reglas)["version"] == 1
    # Ya tomada o validada por el sistema de plantillas: versión nueva, nunca se pisa.
    for estado in ("en_cola_diseno", "stl_validado", "rechazado"):
        sb = SupabaseFalso({"version": 1, "estado": estado})
        assert procesar_pedido(sb, p, reglas)["version"] == 2
        assert f"{p['id']}/v2/para_diseno.json" in sb.subidos and sb.filas[0]["version"] == 2
    # Sin talla: bandera que bloquea.
    import copy
    p2 = copy.deepcopy(p); p2["datos"]["medidas"]["talla_mx"] = "Otra"
    f2 = ficha.construir_ficha(p2)
    assert any(b["codigo"] == "sin_talla" for b in f2["banderas"]) and f2["requiere_revision"]


def test_diseno_automatico():
    """El aviso «sin pagar» solo sale con el interruptor encendido; un video perdido no atora el pedido."""
    import requests
    from ortostep_worker.__main__ import procesar_pedido
    reglas, p = ficha.cargar_reglas(), pedido_ejemplo()
    def banderas(pedido, **kw):
        sb = SupabaseFalso(**kw); r = procesar_pedido(sb, pedido, reglas)
        return [b["codigo"] for b in sb.filas[0]["banderas"]], r["estado"]
    b, estado = banderas(p, automatico=True)
    assert "sin_pago" in b and estado == "ficha_lista", (b, estado)          # avisa, no detiene
    assert "sin_pago" not in banderas(p)[0]
    assert "sin_pago" not in banderas(dict(p, pagado=True), automatico=True)[0]
    assert "sin_pago" not in banderas(dict(p, gratis=True), automatico=True)[0]
    con_videos = dict(p, archivos={"marcha": "x/marcha.mp4", "marcha-lateral": "x/lateral.mp4"})
    b, estado = banderas(con_videos, automatico=True, falla=400)             # el archivo no existe: se marca
    assert "video_marcha_faltante" in b and estado == "requiere_revision", (b, estado)
    try:
        banderas(con_videos, automatico=True, falla=503)                     # falla pasajera: se reintenta entero
        raise AssertionError("debía fallar")
    except requests.HTTPError:
        pass


def test_vigilar_no_disena_dos_veces():
    """Si la ficha se guardó y falló solo el último paso, el reintento no crea otra versión. Un reproceso a propósito, sí."""
    import contextlib, io
    from ortostep_worker import __main__ as programa, supabase_api

    class Base(SupabaseFalso):
        def __init__(self, fallas=0, version=0, falla_subir=0):
            super().__init__({"version": version, "estado": "en_cola_diseno"} if version else None)
            self.fallas, self.falla_subir, self.estado, self.vueltas = fallas, falla_subir, "nuevo", 0
        def pedidos_pendientes(self):
            self.vueltas += 1
            if self.vueltas > 8:
                raise KeyboardInterrupt
            return [pedido_ejemplo()] if self.estado == "nuevo" else []
        def subir(self, ruta, contenido, tipo):
            if self.falla_subir:
                self.falla_subir -= 1
                raise OSError("almacenamiento caído")
            return super().subir(ruta, contenido, tipo)
        def guardar_diseno(self, fila):
            super().guardar_diseno(fila)
            self.ultimo = {"version": fila["version"], "estado": "en_cola_diseno"}      # el sistema de plantillas la toma enseguida
        def marcar_pedido(self, pedido_id, estado):
            if self.fallas:
                self.fallas -= 1
                raise OSError("503")
            self.estado = estado

    def correr(**kw):
        sb = Base(**kw)
        original, dormir = supabase_api.Supabase, programa.time.sleep
        supabase_api.Supabase, programa.time.sleep = (lambda *a: sb), (lambda s: None)
        try:
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                programa.main(["x", "vigilar"])
        except KeyboardInterrupt:
            pass
        finally:
            supabase_api.Supabase, programa.time.sleep = original, dormir
        return [f["version"] for f in sb.filas], sb.estado
    assert correr() == ([1], "ficha_lista")
    assert correr(fallas=1) == ([1], "ficha_lista") and correr(fallas=3) == ([1], "ficha_lista")
    assert correr(version=1) == ([2], "ficha_lista")                         # lo pusieron en «nuevo» para rehacerlo
    assert correr(version=1, falla_subir=2) == ([2], "ficha_lista")
    assert correr(falla_subir=99) == ([], "error_ficha")


def test_videos_validados_en_servidor():
    import copy
    p = pedido_ejemplo()
    p["archivos"] = {"marcha": "x/marcha.mp4", "marcha-lateral": "x/marcha-lateral.mp4", "sentadilla": "x/sentadilla.mp4"}
    bueno = {"calidad": {"persona_pct": 1.0, "pies_visibles_pct": 0.95}, "metricas": {"cadencia_pasos_min": 110}}
    sent_ok = {"calidad": {"persona_pct": 1.0, "pies_visibles_pct": 0.95}, "metricas": {"derecho": {"fppa_grados": 5}}}
    todo_bien = {"marcha": bueno, "marcha-lateral": bueno, "sentadilla": sent_ok}
    f = ficha.construir_ficha(p, todo_bien)
    assert not any(b["codigo"].startswith("video") for b in f["banderas"]) and not f["requiere_revision"]
    # Un video sin pasos detectados detiene el pedido.
    m = copy.deepcopy(todo_bien); m["marcha-lateral"] = {"calidad": {"persona_pct": 1, "pies_visibles_pct": 1}, "error": "No se detectaron pasos"}
    f = ficha.construir_ficha(p, m)
    assert any(b["codigo"] == "video_marcha-lateral" and b["bloquea"] for b in f["banderas"]) and f["requiere_revision"]
    # Pies casi no visibles detienen el pedido.
    m = copy.deepcopy(todo_bien); m["marcha"]["calidad"]["pies_visibles_pct"] = 0.3
    assert ficha.construir_ficha(p, m)["requiere_revision"]
    # Falta un video de marcha que el pedido dice traer: se detiene.
    m = copy.deepcopy(todo_bien); del m["marcha"]
    f = ficha.construir_ficha(p, m)
    assert any(b["codigo"] == "video_marcha_faltante" for b in f["banderas"]) and f["requiere_revision"]
    # La prueba de movimiento es opcional: si no se midió, avisa pero el pedido sigue.
    m = copy.deepcopy(todo_bien); m["sentadilla"]["metricas"] = {}
    f = ficha.construir_ficha(p, m)
    assert any(b["codigo"] == "prueba_movimiento_sin_dato" and not b["bloquea"] for b in f["banderas"])
    assert not f["requiere_revision"]
    # Quien no pudo hacerla no la sube: tampoco se detiene.
    p2 = copy.deepcopy(p); del p2["archivos"]["sentadilla"]
    m = copy.deepcopy(todo_bien); del m["sentadilla"]
    f = ficha.construir_ficha(p2, m)
    assert any(b["codigo"] == "prueba_movimiento_no_hecha" and not b["bloquea"] for b in f["banderas"])
    assert not f["requiere_revision"]
    # Aunque en la base sigan las reglas viejas que bloquean todo lo que empiece con "video".
    reglas = ficha.cargar_reglas(); reglas["banderas_que_bloquean"] = ["sin_talla", "video"]
    assert not ficha.construir_ficha(p2, m, reglas)["requiere_revision"]


def serie_sentadilla(modo: str, valgo: float = 0.0, fps=30.0, dur=10.0):
    """De frente a la cámara: 3 sentadillas. modo 'dos_piernas' (versión fácil), 'una_pierna'
    (las dos piernas en el mismo video) o 'apoyo_izquierdo' / 'apoyo_derecho' (un video por pierna).
    valgo: cuánto se va cada rodilla hacia adentro al bajar (en fracción del ancho)."""
    t = np.arange(0, dur, 1 / fps)
    n = len(t)
    xy = np.full((n, 33, 2), np.nan)
    baja = np.clip(np.sin(2 * math.pi * 3 / dur * t - math.pi / 2) * 0.5 + 0.5, 0, 1)  # 0 de pie, 1 abajo
    # La izquierda de la persona sale a la derecha de la imagen.
    lados = ((23, 25, 27, 29, 31, 1.0), (24, 26, 28, 30, 32, -1.0))
    for i_lado, (cad, rod, tob, tal, pun, sx) in enumerate(lados):
        x = 0.5 + sx * 0.04
        levantado = np.zeros(n)
        if modo == "una_pierna":
            # Primera mitad apoya la izquierda (el pie derecho arriba), luego al revés.
            arriba = (t >= dur / 2) if i_lado == 0 else (t < dur / 2)
            levantado = np.where(arriba, 0.06, 0.0)
        elif modo in ("apoyo_izquierdo", "apoyo_derecho"):
            # Todo el video sobre una pierna: la otra queda levantada.
            apoya = 0 if modo == "apoyo_izquierdo" else 1
            levantado = np.full(n, 0.0 if i_lado == apoya else 0.06)
        xy[:, cad] = np.stack([np.full(n, x), 0.50 + 0.08 * baja], 1)
        xy[:, rod] = np.stack([x - sx * valgo * baja, 0.68 + 0.02 * baja - levantado], 1)
        xy[:, tob] = np.stack([np.full(n, x), 0.87 - levantado], 1)
        xy[:, tal] = np.stack([np.full(n, x), 0.89 - levantado], 1)
        xy[:, pun] = np.stack([np.full(n, x), 0.90 - levantado], 1)
    for k, x, y in ((0, 0.5, 0.15), (11, 0.55, 0.28), (12, 0.45, 0.28)):
        xy[:, k] = np.stack([np.full(n, x), y + 0.08 * baja], 1)
    return marcha.Serie(t, xy, np.ones((n, 33)), fps, 1080, 1920, n)


def test_sentadilla_dos_piernas():
    r = marcha.sentadilla(serie_sentadilla("dos_piernas", valgo=0.02))
    assert r.get("modo") == "dos_piernas", r
    for lado in ("izquierdo", "derecho"):
        assert r["metricas"][lado]["fppa_grados"] > 3, r  # la rodilla se va hacia adentro
        assert r["metricas"][lado]["bajada_cadera_pct"] >= 15, r
    # Rodillas alineadas: sin valgo.
    r = marcha.sentadilla(serie_sentadilla("dos_piernas", valgo=0.0))
    assert all(abs(m["fppa_grados"]) < 2 for m in r["metricas"].values()), r
    # De pie sin bajar: no hay nada que medir.
    s = serie_sentadilla("dos_piernas")
    s.xy[:, [0, 11, 12, 23, 24, 25, 26], 1] = s.xy[0, [0, 11, 12, 23, 24, 25, 26], 1]
    assert marcha.sentadilla(s)["metricas"] == {}


def test_sentadilla_una_pierna_sigue_igual():
    r = marcha.sentadilla(serie_sentadilla("una_pierna", valgo=0.02))
    assert r.get("modo") == "una_pierna", r
    assert set(r["metricas"]) == {"izquierdo", "derecho"}, r
    assert "caida_pelvis_grados" in r["metricas"]["izquierdo"]


def test_sentadilla_un_video_por_pierna():
    import copy
    der = marcha.sentadilla(serie_sentadilla("apoyo_derecho", valgo=0.04))
    izq = marcha.sentadilla(serie_sentadilla("apoyo_izquierdo", valgo=0.04))
    assert der.get("modo") == "una_pierna" and set(der["metricas"]) == {"derecho"}, der
    assert set(izq["metricas"]) == {"izquierdo"}, izq
    # Los dos videos se juntan en un solo resultado "sentadilla", con la forma de siempre.
    res = marcha.unir_sentadillas({"marcha": {"x": 1}, "sentadilla-der": der, "sentadilla-izq": izq})
    assert set(res) == {"marcha", "sentadilla"}, res
    s = res["sentadilla"]
    assert s["modo"] == "una_pierna_por_video" and set(s["metricas"]) == {"derecho", "izquierdo"} and "faltan" not in s, s
    assert all(v["fppa_grados"] > 10 for v in s["metricas"].values()), s
    # Video en espejo (la cámara frontal cambia izquierda por derecha): manda la tarjeta.
    res = marcha.unir_sentadillas({"sentadilla-der": izq, "sentadilla-izq": der})
    s = res["sentadilla"]
    assert set(s["metricas"]) == {"derecho", "izquierdo"} and s["videos"]["derecho"]["pierna_detectada"] == "izquierdo", s
    # Sin pedidos de la versión completa, nada cambia.
    viejo = {"sentadilla": izq}
    assert marcha.unir_sentadillas(viejo) is viejo

    p = pedido_ejemplo()
    bueno = {"calidad": {"persona_pct": 1.0, "pies_visibles_pct": 0.95}, "metricas": {"cadencia_pasos_min": 110}}
    p["archivos"] = {"marcha": "x/marcha.mp4", "marcha-lateral": "x/marcha-lateral.mp4",
                     "sentadilla-der": "x/sentadilla-der.mp4", "sentadilla-izq": "x/sentadilla-izq.mp4"}
    todo = marcha.unir_sentadillas({"marcha": bueno, "marcha-lateral": copy.deepcopy(bueno), "sentadilla-der": der, "sentadilla-izq": izq})
    f = ficha.construir_ficha(p, todo)
    assert not any(b["codigo"].startswith("prueba_movimiento") for b in f["banderas"]), f["banderas"]
    assert not f["requiere_revision"]
    assert any("FPPA" in j for j in f["diseno_sugerido"]["justificacion"]), f["diseno_sugerido"]["justificacion"]
    # Una pierna sin medir: avisa cuál, pero el pedido sigue.
    todo = marcha.unir_sentadillas({"marcha": bueno, "marcha-lateral": copy.deepcopy(bueno), "sentadilla-der": der,
                                    "sentadilla-izq": {"calidad": {"persona_pct": 0.2}, "error": "No se detectó a la persona en suficientes cuadros."}})
    f = ficha.construir_ficha(p, todo)
    b = [x for x in f["banderas"] if x["codigo"].startswith("prueba_movimiento")]
    assert [x["codigo"] for x in b] == ["prueba_movimiento_sin_izquierdo"] and not b[0]["bloquea"], b
    assert not f["requiere_revision"]
    # Ninguna pierna medida: igual que antes, se diseña sin el dato.
    todo = marcha.unir_sentadillas({"marcha": bueno, "marcha-lateral": copy.deepcopy(bueno),
                                    "sentadilla-der": {"error": "x"}, "sentadilla-izq": {"error": "y"}})
    f = ficha.construir_ficha(p, todo)
    assert any(x["codigo"] == "prueba_movimiento_sin_dato" and not x["bloquea"] for x in f["banderas"]), f["banderas"]
    assert not f["requiere_revision"]


if __name__ == "__main__":
    for nombre, prueba in list(globals().items()):
        if nombre.startswith("test_"):
            prueba()
            print("ok", nombre)
    # El Dockerfile corre este archivo: aquí van también las del tiempo de los videos grabados en la página.
    import test_tiempo_video
    test_tiempo_video.correr()
    print("OK")
