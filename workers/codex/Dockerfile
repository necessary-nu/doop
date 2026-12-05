FROM oven/bun:1.4.5 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM node:26.13.1-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global @agentclientprotocol/codex-acp@2.13.0 \
    && npm cache clean --force \
    && codex_bin=$(find /usr/local/lib/node_modules/@agentclientprotocol/codex-acp -type f -name codex -perm -u+x | head -n 1) \
    && test -n "$codex_bin" \
    && ln -sf "$codex_bin" /usr/local/bin/codex \
    && command -v codex-acp \
    && codex --version
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY shared/acp.ts shared/httpOrigin.ts ./shared/
COPY server/acpAgent.ts server/acpClient.ts server/acpEvents.ts server/acpPermissions.ts server/acpWorker.ts server/acpWorkerMain.ts server/antigravityProfile.ts server/secret.ts ./server/
USER node
ENV ACP_RUNTIME=codex-acp
ENV PORT=4404
EXPOSE 4404
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/acpWorkerMain.ts"]
