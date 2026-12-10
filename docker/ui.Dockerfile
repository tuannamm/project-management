FROM node:24-alpine AS build
WORKDIR /ui
COPY apps/u-project-management/package.json apps/u-project-management/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY apps/u-project-management/ .
# Baked into the bundle: these are the addresses the BROWSER uses.
ENV REACT_APP_KEYCLOAK_URL=http://localhost:8081 \
    REACT_APP_KEYCLOAK_REALM=pm \
    REACT_APP_KEYCLOAK_CLIENT_ID=pm-web \
    REACT_APP_API_URL=http://localhost:3000 \
    REACT_APP_CENTRIFUGO_URL=ws://localhost:8000/connection/websocket \
    GENERATE_SOURCEMAP=false
RUN npm run build

FROM nginx:1.28-alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /ui/build /usr/share/nginx/html
