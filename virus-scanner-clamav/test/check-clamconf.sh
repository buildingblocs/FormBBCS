#!/bin/sh
# Builds the clamav sidecar image and asserts the effective clamd limits.
# Usage (from virus-scanner-clamav/): sh test/check-clamconf.sh clamav
set -e
docker build -q -t formbbcs-clamav:check "$1" >/dev/null
out=$(MSYS_NO_PATHCONV=1 docker run --rm --entrypoint clamconf formbbcs-clamav:check 2>/dev/null)
fail=0
check() { echo "$out" | grep -qE "$1" && echo "ok   $1" || { echo "FAIL $1"; fail=1; }; }
check '^StreamMaxLength = "104857600"'
check '^MaxFileSize = "104857600"'
check '^MaxScanSize = "419430400"'
check '^ConcurrentDatabaseReload disabled'
check '^AlertEncrypted disabled'
exit $fail
