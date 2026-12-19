FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && mkdir -p /data

COPY *.mjs ./
COPY catalog ./catalog
COPY assets ./assets

ENV MAP_DATA_HOST=0.0.0.0
ENV MAP_DATA_PORT=8081
ENV MAP_DATA_ROOT=/data
EXPOSE 8081

USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.MAP_DATA_PORT+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.mjs"]
