# Multi-stage build for openFM on Linux (zero npm dependencies; compiles Linux flock(2) N-API addon + PWA shell).
FROM node:26-bookworm AS builder

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY ops ./ops
COPY vendor ./vendor
COPY assets ./assets

RUN sh ops/native/build-linux-flock.sh && node --no-warnings ops/client/build.mjs

FROM node:26-slim AS runtime

WORKDIR /app
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/src ./src
COPY --from=builder /app/vendor ./vendor
COPY --from=builder /app/assets ./assets
COPY --from=builder /app/build ./build

RUN mkdir -p /data/hosting /data/runtime/tls /data/runtime/logs

EXPOSE 7443

CMD ["node", "--no-warnings", "src/server/main.ts", "--config", "/data/runtime/config.json"]
