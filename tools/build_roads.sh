#!/bin/sh
# Rebuild data/noida_roads.json from a Geofabrik OpenStreetMap extract.
# Usage: docker run --rm -v "$PWD:/work" -v "<dir with pbf>:/osm" -w /work python:3.12-bookworm sh tools/build_roads.sh /osm/central-zone-latest.osm.pbf
set -e
PBF="$1"
apt-get update -qq >/dev/null && apt-get install -y -qq osmium-tool >/dev/null
pip install -q --root-user-action=ignore "osmnx==2.0.*"
osmium extract --overwrite -b 77.29,28.47,77.46,28.64 "$PBF" -o /tmp/noida.osm.pbf
osmium tags-filter --overwrite /tmp/noida.osm.pbf \
  w/highway=motorway,motorway_link,trunk,trunk_link,primary,primary_link,secondary,secondary_link,tertiary,tertiary_link \
  -o /tmp/noida_roads.osm
python tools/build_roads.py /tmp/noida_roads.osm data/noida_roads.json
