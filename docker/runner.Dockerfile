# Образ раннера: Playwright + greenproof CLI. Тег = версия Playwright из package-lock (npx playwright --version).
FROM mcr.microsoft.com/playwright:v1.65.2-noble AS build
WORKDIR /opt/greenproof
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/engine/package.json packages/engine/
COPY packages/explore/package.json packages/explore/
COPY apps/cli/package.json apps/cli/
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY fixtures/suite-node/package.json fixtures/suite-node/
COPY fixtures/suite-playwright/package.json fixtures/suite-playwright/
# собранный браузерный агент (необязательная зависимость explore, file: из package-lock)
COPY vendor vendor
RUN npm ci --ignore-scripts
COPY packages/engine packages/engine
COPY packages/explore packages/explore
COPY apps/cli apps/cli
RUN npx tsc -b packages/engine packages/explore apps/cli \
 && rm -rf node_modules \
 && npm ci --omit=dev --ignore-scripts -w @greenproof/cli \
 && chmod +x apps/cli/bin/greenproof.js

FROM mcr.microsoft.com/playwright:v1.65.2-noble
WORKDIR /opt/greenproof
COPY --from=build /opt/greenproof/node_modules node_modules
COPY --from=build /opt/greenproof/package.json ./
COPY --from=build /opt/greenproof/packages/engine/package.json packages/engine/
COPY --from=build /opt/greenproof/packages/engine/dist packages/engine/dist
COPY --from=build /opt/greenproof/packages/explore/package.json packages/explore/
COPY --from=build /opt/greenproof/packages/explore/dist packages/explore/dist
COPY --from=build /opt/greenproof/apps/cli/package.json apps/cli/
COPY --from=build /opt/greenproof/apps/cli/bin apps/cli/bin
COPY --from=build /opt/greenproof/apps/cli/dist apps/cli/dist
RUN ln -s /opt/greenproof/apps/cli/bin/greenproof.js /usr/local/bin/greenproof \
 && mkdir -p /work && chown pwuser:pwuser /work
# не root; рабочий каталог (клонированный репозиторий) монтирует воркер
USER pwuser
WORKDIR /work
ENTRYPOINT ["greenproof"]
