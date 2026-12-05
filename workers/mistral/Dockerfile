FROM oven/bun:1.4.5 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM ghcr.io/astral-sh/uv:0.7.12 AS uv

FROM node:26.13.1-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=uv /uv /usr/local/bin/uv
RUN UV_TOOL_DIR=/opt/uv/tools \
    UV_TOOL_BIN_DIR=/usr/local/bin \
    UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    uv tool install --python 3.12 mistral-vibe==3.2.1 \
    && rm -rf /root/.cache /usr/local/bin/uv \
    && chmod -R a+rX /opt/uv \
    && command -v vibe-acp
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY shared/acp.ts shared/httpOrigin.ts ./shared/
COPY server/acpAgent.ts server/acpClient.ts server/acpEvents.ts server/acpPermissions.ts server/acpWorker.ts server/acpWorkerMain.ts server/antigravityProfile.ts server/secret.ts ./server/
USER node
ENV ACP_RUNTIME=mistral-acp
ENV PORT=4405
EXPOSE 4405
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/acpWorkerMain.ts"]
