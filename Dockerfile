FROM docker.io/library/node:26.13.0-bookworm-slim@sha256:51d24d08800f352afae68628d883e63db3f2c4dd807b7ddb6f805dc6b9ef8c0e AS runtime

FROM runtime AS extract
ARG CONSOLE_ARCHIVE_SHA256
ARG SOURCE_REVISION
COPY dist/releases/perfeng-console-*.tar.gz /input/console.tar.gz
# Use the existing product release closure as the sole application input.
RUN set -eu; \
    printf '%s\n' "$SOURCE_REVISION" | grep -Eq '^[a-f0-9]{40}$'; \
    printf '%s\n' "$CONSOLE_ARCHIVE_SHA256" | grep -Eq '^[a-f0-9]{64}$'; \
    printf '%s  %s\n' "$CONSOLE_ARCHIVE_SHA256" /input/console.tar.gz | sha256sum --check --strict; \
    mkdir -p /opt/perfeng-console; \
    tar -xzf /input/console.tar.gz --no-same-owner -C /opt/perfeng-console; \
    test -f /opt/perfeng-console/tools/serve-console.mjs

FROM runtime
ARG SOURCE_REVISION
ARG CONSOLE_ARCHIVE_SHA256
LABEL org.opencontainers.image.source="https://github.com/stanimirivanov/perfeng-console" \
      org.opencontainers.image.revision="$SOURCE_REVISION" \
      io.perfeng.console.archive.sha256="$CONSOLE_ARCHIVE_SHA256"
COPY --from=extract /opt/perfeng-console /opt/perfeng-console
RUN install -d -m 0755 /run/perfeng-secrets
WORKDIR /opt/perfeng-console
USER 1000:1000
EXPOSE 4310
ENTRYPOINT ["node", "/opt/perfeng-console/tools/serve-console.mjs"]
CMD ["/run/perfeng-secrets/tls.crt", "/run/perfeng-secrets/tls.key"]
