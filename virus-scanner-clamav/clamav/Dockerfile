# Official ClamAV image; freshclam inside keeps definitions current.
#
# ClamAV 1.4's defaults already exceed FormSG's 20 MB storage-mode attachment
# limit (StreamMaxLength 100M, MaxFileSize 100M, MaxScanSize 400M), so they are
# deliberately left alone: lowering them only widens what goes unscanned.
#
# ConcurrentDatabaseReload no: a concurrent reload briefly holds two copies of
# the signature database (~2x RAM) and gets the sidecar OOM-killed at 2 GiB.
# Turning it off pauses scans for a few seconds per definition update instead.
#
# AlertEncrypted no: password-protected PDFs/zips pass (matches upstream FormSG).
FROM clamav/clamav:1.4

RUN set -eu; \
  conf=/etc/clamav/clamd.conf; \
  for kv in "ConcurrentDatabaseReload no" "AlertEncrypted no"; do \
    key="${kv%% *}"; \
    sed -i "/^#\?${key}\b/d" "$conf"; \
    echo "$kv" >> "$conf"; \
  done; \
  grep -E '^(ConcurrentDatabaseReload|AlertEncrypted|TCPSocket)' "$conf"
