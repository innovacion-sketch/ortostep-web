"""El tiempo de cada cuadro en los videos que se graban en la página (MediaRecorder).
Sin red y sin el modelo de pose. Los videos de tests/videos/ salieron de MediaRecorder en Chromium
y cada cuadro lleva pintado abajo su tiempo real en milisegundos (dos bloques guía, 1 y 0, y 18 bits):
- grabado-camara-*: cámara (getUserMedia) que a la mitad baja de 30 a 15 cuadros por segundo.
- grabado-irregular-vp9: cuadros perdidos todo el tiempo y una pausa de 0.4 s a los 5 s.
Ejecutar:  .venv\\Scripts\\python tests\\test_tiempo_video.py
"""
import os
import sys
import tempfile
import types
from unittest import mock

import numpy as np

AQUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(AQUI))
sys.path.insert(0, AQUI)
from ortostep_worker import marcha  # noqa: E402
from test_basico import serie_caminando, serie_sentadilla  # noqa: E402

GRABADOS = ("grabado-camara-vp8.webm", "grabado-camara-avc1.mp4", "grabado-irregular-vp9.webm")


def tiempo_pintado(img) -> int:
    """Lee los milisegundos pintados en el cuadro."""
    alto, ancho = img.shape[:2]
    b = ancho / 20
    bits = [int(img[int(alto * .82):int(alto * .95), int(k * b + b * .3):int(k * b + b * .7), 1].mean() > 125) for k in range(20)]
    assert bits[:2] == [1, 0], bits
    return int("".join(map(str, bits[2:])), 2)


def extraer_con_persona(video: str, cadencia=108.0, asim=0.0):
    """Corre extraer_poses de verdad, pero en lugar de MediaPipe pone un detector que 've' a una
    persona caminando, con cadencia conocida, en el instante real que cada cuadro trae pintado."""
    visto, marcas = [], []

    class Detector:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def detect_for_video(self, img, t_ms):
            visto.append(tiempo_pintado(img) / 1000.0)
            marcas.append(t_ms)
            xy = serie_caminando(cadencia=cadencia, asim=asim, t=[visto[-1] - visto[0]]).xy[0]
            return types.SimpleNamespace(pose_landmarks=[[types.SimpleNamespace(x=x, y=y, visibility=1.0) for x, y in xy]])

    vision = types.SimpleNamespace(PoseLandmarkerOptions=lambda **k: None, RunningMode=types.SimpleNamespace(VIDEO=1),
                                   PoseLandmarker=types.SimpleNamespace(create_from_options=lambda o: Detector()))
    tareas = types.SimpleNamespace(BaseOptions=lambda **k: None, vision=vision)
    mp = types.SimpleNamespace(Image=lambda image_format, data: data, ImageFormat=types.SimpleNamespace(SRGB=1))
    falsos = {"mediapipe": mp, "mediapipe.tasks": types.SimpleNamespace(python=tareas), "mediapipe.tasks.python": tareas}
    with mock.patch.dict(sys.modules, falsos):
        s = marcha.extraer_poses(video, "sin-modelo")
    assert (np.diff(marcas) > 0).all()  # MediaPipe truena si una marca no avanza
    return s, np.array(visto) - visto[0]


def test_videos_grabados_en_la_pagina():
    for nombre in GRABADOS:
        for cadencia, asim in ((92.0, 0.0), (108.0, 0.0), (108.0, 0.2), (118.0, 0.0)):
            s, real = extraer_con_persona(os.path.join(AQUI, "videos", nombre), cadencia, asim)
            # El tiempo de cada cuadro es el pintado (con i / fps se iba de 2 a 5 segundos).
            assert np.abs(s.leida.t - real).max() < 0.030, (nombre, np.abs(s.leida.t - real).max())
            assert s.fps == 30 and np.allclose(np.diff(s.t), 1 / 30)
            r = marcha.marcha_lateral(s, 165)
            assert abs(r["metricas"]["cadencia_pasos_min"] - cadencia) < 0.05 * cadencia, (nombre, cadencia, r)
            # asim es un desfase en radianes: los pasos de un lado y otro difieren 2 * asim / pi.
            assert abs(r["metricas"]["asimetria_tiempo_paso_pct"] - 200 * asim / np.pi) < 8, (nombre, asim, r)
            # La calidad habla de los cuadros que trae el video, no de los interpolados.
            assert r["calidad"]["cuadros_analizados"] == len(real) and r["calidad"]["fps_analisis"] < 24, r["calidad"]


def test_video_normal_de_camara_sigue_igual():
    """Un mp4 de 24 (23.976), 30 o 60 cuadros por segundo fijos: mismos cuadros y mismos tiempos que siempre."""
    import cv2
    with tempfile.TemporaryDirectory() as carpeta:
        for fps, paso in ((24000 / 1001, 1), (30, 1), (60, 2)):
            ruta = os.path.join(carpeta, f"normal{fps:.0f}.mp4")
            n = round(12 * fps)
            w = cv2.VideoWriter(ruta, cv2.VideoWriter_fourcc(*"mp4v"), fps, (320, 180))
            assert w.isOpened()
            for i in range(n):
                ms = round(i * 1000 / fps)
                img = np.full((180, 320, 3), 70, np.uint8)
                for k, bit in enumerate([1, 0] + [(ms >> j) & 1 for j in range(17, -1, -1)]):
                    img[140:180, k * 16:k * 16 + 16] = 235 if bit else 16
                w.write(img)
            w.release()
            s, _ = extraer_con_persona(ruta)
            assert s.leida is None and abs(s.fps - fps / paso) < 1e-3 and s.cuadros_totales == n
            assert np.allclose(s.t, np.arange(0, n, paso) / fps, atol=1e-3)
            assert fps < 30 or np.array_equal(s.t, np.arange(0, n, paso) / fps)


def test_reloj():
    i = np.arange(300)
    # Constante: exactamente índice / fps, aunque las marcas traigan redondeo a milisegundos.
    for fps in (24.0, 25.0, 30000 / 1001, 30.0, 60000 / 1001, 60.0):
        t, f = marcha.reloj(np.round(i * 1000 / fps), fps)
        assert f == fps and np.array_equal(t, i / fps)
    # La cabecera no sirve pero el video es parejo.
    for cabecera in (0.0, 1000.0, float("nan"), 30.0):
        t, f = marcha.reloj(i * 1000 / 15, cabecera)
        assert abs(f - 15) < 0.01 and np.allclose(t, i / 15)
    # Baja de 30 a 15: se respetan las marcas, también si el video no empieza en cero.
    real = np.cumsum(np.r_[0, np.full(150, 1 / 30), np.full(149, 1 / 15)])
    t, f = marcha.reloj(real * 1000 + 700, 1000.0)
    assert f is None and np.allclose(t, real)
    # Unas cuantas marcas repetidas (también la última): se reparten y el tiempo nunca se detiene.
    rotas = real * 1000
    rotas[[40, 41, 200, 299]] = rotas[[39, 39, 199, 298]]
    t, f = marcha.reloj(rotas, 1000.0)
    assert f is None and (np.diff(t) > 0).all() and np.abs(t - real).max() < 0.070
    # Marcas que no sirven: respaldo a índice / fps de la cabecera.
    salto = i * 1000 / 30; salto[100] = 1e9
    for malas in (np.zeros(300), np.full(300, np.nan), np.r_[i[:150], i[:150]] * 33.3, -i * 33.3, salto, i * 1e6):
        t, f = marcha.reloj(malas, 25.0)
        assert f == 25 and np.array_equal(t, i / 25), malas[:5]
    assert marcha.reloj(np.zeros(300), 1000.0)[1] == 30
    assert len(marcha.reloj([0.0], 0)[0]) == 1 and len(marcha.reloj([0.0, 33.0], 0)[0]) == 2


def test_elegir_cuadros():
    azar = np.random.default_rng(1)
    # 60 por segundo con variaciones: queda la mitad, pareja y sin pasar de 30.
    t = np.cumsum(np.r_[0, azar.uniform(0.013, 0.0203, 900)])
    idx = marcha.elegir_cuadros(t, None, 30.0)
    assert len(idx) / t[-1] <= 30.1 and len(idx) / t[-1] > 29 and np.diff(t[idx]).max() < 0.056
    # 30 que baja a 15: no se tira ninguno.
    t = np.cumsum(np.r_[0, np.full(150, 1 / 30), np.full(75, 1 / 15)]) + np.r_[0, azar.uniform(-.006, .006, 225)]
    assert len(marcha.elegir_cuadros(t, None, 30.0)) == 226
    # Constante: un cuadro de cada tantos, como siempre.
    assert marcha.elegir_cuadros(np.arange(240) / 120, 120.0, 30.0).tolist() == list(range(0, 240, 4))


def test_remuestrear():
    # 10 s a 30 con cuadros perdidos, un hueco corto (0.2 s) y uno largo (1 s); 5 cuadros sin persona.
    t = np.delete(np.arange(300) / 30, np.r_[7, 50, 51, 90:95, 200:229])
    xy = np.stack([np.stack([t / 10, 1 - t / 10], 1)] * 33, 1)
    xy[30:35] = np.nan
    vis = np.where(np.isnan(xy[..., 0]), 0.0, 0.9)
    s = marcha.Serie(t, xy, vis, 27.0, 1280, 720, len(t))
    r = marcha.remuestrear(s, 30.0)
    assert r.fps == 30 and np.allclose(r.t, np.arange(300) / 30) and r.leida is s
    hueco = np.isnan(r.xy[:, 0, 0])
    assert np.flatnonzero(hueco).tolist() == list(range(200, 229))     # solo el hueco largo queda sin dato
    assert np.allclose(r.xy[~hueco][:, 5, 0], r.t[~hueco] / 10)        # lo demás, donde iba la persona
    assert (r.vis[hueco] == 0).all() and np.allclose(r.vis[~hueco], 0.9)
    assert marcha.calidad(r) == marcha.calidad(s)
    # Sin persona en todo el video no hay nada que interpolar: se reporta igual que antes.
    nadie = marcha.Serie(t, np.full_like(xy, np.nan), np.zeros_like(vis), 27.0, 1280, 720, len(t))
    assert "error" in marcha.marcha_lateral(marcha.remuestrear(nadie, 30.0))


def test_sentadilla_con_grabacion_congelada():
    """Un hueco de 2 o 3 s en cualquier momento casi no debe mover el FPPA: el hueco no trae cuadros,
    así que lo que suavizar() rellena ahí no cuenta para elegir la parte más honda. Con las dos
    piernas en un video el tope es mayor: el hueco puede comerse la única sentadilla de una."""
    for modo, tope in (("apoyo_izquierdo", 1.2), ("dos_piernas", 2.0), ("una_pierna", 5.0)):
        s = serie_sentadilla(modo, valgo=0.03)
        s.ancho, s.alto = 1920, 1080  # en horizontal es donde más se movía: hasta 10 grados
        bien = marcha.sentadilla(s)["metricas"]
        for dura in (2.0, 3.0):
            for desde in np.arange(0.5, 9.5 - dura, 0.1):
                q = (s.t < desde) | (s.t >= desde + dura)
                r = marcha.remuestrear(marcha.Serie(s.t[q], s.xy[q], s.vis[q], 24.0, s.ancho, s.alto, int(q.sum())), 30.0)
                m = marcha.sentadilla(r)["metricas"]
                assert set(m) == set(bien), (modo, dura, desde, m)
                for lado in bien:
                    dif = abs(m[lado]["fppa_grados"] - bien[lado]["fppa_grados"])
                    assert dif < tope, (modo, dura, desde, lado, dif)


def test_video_sin_cuadros():
    with tempfile.TemporaryDirectory() as carpeta:
        ruta = os.path.join(carpeta, "roto.webm")
        with open(ruta, "wb") as f:
            f.write(b"\x1a\x45\xdf\xa3 esto no es un video")
        try:
            marcha.leer_reloj(ruta)
        except RuntimeError as e:
            assert "video" in str(e)
        else:
            raise AssertionError("debería avisar que no se puede leer")


def correr():
    test_reloj(); test_elegir_cuadros(); test_remuestrear(); test_video_sin_cuadros()
    test_sentadilla_con_grabacion_congelada()
    test_video_normal_de_camara_sigue_igual(); test_videos_grabados_en_la_pagina()


if __name__ == "__main__":
    correr()
    print("OK")
