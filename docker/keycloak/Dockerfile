FROM node:24-bookworm-slim AS theme

RUN apt-get update && apt-get install -y --no-install-recommends openjdk-17-jdk-headless maven \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build/apps/keycloak-theme
COPY apps/front-end-kit/ /build/apps/front-end-kit/
COPY apps/keycloak-theme/ ./
RUN npm ci --workspaces=false && npm run build-keycloak-theme

FROM quay.io/keycloak/keycloak:26.0
COPY --from=theme /build/apps/keycloak-theme/dist_keycloak/keycloak-theme-for-kc-all-other-versions.jar /opt/keycloak/providers/
RUN /opt/keycloak/bin/kc.sh build
