# GoldenHour road routing (Python 3.12) as its own service, hosted by Graftcode Gateway.
# The same module can instead run inside the command engine's process (ROUTING_HOST=inmemory): see docker-compose.yml.
FROM python:3.12-bookworm
COPY tools/gg-linux/gg_linux_amd64.deb /tmp/gg.deb
RUN apt-get update && apt-get install -y /tmp/gg.deb && rm /tmp/gg.deb && rm -rf /var/lib/apt/lists/*
WORKDIR /usr/app
COPY data/noida_roads.json /usr/app/data/noida_roads.json
COPY services/routing-python/goldenhour-routing/ /usr/app/goldenhour-routing/
ENV ROADS_PATH=/usr/app/data/noida_roads.json PYTHONUNBUFFERED=1
EXPOSE 80 81
# Run from /usr/app (the parent of the module), never from inside the module directory.
CMD ["sh", "-c", "exec gg --modules ./goldenhour-routing/ --runtime python --port 80 --httpPort 81 --mcpBaseClass roadrouter.RoadRouter --gatewayName goldenhour-routing ${GC_PROJECT_KEY:+--projectKey $GC_PROJECT_KEY}"]
