# Trickster container image. See docs/container.md and docs/adr/012-container-distribution.md.
#
# Every input is pinned: base images and archives by digest, npm packages by the lockfile and
# Ubuntu packages by an archive snapshot. No build argument may ever hold a secret.

# Must be the build that the locked playwright-core drives. The browser stage checks it.
ARG CHROMIUM_VERSION=153.0.8010.12

FROM node:26.15.1-trixie@sha256:92161bd46fb90ae229ff170d73c37f231bb152f52d2264b72b8ac5d00c760f21 AS toolchain
WORKDIR /app
ADD --checksum=sha256:e1e379211d52c551571212c14ec5def5de6634ca3833e522088ae0ef9b796bc9 \
    https://registry.npmjs.org/pnpm/-/pnpm-10.34.10.tgz /tmp/pnpm.tgz
RUN npm install --global --ignore-scripts --no-audit --no-fund /tmp/pnpm.tgz

FROM toolchain AS manifests
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/server/package.json apps/server/
COPY packages/sdk/package.json packages/sdk/
COPY packages/provider-testing/package.json packages/provider-testing/
COPY providers/mock/package.json providers/mock/

# Production dependencies of the server only.
FROM manifests AS dependencies
RUN pnpm install --frozen-lockfile --prod --filter-prod "@trickster/server..." \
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

# Chrome for Testing headless shell, from Google's own bucket. One stage per architecture, so an
# architecture without a pinned digest cannot be built.
FROM scratch AS chromium-amd64
ARG CHROMIUM_VERSION
ADD --checksum=sha256:a9da028861a0cf789ff25c2fed45f5f1aaf969ed9247835b6a7821a4f7af9d1d \
    https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/linux64/chrome-headless-shell-linux64.zip /chromium.zip

FROM scratch AS chromium-arm64
ARG CHROMIUM_VERSION
ADD --checksum=sha256:d433c45172c7836e38124fe545f767b02210bfb43a6262f08a297473a8e91c99 \
    https://storage.googleapis.com/chrome-for-testing-public/${CHROMIUM_VERSION}/linux-arm64/chrome-headless-shell-linux-arm64.zip /chromium.zip

FROM chromium-${TARGETARCH} AS chromium

FROM dependencies AS browser
ARG CHROMIUM_VERSION
COPY --from=chromium /chromium.zip /tmp/chromium.zip
COPY docker/install-browser.mjs /tmp/
RUN node /tmp/install-browser.mjs \
      /app/apps/server/node_modules/playwright-core /tmp/chromium.zip /opt/browsers "$CHROMIUM_VERSION"

# Off unless whoever builds the image has checked that they may pass the lists on. See
# docs/licensing.md. The digests in filters.lock.json are verified here and again at startup.
FROM toolchain AS filters
ARG BUNDLE_FILTER_LISTS=false
COPY scripts/fetch-filters.mjs scripts/
COPY apps/server/assets/filters apps/server/assets/filters
RUN mkdir -p apps/server/assets/filters/vendor \
  # A volume mounted here takes over this owner, so that `fetch-filters.mjs` can fill it.
  && chown 10001:10001 apps/server/assets/filters/vendor \
  && case "$BUNDLE_FILTER_LISTS" in \
       true) node scripts/fetch-filters.mjs ;; \
       false) ;; \
       *) echo "BUNDLE_FILTER_LISTS must be true or false" >&2; exit 1 ;; \
     esac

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
    echo 'trickster:x:10001:10001::/tmp:/usr/sbin/nologin' >> /etc/passwd; \
    echo 'trickster:x:10001:' >> /etc/group; \
    mkdir -p /data /plugins; \
    chown 10001:10001 /data

COPY --from=toolchain /usr/local/bin/node /usr/local/bin/node
COPY --from=browser /opt/browsers /opt/browsers
RUN missing="$(find /opt/browsers -name chrome-headless-shell -type f -exec ldd {} + | grep 'not found' || true)"; \
    test -z "$missing" || { echo "Missing libraries: $missing" >&2; exit 1; }

WORKDIR /app
COPY --from=toolchain /usr/local/LICENSE /licenses/node/LICENSE
COPY LICENSE docs/licensing.md /licenses/
COPY --from=dependencies /app/node_modules node_modules
COPY --from=dependencies /app/packages/sdk packages/sdk
COPY --from=dependencies /app/apps/server apps/server
COPY --from=build /app/packages/sdk/dist packages/sdk/dist
COPY --from=build /app/apps/server/dist apps/server/dist
COPY --from=filters /app/apps/server/assets/filters apps/server/assets/filters
COPY scripts/fetch-filters.mjs scripts/
COPY docker/healthcheck.mjs docker/

# The environment overrides a mounted configuration file, so address and port are set here only.
ENV NODE_ENV=production \
    HOME=/tmp \
    PLAYWRIGHT_BROWSERS_PATH=/opt/browsers \
    TRICKSTER_HOST=0.0.0.0 \
    TRICKSTER_PORT=8080

ARG VERSION=0.0.0-dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Trickster" \
      org.opencontainers.image.description="Discovery and torrent metadata resolution for authorized sources" \
      org.opencontainers.image.source="https://github.com/jfxdev/trickster" \
      org.opencontainers.image.version="$VERSION" \
      org.opencontainers.image.revision="$REVISION"

USER 10001:10001
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --start-interval=1s --retries=3 \
  CMD ["node", "/app/docker/healthcheck.mjs"]
# tini forwards signals and reaps the processes Chromium leaves behind.
ENTRYPOINT ["/usr/bin/tini", "--", "node"]
CMD ["/app/apps/server/dist/main.js"]
