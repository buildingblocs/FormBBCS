# Official ClamAV image with clamd limits raised to fit FormSG's 20 MB
# storage-mode attachment limit. freshclam inside keeps definitions current.
FROM clamav/clamav:1.4

RUN set -eu; \
  conf=/etc/clamav/clamd.conf; \
  for kv in "StreamMaxLength 25M" "MaxFileSize 25M" "MaxScanSize 100M" "AlertEncrypted no"; do \
    key="${kv%% *}"; \
    sed -i "/^#\?${key}\b/d" "$conf"; \
    echo "$kv" >> "$conf"; \
  done; \
  grep -E '^(StreamMaxLength|MaxFileSize|MaxScanSize|AlertEncrypted|TCPSocket)' "$conf"
