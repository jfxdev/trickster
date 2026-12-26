# Trickstarr container image. See docs/container.md and docs/adr/012-container-distribution.md.
#
# Every input is pinned: base images and archives by digest, npm packages by the lockfile and
# Ubuntu packages by an archive snapshot. No build argument may ever hold a secret.

# Must be the build that the locked playwright-core drives. The browser stage checks it.
ARG CHROMIUM_VERSION=161.0.8219.4

FROM node:26.15.1-trixie@sha256:92161bd46fb90ae229ff170d73c37f231bb152f52d2264b72b8ac5d00c760f21 AS toolchain
WORKDIR /app
ADD --checksum=sha256:e1e379211d52c551571212c14ec5def5de6634ca3833e522088ae0ef9b796bc9 \
    https://registry.npmjs.org/pnpm/-/pnpm-10.34.10.tgz /tmp/pnpm.tgz
RUN npm install --global --ignore-scripts --no-audit --no-fund /tmp/pnpm.tgz

FROM toolchain AS manifests
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/sdk/package.json packages/sdk/
COPY packages/provider-testing/package.json packages/provider-testing/
COPY providers/mock/package.json providers/mock/

# Production dependencies of the server only.
FROM manifests AS dependencies
RUN pnpm install --frozen-lockfile --prod --filter-prod "@trickstarr/server..." \
  # Holds timestamps and build paths, which would differ in every build.
  && find . -name .modules.yaml -o -name .pnpm-workspace-state-v1.json | xargs rm -f \
  # Playwright's tools for people: trace viewer, recorder and dashboard.
  && rm -rf apps/server/node_modules/playwright-core/lib/vite

FROM manifests AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/sdk/tsconfig.build.json packages/sdk/
COPY packages/sdk/src packages/sdk/src
COPY apps/server/tsconfig.build.json apps/server/
COPY apps/server/src apps/server/src
RUN pnpm exec tsc -b apps/server/tsconfig.build.json \
  && find apps packages -path '*/dist/*' \( -name '*.d.ts' -o -name '*.map' -o -name .tsbuildinfo \) -delete
COPY apps/web/index.html apps/web/tsconfig.json apps/web/vite.config.ts apps/web/
COPY apps/web/public apps/web/public
COPY apps/web/src apps/web/src
# The notices of what is in the bundle go to the other licenses instead of to the browser.
RUN pnpm --filter @trickstarr/web build \
  && mkdir -p licenses/web && mv apps/web/dist/.vite/license.md licenses/web/ \
  && rm -r apps/web/dist/.vite

# Chrome for Testing headless shell, from Google's own bucket. One stage per architecture, so an
# architecture without a pinned digest cannot be built. The MVP supports amd64 only.
FROM scratch AS chromium-amd64
ARG CHROMIUM_VERSION
ADD --checksum=sha256:5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430 \
    https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/linux64/chrome-headless-shell-linux64.zip /chromium.zip

FROM chromium-${TARGETARCH} AS chromium

FROM dependencies AS browser
ARG CHROMIUM_VERSION
COPY --from=chromium /chromium.zip /tmp/chromium.zip
COPY docker/install-browser.mjs /tmp/
RUN node /tmp/install-browser.mjs \
      /app/apps/server/node_modules/playwright-core /tmp/chromium.zip /opt/browsers "$CHROMIUM_VERSION"

# EasyList and EasyPrivacy, under the terms in docs/licensing.md. The digests in filters.lock.json are
# verified here and again at startup.
FROM toolchain AS filters
COPY scripts/fetch-filters.mjs scripts/
COPY apps/server/assets/filters apps/server/assets/filters
RUN node scripts/fetch-filters.mjs

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS runtime
# Move this forward to take security updates.
ARG UBUNTU_SNAPSHOT=20261224T000000Z
# The certificates are only needed to reach the archive, and are not kept. Files that record the
# time of the build are removed.
RUN --mount=type=bind,from=toolchain,source=/etc/ssl/certs/ca-certificates.crt,target=/run/build-ca.crt \
    set -eu; \
    export DEBIAN_FRONTEND=noninteractive; \
    rm -f /etc/apt/sources.list.d/*; \
    printf 'Types: deb\nURIs: https://snapshot.ubuntu.com/ubuntu/%s\nSuites: noble noble-updates noble-security\nComponents: main universe\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n' \
      "$UBUNTU_SNAPSHOT" > /etc/apt/sources.list.d/ubuntu.sources; \
    echo 'Acquire::https::CaInfo "/run/build-ca.crt";' > /etc/apt/apt.conf.d/99build; \
    apt-get update; \
    apt-get upgrade -y; \
    apt-get install -y --no-install-recommends \
      fontconfig-config fonts-liberation libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 \
      libatomic1 libatspi2.0-0t64 libdbus-1-3 libexpat1 libgbm1 libglib2.0-0t64 libnspr4 libnss3 \
      libstdc++6 libudev1 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
      libxkbcommon0 libxrandr2 tini; \
    find / -xdev -type f -perm /6000 -exec chmod a-s {} +; \
    rm -rf /etc/apt/apt.conf.d/99build /var/lib/apt/lists/* /var/cache/apt/* /var/cache/debconf/* \
      /var/cache/ldconfig/* /var/cache/fontconfig/* /var/log/*; \
    echo 'trickstarr:x:10001:10001::/tmp:/usr/sbin/nologin' >> /etc/passwd; \
    echo 'trickstarr:x:10001:' >> /etc/group; \
    mkdir -p /data /plugins; \
    chown 10001:10001 /data

COPY --from=toolchain /usr/local/bin/node /usr/local/bin/node
COPY --from=browser /opt/browsers /opt/browsers
RUN missing="$(find /opt/browsers -name chrome-headless-shell -type f -exec ldd {} + | grep 'not found' || true)"; \
    test -z "$missing" || { echo "Missing libraries: $missing" >&2; exit 1; }

WORKDIR /app
COPY --from=toolchain /usr/local/LICENSE /licenses/node/LICENSE
COPY LICENSE docs/licensing.md /licenses/
COPY docs/licenses/swagger-ui /licenses/swagger-ui
COPY --from=build /app/licenses/web /licenses/web
COPY --from=dependencies /app/node_modules node_modules
COPY --from=dependencies /app/packages/sdk packages/sdk
COPY --from=dependencies /app/apps/server apps/server
COPY --from=build /app/packages/sdk/dist packages/sdk/dist
COPY --from=build /app/apps/server/dist apps/server/dist
# Static files only. Nothing that built them, and no dependency of theirs, gets into the image.
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=filters /app/apps/server/assets/filters apps/server/assets/filters
COPY docker/healthcheck.mjs docker/

# The environment overrides a mounted configuration file, so address and port are set here only.
ENV NODE_ENV=production \
    HOME=/tmp \
    PLAYWRIGHT_BROWSERS_PATH=/opt/browsers \
    TRICKSTARR_HOST=0.0.0.0 \
    TRICKSTARR_PORT=8080

ARG VERSION=0.0.0-dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Trickstarr" \
      org.opencontainers.image.description="Discovery and torrent metadata resolution for authorized sources" \
      org.opencontainers.image.url="https://github.com/jfxdev/trickstarr" \
      org.opencontainers.image.source="https://github.com/jfxdev/trickstarr" \
      org.opencontainers.image.documentation="https://github.com/jfxdev/trickstarr/blob/main/docs/container.md" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$REVISION"
# What the server and the web UI say about themselves. A file, so that no variable can change it.
RUN printf '{"version":"%s","revision":"%s"}\n' "$VERSION" "$REVISION" > /app/apps/server/build.json

USER 10001:10001
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --start-interval=1s --retries=3 \
  CMD ["node", "/app/docker/healthcheck.mjs"]
# tini forwards signals and reaps the processes Chromium leaves behind.
ENTRYPOINT ["/usr/bin/tini", "--", "node"]
CMD ["/app/apps/server/dist/main.js"]
