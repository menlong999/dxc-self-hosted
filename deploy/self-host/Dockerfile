# syntax=docker/dockerfile:1.7
FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS manifests
ENV CI=true
ENV PNPM_HOME=/pnpm
ENV PATH="${PNPM_HOME}:${PATH}"
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.17.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig*.json ./
COPY apps/cli/package.json ./apps/cli/
COPY apps/server/package.json ./apps/server/
COPY apps/worker/package.json ./apps/worker/
COPY packages/instance-store/package.json ./packages/instance-store/
COPY packages/config/package.json ./packages/config/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/object-storage/package.json ./packages/object-storage/
COPY packages/renderer-wechat/package.json ./packages/renderer-wechat/
COPY packages/security/package.json ./packages/security/
COPY packages/wechat-client/package.json ./packages/wechat-client/
COPY packages/workflow-state/package.json ./packages/workflow-state/
FROM manifests AS build
# Compile service dependencies only. The desktop CLI and its model runtime stay on the client.
RUN pnpm --filter @dxc/self-host-workspace --filter @dxc/server... --filter @dxc/worker... install --frozen-lockfile --registry=https://registry.npmjs.org/
FROM build AS compile
COPY . .
RUN --network=none node scripts/check-source.mjs --archive && ./node_modules/.bin/tsc -b apps/server apps/worker

FROM manifests AS production
RUN pnpm --filter @dxc/server... --filter @dxc/worker... install --prod --frozen-lockfile --registry=https://registry.npmjs.org/

FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8
ENV NODE_ENV=production
WORKDIR /app
RUN install -d -o root -g node -m 0750 /var/lib/dxc \
 && install -d -o node -g node -m 0770 /var/lib/dxc/db \
 && install -d -o node -g node -m 0750 /var/lib/dxc/assets \
 && install -d -o node -g node -m 0700 /run/dxc-server \
 && install -d -o 10001 -g node -m 0700 /run/dxc-worker
COPY --from=production /app/ ./
COPY --from=compile /app/source.tar.gz /app/LICENSE /app/THIRD_PARTY_NOTICES.md ./
COPY --from=compile /app/scripts/wechat-ip.mjs ./wechat-ip.mjs
COPY --from=compile /app/apps/server/dist ./apps/server/dist
COPY --from=compile /app/apps/worker/dist ./apps/worker/dist
COPY --from=compile /app/packages/instance-store/dist ./packages/instance-store/dist
COPY --from=compile /app/packages/config/dist ./packages/config/dist
COPY --from=compile /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=compile /app/packages/object-storage/dist ./packages/object-storage/dist
COPY --from=compile /app/packages/renderer-wechat/dist ./packages/renderer-wechat/dist
COPY --from=compile /app/packages/security/dist ./packages/security/dist
COPY --from=compile /app/packages/wechat-client/dist ./packages/wechat-client/dist
COPY --from=compile /app/packages/workflow-state/dist ./packages/workflow-state/dist
COPY --from=compile /app/scripts/instance.mjs ./instance.mjs
CMD ["node", "instance.mjs"]
