# Egress-прокси: единственный выход раннера в сеть. EGRESS_ALLOW — список хостов через запятую, PORT — порт.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/engine/package.json packages/engine/
COPY apps/cli/package.json apps/cli/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY fixtures/suite-node/package.json fixtures/suite-node/
COPY fixtures/suite-playwright/package.json fixtures/suite-playwright/
RUN npm ci --ignore-scripts
COPY apps/worker/tsconfig.egress.json apps/worker/
COPY apps/worker/src/egress apps/worker/src/egress
# только egress: без ссылок на api/engine (у прокси нет внешних зависимостей)
RUN npx tsc -p apps/worker/tsconfig.egress.json

FROM node:24-slim
WORKDIR /app
RUN printf '{"type":"module"}\n' > package.json
COPY --from=build /app/apps/worker/dist/egress apps/worker/dist/egress
USER node
# EGRESS_ALLOW          хосты через запятую (`host`, `*.suffix`, `host:port`)
# EGRESS_ALLOW_PRIVATE  CIDR внутренних сетей, куда ходить РАЗРЕШЕНО (по умолчанию пусто: loopback, RFC1918, link-local,
#                       CGNAT и т.п. заблокированы после DNS-разрешения)
# EGRESS_TRUSTED        записи `host:port` API оператора: для них блокировка внутренних адресов не действует
ENV PORT=3128
EXPOSE 3128
CMD ["node", "apps/worker/dist/egress/main.js"]
