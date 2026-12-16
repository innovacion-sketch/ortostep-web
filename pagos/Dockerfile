# Pagos de ORTOSTEP (para Easypanel u otro servidor con Docker).
# En Easypanel: App desde GitHub, ruta de construcción "/pagos", Dockerfile "Dockerfile", puerto 8000.
# Variables de entorno: ver config.ejemplo.env.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY ortostep_pagos ./ortostep_pagos
COPY tests/test_basico.py ./tests/test_basico.py

# Si una prueba falla, el despliegue falla en lugar de arrancar roto.
RUN python tests/test_basico.py

RUN useradd --system --no-create-home ortostep
USER ortostep

EXPOSE 8000
# Solo comprueba que el servidor contesta. /salud también revisa Supabase y las claves: si se usara aquí,
# una falla de la base reiniciaría el servicio sin necesidad.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s \
    CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/vivo', timeout=8)"

# Un solo proceso: los candados por pedido están en memoria. No lo subas a varias réplicas.
CMD ["uvicorn", "ortostep_pagos.app:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--timeout-graceful-shutdown", "20"]
