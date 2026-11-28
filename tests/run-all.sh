#!/usr/bin/env bash
# Every test of the plugin: the TypeScript tests (claude plugin test, no
# login and no model call), the gate's Python tests, and the probe against
# real processes on this host (Linux or macOS; needs Node 22.6 or later).
set -euo pipefail
cd "$(dirname "$0")/.."
claude plugin test plugins/stallwatch
python3 -m unittest discover -s plugins/stallwatch/tests -v
node --experimental-strip-types --no-warnings --import ./tests/host/ts-resolve.mjs --test tests/host/probe.test.mts tests/host/gate-layer.test.mts
