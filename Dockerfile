# Middleware + Extension-Statik in einem Image (Same-Origin, kein CORS).
# Build-Kontext: Repo-Root (npm workspaces).
FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/server/package.json packages/server/
COPY packages/extension/package.json packages/extension/
COPY ee/package.json ee/
RUN npm ci
COPY . .
# Source-Maps enthalten den Originalquelltext; die der Extension wären ohne Anmeldung abrufbar.
RUN npm run build && find packages/*/dist -name '*.map' -delete

FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
# Release-Version aus dem Publish-Workflow (Git-Tag); Helm und Compose setzen sie zusätzlich per Env.
ARG OVP_APP_VERSION=unbekannt
ENV OVP_APP_VERSION=$OVP_APP_VERSION
ENV NODE_ENV=production
WORKDIR /app
# Der Standard-Build braucht keine node_modules. Nur die optionale Enterprise-Variante
# für Workbook-Quellen benötigt den Browser und den separat geladenen Playwright-Treiber.
ARG WORKBOOK_BROWSER=false
RUN --mount=type=bind,from=build,source=/app/node_modules,target=/deps \
    if [ "$WORKBOOK_BROWSER" = true ]; then \
      mkdir -p /app/node_modules && cp -R /deps/playwright-core /app/node_modules/ && \
      apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates && \
      ln -s /usr/bin/chromium /app/workbook-chromium && apt-get clean && rm -rf /var/lib/apt/lists/*; \
    fi
COPY --from=build /app/packages/server/dist ./dist
COPY --from=build /app/packages/extension/dist ./public
ENV PORT=3000
ENV OVP_SERVE_STATIC_DIR=./public
EXPOSE 3000
USER node
CMD ["node", "dist/index.js"]
