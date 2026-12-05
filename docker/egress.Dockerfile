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
COPY packages/engine packages/engine
COPY apps/api apps/api
COPY apps/worker apps/worker
RUN npx tsc -b apps/worker

FROM node:24-slim
WORKDIR /app
RUN printf '{"type":"module"}\n' > package.json
COPY --from=build /app/apps/worker/dist/egress apps/worker/dist/egress
USER node
ENV PORT=3128
EXPOSE 3128
CMD ["node", "apps/worker/dist/egress/main.js"]
