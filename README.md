# FormBBCS

Note that there are two versions of this repo

## v1

v1 has the backend hosted on fly.io, with the frontend being hosted on cloudflare. It is regularly updated using the script, and in the event of any errors, fixed, then updated again with the script

The backend could run with 1x cpu and 512mb

## v2

v2 has both frontend and backend hosted on Azure, and therefore may require more compute to run. Having frontend on Azure allows for the meta information to work when links are pasted in whatsapp, discord, etc. We are using 2C 4G, and have it to scale to 2 instances when needed, but it may be a bit overkill

### How to run

1. Create azure environment
 - email, app container
2. create an image by running the action
 - make sure you modify some values to your own, like image name and whatnot
3. try to run the app container with the docker image

### Files changed and why

**Backend**
- Removed "attached pdf" text as pdf is no longer generated on server side, and instead on lamda. We dont use aws
- modified imagefield, as since we do not use s3 for images, rather it is hosted somewhere, it will try to validate, fail validation, and come up with error "Error: [Please ensure that your url is in the valid format]. Please refresh and try again. If you still need help, email us at form@open.gov.sg."

**Frontend**
- All mostly just name changes so it is more branded for buildingblocs
- features/admin-form: this is to enable charts feature to try it out
### Virus scanner (ClamAV)

Storage-mode and multi-respondent forms send every attachment to a virus
scanner before accepting the submission. Upstream uses AWS GuardDuty, which
does not exist here, so `virus-scanner-clamav/` is a standalone replacement.
It speaks the same "Lambda invoke" API the backend already calls, so no
backend code changes are needed, only environment variables.

How it works: the browser uploads to the **quarantine** bucket; on submit the
backend calls the scanner with the file key; the scanner streams the file to
ClamAV (a sidecar container that keeps its virus definitions up to date) and,
if clean, copies it to the **clean** bucket and returns the new key. Any
scanner or ClamAV error rejects the submission (fail closed). Infected files
are deleted.

#### One-time SeaweedFS setup (on the VPS)

Both buckets need **versioning**, because the backend downloads clean files by
version. The scanner refuses to report healthy until it is enabled.

```bash
E="--endpoint-url http://localhost:8333 --region us-east-1"
for b in <quarantine-bucket> <clean-bucket>; do
  aws $E s3api create-bucket --bucket "$b" 2>/dev/null
  aws $E s3api put-bucket-versioning --bucket "$b" --versioning-configuration Status=Enabled
  aws $E s3api get-bucket-versioning --bucket "$b"
done
```

Browsers upload straight to the quarantine bucket, so it needs CORS allowing
`POST` from your form domain (and that host must be in the backend's CSP).

#### One-time Azure setup

1. Run the **Build and deploy virus scanner** workflow once. It pushes
   `ghcr.io/buildingblocs/formbbcs-scanner` and `ghcr.io/buildingblocs/formbbcs-clamav`
   (the deploy step is skipped until the app exists). If the GHCR packages are
   private, add registry credentials to the app (`az containerapp registry set`).
2. Copy `virus-scanner-clamav/deploy/containerapp.yaml`, fill in the `<...>`
   values (use the **same Container Apps environment as the FormSG app**), and:

   ```bash
   az containerapp create -n scanner -g formsg --yaml containerapp.local.yaml
   ```

   The replica becomes Ready after ClamAV loads its definitions (1–2 minutes).
3. Point the FormSG app at it:

   ```bash
   az containerapp update -n app -g formsg --set-env-vars \
     GUARDDUTY_LAMBDA_ENDPOINT=http://scanner \
     GUARDDUTY_LAMBDA_FUNCTION_NAME=function \
     GUARDDUTY_QUARANTINE_S3_BUCKET=<quarantine-bucket> \
     GUARDDUTY_CLEAN_S3_BUCKET=<clean-bucket>
   ```

After that, pushes to `main` that touch `virus-scanner-clamav/` rebuild and roll
the scanner automatically.

Logs: `az containerapp logs show -n scanner -g formsg --container scanner`
(one JSON line per scan with `outcome: clean` or `infected`).

#### Running the scanner tests locally

```bash
cd virus-scanner-clamav
pnpm install
pnpm test                                                     # unit tests
docker compose -f docker-compose.test.yml up -d --build --wait
pnpm test:integration                                         # SeaweedFS 4.52 + ClamAV end to end
docker compose -f docker-compose.test.yml down -v
```
