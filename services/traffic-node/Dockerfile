# Traffic signal controller (Node.js) hosted by Graftcode Gateway.
# Build context is the repository root (see docker-compose.yml).
FROM node:22-bookworm-slim
COPY tools/gg-linux/gg_linux_amd64.deb /tmp/gg.deb
# The gateway embeds its own Node 22 (libnode.so.127), which needs libatomic from the OS, and it uploads
# the module definition to the Graft registry over HTTPS, which needs CA certificates.
RUN apt-get update && apt-get install -y /tmp/gg.deb libatomic1 ca-certificates \
    && rm /tmp/gg.deb && rm -rf /var/lib/apt/lists/*
WORKDIR /usr/app
COPY services/traffic-node/traffic-signals/ /usr/app/traffic-signals/
EXPOSE 80 81
CMD ["sh", "-c", "exec gg --modules ./traffic-signals/ --runtime nodejs --port 80 --httpPort 81 --mcpBaseClass index.TrafficSignals --gatewayName goldenhour-traffic ${GC_PROJECT_KEY:+--projectKey $GC_PROJECT_KEY}"]
