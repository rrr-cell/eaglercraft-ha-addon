FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash ca-certificates curl jq nodejs openjdk-17-jre-headless tini tzdata \
 && rm -rf /var/lib/apt/lists/*

# cloudflared, matching the image architecture.
RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) cf=amd64 ;; \
      arm64) cf=arm64 ;; \
      *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /usr/local/bin/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cf}"; \
    chmod +x /usr/local/bin/cloudflared

COPY server /opt/eaglercraft/server
COPY web /opt/eaglercraft/web
COPY proxy.js /opt/eaglercraft/proxy.js
COPY CHANGELOG.md /opt/eaglercraft/CHANGELOG.md
COPY node_modules /opt/eaglercraft/node_modules
COPY run.sh /run.sh

RUN chmod +x /run.sh && mkdir -p /data

WORKDIR /data
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/run.sh"]
