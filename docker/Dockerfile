# Slate's container image: the tracked dist/ and a WebDAV vault per user,
# served by Apache. Build from the repository root:
#
#   docker build -f docker/Dockerfile -t slate .
#
# See docs/hosting.md for the design and docker/README.md for running it.

# slate-admin, built on the build machine for the target, with no emulation.
FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS admin
ARG TARGETOS TARGETARCH
# The release, shown on the admin page. The docker workflow passes the tag.
ARG SLATE_VERSION=dev
WORKDIR /src
COPY docker/admin/ ./
RUN CGO_ENABLED=0 go test ./... \
 && CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags="-s -w -X main.version=${SLATE_VERSION}" -o /out/slate-admin .

# Debian rather than Alpine: Alpine's build of Apache 2.4.72 crashed on every
# WebDAV COPY over an existing file, after deleting that file.
FROM httpd:2.4

COPY docker/slate.conf /usr/local/apache2/conf/slate.conf
COPY dist/ /usr/local/apache2/htdocs/
COPY --from=admin /out/slate-admin /opt/slate/slate-admin

ENV PUID=1000 PGID=1000
VOLUME ["/vault", "/config"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["/opt/slate/slate-admin", "health"]
ENTRYPOINT ["/opt/slate/slate-admin", "start"]
