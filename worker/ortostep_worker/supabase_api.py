"""Acceso mínimo a Supabase (REST + Storage) con la clave secreta del servidor.

La clave secreta (sb_secret_... o service_role) va SOLO en el archivo .env de la
computadora del taller. Nunca en la página web ni en el repositorio.
"""
from __future__ import annotations

import json
import os
import time

import requests

COLUMNAS_PEDIDO = "id,folio,creado,estado,producto,gratis,pagado,datos,archivos"
# Columnas del 2x1 de apertura (supabase/schema_v10_2x1_apertura.sql). Si el worker se despliega antes que
# el SQL, PostgREST responde 400 por la columna que no existe: se sigue con el select de antes y se vuelve a
# probar cada REINTENTO_COLUMNAS_2X1_S, para no detener los pedidos ni quedarse sin el 2x1 hasta reiniciar.
# canal (schema_v12_amazon.sql y v13) dice si es de la página, de Amazon o de un doctor.
COLUMNAS_2X1 = ("producto2", "promo", "pedido_principal", "canal")
REINTENTO_COLUMNAS_2X1_S = 600


class Supabase:
    def __init__(self, url: str, clave: str, bucket_expedientes: str = "expedientes", bucket_disenos: str = "disenos"):
        if not url or not clave:
            raise RuntimeError("Faltan SUPABASE_URL o SUPABASE_SECRET_KEY (variables de entorno en Easypanel, o archivo .env)")
        if clave.startswith("sb_publishable_"):
            raise RuntimeError("SUPABASE_SECRET_KEY tiene la clave PÚBLICA (sb_publishable_). Debe ser la secreta (sb_secret_).")
        self.url = url.rstrip("/")
        self.clave = clave
        self.be = bucket_expedientes
        self.bd = bucket_disenos
        self.s = requests.Session()
        h = {"apikey": clave}
        if clave.startswith("eyJ"):
            h["Authorization"] = f"Bearer {clave}"
        self.s.headers.update(h)
        self.sin_columnas_2x1_desde: float | None = None     # time.monotonic() del último 400 por esas columnas

    # ---- tablas ----
    def _leer_pedidos(self, filtros: dict) -> list[dict]:
        url = f"{self.url}/rest/v1/pedidos"
        ultimo = self.sin_columnas_2x1_desde
        if ultimo is None or time.monotonic() - ultimo >= REINTENTO_COLUMNAS_2X1_S:
            r = self.s.get(url, params={"select": COLUMNAS_PEDIDO + "," + ",".join(COLUMNAS_2X1), **filtros}, timeout=30)
            # Solo un 400 de «columna que no existe» que nombra esas columnas (Postgres 42703, «column
            # pedidos.promo does not exist»); otro 400 (p. ej. un id mal escrito) es un error de verdad.
            texto = r.text or ""
            if (r.status_code == 400 and any(c in texto for c in COLUMNAS_2X1)
                    and ("42703" in texto or "column" in texto.lower())):
                if ultimo is None:
                    print("Aviso: la base aún no tiene las columnas del 2x1 (supabase/schema_v10_2x1_apertura.sql); "
                          "sigo sin ellas y vuelvo a probar cada", REINTENTO_COLUMNAS_2X1_S // 60, "min.")
                self.sin_columnas_2x1_desde = time.monotonic()
            else:
                r.raise_for_status()
                self.sin_columnas_2x1_desde = None
                return r.json()
        r = self.s.get(url, params={"select": COLUMNAS_PEDIDO, **filtros}, timeout=30)
        r.raise_for_status()
        return r.json()

    def pedidos_pendientes(self, limite: int = 5) -> list[dict]:
        return self._leer_pedidos({"estado": "eq.nuevo", "order": "creado.asc", "limit": str(limite)})

    def pedido(self, id_o_folio: str) -> dict | None:
        campo = "folio" if id_o_folio.upper().startswith("OS-") else "id"
        filas = self._leer_pedidos({campo: f"eq.{id_o_folio}"})
        return filas[0] if filas else None

    def marcar_pedido(self, pedido_id: str, estado: str) -> None:
        # Si lo cancelaron mientras se hacía su ficha, se queda cancelado.
        r = self.s.patch(f"{self.url}/rest/v1/pedidos", params={"id": f"eq.{pedido_id}", "estado": "neq.cancelado"},
                         json={"estado": estado}, headers={"Prefer": "return=minimal"}, timeout=30)
        r.raise_for_status()

    def diseno_automatico(self) -> bool:
        """¿Está encendido el interruptor de supabase/schema_v5_diseno_automatico.sql?"""
        r = self.s.get(f"{self.url}/rest/v1/ajustes", params={"select": "valor", "clave": "eq.diseno_automatico"}, timeout=30)
        if r.status_code == 404:      # base sin la v4
            return False
        r.raise_for_status()
        return any(f["valor"] == "si" for f in r.json())

    def ultimo_diseno(self, pedido_id: str) -> dict | None:
        r = self.s.get(f"{self.url}/rest/v1/disenos", params={
            "select": "version,estado", "pedido": f"eq.{pedido_id}", "order": "version.desc", "limit": "1"}, timeout=30)
        r.raise_for_status()
        filas = r.json()
        return filas[0] if filas else None

    def guardar_diseno(self, fila: dict) -> None:
        r = self.s.post(f"{self.url}/rest/v1/disenos", params={"on_conflict": "pedido,version"},
                        data=json.dumps(fila), headers={"Content-Type": "application/json",
                                                        "Prefer": "resolution=merge-duplicates,return=minimal"}, timeout=30)
        r.raise_for_status()

    # ---- storage ----
    def descargar(self, ruta: str, destino: str) -> str:
        os.makedirs(os.path.dirname(destino), exist_ok=True)
        with self.s.get(f"{self.url}/storage/v1/object/authenticated/{self.be}/{ruta}", stream=True, timeout=300) as r:
            r.raise_for_status()
            with open(destino + ".part", "wb") as f:
                for trozo in r.iter_content(1 << 20):
                    f.write(trozo)
        os.replace(destino + ".part", destino)
        return destino

    def subir(self, ruta: str, contenido: bytes, tipo: str) -> str:
        r = self.s.post(f"{self.url}/storage/v1/object/{self.bd}/{ruta}", data=contenido,
                        headers={"Content-Type": tipo, "x-upsert": "true"}, timeout=120)
        r.raise_for_status()
        return ruta
