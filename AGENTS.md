# Agent Instructions for Primer

Primer is a multi-modal AI simulation and educational experience platform built with Next.js 15, React 19, TypeScript, and a custom Node.js + Socket.IO server (`server.ts`), designed for Google Cloud Run deployment behind Identity-Aware Proxy (IAP) with Vertex AI Gemini and Gemini 3.8 Live (`gemini-3.8-live`).

## Issue Tracking with `bd` (Beads)

This project uses **bd** (beads) for issue tracking. Run `bd onboard` to get started.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work atomically
bd close <id>         # Complete work
bd dolt push          # Push beads commits to remote
```

### Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts:
- `cp -f source dest` (NOT `cp source dest`)
- `mv -f source dest` (NOT `mv source dest`)
- `rm -f file` (NOT `rm file`)
- `rm -rf dir` (NOT `rm -r dir`)

## Architecture & Google Cloud-First Conventions

1. **Google Cloud Authentication (ADC / Service Account, NOT API Keys)**:
   - All Vertex AI (`@google/genai`), Firestore (`@google-cloud/firestore`), and Cloud Storage (`@google-cloud/storage`) clients authenticate via Application Default Credentials (ADC) attached to the Cloud Run Service Account.
   - Use the centralized location-aware `GoogleGenAI` client pool (`src/lib/google-ai.ts`):
     - `us-central1` for `gemini-3.8-live` bidirectional audio/multimodal streaming (`ai.live.connect`).
     - `global` for text/reasoning (`gemini-3.5-pro`, `gemini-3.5-flash`, `gemini-3.1-flash-lite`) and image generation (`gemini-3.1-flash-image-preview` / `gemini-3-pro-image-preview`).

2. **Ingress, Authentication & Authorization**:
   - Production ingress uses direct Cloud Run IAP (`gcloud beta run services update ... --iap`) mapped to custom domain `*.int.aaie.cloud`, with defense-in-depth IAP JWT verification (`x-goog-iap-jwt-assertion`) and optional Firebase Auth / Google Identity Platform support.
   - Authenticated colleagues default to the `EDUCATOR` role (`DEFAULT_USER_ROLE=EDUCATOR`), with role administration available at `/admin/users` (`src/app/admin/users/page.tsx` and `/api/admin/users`).

3. **Persistence Layer**:
   - Dedicated Google Cloud Storage (GCS) bucket for experience packages, scenes, audio assets, session artifact blobs, and user uploads.
   - Firestore for structured, concurrent state (`users`, `classes`, `sessions` metadata and workflow phase state), with transparent fallback to local file storage (`STORAGE_ROOT_PATH`) for offline/local development.

## Build, Lint & Test Gates

Before closing any `bd` task, run all verification gates:

```bash
npx tsc --noEmit
npm run lint
npm test
npm run build
cd docs && npm run typecheck && npm run build
```

## Session Completion Protocol ("Landing the Plane")

When ending a work session, you **MUST** complete all steps below:

1. **File issues for remaining work** — Create `bd` issues for any follow-up work discovered.
2. **Run quality gates** — Ensure TypeScript, ESLint, Jest, and Next.js builds pass.
3. **Update issue status** — Close finished work (`bd close <id>`) and update in-progress items.
4. **Push to remote** — Keep git and beads synchronized (`git status`, `bd dolt push`).
