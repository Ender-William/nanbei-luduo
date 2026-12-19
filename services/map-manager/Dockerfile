# 可将同一锁文件生成的 builder.Dockerfile dependencies 阶段作为离线构建起点。
ARG MAP_PYTHON_STAGE=python:3.12-slim
FROM ghcr.io/astral-sh/uv@sha256:e85be844203885286c60ffad8a858d48afb6c5a5c237ca0e67f12e74b8f174b1 AS uv
FROM ${MAP_PYTHON_STAGE} AS dependencies
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-build --no-install-project --no-python-downloads

FROM python:3.12-slim
WORKDIR /app
COPY --from=dependencies /app/.venv ./.venv
COPY luduo_manager ./luduo_manager
COPY luduo_sync ./luduo_sync
RUN .venv/bin/python -c "from importlib.util import find_spec; import flask, sqlalchemy, waitress; assert not any(find_spec(p) for p in ('osmium', 'fontTools'))" && \
    mkdir -p /data /state && chown 1000:1000 /data /state
ENV PATH="/app/.venv/bin:$PATH" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 \
    MAP_MANAGER_HOST=0.0.0.0 MAP_MANAGER_PORT=8082 MAP_DATA_ROOT=/data MAP_STATE_ROOT=/state
USER 1000:1000
EXPOSE 8082
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["python", "-c", "from os import environ; from urllib.request import urlopen; urlopen('http://127.0.0.1:'+environ['MAP_MANAGER_PORT']+'/readyz',timeout=3).close()"]
CMD ["python", "-m", "luduo_manager"]
