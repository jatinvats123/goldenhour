# GoldenHour Command Engine (Python 3.12) hosted by Graftcode Gateway.
FROM python:3.12-bookworm
COPY tools/gg-linux/gg_linux_amd64.deb /tmp/gg.deb
RUN apt-get update && apt-get install -y /tmp/gg.deb && rm /tmp/gg.deb && rm -rf /var/lib/apt/lists/*
# Runtime libraries: the Hypertube SDK used by the generated Grafts, and Gemini.
RUN pip install -q --root-user-action=ignore hypertube-python-sdk==3.2.1 "google-genai>=1.20"
# Generated Grafts for the Java dispatch system, the .NET hospital network, the Node.js traffic signals and
# Python road routing (see scripts/fetch-grafts.ps1).
COPY services/command-python/grafts/ /tmp/grafts/
RUN pip install -q --root-user-action=ignore --no-deps /tmp/grafts/*.whl
WORKDIR /usr/app
COPY data/noida_roads.json /usr/app/data/noida_roads.json
COPY services/command-python/goldenhour-command/ /usr/app/goldenhour-command/
# One program (ROUTING_HOST=inmemory): the engine and the road routing module side by side in one module folder,
# hosted by one gateway in one Python process. The same two source files, nothing rewritten.
COPY services/command-python/goldenhour-command/ /usr/app/goldenhour-monolith/
COPY services/routing-python/goldenhour-routing/roadrouter.py /usr/app/goldenhour-monolith/
ENV ROADS_PATH=/usr/app/data/noida_roads.json ROUTING_MODULE=/usr/app/goldenhour-monolith PYTHONUNBUFFERED=1
EXPOSE 80 81
# Run from /usr/app (the parent of the module), never from inside the module directory.
# Where road routing runs is one setting, ROUTING_HOST (see docker-compose.yml):
#   a ws:// URL  this gateway hosts the engine alone and routing is its own service (its own gateway)
#   inmemory     this gateway hosts the engine and routing as one module. A gateway only runs types from the
#                modules it hosts, so routing must be part of this one. Nothing is published to the registry
#                in this mode (--GSMU=0): the engine's Graft is the same as before.
CMD ["sh", "-c", "case \"$ROUTING_HOST\" in [Ii][Nn][Mm][Ee][Mm][Oo][Rr][Yy]) set -- --modules ./goldenhour-monolith/ --GSMU=0 ;; *) set -- --modules ./goldenhour-command/ ${GC_PROJECT_KEY:+--projectKey $GC_PROJECT_KEY} ;; esac; exec gg \"$@\" --runtime python --port 80 --httpPort 81 --mcpBaseClass goldenhour.GoldenHour --gatewayName goldenhour-command --initMethod goldenhour.ControlRoom._warm_up"]
