# Deploy the web app with Coolify

Coolify builds this repository and runs the container. GitHub then asks Coolify
to deploy and reads the live site back, so a release that did not take is a red
run, not a surprise a day later.

Two things are needed: the application in Coolify, and two secrets plus one
variable in GitHub. Everything else is in this repository.

**The landing page stays on GitHub Pages.** `web/landing/` is published by
`pages.yml` to <https://innotelinc.github.io/sage/> and does not move to Coolify.
Coolify runs the app at `sage.innotel.tech`; the app still answers `/about` from
its own copy of that page inside the image.

## 1. The application in Coolify

Create a resource from this repository (`innotelinc/sage`), then set:

| Setting | Value |
| --- | --- |
| Branch | `main` |
| Build pack | `Dockerfile` (the file is at the repo root) |
| Dockerfile | `/Dockerfile` |
| Port | `8787` |
| Domain | `https://sage.innotel.tech` |
| Health check | off — see below |
| Host port | `8791:8787` on the Coolify host |

**Health check off.** The image is `node:alpine` and has no `curl`, so Coolify's
container health check cannot run and the deploy is marked failed even when the
app is up. The image carries its own `HEALTHCHECK` (`node -e fetch /api/health`),
and the deploy workflow reads the origin back, so nothing is lost.

Add one **persistent volume**: destination `/app/data`. Course workspaces and the
usage counts live there, and a container without it starts empty after every
deploy. `/app/threads` is optional and holds the older thread files.

**How the name reaches the container.** This Coolify host has no proxy of its own
(`proxy: NONE`), so the app is published on a host port and the estate edge does
the routing and TLS: point `sage.innotel.tech` at `http://192.168.1.85:8791`, not
at `https://192.168.1.94:443` as before. The app listens on plain HTTP on 8787.

The proxy in front of Coolify ends TLS, so leave `TLS_CERT` and `TLS_KEY` empty
and let it serve the container over plain HTTP on 8787.

## 2. Environment variables in Coolify

Copy the values you use now from `.env.example`. The ones that matter:

- `AI_BASE_URL`, `AI_API_KEY` (an older app may carry it as `OPENAI_API_KEY`),
  `AI_CHAT_MODEL`, `AI_VISION_MODEL`,
  `AI_TRANSCRIBE_MODEL` — the gateway and its key. Without a key the app starts
  but cannot answer. Leave `AI_TRANSCRIBE_MODEL` empty: transcription ranks the
  audio ids the key may call and tries them until one answers, so a provider that
  is rate limited or refused by the key's allowlist does not stop it. A value
  there sets only the first attempt. `/api/health` names the model in use.
- `SAGE_DATA_DIR=/app/data` — must match the volume.
- `MAGNATE_URL` — where bought session keys are claimed.
- `CERULEAN_ISSUER`, `CERULEAN_CLIENT_ID`, `CERULEAN_CLIENT_SECRET`,
  `SAGE_ADMIN_SECRET`, `SAGE_ADMIN_EMAILS` — the `/admin` sign-in. Register the
  redirect URI `https://sage.innotel.tech/admin/callback` in Authentik.
- `APP_ORIGIN=https://sage.innotel.tech`.
- `SAGE_SYNC_LEGACY=1` only while a build older than `POST /api/sync/register`
  is in use; those builds mint the sync key on the device and cannot ask for one.
  Leave it unset and only a key this server issued can spend credits.
  `GET /api/health` reports it as `syncLegacy`: `true` means that window is open.
- Stripe values only if subscriptions are switched on.

There is no access code. Each app makes its own sync key, and the routes that
spend gateway credits ask for it.

## When a build stops at the FROM line

A build pulls `node:24-alpine` from Docker Hub. From an address Hub is limiting,
the deploy stops in about fifteen seconds with

```
unexpected status from HEAD request to https://registry-1.docker.io/v2/library/node/manifests/24-alpine: 429 Too Many Requests
```

Nothing in the app is wrong and a rebuild will not help. The estate's pull-through
registry (`192.168.1.79:5000`) already holds the image. On the host that runs the
Docker daemon Coolify builds with:

```bash
deploy/preload-base-images.sh
```

That copies `node:24-alpine` from the registry into the local daemon (it needs
`skopeo`). A build uses an image the daemon already has, so the next deploy asks
Hub for nothing and starts building. `NODE_TAG` picks another tag and
`SAGE_BASE_REGISTRY` another registry.

Where the daemon can pull that registry itself, the Dockerfile takes the name
directly, and no preload is needed:

```bash
docker build --build-arg NODE_IMAGE=192.168.1.79:5000/library/node:24-alpine -t sage .
```

The Dockerfile has no `# syntax` line, so there is no second image from Hub to
fail on.

## 3. GitHub settings

Under **Settings → Secrets and variables → Actions**:

- Secret `COOLIFY_URL` — the Coolify address, e.g. `https://coolify.example.com`
- Secret `COOLIFY_TOKEN` — Coolify → **Keys & Tokens → API tokens**, a token
  that may deploy
- Variable `COOLIFY_APP_UUID` — the application's UUID, from its URL in Coolify
  (`/project/…/application/<uuid>`) or its page

Then run **Actions → Deploy (web) → Run workflow**. It asks Coolify to rebuild,
waits up to ten minutes, and fails unless `sage.innotel.tech` serves the exact
`styles.css`, `app.js` and `shell.js` versions in this commit.

Coolify 4.7 takes the deploy as `POST /api/v1/deploy?uuid=…`; a GET answers 405
*"This endpoint has changed to a POST request."*

## What is set up now

| Thing | Value |
| --- | --- |
| Project | `Sage` (`vdmcqqsivihup086c5ejxp7o`) |
| Application | `sage` (`ue1hcjef8gzshv9kbo1mtwly`) |
| Server / destination | `localhost` (`zdvycsc39cpmusgwteeuw1mb`), network `coolify` |
| Published at | `http://192.168.1.85:8791` |
| Volume | `ue1hcjef8gzshv9kbo1mtwly-sage-data` → `/app/data` |
| Env set by the API | `SAGE_DATA_DIR=/app/data`, `APP_ORIGIN=https://sage.innotel.tech` |

The gateway key, the Apple and Stripe values and the Cerulean/`SAGE_ADMIN_*`
values are not set yet, so chat answers `503 no_key` and `/admin` cannot sign in
until they are pasted into the application's environment in Coolify.

## Optional: deploy on every push

Connect the repository in Coolify (GitHub App or webhook) and a push to `main`
starts a build by itself. The GitHub workflow is then the check, not the
trigger; run it after the push to confirm the origin moved.

## The older route

An SSH route still exists for a host with a checkout: secrets `DEPLOY_HOST`,
`DEPLOY_USER`, `DEPLOY_SSH_KEY` and the variable `DEPLOY_PATH`. The workflow uses
Coolify when its three settings are present, and SSH only when they are not.
