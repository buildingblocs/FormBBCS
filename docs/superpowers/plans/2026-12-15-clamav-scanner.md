# Standalone ClamAV Scanner Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A standalone ClamAV scanner service in FormBBCS that speaks the exact
"Lambda invoke" contract the FormSG backend already uses, so storage-mode
attachments work on Azure Container Apps + SeaweedFS with real malware scanning.

**Architecture:** A small Node/TypeScript HTTP server replaces the Lambda
emulator. It receives `{ key }` and streams the quarantine object from
SeaweedFS to a `clamav/clamav` sidecar over clamd `INSTREAM`. Clean files are
copied by version into the clean bucket, and the server returns a Lambda-shaped
`{ statusCode, body }`. No upstream FormSG file is touched.

**Tech Stack:** Node 22, TypeScript (ESM, `NodeNext`), pnpm (standalone),
`@aws-sdk/client-s3`, `pino`, `vitest`, `aws-sdk-client-mock`; Docker,
`clamav/clamav:1.4`, `chrislusf/seaweedfs:4.52`; GitHub Actions; Azure Container Apps.

**Spec:** `docs/superpowers/specs/2026-12-14-clamav-scanner-design.md`
(moved into FormBBCS in Task 0).

## Global Constraints

- All work happens in the **FormBBCS** repo (`github.com/buildingblocs/FormBBCS`),
  cloned at `C:\Users\myat\Documents\FormBBCS`, branch `feat/clamav-scanner`.
  The service lives in `virus-scanner-clamav/` at the repo root (not under `v2/`).
- No file under `v2/` and no upstream FormSG file is added or changed.
- The scanner's response to `POST /2015-03-31/functions/:name/invocations` is always
  **HTTP 200** with JSON `{ "statusCode": number, "body": string }`, where `body`
  is itself a JSON string. Outcome codes: `200` clean, `400` malicious or bad key,
  `404` not in quarantine or empty, `500` every other failure.
- Clean `body` is exactly `{"message":"File scan completed","cleanFileKey":"<uuid v4>","destinationVersionId":"<string>"}`.
- **Fail closed:** no code path may return `200` unless clamd replied `stream: OK`.
- Env vars (names and defaults are fixed): `S3_ENDPOINT` (required), `S3_REGION`
  (`us-east-1`), `S3_ACCESS_KEY_ID` (required), `S3_SECRET_ACCESS_KEY` (required),
  `QUARANTINE_BUCKET` (required), `CLEAN_BUCKET` (required), `CLAMD_HOST`
  (`127.0.0.1`), `CLAMD_PORT` (`3310`), `CLAMD_TIMEOUT_MS` (`30000`), `PORT` (`8080`).
- clamd: keep ClamAV 1.4 limit defaults (100M/100M/400M); set only `ConcurrentDatabaseReload no` and
  `AlertEncrypted no`.
- Never log file contents or credentials.
- Pin images: `clamav/clamav:1.4`, `chrislusf/seaweedfs:4.52`, `node:22-bookworm-slim`.

## Review Focus

1. **The real AWS SDK Lambda client parses our response.** The backend uses
   `@aws-sdk/client-lambda` `invoke`. A response the SDK rejects, or a `Payload`
   shaped differently from what `parseVirusScannerLambdaPayload` expects, breaks every
   submission. Pinned by a Task 5 test that calls the server with the real
   `LambdaClient`, plus the Task 6 integration test.
2. **Several attachments scanned at once.** The backend scans in parallel. All
   must succeed. Pinned by Task 5 (10 concurrent invokes) and Task 6 (5
   concurrent real scans).
3. **clamd misbehaves mid-scan** (connection closes, `... ERROR` reply such as
   the size limit, timeout). The result must be `500`, never clean. Pinned in Task 2
   and Task 4.
4. **Replayed submission.** The key was already moved out of quarantine:
   HeadObject is NotFound, so return `404`. Pinned in Task 4.
5. **SeaweedFS without versioning, or copy without a VersionId.** The scanner must
   say so loudly: `/health` returns 503 with a named log line, and copy without a
   VersionId returns `500`. Pinned in Task 4, Task 5 and the Task 6 versioning assertion.

---

### Task 0: Workstation and repo setup

**Files:**
- Move: `C:\Users\myat\Documents\FormSG\docs\superpowers\specs\2026-12-14-clamav-scanner-design.md` → `FormBBCS/docs/superpowers/specs/`
- Move: `C:\Users\myat\Documents\FormSG\docs\superpowers\plans\2026-12-15-clamav-scanner.md` → `FormBBCS/docs/superpowers/plans/`

- [ ] **Step 1: Install Docker Desktop and the Azure CLI**

Run (PowerShell): `winget install -e --id Docker.DockerDesktop --accept-source-agreements --accept-package-agreements`
then `winget install -e --id Microsoft.AzureCLI`.
Docker Desktop needs WSL2 (`wsl --status`; if missing, `wsl --install` and a
reboot). The user must start Docker Desktop once and accept its terms.
Expected: `docker info --format '{{.ServerVersion}}'` prints a version, and `az version` runs.

- [ ] **Step 2: Clone FormBBCS and branch**

Run: `git clone https://github.com/buildingblocs/FormBBCS C:\Users\myat\Documents\FormBBCS`
then `git -C C:\Users\myat\Documents\FormBBCS switch -c feat/clamav-scanner`.

- [ ] **Step 3: Move the spec and plan into FormBBCS and commit**

```bash
git add docs/superpowers
git commit -m "docs: add ClamAV scanner design and plan"
```

---

### Task 1: Package scaffold and config

**Files:**
- Create: `virus-scanner-clamav/package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` (`node_modules`, `dist`), `.dockerignore`
- Create: `virus-scanner-clamav/src/config.ts`
- Test: `virus-scanner-clamav/src/__tests__/config.test.ts`

**Interfaces:**
- Produces: `type Config = { s3: { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string }; quarantineBucket: string; cleanBucket: string; clamd: { host: string; port: number; timeoutMs: number }; port: number }`
- Produces: `loadConfig(env: NodeJS.ProcessEnv): Config`. Throws `Error` listing **every** missing required var.

- [ ] **Step 1: Scaffold.** `package.json`: `"name": "formbbcs-virus-scanner-clamav"`, `"type": "module"`, `"private": true`,
  `"engines": { "node": ">=22" }`, scripts `build: tsc -p tsconfig.json`, `start: node dist/index.js`,
  `test: vitest run`, `test:integration: vitest run -c vitest.integration.config.ts`.
  Deps: `@aws-sdk/client-s3`, `pino`. Dev deps: `typescript`, `vitest`, `@types/node`,
  `aws-sdk-client-mock`, `@aws-sdk/client-lambda`. tsconfig: `module/moduleResolution: NodeNext`,
  `target: ES2022`, `strict`, `outDir: dist`, `rootDir: src`, exclude `src/**/__tests__/**`.
  The unit vitest config excludes `src/**/*.integration.test.ts`.
  Run `pnpm install` in `virus-scanner-clamav/`. It must create its own `pnpm-lock.yaml`.

- [ ] **Step 2: Write failing tests**

```ts
it('applies defaults', () => {
  const c = loadConfig({ S3_ENDPOINT: 'http://s3:8333', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', QUARANTINE_BUCKET: 'q', CLEAN_BUCKET: 'c' })
  expect(c).toEqual({ s3: { endpoint: 'http://s3:8333', region: 'us-east-1', accessKeyId: 'k', secretAccessKey: 's' },
    quarantineBucket: 'q', cleanBucket: 'c', clamd: { host: '127.0.0.1', port: 3310, timeoutMs: 30000 }, port: 8080 })
})
it('lists all missing required vars', () => {
  expect(() => loadConfig({})).toThrow(/S3_ENDPOINT.*S3_ACCESS_KEY_ID.*S3_SECRET_ACCESS_KEY.*QUARANTINE_BUCKET.*CLEAN_BUCKET/)
})
it('rejects non-numeric CLAMD_PORT', () => { expect(() => loadConfig({ ...valid, CLAMD_PORT: 'abc' })).toThrow(/CLAMD_PORT/) })
```

- [ ] **Step 3: Run** `pnpm test`. Expected: FAIL (`loadConfig` not found).
- [ ] **Step 4: Implement `loadConfig`** in `src/config.ts`.
- [ ] **Step 5: Run** `pnpm test && pnpm build`. Expected: PASS, and `dist/config.js` exists.
- [ ] **Step 6: Commit** `feat(scanner): scaffold package and config`.

---

### Task 2: clamd client

**Files:**
- Create: `virus-scanner-clamav/src/clamd.ts`
- Test: `virus-scanner-clamav/src/__tests__/clamd.test.ts`

**Interfaces:**
- Consumes: `Config['clamd']`
- Produces: `type ScanResult = { kind: 'clean' } | { kind: 'infected'; signature: string }`
- Produces: `scanStream(input: Readable, opts: { host: string; port: number; timeoutMs: number }): Promise<ScanResult>`. **Rejects** on a clamd `ERROR` reply, an unparseable reply, a socket error, an early close or a timeout.
- Produces: `ping(opts: { host: string; port: number; timeoutMs: number }): Promise<boolean>`. Resolves `true` only for the reply `PONG`, and never rejects.

Protocol: send `zINSTREAM\0`; for each chunk, a 4-byte big-endian length then the
bytes (split input chunks to ≤ 64 KiB); then 4 zero bytes. Read until `\0`.
`stream: OK` → clean. `stream: <sig> FOUND` → infected. Anything ending in `ERROR`
→ reject with the reply text. `ping` sends `zPING\0` and expects `PONG\0`.
Honour backpressure (`socket.write` returning false → wait for `drain`).

- [ ] **Step 1: Write failing tests** against a fake clamd (`net.createServer` on port 0) that records the bytes it receives and replies with a scripted string:
  - `clean`: reply `stream: OK\0` → `{ kind: 'clean' }`. The recorded bytes start with `zINSTREAM\0`, the frames reassemble to the input, and the stream ends with `00 00 00 00`.
  - `infected`: reply `stream: Win.Test.EICAR_HDB-1 FOUND\0` → `{ kind: 'infected', signature: 'Win.Test.EICAR_HDB-1' }`.
  - `size limit`: reply `INSTREAM size limit exceeded. ERROR\0` → rejects `/size limit/`.
  - `early close`: the server destroys the socket after reading → rejects.
  - `timeout`: the server never replies, `timeoutMs: 200` → rejects `/timeout/i` within 1 s.
  - `chunking`: a 200 KiB input produces ≥ 4 frames, each ≤ 65536 bytes.
  - `ping`: reply `PONG\0` → `true`; connection refused (closed port) → `false`.
- [ ] **Step 2: Run** `pnpm test clamd`. Expected: FAIL.
- [ ] **Step 3: Implement** `scanStream` and `ping` with `node:net`.
- [ ] **Step 4: Run** `pnpm test clamd`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scanner): clamd INSTREAM client`.

---

### Task 3: SeaweedFS (S3) service

**Files:**
- Create: `virus-scanner-clamav/src/s3.service.ts`
- Test: `virus-scanner-clamav/src/__tests__/s3.service.test.ts`

**Interfaces:**
- Consumes: `Config['s3']`
- Produces: `createS3Client(cfg: Config['s3']): S3Client` (`forcePathStyle: true`, explicit credentials)
- Produces: `class S3Service { constructor(client: S3Client) }` with:
  - `headObject(bucket: string, key: string): Promise<{ versionId: string; contentLength: number } | null>`: returns `null` on NotFound (`$metadata.httpStatusCode === 404` or `name === 'NotFound'`), retries other errors up to 3 times with backoff of 500/1000/2000 ms, and **throws** if `VersionId` is missing.
  - `getObjectStream(bucket: string, key: string, versionId: string): Promise<Readable>`
  - `copyObject(srcBucket: string, srcKey: string, srcVersionId: string, destBucket: string, destKey: string): Promise<string>`: `CopySource` is `${srcBucket}/${srcKey}?versionId=${srcVersionId}`, returns the destination `VersionId`, and **throws** `Error('VersionId missing after copy')` if it is absent.
  - `deleteObject(bucket: string, key: string, versionId: string): Promise<void>`
  - `isVersioningEnabled(bucket: string): Promise<boolean>`: `GetBucketVersioning` `Status === 'Enabled'`.

- [ ] **Step 1: Write failing tests** with `aws-sdk-client-mock`:
  - `headObject` → `{ versionId: 'v1', contentLength: 5 }`; NotFound → `null`; a response without VersionId → throws `/VersionId/`; 500 twice then OK → returns OK (use fake timers).
  - `copyObject` sends `CopySource: 'q/k?versionId=v1'` and returns `'v2'`; without VersionId → throws `'VersionId missing after copy'`.
  - `isVersioningEnabled`: `'Enabled'` → true; `undefined` / `'Suspended'` → false.
- [ ] **Step 2: Run** `pnpm test s3`. Expected: FAIL.
- [ ] **Step 3: Implement** `S3Service` and `createS3Client`.
- [ ] **Step 4: Run** `pnpm test s3`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scanner): SeaweedFS S3 service`.

---

### Task 4: Scan handler

**Files:**
- Create: `virus-scanner-clamav/src/handler.ts`
- Test: `virus-scanner-clamav/src/__tests__/handler.test.ts`

**Interfaces:**
- Consumes: `S3Service` (Task 3); `scanStream`, `ScanResult` (Task 2)
- Produces: `type LambdaResult = { statusCode: number; body: string }`
- Produces: `createHandler(deps: { s3: Pick<S3Service, 'headObject' | 'getObjectStream' | 'copyObject' | 'deleteObject'>; scan: (input: Readable) => Promise<ScanResult>; quarantineBucket: string; cleanBucket: string; logger: pino.Logger; newKey?: () => string }): (event: unknown) => Promise<LambdaResult>`. `newKey` defaults to `crypto.randomUUID`. The handler **never throws**.

Flow and bodies (`body` = `JSON.stringify(...)`):

| Condition | statusCode | body |
|---|---|---|
| event not an object with string `key` | 400 | `{ message: 'Missing key in body' }` |
| key not a UUID | 400 | `{ message: 'Invalid key' }` |
| `headObject` → `null` or `contentLength === 0` | 404 | `{ message: 'File not found or its content is empty', fileKey }` |
| `headObject`/`getObjectStream`/`scan` throws | 500 | `{ message: 'Failed to scan file', key }` |
| infected | 400 | `{ message: 'Malicious file detected', key }`, after `deleteObject` on the quarantine version (a delete failure is only logged) |
| clean, copy/delete throws | 500 | `{ message: 'Failed to move file to clean bucket', key }` |
| clean | 200 | `{ message: 'File scan completed', cleanFileKey, destinationVersionId }` |

Clean path: `copyObject(quarantine, key, versionId, clean, newKey())`, then
`deleteObject(quarantine, key, versionId)`. Log the outcome, key, size,
duration, and the signature if infected.

- [ ] **Step 1: Write failing tests** (fakes for `s3` and `scan`; `newKey: () => 'c1e4...'`): one test per table row, plus:
  - clean: `copyObject` called with `('q', key, 'v1', 'c', 'c1e4...')`, then `deleteObject('q', key, 'v1')`; `JSON.parse(result.body)` equals the clean body with `destinationVersionId: 'v2'`.
  - `copyObject` throws `'VersionId missing after copy'` → 500.
  - infected while `deleteObject` throws → still 400.
  - the stream emits an error mid-scan (`scan` rejects) → 500, and `copyObject` is never called.
  - replay: `headObject` → `null` → 404, and `scan` is never called.
- [ ] **Step 2: Run** `pnpm test handler`. Expected: FAIL.
- [ ] **Step 3: Implement** `createHandler`.
- [ ] **Step 4: Run** `pnpm test handler`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(scanner): scan handler with Lambda-compatible results`.

---

### Task 5: HTTP server, health, and entrypoint

**Files:**
- Create: `virus-scanner-clamav/src/server.ts`, `virus-scanner-clamav/src/index.ts`, `virus-scanner-clamav/src/logger.ts`
- Test: `virus-scanner-clamav/src/__tests__/server.test.ts`

**Interfaces:**
- Consumes: `createHandler`/`LambdaResult` (Task 4), `ping` (Task 2), `S3Service.isVersioningEnabled` (Task 3), `loadConfig` (Task 1)
- Produces: `createServer(deps: { handler: (event: unknown) => Promise<LambdaResult>; isHealthy: () => Promise<boolean>; logger: pino.Logger }): http.Server`
- Produces: `logger.ts` `createLogger(): pino.Logger` (JSON to stdout)
- `index.ts` (not unit-tested): loads config, builds the clients, starts the server on `config.port`.
  `isHealthy = versioningOk && await ping(clamd)`. `versioningOk` starts `false`. A loop
  checks both buckets every 10 s until both are enabled; for each bucket that isn't, it logs
  `error` `Versioning is not enabled on bucket "<name>"`. Handle `SIGTERM` by closing the server.

Routes:
- `POST /2015-03-31/functions/:name/invocations`: body cap 64 KiB (larger → HTTP 413). Invalid JSON → event `undefined`. Respond HTTP 200, `content-type: application/json`, body `JSON.stringify(await handler(event))`. If the handler unexpectedly rejects → HTTP 200 with `{ statusCode: 500, body: '{"message":"Internal scanner error"}' }`.
- `GET /health` → 200 `ok` if `isHealthy()`, else 503.
- Anything else → 404.

- [ ] **Step 1: Write failing tests** (server on port 0):
  - **SDK contract:** `new LambdaClient({ endpoint: \`http://127.0.0.1:${port}\`, region: 'us-east-1', credentials: { accessKeyId: 'x', secretAccessKey: 'y' } }).send(new InvokeCommand({ FunctionName: 'function', Payload: JSON.stringify({ key }) }))`. Assert `FunctionError` is undefined, and that `JSON.parse(new TextDecoder().decode(out.Payload))` equals what the stub handler returned (`{ statusCode: 200, body: '{"cleanFileKey":"k2","destinationVersionId":"v2"}' }`). The stub received `{ key }`.
  - 10 concurrent `InvokeCommand`s against a handler that waits 100 ms → all 10 resolve and the total time is < 500 ms.
  - Invalid JSON body → HTTP 200, and the handler received `undefined`.
  - The handler rejects → HTTP 200 with payload `statusCode: 500`.
  - A 70 KiB body → 413.
  - `/health`: `isHealthy` returns false → 503, true → 200.
  - `GET /nope` → 404.
- [ ] **Step 2: Run** `pnpm test server`. Expected: FAIL.
- [ ] **Step 3: Implement** `createServer` (plain `node:http`), `createLogger`, `index.ts`.
- [ ] **Step 4: Run** `pnpm test && pnpm build`. Expected: all unit tests PASS, the build is clean.
- [ ] **Step 5: Commit** `feat(scanner): concurrent HTTP server with health and startup checks`.

---

### Task 6: Container images and integration test

**Files:**
- Create: `virus-scanner-clamav/Dockerfile`: multi-stage, `node:22-bookworm-slim`; enable corepack, `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm prune --prod`; runtime runs `node dist/index.js` as the `node` user, `EXPOSE 8080`
- Create: `virus-scanner-clamav/clamav/Dockerfile`: `FROM clamav/clamav:1.4` plus `sed` edits to `/etc/clamav/clamd.conf` setting the Global Constraints clamd limits (append the line if it's absent)
- Create: `virus-scanner-clamav/docker-compose.test.yml`: `seaweedfs` (`chrislusf/seaweedfs:4.52`, `server -s3 -s3.config=/etc/seaweed/s3.json`, a test identity with key `testkey`/`testsecret`), `clamav` (built from `./clamav`, healthcheck `clamdcheck.sh`), `scanner` (built from `.`, env pointing at both, port `9998:8080`, `depends_on` both healthy)
- Create: `virus-scanner-clamav/test/s3.json` (SeaweedFS identity config)
- Create: `virus-scanner-clamav/vitest.integration.config.ts` (includes only `src/**/*.integration.test.ts`, `testTimeout: 120000`)
- Test: `virus-scanner-clamav/src/__tests__/scanner.integration.test.ts`

The integration test `beforeAll` creates buckets `quarantine` and `clean` on
`http://localhost:8333` and enables versioning on both, then polls
`http://localhost:9998/health` until it returns 200 (up to 5 min, while the
definitions load). Every scan is invoked through the real `LambdaClient` against
`http://localhost:9998`.

**EICAR on Windows:** never write the EICAR string to a file in the repo. Microsoft
Defender will quarantine it. Build it at runtime from two halves joined in the test.

- [ ] **Step 1: Write the integration tests**
  - **versioning sequence (SeaweedFS 4.52):** PutObject returns a VersionId; HeadObject returns the same VersionId; CopyObject with `?versionId=` returns a VersionId; GetObject by that version returns the original bytes. *If this fails, stop and report to the user: the backend's read-by-version needs a different approach (see spec, Constraints).*
  - **clean:** put a 1 MiB random buffer under a UUID key → payload `statusCode` 200. GetObject on `clean`/`cleanFileKey` with `destinationVersionId` returns the same bytes. The quarantine key is gone (HeadObject 404).
  - **EICAR:** → `statusCode` 400, and the quarantine key is gone.
  - **20 MB file** (the storage-mode limit): → 200.
  - **5 parallel** clean uploads → all 200, with distinct `cleanFileKey`s.
  - **replay:** invoke the same key twice → second call `statusCode` 404.
  - **clamd down:** `docker compose -f docker-compose.test.yml stop clamav` (via `execSync`), invoke → `statusCode` 500, and `/health` returns 503. Then `start clamav` in `afterAll`.
- [ ] **Step 2: Run** `docker compose -f docker-compose.test.yml up -d --build --wait`, then `pnpm test:integration`. Expected: all PASS. Fix the code, not the tests, if something fails.
- [ ] **Step 3: Tear down** `docker compose -f docker-compose.test.yml down -v`.
- [ ] **Step 4: Commit** `test(scanner): docker images and end-to-end integration tests`.

---

### Task 7: CI build workflow and deployment docs

**Files:**
- Create: `.github/workflows/build-scanner.yml`
- Modify: `README.md` (new "Virus scanner (ClamAV)" section under v2)

- [ ] **Step 1: Write `build-scanner.yml`**, modelled on `build.yml` (same pinned action SHAs). `workflow_dispatch` plus `push` on `main` for paths `virus-scanner-clamav/**`. Jobs:
  - `test`: `pnpm install --frozen-lockfile && pnpm test` in `virus-scanner-clamav/`.
  - `build`: build and push two images: `ghcr.io/buildingblocs/formbbcs-scanner` (context `virus-scanner-clamav`) and `ghcr.io/buildingblocs/formbbcs-clamav` (context `virus-scanner-clamav/clamav`), tags `main` and `type=sha`, platform `linux/amd64`.
  - `deploy`: `azure/login`. If `az containerapp show -n scanner -g formsg` fails (the app isn't created yet, as on the first run before Task 8), log a notice and exit 0. Otherwise run `az containerapp update -n scanner -g formsg --container-name scanner --image ghcr.io/buildingblocs/formbbcs-scanner:sha-${GITHUB_SHA::7}`, and the same for `--container-name clamav` with the `formbbcs-clamav` image.
- [ ] **Step 2: Validate** with `pnpm dlx @action-validator/cli .github/workflows/build-scanner.yml` (or `actionlint` if installed). Expected: no errors.
- [ ] **Step 3: Write the README section**, covering:
  - One-time SeaweedFS setup: create the two buckets with `aws s3api put-bucket-versioning ... Status=Enabled`, and CORS on the quarantine bucket allowing `POST` from the form domain.
  - One-time Azure setup: an `az containerapp create` for app `scanner` in the **same environment as the FormSG app**, with two containers (`scanner` 0.5 vCPU / 1 GiB, `clamav` 1 vCPU / 2 GiB), min replicas 1, internal ingress on 8080, a readiness probe on `GET /health` (initial delay 60 s, period 10 s, failure threshold 30), secrets for the S3 keys, and the scanner env vars.
  - Backend env vars to add to the FormSG app: `GUARDDUTY_LAMBDA_ENDPOINT=http://scanner`, `GUARDDUTY_LAMBDA_FUNCTION_NAME=function`, `GUARDDUTY_QUARANTINE_S3_BUCKET`, `GUARDDUTY_CLEAN_S3_BUCKET`.
  - How to run the tests locally (Task 6 commands).
- [ ] **Step 4: Commit** `ci(scanner): build/deploy workflow and setup docs`.

---

### Task 8: Deploy and verify on Azure (with the user)

Outward-facing: confirm each step with the user before running it.

- [ ] **Step 1:** Push the branch and open a PR to `main` in FormBBCS (after the user OKs it).
- [ ] **Step 2:** The user sets up the buckets and versioning on the VPS (README), then runs the workflow once to publish the images.
- [ ] **Step 3:** `az login`, then the README's `az containerapp create` (the user confirms the resource group and environment names). Expected: the replica becomes Ready once the definitions load.
- [ ] **Step 4:** Add the backend env vars to the FormSG app (`az containerapp update --set-env-vars ...`). This restarts the app, so confirm timing with the user.
- [ ] **Step 5:** End to end. On a storage-mode form, submit with a small PDF → success, and the admin can download and decrypt it. Submit an EICAR `.txt` (made on the user's machine with Defender's exclusion, or skipped if Defender blocks it) → the "failed our virus scan" message. Submit with 3 attachments → success.
- [ ] **Step 6:** Check the scanner logs (`az containerapp logs show -n scanner -g formsg --container scanner`) for one clean and one infected outcome line.
