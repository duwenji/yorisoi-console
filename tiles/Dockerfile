# The weekly batch of the spot tiles (platform API-SPOT-TILES S-6) and their local events layer
# (REQ-LOCAL-EVENTS): osmium-tool cuts the extract,
# pyosmium and shapely make the tiles, boto3 puts them in the bucket.
FROM python:3.12-slim-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends osmium-tool curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY make_tiles.py wikidata.py wikipedia.py refs.py municipal.py boards.py geosearch.py on_request.py events.py event_rows.py isj.py places.py municipality_points.py ledger_candidates.py events_config.json publish.py build.sh ./
RUN chmod +x build.sh

CMD ["/app/build.sh"]
