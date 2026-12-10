# One image recipe for every NestJS service: docker build --build-arg APP=w-identity -f docker/service.Dockerfile .
FROM node:24-alpine AS base
WORKDIR /repo
ENV NX_DAEMON=false

# Only package.json + lockfile, so `npm ci` stays cached while sources change.
FROM base AS manifests
COPY . /src
RUN cd /src && cp package-lock.json /repo && find . -name package.json -exec sh -c 'mkdir -p "/repo/$(dirname "$1")" && cp "$1" "/repo/$1"' _ {} \;

FROM base AS deps
COPY --from=manifests /repo .
# All service workspaces at once: this layer is shared by every image.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --include-workspace-root \
  $(for d in apps/lib-infrastructure/libs/* apps/api-gateway apps/service-discovery apps/w-*; do printf -- '-w %s ' "$d"; done)

FROM deps AS build
ARG APP
COPY nx.json tsconfig.base.json tsconfig.json ./
COPY apps/lib-infrastructure apps/lib-infrastructure
COPY apps/${APP} apps/${APP}
RUN npx nx build ${APP} --skipSync
# Collect what runs: each lib's dist, the app's dist (and the gateway's OpenAPI specs).
RUN for d in apps/lib-infrastructure/libs/*/dist apps/${APP}/dist apps/${APP}/specs; do \
  [ -d "$d" ] || continue; mkdir -p "/out/$(dirname "$d")" && cp -r "$d" "/out/$d"; done

FROM base AS prod
ARG APP
COPY --from=manifests /repo .
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts --omit=dev -w apps/${APP} \
  $(for d in apps/lib-infrastructure/libs/*; do [ "${d##*/}" = jest-preset ] || printf -- '-w %s ' "$d"; done)

FROM node:24-alpine
ARG APP
ENV NODE_ENV=production
COPY --from=prod /repo /repo
COPY --from=build /out /repo
WORKDIR /repo/apps/${APP}
USER node
CMD ["node", "dist/main"]
