FROM oven/bun:1.4.5 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM node:26.13.1-slim
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libsecret-1-0 \
    && rm -rf /var/lib/apt/lists/*
# Official 1.5.24 release manifests observed 2026-12-04; verify before extraction.
RUN case "$TARGETARCH" in \
      arm64) platform=linux-arm/cli_linux_arm64; checksum=5349ccec3d7bafc36cbdd06237a190717c24df57288cbcc26636fec4b9d2f366ff7337cc1c64c50e028ad251de2a48e1b83baaa0682fba7921e5e3149936186c ;; \
      amd64) platform=linux-x64/cli_linux_x64; checksum=00366289579d1e30e65a8b98ffff59ede938f3c2faf0b216701e2c78f0e9b71406026a93fced86aec98746e52f4c509cf7f5a2a96831d0441de1f34da1e20fe4 ;; \
      *) exit 1 ;; \
    esac \
    && curl --fail --silent --show-error --location "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.24-5270640559783936/$platform.tar.gz" -o /tmp/agy.tar.gz \
    && echo "$checksum  /tmp/agy.tar.gz" | sha512sum --check \
    && tar -xzf /tmp/agy.tar.gz -C /usr/local/bin antigravity \
    && mv /usr/local/bin/antigravity /usr/local/bin/agy \
    && chmod 755 /usr/local/bin/agy \
    && rm /tmp/agy.tar.gz \
    && test "$(agy --version)" = '1.5.24'
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY shared/acp.ts shared/httpOrigin.ts ./shared/
COPY server/acpAgent.ts server/acpClient.ts server/acpEvents.ts server/acpPermissions.ts server/acpWorker.ts server/acpWorkerMain.ts server/antigravityProfile.ts server/secret.ts ./server/
USER node
ENV ACP_RUNTIME=antigravity
ENV PORT=4402
EXPOSE 4402
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/acpWorkerMain.ts"]
