#!/bin/sh
# The weekly batch of the spot tiles (platform API-SPOT-TILES S-6), run as the Fargate task's command.
# BUCKET and DISTRIBUTION_ID come from the task's environment; PUBLISH_ARGS may be --force. EXTRACT is the
# Geofabrik extract's path (asia/japan, or asia/japan/kanto for development); BBOX (development's, as
# `west,south,east,north`) cuts the extract and the tiles' area to that box; PREFECTURES (development's: the box's,
# as `13 14`) narrows the event lists, the municipalities' lists and the 位置参照情報 to them.
set -eu

work=${WORK_DIR:-/data}
mkdir -p "$work"
cd "$work"
ua="yorisoi-spot-tiles/1 (weekly batch; https://github.com/duwenji/yorisoi-platform)"

echo '{"event":"download"}'
extract=${EXTRACT:-asia/japan}
curl -fsSL --retry 3 -A "$ua" -o japan.osm.pbf "https://download.geofabrik.de/$extract-latest.osm.pbf"
curl -fsSL --retry 3 -A "$ua" -o japan.poly "https://download.geofabrik.de/$extract.poly"
timestamp=$(osmium fileinfo -g header.option.osmosis_replication_timestamp japan.osm.pbf)
if [ -n "${BBOX:-}" ]; then
  # The tiles are made for every geohash the area reaches, so the area becomes the box too.
  osmium extract -b "$BBOX" --overwrite -o cut.osm.pbf japan.osm.pbf
  mv cut.osm.pbf japan.osm.pbf
  echo "$BBOX" | awk -F, '{ printf "box\n1\n   %s %s\n   %s %s\n   %s %s\n   %s %s\n   %s %s\nEND\nEND\n", $1,$2, $3,$2, $3,$4, $1,$4, $1,$2 }' > japan.poly
fi

# What the apps search (API-SPOT-TILES「抜き出しの条件」); make_tiles.py applies the rest (names,
# access, chains). The members of relations are kept for their outlines. osmium can't match a
# name's ending, so the ways whose names have 坂 or 橋 in them are kept, and make_tiles.py keeps
# the roads whose names end so. The towns, rivers and roads named 〜街道 are for the refs layer's
# areas (platform REQ-RICH-TALK F-5); refs.py keeps those with a Wikipedia article. The places to eat and shop
# that chains are among, pharmacies and bus terminals are for the errands layer only (platform REQ-REQUESTS F-4).
echo '{"event":"filter"}'
osmium tags-filter japan.osm.pbf \
  nwr/historic \
  nwr/tourism=attraction,museum,viewpoint,artwork,gallery \
  nwr/leisure=park,garden \
  nwr/natural=tree,peak,spring,water,beach \
  nwr/railway=station   nwr/information=office,board   nwr/public_transport=station \
  nwr/man_made=bridge \
  w/name=*坂 \
  w/name=*橋 \
  n/place=suburb,quarter,neighbourhood,village,hamlet \
  wr/waterway=river,canal \
  w/name=*街道 \
  nwr/amenity=place_of_worship,library,theatre,toilets,drinking_water,vending_machine,shelter,bench,luggage_locker,bicycle_parking,bicycle_repair_station,compressed_air,restaurant,cafe,ice_cream,marketplace,fast_food,food_court,pharmacy \
  nwr/shop=convenience,bicycle,confectionery,pastry,bakery,chocolate,deli,tea,coffee,alcohol,wine,seafood,butcher,greengrocer,cheese,spices,tofu,rice,craft,gift,antiques,art,books,second_hand,stationery,fabric,clothes,shoes,bag,jewelry,leather,musical_instrument,music,toys,florist,kitchen,interior_decoration,supermarket,drugstore,chemist,department_store,mall \
  n/highway=traffic_signals \
  --overwrite -o filtered.osm.pbf
rm japan.osm.pbf

echo '{"event":"make"}'
rm -rf out
# The spots' Wikidata values, the local events, the towns' readings and the municipalities' 観光施設一覧・
# 文化財一覧 are fetched while the extract is read (platform REQ-WIKIDATA F-7b, REQ-LOCAL-EVENTS F-6a,
# API-SPOT-TILES「町名の読み」, REQ-SPOT-REFERENCES F-6).
python /app/make_tiles.py filtered.osm.pbf japan.poly out --timestamp "$timestamp"   --wikidata-state "s3://$BUCKET/_state/wikidata.json.gz"   --events-state "s3://$BUCKET/_state/events.json.gz" --isj-cache "s3://$BUCKET/_state/isj" \
  --places-state "s3://$BUCKET/_state/places" --wikipedia-state "s3://$BUCKET/_state/wikipedia.json.gz" \
  --municipal-state "s3://$BUCKET/_state/municipal.json.gz" --geosearch-state "s3://$BUCKET/_state/geosearch.json.gz" ${PREFECTURES:+--prefectures $PREFECTURES}

# The municipalities' representative points from the same 位置参照情報 (platform AGENT A-14); a
# prefecture that can't be had keeps last week's file.
# shellcheck disable=SC2086
python /app/municipality_points.py out --isj-cache "s3://$BUCKET/_state/isj" ${PREFECTURES:+--prefectures $PREFECTURES}

echo '{"event":"publish"}'
# shellcheck disable=SC2086
python /app/publish.py out ${PUBLISH_ARGS:-}
