# Standalone ClamAV virus scanner for FormBBCS (Azure + SeaweedFS)

Status: draft for approval · 2026-12-14

## Intent

FormBBCS runs FormSG on Azure Container Apps with SeaweedFS as its S3 store.
Storage-mode and multi-respondent forms cannot accept attachments today: the
backend sends every uploaded file to a "virus scanner Lambda" before accepting
the submission, and upstream's scanner (`services/virus-scanner-guardduty`)
only reads a tag that AWS GuardDuty writes. With no GuardDuty, every submission
with an attachment fails with "Virus scan failed".

We want attachments to work again **with real malware scanning**, not by
skipping the check.

## Goals

- Submissions with attachments succeed when files are clean, and are rejected
  with the existing "failed our virus scan" message when a file is malicious.
- Scanning uses ClamAV with definitions that stay current on their own
  (Azure has outbound internet to `database.clamav.net`).
- A submission with several attachments works reliably (the backend scans them
  in parallel).
- Zero changes to upstream FormSG files; the backend is configured purely by
  environment variables.

## Non-goals

- Changing the backend, the frontend, or the quarantine → clean bucket flow.
- Scanning images/logos or anything other than respondent attachments.
- Authenticating callers beyond network isolation (internal ingress only).
- Supporting AWS GuardDuty from this service.

## Anti-goals (a failure even if it "works")

- **Failing open**: any scanner or clamd error must reject the submission, never
  pass an unscanned file through.
- Definitions frozen at image build time.
- Overriding upstream files via the `v2/` overlay (they drift silently, since
  `build.yml` builds against upstream `develop` HEAD).

## Constraints

- **FormBBCS is an overlay repo.** `build.yml` checks out `opengovsg/FormSG@develop`,
  copies `FormBBCS/v2/*` on top, and builds. The scanner must live **outside**
  upstream's pnpm workspace globs (`apps/*`, `packages/*`, `services/*`,
  `load-tests`) so it never touches `pnpm-lock.yaml` and isn't picked up by the
  main build. It can live outside `v2/` entirely, since it isn't overlaid.
- **Backend contract (unchanged, must match exactly).** The backend calls
  `AwsConfig.guarddutyLambda.invoke({ FunctionName, Payload: '{"key":"<uuid>"}' })`
  with endpoint `GUARDDUTY_LAMBDA_ENDPOINT`. The AWS SDK sends
  `POST {endpoint}/2015-03-31/functions/{FunctionName}/invocations`, SigV4-signed,
  with the JSON payload as the body. The HTTP response body is treated as the
  Lambda's return value, parsed by `parseVirusScannerLambdaPayload`
  (`apps/backend/src/app/modules/submission/submission.service.ts`):
  - `{"statusCode":200,"body":"{\"cleanFileKey\":\"<uuid>\",\"destinationVersionId\":\"<id>\"}"}` → clean
  - `{"statusCode":400,"body":"{...}"}` → malicious (or bad key)
  - `{"statusCode":404,...}` → file not in quarantine (treated as already scanned / replay)
  - any other status → "virus scan failed"
  `body` is a JSON **string**, not an object. The HTTP status of the response
  itself should be 200 (as Lambda does); the outcome lives in `statusCode`.
- The backend then does `GetObject(cleanBucket, cleanFileKey, VersionId=destinationVersionId)`,
  so **both buckets need versioning enabled in SeaweedFS** and CopyObject must
  return a `VersionId`.
- Storage-mode attachment limit is 20 MB per submission (`fileSizeLimit`), so a
  single file can be up to 20 MB.
- Azure Container Apps: containers in one app share `localhost`; internal
  ingress makes the app reachable only from inside the environment.
- **The scanner app is created in the same Container Apps environment as the
  existing FormSG app** (decided 2026-12-15). The FormSG app is not moved or
  redeployed; only its env vars change.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Standalone scanner in FormBBCS with its own package, lockfile, Dockerfile, and build job. | ~300 lines we own; immune to upstream file drift. Only an upstream change to the scanner contract (stable since the ClamAV era) needs attention. |
| B | Override `services/virus-scanner-guardduty` files through the overlay. | Less new code, but 4+ overridden files drift on every upstream edit, and a new dependency would need an overridden `pnpm-lock.yaml`. |
| C | Resurrect the old `serverless/virus-scanner` (removed in opengovsg/FormSG#8914). | Lambda-sandbox hacks, definitions frozen at build, single-request emulator. Its handler logic is reused in A anyway. |

Chosen by the user: **A**.

## Design

### Repo layout (in FormBBCS)

```
virus-scanner-clamav/          # outside v2/, not overlaid onto upstream
  package.json, pnpm-lock.yaml (pnpm, standalone; not a workspace member)
  tsconfig.json
  Dockerfile
  src/
    server.ts      # HTTP server: Lambda invoke route + /health
    handler.ts     # scan flow (ported from old index.ts)
    s3.service.ts  # SeaweedFS client
    clamd.ts       # clamd INSTREAM client
    config.ts
  src/__tests__/...
.github/workflows/build-scanner.yml   # or a job in build.yml
```

### Runtime: one Container App, two containers

1. **`scanner`**: this service, Node 22, listens on `8080`, internal ingress.
2. **`clamav`**: official `clamav/clamav` image (pin a version tag, e.g.
   `clamav/clamav:1.4`). It runs `clamd` (TCP `3310`) and `freshclam` (checks
   for definition updates, default every 2h). Not exposed by ingress.

The backend points at it with:

```
GUARDDUTY_LAMBDA_ENDPOINT=http://<scanner-app-name>     # internal FQDN or app name
GUARDDUTY_LAMBDA_FUNCTION_NAME=function                 # any value; ignored by scanner
GUARDDUTY_QUARANTINE_S3_BUCKET=<quarantine bucket>
GUARDDUTY_CLEAN_S3_BUCKET=<clean bucket>
```

(`AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` already exist for SeaweedFS; the
SDK uses them to sign the invoke, and the scanner ignores the signature.)

### HTTP server (`server.ts`)

Replaces the Lambda Runtime Interface Emulator, which handles one invocation at
a time and breaks under the backend's parallel scans.

- `POST /2015-03-31/functions/:name/invocations`: parse JSON body, call
  `handler(event)`, respond **HTTP 200** with `JSON.stringify(result)`, content
  type `application/json`. Malformed JSON → HTTP 200 with `statusCode: 400`
  result (mirrors the handler's own "missing key" path).
- `GET /health`: 200 only if clamd answers `PING` → `PONG` **and** the
  startup versioning check passed; else 503. Used as the Container App
  readiness (and liveness) probe.
- On startup (and retried until it succeeds), call `GetBucketVersioning` on
  both buckets. If either is not `Enabled`, log an explicit error naming the
  bucket and keep `/health` at 503. This turns a missing-versioning setup into
  a visible deploy failure instead of every submission failing.
- Unknown routes → 404. Body size cap ~64 KB (payload is just a key).
- Handles requests concurrently (plain `node:http`; no framework needed).
- An unexpected throw in the handler → HTTP 200 with `statusCode: 500` so the
  backend maps it to "virus scan failed" (fail closed).

### Scan flow (`handler.ts`), ported from the old ClamAV `index.ts`

1. Validate `event.key` is present and a UUID, else `400`.
2. `HeadObject` the quarantine object (retry briefly, as upstream does) to get
   `VersionId` and `ContentLength`; missing → `404`; empty → `404`.
3. `GetObject` with that `VersionId` and stream the body to clamd via
   `INSTREAM`.
4. Result:
   - **clean** → `CopyObject` to the clean bucket under a new `randomUUID()` key
     (`CopySource` pinned to the version), then `DeleteObject` the quarantine
     version; return `200` with `cleanFileKey` and `destinationVersionId`.
     Missing `VersionId` from CopyObject → `500`.
   - **infected** → log the signature name, delete the quarantine version
     (log-and-continue on delete failure), return `400`.
   - **clamd error / timeout / size limit exceeded** → `500` (fail closed);
     leave the object in quarantine.

### clamd client (`clamd.ts`)

Hand-rolled TCP client (~60 lines, no dependency): `zINSTREAM\0`, then chunks
framed as 4-byte big-endian length + data, then a zero-length chunk; parse the
reply `stream: OK`, `stream: <Signature> FOUND`, or `... ERROR`. Also `zPING\0`
for health. Per-scan socket timeout (default 30 s). A new socket per scan
(clamd handles concurrency with its own thread pool).

The backend's Lambda client has no explicit timeout, so the scanner's own
timeouts bound how long a submission waits.

### clamd configuration

clamd must accept a 20 MB stream with `StreamMaxLength`, `MaxFileSize` and
`MaxScanSize` ≥ 25 MB. ClamAV 1.4's defaults (100M / 100M / 400M) already satisfy
this, so they are left unchanged (lowering them would only widen what goes
unscanned, since files over the limits are skipped with `stream: OK`). The
sidecar is a thin derived image (`clamav/Dockerfile`) that sets only:

- `AlertEncrypted no`: password-protected PDFs and zips pass, matching
  upstream's behaviour of treating unscannable files as OK.
- `ConcurrentDatabaseReload no`: avoids doubling RAM during definition reloads
  (which would OOM the 2 GiB sidecar), at the cost of a brief scan pause.

`test/check-clamconf.sh` asserts these effective values.

### SeaweedFS client (`s3.service.ts`)

`S3Client` with `endpoint`, `region`, `forcePathStyle: true`, and explicit
credentials, all from env. Operations: `HeadObject`, `GetObject` (stream),
`CopyObject`, `DeleteObject`.

### Config (env)

| Var | Purpose | Default |
|---|---|---|
| `S3_ENDPOINT` | SeaweedFS S3 URL | required |
| `S3_REGION` | signing region | `us-east-1` |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | SeaweedFS creds | required |
| `QUARANTINE_BUCKET` / `CLEAN_BUCKET` | must match backend's `GUARDDUTY_*` vars | required |
| `CLAMD_HOST` / `CLAMD_PORT` | clamd address | `127.0.0.1` / `3310` |
| `CLAMD_TIMEOUT_MS` | per-scan timeout | `30000` |
| `PORT` | HTTP port | `8080` |

Fail at startup if a required var is missing.

### Sizing and startup

clamd uses about 1.2–1.6 GB RAM with full definitions. Suggest the app at
**1.5 vCPU / 3 GiB** total (clamav 1 vCPU / 2 GiB, scanner 0.5 vCPU / 1 GiB;
Container Apps requires 2 GiB per vCPU per container).
`clamav/clamav` takes ~1–2 min on cold start to download and load definitions,
so `/health` keeps the replica out of rotation until it's ready. Run
**min replicas = 1** so there is no cold start on a submission.

### Logging

JSON logs to stdout (pino): key, size, scan duration, outcome, signature name
if infected. Never log file contents.

### Build & deploy

- New workflow (or job) building `virus-scanner-clamav/Dockerfile` and pushing
  `ghcr.io/buildingblocs/formbbcs-scanner:{main,sha}`, then
  `az containerapp update` for the scanner app, mirroring `build.yml`.
- One-time Azure setup (documented in the FormBBCS README): create the
  two-container app, internal ingress on 8080, health probes, env vars and
  secrets, and add the backend env vars above.
- One-time SeaweedFS setup: create the quarantine and clean buckets with
  **versioning enabled**; confirm CORS on the quarantine bucket allows browser
  POST from the form domain (presigned POST uploads).

### Testing

- Unit: clamd reply parsing, the handler's status mapping (clean / infected /
  not found / clamd error / copy without VersionId), and the server's response
  shape against the backend's expected format.
- Integration (docker compose locally: SeaweedFS pinned to **4.52**, matching
  production, + clamav + scanner). First assert the versioning sequence the
  backend relies on: PutObject, HeadObject, and CopyObject all return a
  `VersionId`, and GetObject by that version works. Then: upload
  the EICAR test string → `400`; a clean PDF → `200`, object moved and readable
  by version; 5 parallel scans all succeed; stop clamd → `500`.
- End to end on Azure: submit a storage-mode form with an attachment, and with
  EICAR, and check the response and admin download.

## Left to the builder

- How to apply the clamd config (derived image vs. mounted config).
- Exact retry/backoff values for `HeadObject`.
- Whether the build is a separate workflow or a job in `build.yml`.
- Test framework (Jest or `node:test`).
