#!/bin/bash
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
node server.mjs "$@" &
SERVER=$!
sleep 2
open -na "Google Chrome" --args --user-data-dir="/tmp/souq-chrome" --autoplay-policy=no-user-gesture-required --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --no-first-run --app=http://localhost:8080/ --window-size=540,960
wait $SERVER
