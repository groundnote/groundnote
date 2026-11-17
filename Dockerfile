# syntax=docker/dockerfile:1

# Both images share one Alpine release so the copied node binary finds the
# musl and libstdc++ it was built against. Pinned by digest; Dependabot
# (docker ecosystem) proposes updates; bump both tags together.
ARG NODE_IMAGE=node:22-alpine3.24@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914
ARG ALPINE_IMAGE=alpine:3.24@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a
ARG LITESTREAM_VERSION=0.5.18

# ---------------------------------------------------------------------------
# pnpm toolchain (build stages only): corepack installs exactly the version
# from "packageManager". python3 and make let node-gyp evaluate
# better-sqlite3's binding.gyp, which detects the bundled prebuilt N-API
# binary (linuxmusl) and compiles nothing.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS toolchain
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN apk add --no-cache python3 make
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && corepack install

FROM toolchain AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build && chmod 0755 dist/ops/cli.js

# Production dependencies only. better-sqlite3 ships prebuilds for eight
# platforms plus the SQLite sources; the runtime loads only
# prebuilds/linuxmusl-<arch>.node, so everything else is dropped here.
FROM toolchain AS prod-deps
RUN pnpm install --frozen-lockfile --prod
RUN set -eu; \
    bsq="$(echo node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3)"; \
    keep="linuxmusl-$(node -p process.arch).node"; \
    test -f "$bsq/prebuilds/$keep"; \
    find "$bsq/prebuilds" -type f ! -name "$keep" -delete; \
    rm -rf "$bsq/build" "$bsq/deps" "$bsq/src" "$bsq/binding.gyp"
# onnxruntime-node ships its binaries for every OS; only linux/<arch> can load here. The others
# (132 MB) include Microsoft's DirectML.dll under its own redistribution terms, never used on Linux.
RUN set -eu; \
    ort="$(echo node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node)/bin/napi-v3"; \
    arch="$(node -p "process.arch")"; \
    test -f "$ort/linux/$arch/onnxruntime_binding.node"; \
    find "$ort" -mindepth 1 -maxdepth 1 -type d ! -name linux -exec rm -rf {} +; \
    find "$ort/linux" -mindepth 1 -maxdepth 1 -type d ! -name "$arch" -exec rm -rf {} +

# ---------------------------------------------------------------------------
# Litestream: pinned release, checksum-verified, one source stage per arch.
# Checksums from the release's checksums.txt (v0.5.18).
# ---------------------------------------------------------------------------
FROM ${ALPINE_IMAGE} AS litestream-src-amd64
ARG LITESTREAM_VERSION
ADD --checksum=sha256:d3687b9fd0f2e9426bbd3da828429ff3f1dfc5c9b74d54fdf028e4ee510e7dea \
    https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-${LITESTREAM_VERSION}-linux-x86_64.tar.gz \
    /tmp/litestream.tar.gz

FROM ${ALPINE_IMAGE} AS litestream-src-arm64
ARG LITESTREAM_VERSION
ADD --checksum=sha256:922a09e6a7ac67f2095571894dc6382e94e1dd4cdd9674883ddf1a8e74ab982d \
    https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-${LITESTREAM_VERSION}-linux-arm64.tar.gz \
    /tmp/litestream.tar.gz

FROM litestream-src-${TARGETARCH} AS litestream
RUN tar -xzf /tmp/litestream.tar.gz -C /usr/local/bin litestream \
 && /usr/local/bin/litestream version

# ---------------------------------------------------------------------------
# Runtime: plain Alpine plus the node binary. No npm, corepack, yarn,
# python or make reach this stage.
# ---------------------------------------------------------------------------
FROM ${NODE_IMAGE} AS node

FROM ${ALPINE_IMAGE} AS runtime

LABEL org.opencontainers.image.title="Groundnote" \
      org.opencontainers.image.description="Self-hosted MCP server that keeps rules from meetings and mails with source, date and validity." \
      org.opencontainers.image.source="https://github.com/groundnote/groundnote" \
      org.opencontainers.image.url="https://github.com/groundnote/groundnote" \
      org.opencontainers.image.licenses="Apache-2.0" \
      io.modelcontextprotocol.server.name="dev.groundnote/groundnote"

RUN apk add --no-cache libstdc++ sqlite age openssh-keygen \
 && addgroup -S -g 10001 groundnote \
 && adduser -S -D -H -u 10001 -G groundnote -h /nonexistent -s /sbin/nologin groundnote \
 && mkdir -p /data /backups /keys \
 && chown 10001:10001 /data /backups /keys \
 && chmod 0700 /data /backups /keys

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream

WORKDIR /app
COPY package.json LICENSE NOTICE ./
# The licence texts NOTICE refers to; .github/scripts/check-image-licenses.sh checks them against the SBOM.
COPY licenses ./licenses
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN ln -s /app/dist/ops/cli.js /usr/local/bin/groundnote \
 && node --version

# GROUNDNOTE_DEV_ALLOW_NON_LOOPBACK is deliberately not set: the operator opts in.
ENV NODE_ENV=production \
    GROUNDNOTE_DATA_DIR=/data \
    GROUNDNOTE_REQUIRE_MOUNTED_DIRS=1 \
    GROUNDNOTE_HOST=0.0.0.0 \
    GROUNDNOTE_PORT=8794

# The server refuses a data dir open to group or others (threat model F2); a new named
# volume copies this 0700 directory, and so do named volumes on /backups and /keys, which
# must stay outside the data dir. No VOLUME for those two: an anonymous volume would satisfy
# GROUNDNOTE_REQUIRE_MOUNTED_DIRS and vanish with the container, so the operator must name one.
# Ops runs over /data/ops.sock (0600), not over TCP.
USER 10001:10001
VOLUME ["/data"]
EXPOSE 8794

# /health is unauthenticated (docs/architecture.md, section 6); node avoids shipping curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.GROUNDNOTE_PORT || '8794') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

ENTRYPOINT ["groundnote"]
CMD ["serve"]
