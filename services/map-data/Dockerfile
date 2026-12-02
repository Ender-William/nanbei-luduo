FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.mjs store.mjs fixture.mjs sprite.mjs feature-at.mjs ./
COPY search-db.mjs json-query.mjs ./
COPY fonts.mjs ./
COPY regions.mjs ./
COPY catalog ./catalog
COPY assets ./assets

ENV MAP_DATA_HOST=0.0.0.0
ENV MAP_DATA_PORT=8081
ENV MAP_DATA_ROOT=/data
EXPOSE 8081

USER node
CMD ["node", "server.mjs"]
