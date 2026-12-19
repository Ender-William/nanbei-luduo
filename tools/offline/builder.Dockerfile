# 构建上下文 planetiler 指向 builder.toml 安装的 raw 目录，镜像内不含地图包。
FROM node:24-slim AS node
WORKDIR /deps
COPY services/map-data/package.json services/map-data/package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

FROM ghcr.io/astral-sh/uv@sha256:e85be844203885286c60ffad8a858d48afb6c5a5c237ca0e67f12e74b8f174b1 AS uv
FROM python:3.12-slim AS dependencies
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
COPY services/map-manager/pyproject.toml services/map-manager/uv.lock ./
RUN uv sync --locked --group builder --no-dev --no-build --no-install-project --no-python-downloads

FROM eclipse-temurin:21-jre@sha256:29a28010cbba870b62ada5c495c258393aef8476c9ba886059de4901024bbd6b AS java
FROM python:3.12-slim
RUN sed -i 's#http://deb.debian.org#https://deb.debian.org#g' /etc/apt/sources.list.d/debian.sources && \
    apt-get -o Acquire::Retries=3 update && apt-get install -y --no-install-recommends libexpat1 && \
    apt-get clean && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=java /opt/java/openjdk /opt/map-builder/jre
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /deps/node_modules services/map-data/node_modules
COPY --from=dependencies /app/.venv .venv
COPY --from=planetiler /planetiler.jar /opt/map-builder/planetiler.jar
RUN echo "f310bd0413e2e4512b27f4046d418664e8e1d3bf31603c2a70e23de06c167e4d  /opt/map-builder/planetiler.jar" | sha256sum -c - && \
    python -c 'from zipfile import ZipFile;from platform import machine;from pathlib import Path; Path("/opt/map-builder/libsqlitejdbc.so").write_bytes(ZipFile("/opt/map-builder/planetiler.jar").read(f"org/sqlite/native/Linux/{machine()}/libsqlitejdbc.so"))' && \
    mkdir -p /data /state /opt/map-builder/builds && chown 1000:1000 /data /state /opt/map-builder/builds && \
    ln -s /tmp /opt/map-builder/downloads && ln -s /usr/local /opt/map-builder/node-local && \
    ln -s /app/services/map-data /opt/map-builder/mapdata
COPY tools/offline.py tools/prepare_display.py tools/
COPY services/map-data services/map-data
COPY packages/map-sdk/src/style/*.ts packages/map-sdk/src/style/
COPY services/map-manager/luduo_manager services/map-manager/luduo_manager
COPY services/map-manager/luduo_sync services/map-manager/luduo_sync
ENV PATH="/app/.venv/bin:/opt/map-builder/jre/bin:$PATH" PYTHONPATH=/app/services/map-manager \
    PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 MAP_BUILD_OFFLINE=1 MAP_SOURCE_CACHE=/sources \
    MAP_MANAGER_HOST=0.0.0.0 MAP_MANAGER_PORT=8082 MAP_DATA_ROOT=/data MAP_STATE_ROOT=/state \
    MAP_BUILD_SCRATCH=/opt/map-builder/builds MAP_BUILDER_ROOT=/opt/map-builder JAVA_TOOL_OPTIONS="-Dorg.sqlite.lib.path=/opt/map-builder"
USER 1000:1000
RUN node --version && java -version && python -c "import osmium, fontTools, brotli, luduo_manager.app" && \
    node --input-type=module -e "await import('./services/map-data/tools/overview.mjs'); await import('./services/map-data/tools/derive-package.mjs')" && \
    node /opt/map-builder/mapdata/tools/derive-package.mjs --help | grep -F -- '--compact-overviews' && \
    python tools/offline.py build --help
ENTRYPOINT ["python", "tools/offline.py"]
CMD ["--help"]
