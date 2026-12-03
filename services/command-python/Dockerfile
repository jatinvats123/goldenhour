# GoldenHour Command Engine (Python 3.12) hosted by Graftcode Gateway.
FROM python:3.12-bookworm
COPY tools/gg-linux/gg_linux_amd64.deb /tmp/gg.deb
RUN apt-get update && apt-get install -y /tmp/gg.deb && rm /tmp/gg.deb && rm -rf /var/lib/apt/lists/*
# Runtime libraries: the Hypertube SDK used by the generated Grafts, and Gemini.
RUN pip install -q --root-user-action=ignore hypertube-python-sdk==3.2.1 "google-genai>=1.20"
# Generated Grafts for the Java dispatch system and the .NET hospital network (see scripts/fetch-grafts.ps1).
COPY services/command-python/grafts/ /tmp/grafts/
RUN pip install -q --root-user-action=ignore --no-deps /tmp/grafts/*.whl
WORKDIR /usr/app
COPY data/noida_roads.json /usr/app/data/noida_roads.json
COPY services/command-python/goldenhour-command/ /usr/app/goldenhour-command/
ENV ROADS_PATH=/usr/app/data/noida_roads.json PYTHONUNBUFFERED=1
EXPOSE 80 81
# Run from /usr/app (the parent of the module), never from inside the module directory.
CMD ["sh", "-c", "exec gg --modules ./goldenhour-command/ --runtime python --port 80 --httpPort 81 --mcpBaseClass goldenhour.GoldenHour --gatewayName goldenhour-command --initMethod goldenhour.ControlRoom._warm_up ${GC_PROJECT_KEY:+--projectKey $GC_PROJECT_KEY}"]
