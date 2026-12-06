# One small tools image for the push provider simulation: certificate generation (openssl),
# the fake FCM/APNs server (node, no npm deps) and the runner (node + psql).
FROM node:22-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates postgresql-client nghttp2-client \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /sim
COPY check-network.mjs certgen.sh fake-provider.mjs run.mjs mix.mjs ./
