FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONUTF8=1 \
    CABLESIM_GATEWAY_DIR=/var/lib/cablesim-gateway

RUN apt-get update && apt-get install -y --no-install-recommends \
    openssh-client ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY backend/requirements.txt /app/backend/requirements.txt
RUN pip install --no-cache-dir -r /app/backend/requirements.txt

COPY backend /app/backend
COPY cablesim_sdk /app/cablesim_sdk
COPY plugins /app/plugins
COPY plugin-spec /app/plugin-spec
COPY scripts/plugin_sdk.py scripts/seal_plugin_catalog.py scripts/gateway_admin.py /app/scripts/

RUN python scripts/plugin_sdk.py verify && python scripts/seal_plugin_catalog.py \
    && mkdir -p /var/lib/cablesim-gateway

EXPOSE 8200
CMD ["uvicorn", "backend.gateway.server:app", "--host", "0.0.0.0", "--port", "8200", "--no-proxy-headers"]
