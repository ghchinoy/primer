# Google Cloud-First Architecture & Implementation Specification for Primer

- **Date**: 2026-11-13
- **Status**: Approved after EGM Goldfish Audit (`Design Critic`, `Implementation Readiness`, `Codebase Details`)
- **Target Repository**: `primer` (`v0.45.47`, synced with `upstream/main` through PR #35)
- **Beads (`bd`) Tracking**: Linked via `--spec-id docs/plans/2026-11-13-google-cloud-first-primer.md`

---

## 1. Executive Summary & Heilmeier Catechism

### 1.1 What are we trying to do? (No jargon)
Transform **Primer** from a local-filesystem, OpenAI-dependent prototype into a **Google Cloud-native, enterprise-ready educational simulation platform** deployed on **Google Cloud Run** behind **Identity-Aware Proxy (IAP)** at `*.int.aaie.cloud` for internal colleagues. All AI capabilities—realtime voice/multimodal interaction, backend reasoning/delegation, web search grounding, vision analysis, and image generation—will run on **Vertex AI Gemini** (`gemini-3.8-live`, `gemini-3.5-pro`, `gemini-3.5-flash`, `gemini-3.1-flash-lite`, `gemini-3.1-flash-image-preview`) using **Cloud Run Service Account Application Default Credentials (ADC)** instead of static API keys. State and assets will persist in **Firestore** and a dedicated **Google Cloud Storage (GCS)** bucket, and authenticated colleagues will default to the **`EDUCATOR`** role with an administrative role-management UI at `/admin/users`.

### 1.2 How is it done today, and what are the limits of current practice?
Today, Primer (`v0.45.47`) has four architectural limitations that block multi-user Cloud Run deployment:
1. **OpenAI & Static API Key Coupling**:
   - Realtime voice uses OpenAI's WebRTC Realtime API (`gpt-realtime` / `gpt-4o-realtime-preview`) via `src/app/lib/realtimeConnection.ts` and `/api/session/route.ts`, requiring `OPENAI_API_KEY`.
   - Backend agent calls (`AIRequestHandler.ts`), proxy endpoints (`/api/openai/{text,multi,vision,websearch,generate-image}`), and built-in server tools (`src/app/lib/tools/builtin/builtin-server.ts`) default to OpenAI (`gpt-4o` / `gpt-4o-mini` / `gpt-image-1`).
   - Even when Google models are selected (`provider-adapter.ts`, `NanoBananaStrategy.ts`), Primer initializes `new GoogleGenAI({ apiKey: env.GOOGLE_AI_API_KEY })` against the consumer Gemini Developer API rather than Vertex AI with Service Account ADC.
   - `GET /api/health` (`src/app/api/health/route.ts`) returns HTTP `503` whenever `OPENAI_API_KEY` or `NEXTAUTH_SECRET` is unset, failing container health checks on ADC-only Cloud Run deployments.
2. **Ephemeral Local Filesystem State (`STORAGE_ROOT_PATH`)**:
   - User roles (`users.json` in `src/config/user-storage.ts`), experience definitions (`data/experiences/{id}/`), classes (`classes.json`), and session rows (`data/experiences/{id}/sessions/{date}-{user}-{session}/session.json` + artifacts) are written directly to local disk (`fs.promises` / `fs.readFileSync`).
   - On Cloud Run, container instances have an ephemeral in-memory filesystem; container restarts or horizontal scaling wipe local state or cause split-brain state across instances.
3. **Authentication & Default Role Mismatch**:
   - `src/lib/authOptions.ts` requires static Google OAuth client credentials (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) and `src/config/auth.ts` defaults unknown users to `DEFAULT_USER_ROLE = 'PLAYER'`.
   - Server Components (`src/lib/getCachedSession.ts`) and 10 API routes (`getToken({ req })` / `getServerSession(authOptions)`) read NextAuth cookies exclusively and return `null` / `401` when behind Cloud Run IAP (`x-goog-iap-jwt-assertion`).
4. **Hard-Coded OpenAI Experience Validation Gates**:
   - `src/app/lib/experiences/validateExperienceForStart.ts`, `src/app/lib/tools/envRequirements.ts`, and `src/app/lib/ToolRegistry.ts` block experiences using `webSearch` or `generateImages` unless `OPENAI_API_KEY` is set.

### 1.3 What is new in our approach and why do we think it will be successful?
1. **Unified Vertex AI ADC Client Pool (`src/lib/google-ai.ts`)**:
   - Uses `@google/genai` (`v1.37.0`, already installed in `node_modules`) configured with `vertexai: true` and Application Default Credentials (ADC).
   - Maintains a location-aware client cache because **`gemini-3.8-live` requires regional endpoint `us-central1`**, while **`gemini-3.5-pro`, `gemini-3.5-flash`, `gemini-3.1-flash-lite`, and `gemini-3.1-flash-image-preview` run on the `global` endpoint**.
2. **Gemini 3.8 Live Bridge Modeled on Proven `gemini-avatar` Architecture**:
   - Adapts the battle-tested `livebridge` + Web Audio pattern from `gemini-avatar`:
     - **Browser**: `AudioWorkletNode` 16 kHz mono Int16 PCM capture (`src/app/lib/live/pcm-mic.ts`) and 24 kHz mono Int16 PCM playback with instant barge-in queue flush and speaker mute control (`src/app/lib/live/pcm-player.ts`).
     - **Transport**: Reuses Primer's existing custom Node.js + Socket.IO server (`server.ts`, path `/api/socketio`) rather than requiring external WebRTC TURN servers or exposing tokens to the browser.
     - **Event Translation**: `GeminiLiveBridge` (`src/server/gemini-live-bridge.ts`) translates between Vertex AI `ai.live.connect({ model: 'gemini-3.8-live' })` bidirectional events and Primer's existing `ServerEvent` / `ClientEvent` contract (`session.update`, `conversation.item.create`, `response.output_audio_transcript.delta`, `response.function_call_arguments.done`, `input_audio_buffer.speech_started`), so **`useHandleServerEvent.ts`, `useSessionManagement.ts`, `useAgentSwitching.ts`, and all experience tools work without rewriting experience packages**.
3. **Defense-in-Depth Direct Cloud Run IAP + Optional Firebase Auth + Default `EDUCATOR` Role**:
   - Direct Cloud Run IAP (`gcloud beta run services update primer --iap`) handles Google Workspace group access control at the edge for `*.int.aaie.cloud`.
   - Inside the container, `src/lib/iap-auth.ts` verifies the `x-goog-iap-jwt-assertion` ES256 signature via `google-auth-library` (`OAuth2Client.verifySignedJwtWithCertsAsync`), extracts the colleague's email, and auto-provisions them with default role `EDUCATOR` (`DEFAULT_USER_ROLE=EDUCATOR`), while supporting optional Firebase Auth ID tokens (`FIREBASE_PROJECT_ID`) and existing `/admin/users` role administration.
   - `GET /api/auth/session` mints a signed `next-auth.session-token` cookie for verified IAP/Firebase callers, and `src/lib/getCachedSession.ts` + `resolveRequestUserEmail()` provide immediate first-request header fallback so RSCs, Server Actions, and all `getToken`/`getServerSession` API routes work seamlessly on first page load.
4. **Hybrid Firestore + GCS Persistence with Write-Through Local Cache**:
   - **Firestore** stores low-latency, concurrent structured metadata: user role assignments (`primer_users`), class rosters (`primer_experiences/{id}/classes`), and session metadata/events/workflow state (`primer_sessions`). An in-memory write-through cache in `src/config/user-storage.ts` keeps all synchronous RBAC callers (`hasMergedPermission`, `hasMergedRole`) fast and type-compatible.
   - **GCS Bucket** (`GCSStorageService` implementing `StorageService`) stores experience packages (`config.json`, `scenes/*.md`, audio assets), generated images, session artifact files, and user uploads.

### 1.4 Who cares? If we are successful, what difference will it make?
- **Colleagues & Educators**: Zero-friction sign-in via Google Workspace (`*.int.aaie.cloud`) with immediate `EDUCATOR` permissions to author, test, and run simulations powered by Gemini 3.8 Live's natural voice, affective dialog, and low-latency barge-in.
- **Platform Maintainers / Admins**: Zero API keys to rotate or leak; all GCP access is governed by IAM roles on the Cloud Run runtime service account; user roles (`ADMIN`, `EDUCATOR`, `STUDENT`, `PLAYER`) are manageable in real time via `/admin/users`.

### 1.5 What are the risks and mitigations?
- **Risk 1 — Cloud Run WebSocket Affinity & Idle Timeouts**: Gemini Live audio streaming relies on persistent Socket.IO WebSocket connections.
  - *Mitigation*: Deploy Cloud Run with `--session-affinity` and `--timeout=3600`, configure `GeminiLiveBridge` with Vertex AI `sessionResumption` handles + `contextWindowCompression` (`slidingWindow`), and auto-resume upstream Live sessions transparently if the 10-minute Vertex AI connection limit triggers.
- **Risk 2 — Endpoint Location Mismatch (`us-central1` vs `global`)**: Calling `gemini-3.8-live` on `global` or `gemini-3.5-pro` on `us-central1` can fail with 404/400 on Vertex AI.
  - *Mitigation*: Centralize model-to-location routing in `src/lib/google-ai.ts` (`GOOGLE_CLOUD_LIVE_LOCATION=us-central1`, `GOOGLE_CLOUD_LOCATION=global`).
- **Risk 3 — Synchronous RBAC Callers & Disk-Backed Session Readers**: Many existing modules read `user-storage.ts` synchronously or read `session.json` directly from `STORAGE_ROOT_PATH`.
  - *Mitigation*: Maintain a hydrated in-memory cache in `src/config/user-storage.ts`, synchronously `await` both Firestore and write-through disk writes in `createFreshSessionRow.ts` / `mutateSessionMetadata.ts`, and centralize session reads in `readSessionMetadata.ts`.

---

## 2. System Context & Architecture (Zoom-Out View)

```mermaid
flowchart TB
    subgraph Client["Colleague Browser (*.int.aaie.cloud)"]
        UI["Next.js 15 App Router UI\n+ /admin/users Role Manager"]
        Mic["PcmMic (AudioWorklet 16kHz PCM)"]
        Speaker["PcmPlayer (Web Audio 24kHz PCM + Barge-in)"]
        SockClient["Socket.IO Client (/api/socketio)"]
        UI --> SockClient
        Mic --> SockClient
        SockClient --> Speaker
    end

    subgraph Edge["Google Cloud Edge"]
        DNS["Cloud DNS / Managed Cert\n(*.int.aaie.cloud)"]
        IAP["Cloud Run Identity-Aware Proxy (IAP)\nGoogle Group IAM Policy"]
        DNS --> IAP
    end

    subgraph CloudRun["Cloud Run Service: primer (Service Account ADC)"]
        IAPVerifier["IAP JWT + Optional Firebase Verifier\n(src/lib/iap-auth.ts + Cookie Minting)"]
        NextServer["Custom Node.js + Socket.IO Server (server.ts)"]
        LiveBridge["GeminiLiveBridge\n(src/server/gemini-live-bridge.ts)"]
        BackendAgent["Backend Agent & Tool Manager\n(AIRequestHandler + Google Search + NanoBanana)"]
        StorageLayer["Persistence Adapters\n(Firestore + GCSStorageService + Write-Through Cache)"]

        IAPVerifier --> NextServer
        NextServer --> LiveBridge
        NextServer --> BackendAgent
        NextServer --> StorageLayer
    end

    subgraph GCP["Google Cloud Platform Services (IAM Auth via ADC)"]
        VertexLive["Vertex AI Live API (us-central1)\ngemini-3.8-live"]
        VertexGlobal["Vertex AI Models (global)\ngemini-3.5-pro / 3.5-flash / 3.1-flash-lite\ngemini-3.1-flash-image-preview"]
        Firestore[("Cloud Firestore\nprimer_users / primer_sessions /\nprimer_experiences")]
        GCS[("Cloud Storage Bucket\nExperiences, Scenes, Audio,\nSession Artifacts, Uploads")]
    end

    Client -->|HTTPS + WSS| DNS
    IAP -->|x-goog-iap-jwt-assertion| IAPVerifier
    LiveBridge <-->|Bidi WebSocket (ADC)| VertexLive
    BackendAgent -->|generateContent + googleSearch (ADC)| VertexGlobal
    StorageLayer <-->|ADC| Firestore
    StorageLayer <-->|ADC| GCS
```

---

## 3. Detailed Component Design

### 3.1 Google Cloud Authentication & Centralized `GoogleGenAI` Client Pool (`src/lib/google-ai.ts`)

Per `./docs/extending/configuring-models.md` and the user requirement **"Google Cloud - Service Account, not API Key"**:
- We introduce `src/lib/google-ai.ts` which creates and caches `GoogleGenAI` clients from `@google/genai`:
  - **Primary Mode (Vertex AI ADC)**: When `GOOGLE_GENAI_USE_VERTEXAI !== 'false'` and `GOOGLE_CLOUD_PROJECT` (or `GCP_PROJECT`) is configured, instantiate:
    ```ts
    new GoogleGenAI({
      vertexai: true,
      project: env.GOOGLE_CLOUD_PROJECT,
      location: resolvedLocation, // 'us-central1' for Live, 'global' for text/image/search
    })
    ```
    In Cloud Run, `@google/genai` automatically uses `google-auth-library` Application Default Credentials (ADC) from the metadata server (`http://metadata.google.internal`). Locally, developers use `gcloud auth application-default login`.
  - **Fallback Mode (Local Dev Only)**: If `GOOGLE_CLOUD_PROJECT` is unset and `GOOGLE_AI_API_KEY` is provided in local development, fall back to `new GoogleGenAI({ apiKey: env.GOOGLE_AI_API_KEY })`.
- **Canonical Default Models**:
  | Capability | Env Var Override | Default Model ID | Vertex AI Location |
  |---|---|---|---|
  | Realtime Voice & Multimodal Live | `GEMINI_LIVE_MODEL` | `gemini-3.8-live` | `us-central1` |
  | Complex Reasoning / Backend Orchestrator | `GEMINI_REASONING_MODEL` | `gemini-3.5-pro` | `global` |
  | Fast Agent / Vision / Web Search Grounding | `GEMINI_FAST_MODEL` | `gemini-3.5-flash` | `global` |
  | High-Volume / Lightweight Summarization | `GEMINI_LITE_MODEL` | `gemini-3.1-flash-lite` | `global` |
  | Image Generation (Single & Multi-Turn) | `IMAGE_GENERATION_MODEL` | `gemini-3.1-flash-image-preview` | `global` |

### 3.2 Primary Realtime Architecture: Gemini 3.8 Live (`gemini-3.8-live`)

Drawing directly from `gemini-avatar` (`livebridge/conn.go`, `frontend/src/lib/live/pcm-mic.ts`, `pcm-player.ts`, `live-socket.ts`), we replace OpenAI WebRTC (`https://api.openai.com/v1/realtime`) as the primary realtime transport while keeping the `UseRealtimeConnectionReturn` hook interface in `src/app/hooks/useRealtimeConnection.ts` identical for upper layers:

1. **Server-Side `GeminiLiveBridge` (`src/server/gemini-live-bridge.ts`)**:
   - Attached to Socket.IO in `server.ts` on existing path `/api/socketio` with strict event signatures added to `src/app/types/socket.ts`.
   - Handles Socket.IO events:
     - `live:connect`: Receives `{ experienceId, sessionId, voice, model }`.
     - `live:client_event`: Receives Primer's standard client events (`session.update`, `conversation.item.create`, `response.create`, `input_audio_buffer.clear`).
     - `live:audio_in`: Receives base64-encoded 16 kHz mono Int16 PCM chunks from the browser microphone and forwards them via `liveSession.sendRealtimeInput({ media: { mimeType: 'audio/pcm;rate=16000', data } })`.
     - `live:disconnect`: Closes the upstream Vertex AI Live session cleanly.
   - Emits Socket.IO events to the browser:
     - `live:server_event`: Emits translated Primer `ServerEvent` payloads.
     - `live:audio_out`: Emits base64-encoded 24 kHz mono Int16 PCM audio chunks (`{ data: string }`).
     - `live:error`: Emits structured error notifications (`{ message: string }`).
   - **Lazy Upstream Session & Smart `session.update` Handling**:
     - When `GeminiLiveBridge` receives the initial `session.update` (sent by `useSessionManagement.ts` after connecting), it maps:
       - `session.instructions` -> `config.systemInstruction = { parts: [{ text: instructions }] }`
       - `session.tools` (OpenAI function schemas) -> `config.tools = [{ functionDeclarations: [...] }]` (converting JSON Schema types and stripping unsupported keywords like `additionalProperties`)
       - `session.audio.output.voice` -> `config.speechConfig = { voiceConfig: { prebuiltVoiceConfig: { voiceName: resolveGeminiVoice(voice) } } }`
       - Enables `inputAudioTranscription: {}`, `outputAudioTranscription: {}`, `contextWindowCompression: { slidingWindow: {} }`, and `sessionResumption: { handle: lastHandle }`.
     - **Mic Mute/Unmute Guard**: `RealtimeController.tsx` and `useSessionManagement.ts` send a `session.update` event every time `isMuted` toggles (changing `session.audio.input.turn_detection` between `{ type: 'server_vad' }` and `null`). Because Vertex AI `BidiGenerateContent` does not allow re-sending `setup` on an active session, `GeminiLiveBridge` hashes `(instructions, tools, voice)`: if an upstream session is already open and `(instructions, tools, voice)` has not changed, `GeminiLiveBridge` **does not** reconnect upstream—it immediately emits `{ type: 'session.updated', session: { id } }`. It only reconnects upstream when `(instructions, tools, voice)` changes (e.g., `modifyAgent` tool).
     - **Tool Response Continuation Guard**: `useHandleServerEvent.ts` (line 548) sends `{ type: 'response.create' }` immediately after `{ type: 'conversation.item.create', item: { type: 'function_call_output', ... } }`. Because `upstream.sendToolResponse(...)` in Gemini Live automatically triggers the model's continuation turn, `GeminiLiveBridge` treats `response.create` as a **no-op** whenever the pending text message buffer is empty.
   - **Voice Mapping (`src/app/lib/voices.ts`)**:
     - Preserves `VALID_VOICES` as the 10 OpenAI voice names so existing unit tests (`src/app/lib/__tests__/voices.test.ts`) pass without modification, and exports `GEMINI_VOICES = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'])` plus `resolveGeminiVoice(voice)` mapping all 10 legacy OpenAI voice IDs (`ballad` -> `Aoede`, `alloy` -> `Puck`, `coral` -> `Kore`, `sage` -> `Leda`, `echo` -> `Charon`, `shimmer` -> `Aoede`, `verse` -> `Orus`, `ash` -> `Fenrir`, `marin` -> `Zephyr`, `cedar` -> `Orus`) and passing through native Gemini voice names.
   - **Upstream -> Primer `ServerEvent` Translation**:
     - `serverContent.inputTranscription.text` -> emits `conversation.item.input_audio_transcription.completed` (with synthetic `item_id` + prior `input_audio_buffer.committed` so `useHandleServerEvent.ts` records the user's spoken transcript in history and session events).
     - `serverContent.outputTranscription.text` -> emits `response.output_audio_transcript.delta` (and `response.output_audio_transcript.done` on `turnComplete`).
     - `serverContent.modelTurn.parts[].inlineData` (`audio/pcm`) -> emits `live:audio_out` (base64 24 kHz PCM) to the browser's `PcmPlayer`.
     - `serverContent.interrupted === true` -> emits `input_audio_buffer.speech_started` (which triggers `PcmPlayer.flush()` for instant barge-in and updates UI state).
     - `toolCall.functionCalls` -> for each call, emits `response.output_item.added` (`type: 'function_call'`) and `response.function_call_arguments.done` (`call_id`, `name`, `arguments: JSON.stringify(args)`), followed by `response.done`. When `useHandleServerEvent.ts` finishes executing the tool and sends `conversation.item.create` (`type: 'function_call_output'`), `GeminiLiveBridge` forwards it to `liveSession.sendToolResponse({ functionResponses: [{ id, name, response: parsedOutput }] })`.

2. **Browser-Side Audio & Event Adapter (`src/app/lib/geminiLiveConnection.ts`, `src/app/lib/live/pcm-mic.ts`, `src/app/lib/live/pcm-player.ts`)**:
   - Ported from `gemini-avatar` (`frontend/src/lib/live/{pcm-mic.ts,pcm-player.ts}`).
   - `createGeminiLiveConnection(options)` returns `{ pc, dc, cleanup }` where `dc` implements the `RTCDataChannel` subset used by `useRealtimeConnection.ts` (`send(json)`, `readyState === 'open'`, `addEventListener('message' | 'open' | 'close' | 'error')`) and `pc` implements the `RTCPeerConnection` subset (`connectionState`, `getSenders()` returning a virtual audio track whose `.enabled` property gates `PcmMic` transmission so `RealtimeController.tsx` mute/unmute works seamlessly).
   - **Speaker Mute (`isAudioPlaybackEnabled`) & Non-Interactive Phase Silencing**: `createGeminiLiveConnection` hooks `audioElement.play()` / `audioElement.pause()` and exposes `setPlaybackMuted(muted: boolean)` wired to `pcmPlayer.setMuted(muted)` (plus a `useEffect` in `useRealtimeConnection.ts` watching `isAudioPlaybackEnabled` and workflow phase changes so `build` and `result` phases immediately mute and flush `PcmPlayer`).
   - **Runtime Provider Selection & `/api/session` Sentinel**:
     - `GET /api/session` returns `{ provider: 'gemini-live', model: env.GEMINI_LIVE_MODEL || 'gemini-3.8-live', client_secret: { value: 'gemini-live-session' } }` when `env.NEXT_PUBLIC_REALTIME_PROVIDER === 'gemini' || (isGoogleAIConfigured() && !env.OPENAI_API_KEY)`. When `OPENAI_API_KEY` is set in tests and `NEXT_PUBLIC_REALTIME_PROVIDER` is unset, `/api/session` preserves its existing OpenAI response so all 15 tests in `src/app/api/session/__tests__/route.test.ts` pass.
     - `useRealtimeConnection.ts` selects `createGeminiLiveConnection` whenever `EPHEMERAL_KEY === 'gemini-live-session'` or `env.NEXT_PUBLIC_REALTIME_PROVIDER !== 'openai'`.

### 3.3 Backend Agent, Web Search Grounding, Vision & Image Generation on Vertex AI Gemini

1. **Model & Provider Resolution (`src/app/api/backend-agent/utils/provider-adapter.ts` & `AIRequestHandler.ts`)**:
   - When `aiConfig.provider` is `'google'`, `'gemini'`, or omitted/defaulted to `'openai'` while `isGoogleAIConfigured()` is true (and `OPENAI_API_KEY` is not forced), route backend agent requests to Vertex AI Gemini via `getGenAIClient('global')`.
   - Map legacy OpenAI model names in existing `config.json` files transparently:
     - `gpt-4o`, `gpt-4.1`, `o1`, `o3-mini` -> `gemini-3.5-pro`
     - `gpt-4o-mini`, `gpt-4.1-mini`, `gpt-3.5-turbo` -> `gemini-3.5-flash`
     - `gemini-2.5-pro` -> `gemini-3.5-pro`
     - `gemini-2.5-flash` -> `gemini-3.5-flash`
2. **OpenAI Proxy Endpoints & Built-In Tools Migrated to Vertex AI Gemini**:
   - **`/api/openai/websearch/route.ts`**: When `isGoogleAIConfigured()` is true (or `OPENAI_API_KEY` is unset), execute web search via `getGenAIClient('global').models.generateContent` with `model: env.GEMINI_FAST_MODEL || 'gemini-3.5-flash'` and `config: { tools: [{ googleSearch: {} }] }`, extracting grounding chunks from `candidates[0].groundingMetadata.groundingChunks` into `{ output_text, citations }`.
   - **`/api/openai/text/route.ts` & `/api/openai/multi/route.ts` (`task === 'text'`)**: Route to `getGenAIClient('global').models.generateContent` and return `{ id, output_text, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }`.
   - **`/api/openai/vision/route.ts`, `/api/openai/multi/route.ts` (`task === 'vision'`), & `src/app/lib/tools/builtin/builtin-server.ts` (`getSceneDescription`)**: Convert `imageUrls` (`data:` URIs or local/HTTP URLs) into Gemini `inlineData` parts and call `getGenAIClient('global').models.generateContent` with `gemini-3.5-flash`.
   - **`/api/openai/generate-image/route.ts`**: Route to `getGenAIClient('global').models.generateContent` with `model: env.IMAGE_GENERATION_MODEL || 'gemini-3.1-flash-image-preview'` and `responseModalities: ['TEXT', 'IMAGE']`, returning `{ url: 'data:image/png;base64,...', revisedPrompt }`.
3. **Image Generation (`NanoBananaStrategy.ts`, `ImageGenerationStrategy.ts`, & `image.ts`)**:
   - Add `model?: string` to `MultiTurnGenerationOptions` in `src/app/lib/tools/image-generator/strategies/ImageGenerationStrategy.ts`.
   - Refactor `NanoBananaStrategy` to obtain its client from `getGenAIClient('global')` (supporting Vertex AI ADC without `GOOGLE_AI_API_KEY`).
   - Update default model in `NanoBananaStrategy.ts` and `image.ts` from `'gemini-2.5-flash-image'` to `env.IMAGE_GENERATION_MODEL || 'gemini-3.1-flash-image-preview'`.
4. **Experience & Tool Registry Gates (`validateExperienceForStart.ts`, `envRequirements.ts`, `ToolRegistry.ts`)**:
   - Update `isToolEnabled` in `src/app/lib/tools/envRequirements.ts` so `webSearch` and `generateImages` are enabled when `isGoogleAIConfigured(env)` (`GOOGLE_CLOUD_PROJECT` or `GOOGLE_AI_API_KEY`) or `OPENAI_API_KEY` is present.
   - Update `ToolRegistry.register()` (`src/app/lib/ToolRegistry.ts`) and `validateExperienceForStart.ts` to call `isToolEnabled(toolName, env)` rather than checking `env[TOOL_ENV_KEYS[toolName]]` directly.

### 3.4 Ingress, Authentication (Direct Cloud Run IAP + Optional Firebase Auth) & Default `EDUCATOR` Role

Per user requirements:
1. **Ingress Path**: Direct Cloud Run IAP (`gcloud beta run services update primer --iap`) with custom domain mapping (`*.int.aaie.cloud`, e.g., `primer.int.aaie.cloud`).
2. **Defense-in-Depth IAP & Firebase Verification (`src/lib/iap-auth.ts`)**:
   - Cloud Run IAP injects:
     - `x-goog-iap-jwt-assertion`: ES256-signed JWT from Google IAP (`iss: https://cloud.google.com/iap`).
     - `x-goog-authenticated-user-email`: `accounts.google.com:colleague@domain.com`.
   - `verifyIapJwtAssertion(assertion, expectedAudience)` uses `OAuth2Client` from `google-auth-library` (`verifySignedJwtWithCertsAsync` against `https://www.gstatic.com/iap/verify/public_key`) to verify the signature and audience (`/projects/{PROJECT_NUMBER}/locations/{REGION}/services/{SERVICE_NAME}`) when `IAP_JWT_AUDIENCE` is configured. In production (`NODE_ENV === 'production'`), cryptographic verification of `x-goog-iap-jwt-assertion` is mandatory unless `IAP_ALLOW_UNVERIFIED_HEADERS === 'true'` is explicitly set for local header testing.
   - **Optional Firebase Auth / Google Identity Platform**: When `FIREBASE_PROJECT_ID` is set and a request carries `Authorization: Bearer <idToken>` (or `primer-firebase-token` cookie), `verifyFirebaseIdToken(token)` verifies the JWT against Google's SecureToken certs (`https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com`).
3. **Default Role `EDUCATOR` & Auto-Provisioning (`src/config/auth.ts`, `src/config/user-storage.ts`)**:
   - Change `DEFAULT_USER_ROLE` in `src/config/auth.ts` from `'PLAYER'` to `(process.env.DEFAULT_USER_ROLE as Role) || 'EDUCATOR'`.
   - When an authenticated colleague accesses Primer for the first time via IAP, Firebase, or NextAuth, `ensureUserProvisioned(email)` automatically persists `{ roles: [DEFAULT_USER_ROLE], createdAt, updatedAt, updatedBy: 'system:auto-provision' }` to Firestore (`primer_users/{email}`) and the in-memory `user-storage.ts` cache if the user does not already have an entry, so they immediately appear in `/admin/users` and can be promoted to `ADMIN` or adjusted to `STUDENT` / `PLAYER`.
4. **Unified Session Resolution Across RSCs, Client `useSession()`, and API Routes**:
   - **`GET /api/auth/session` (`src/app/api/auth/[...nextauth]/route.ts`)**: When `getServerSession(authOptions)` returns `null` and `IAP_ENABLED === 'true'` or `FIREBASE_PROJECT_ID` is set, verify the request via `verifyRequestIdentity(req.headers)`, call `await ensureUserProvisioned(email)`, return the synthesized NextAuth session JSON (including `user.authProvider: 'iap' | 'firebase'`), **and set a signed `next-auth.session-token` cookie** (`encode({ token, secret })` from `next-auth/jwt`) on the HTTP response so subsequent API calls and `getToken({ req })` routes authenticate via cookie automatically.
   - **`src/lib/getCachedSession.ts`**: When `getServerSession(authOptions)` returns `null`, fall back to `verifyRequestIdentity(await headers())` + `await ensureUserProvisioned(email)` so the very first SSR render in App Router Server Components (`src/app/layout.tsx`, `src/app/(catalog)/page.tsx`, `src/app/play/[id]/page.tsx`) and Server Actions (`src/app/server-actions/{play,catalog}.ts`) is authenticated immediately before the browser even calls `/api/auth/session`.
   - **`resolveRequestUserEmail(request)` (`src/lib/devAuth.ts`)**: Shared helper for API routes that checks (1) `getToken({ req })`, (2) `verifyRequestIdentity(request.headers)` (auto-provisioning the user), and (3) `getDevUserEmail()` when dev bypass is active. Wired into all `getToken({ req })` and `getServerSession(authOptions)` API routes.
   - **Edge Middleware (`src/middleware.ts`)**: Because Next.js middleware runs on the Edge runtime, `src/middleware.ts` checks for the presence of `x-goog-iap-jwt-assertion` (when `IAP_ENABLED === 'true'`) or `primer-firebase-token` (when `FIREBASE_PROJECT_ID` is set) to allow the request through to Node.js RSCs/API routes where cryptographic signature verification is enforced.
   - **Admin View (`/admin/users`) & Header Sign-Out (`src/app/components/Header.tsx`)**:
     - Update `src/app/admin/users/page.tsx` line 248 from `u.source === "file"` to `u.source !== "env"` so Firestore-backed and auto-provisioned users render in the role management table.
     - Update `src/app/components/Header.tsx` to check `(session?.user as { authProvider?: string })?.authProvider === 'iap'` to redirect `'Sign Out'` to `/?gcp-iap-mode=CLEAR_LOGIN_COOKIE`.

### 3.5 Persistence Architecture: Cloud Firestore & Dedicated GCS Bucket

Per `./docs/extending/adding-a-database.md` and the user requirement **"A dedicated GCS bucket is reasonable"** + **"Potential use of Firestore"**:

1. **Google Cloud Storage (`src/app/lib/storage/GCSStorageService.ts` & `StorageServiceFactory.ts`)**:
   - Implements the existing `StorageService` interface (`readFile`, `writeFile`, `exists`, `listFiles`, `listDirectories`, `createDirectory`, `deleteFile`, `getFileStats`, `copyFile`, `getPublicUrl`) using `@google-cloud/storage` (`new Storage()` with ADC and bucket `env.GCS_BUCKET_NAME`).
   - Updated `StorageServiceFactory`: selects `GCSStorageService` when `STORAGE_PROVIDER === 'gcs'` (or when `GCS_BUCKET_NAME` is set and `STORAGE_PROVIDER` is not `'local'`), with a write-through local cache in `STORAGE_ROOT_PATH` (`/tmp/primer-storage` on Cloud Run) so synchronous or hot reads of experience prompts/configs remain sub-millisecond.
2. **Cloud Firestore (`src/lib/firestore.ts`)**:
   - Uses `@google-cloud/firestore` (`new Firestore({ projectId: env.GOOGLE_CLOUD_PROJECT, databaseId: env.FIRESTORE_DATABASE_ID || '(default)', ignoreUndefinedProperties: true })`) with ADC when `FIRESTORE_ENABLED === 'true'` (or when `GOOGLE_CLOUD_PROJECT` is set in production).
   - **Collections & Document Schemas**:
     - `primer_users/{emailLower}`:
       ```ts
       interface FirestoreUserDoc {
         email: string;
         roles: Role[]; // Default: ['EDUCATOR']
         createdAt: string;
         updatedAt: string;
         updatedBy?: string;
         source: 'firestore' | 'auto' | 'file';
       }
       ```
     - `primer_experiences/{experienceId}/classes/{classId}`:
       ```ts
       interface FirestoreClassDoc {
         id: string;
         name: string;
         description?: string;
         experienceId: string;
         createdAt: string;
         createdBy: string;
         educators: string[];
         members: Array<{ userId: string; role: 'student' | 'educator'; addedAt: string; addedBy: string }>;
         settings?: Record<string, unknown>;
       }
       ```
     - `primer_sessions/{sessionId}` (plus overflow subcollection `primer_sessions/{sessionId}/events/{eventIndex}`):
       ```ts
       interface FirestoreSessionDoc extends SessionMetadata {
         experienceId: string; // Indexed for fast lookup by experienceId + userId
         panelState?: Record<string, unknown>;
         updatedAt: string;
       }
       ```
   - **1 MiB Firestore Document Guard**: In `FirestoreSessionStore`, if a single event in `metadata.events` exceeds 64 KiB or total serialized `metadata.events` exceeds 700 KiB, full event payloads are written to `primer_sessions/{sessionId}/events/{eventIndex}` while keeping compact summary entries in `primer_sessions/{sessionId}`.
   - **Synchronous Write-Through & Shared `readSessionMetadata` Helper**:
     - `createFreshSessionRow.ts` and `mutateSessionMetadata.ts` **synchronously `await` both** the Firestore write/transaction (`primer_sessions/{sessionId}`) AND `atomicWriteJson` on `STORAGE_ROOT_PATH` before returning, preventing any read-after-write race across local disk readers.
     - New shared helper `readSessionMetadata(experienceId, sessionId)` in `src/app/lib/sessions/readSessionMetadata.ts` reads from Firestore first (when `isFirestoreEnabled()` is true) with automatic fallback to `session.json` on disk, and is wired into `workflow-phases/state/route.ts`, `session-events/route.ts`, `session-metadata/route.ts`, `sessions/[id]/panel-state/route.ts`, `artifacts/storage.ts`, `backend-agent/utils/context.ts`, and `artifacts/create/route.ts`.
     - Class mutations in `src/app/api/classes/route.ts` write to Firestore `primer_experiences/{experienceId}/classes/{classId}` AND write-through to `{experienceId}/classes.json` via `StorageService` so `/api/analytics/sessions-index/route.ts` remains consistent.

### 3.6 Cloud Run + IAP Deployment & Custom Domain (`*.int.aaie.cloud`)

1. **Container & Runtime Configuration (`Dockerfile` & `deploy/cloudrun-deploy.sh`)**:
   - Build-time arg `NEXT_PUBLIC_REALTIME_PROVIDER=gemini` baked into the Next.js client bundle.
   - Cloud Run service deployed to `us-central1` (co-located with Vertex AI `gemini-3.8-live` for minimal audio latency):
     - `--iap` (`gcloud beta run services update primer --region=us-central1 --iap`)
     - `--session-affinity` (keeps Socket.IO connections pinned to the same instance)
     - `--timeout=3600` (supports up to 60-minute live simulation sessions)
     - `--min-instances=1` (eliminates cold starts for realtime voice sessions)
     - `--service-account=primer-runner@${PROJECT_ID}.iam.gserviceaccount.com`
2. **Least-Privilege IAM Roles for `primer-runner` Service Account**:
   - `roles/aiplatform.user` (Vertex AI Gemini 3.8 Live, Gemini 3.5 Pro/Flash, Image Generation, Google Search Grounding)
   - `roles/datastore.user` (Cloud Firestore read/write on `primer_*` collections)
   - `roles/storage.objectAdmin` (scoped to `gs://${GCS_BUCKET_NAME}`)
   - `roles/logging.logWriter` (Cloud Logging structured JSON logs)
3. **IAP Access Binding for Colleagues**:
   - Grant `roles/iap.httpsResourceAccessor` on the Cloud Run service to the colleague Google Group (`group:${COLLEAGUE_GROUP_EMAIL}`).

---

## 4. Alternatives Considered

| Decision Area | Chosen Approach | Alternative Considered | Why Alternative Was Rejected |
|---|---|---|---|
| **Realtime Voice Transport** | **Socket.IO Bridge (`server.ts`) -> Vertex AI `gemini-3.8-live` (`us-central1`)** | Direct Browser-to-Vertex WebSocket with ephemeral OAuth token | Minting GCP OAuth tokens with `cloud-platform` scope for browsers violates least-privilege; server-side bridge keeps ADC inside Cloud Run and translates events to Primer's existing `ServerEvent` schema. |
| **Ingress & Colleague Auth** | **Direct Cloud Run IAP (`--iap`) + `x-goog-iap-jwt-assertion` Verification + Optional Firebase** | External Global Application Load Balancer (GCLB) + Backend Service IAP | Direct Cloud Run IAP supports custom domains (`*.int.aaie.cloud`) natively without standing up forwarding rules, static IPs, and NEG infrastructure. |
| **RBAC Lookup Model** | **In-Memory Write-Through Cache in `user-storage.ts` Hydrated from Firestore** | Converting all 11 RBAC callers (`hasMergedPermission`, `hasMergedRole`) to `async` | Converting every synchronous permission check across RSCs, Server Actions, and helpers adds unnecessary churn; a hydrated write-through cache preserves synchronous read signatures while persisting all changes in Firestore. |
| **Storage Split** | **Firestore (Users, Classes, Session Metadata) + GCS Bucket (Experiences, Scenes, Audio, Artifacts)** | GCS-only (JSON blobs for sessions and users) | GCS object overwrites have rate limits (1 write/sec per object) and lack atomic document transactions for concurrent `mutateSessionMetadata` updates during live sessions. |

---

## 5. Risks, Edge Cases & Mitigations

| ID | Risk / Edge Case | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| **R1** | **Vertex AI Live 10-Minute Connection Limit**: Vertex AI Live WebSockets close after ~10 minutes. | High | High | Enable `contextWindowCompression: { slidingWindow: {} }` and `sessionResumption` in `GeminiLiveBridge`, storing `sessionResumptionUpdate.newHandle` and transparently re-establishing the upstream connection on `onclose` when the client socket is still active. |
| **R2** | **Cloud Run Multi-Instance Socket.IO Routing**: Polling-to-WebSocket upgrade hits different Cloud Run instances. | Medium | High | Connect Socket.IO client in `geminiLiveConnection.ts` and `SocketController.tsx` with `transports: ['websocket', 'polling']` and deploy Cloud Run with `--session-affinity`. |
| **R3** | **Header Spoofing When Running Outside IAP**: An attacker sends a forged `x-goog-authenticated-user-email` header. | Low | Critical | Only trust IAP headers when `IAP_ENABLED=true`, and in `NODE_ENV=production` require cryptographic verification of `x-goog-iap-jwt-assertion` via `google-auth-library` unless `IAP_ALLOW_UNVERIFIED_HEADERS=true` is explicitly set for local testing. |
| **R4** | **Read-After-Write Race Between Firestore and Local Disk `session.json` Readers**: Immediate GET after phase transition reads stale disk file. | Medium | High | Synchronously `await` both Firestore writes and `atomicWriteJson` on `STORAGE_ROOT_PATH` in `createFreshSessionRow.ts` and `mutateSessionMetadata.ts`, and route all session reads through `readSessionMetadata.ts`. |
| **R5** | **Firestore 1 MiB Document Limit on Long Sessions**: `metadata.events` grows large during multi-phase simulations. | Medium | Medium | Guard `FirestoreSessionStore`: truncate any single event payload `> 64 KiB` in the main document array and spill full event payloads into `primer_sessions/{sessionId}/events/{eventIndex}` when serialized events exceed 700 KiB. |

---

## 6. Implementation Plan & `bd` Work Breakdown

> **Zero-Decision Rule**: Every task below specifies exact files, interfaces, method signatures, and verification commands.

### 6.1 Target Scope & File Boundary Table

| File Path | Action | Epic / Task (`bd`) | Responsibility |
|---|---|---|---|
| `src/config/env.ts` | Modify | `primer-4wb` (`primer-4wb.1`) | Add GCP, Vertex AI, Gemini model, IAP, Firebase, Firestore, and GCS env vars; include `NEXT_PUBLIC_REALTIME_PROVIDER` in browser fallback objects; relax `OPENAI_API_KEY` and `NEXTAUTH_SECRET` startup gates when Vertex AI ADC / IAP is active. |
| `.env.example` | Modify | `primer-4wb` (`primer-4wb.1`) | Document Google Cloud-First ADC, Gemini 3.8 Live, IAP, Firebase, Firestore, and GCS variables. |
| `src/lib/google-ai.ts` | Create | `primer-4wb` (`primer-4wb.1`) | Location-aware `GoogleGenAI` client pool (`us-central1` for Live, `global` for text/image/search) using ADC (`vertexai: true`) + model resolution helpers. |
| `src/lib/__tests__/google-ai.test.ts` | Create | `primer-4wb` (`primer-4wb.1`) | Unit tests for Vertex AI ADC client initialization, location routing, and model mapping. |
| `src/app/api/health/route.ts` | Modify | `primer-4wb` (`primer-4wb.1`) | Accept Vertex AI / Gemini ADC (`isGoogleAIConfigured()`) for AI readiness and `IAP_ENABLED=true` / `FIREBASE_PROJECT_ID` for auth readiness so Cloud Run health checks pass without `OPENAI_API_KEY`. |
| `src/app/api/backend-agent/utils/provider-adapter.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Route to `getGenAIClient('global')` and default to `gemini-3.5-pro` / `gemini-3.5-flash` when Google AI is configured; export `shouldUseGemini` and `resolveGeminiModel`. |
| `src/app/api/backend-agent/utils/__tests__/provider-adapter.gemini.test.ts` | Create | `primer-4wb` (`primer-4wb.2`) | Unit tests for `shouldUseGemini`, `resolveGeminiModel`, and `sendGeminiRequest` with Vertex AI ADC. |
| `src/app/api/backend-agent/managers/AIRequestHandler.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Default backend agent orchestration to Gemini (`shouldUseGemini`) when `isGoogleAIConfigured()` is true while preserving `AIRequestHandler.test.ts` compatibility. |
| `src/app/lib/tools/image-generator/strategies/ImageGenerationStrategy.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Add optional `model?: string` property to `MultiTurnGenerationOptions`. |
| `src/app/lib/tools/image-generator/strategies/NanoBananaStrategy.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Use `getGenAIClient('global')` (ADC) and default model `gemini-3.1-flash-image-preview`. |
| `src/app/lib/tools/image-generator/image.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Default image generation strategy to `NanoBananaStrategy` (`gemini-3.1-flash-image-preview`) when `isGoogleAIConfigured()` is true. |
| `src/app/lib/tools/builtin/builtin-server.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Update `getSceneDescription` to use `getGenAIClient('global')` (`gemini-3.5-flash`) when `isGoogleAIConfigured()` is true instead of requiring `new OpenAI()`. |
| `src/app/lib/tools/envRequirements.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Enable `webSearch` and `generateImages` when `GOOGLE_CLOUD_PROJECT` or `GOOGLE_AI_API_KEY` is configured. |
| `src/app/lib/ToolRegistry.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Update `ToolRegistry.register()` to call `isToolEnabled(toolOrResource.name, process.env)` so built-in tools register under Vertex AI ADC without `OPENAI_API_KEY`. |
| `src/app/lib/experiences/validateExperienceForStart.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Validate tool readiness via `isToolEnabled(toolName, env)` and provider readiness via `isGoogleAIConfigured(env)`. |
| `src/app/api/openai/websearch/route.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Use Gemini `googleSearch` grounding via `getGenAIClient('global')` when `isGoogleAIConfigured()` is true. |
| `src/app/api/openai/text/route.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Fall back to `getGenAIClient('global')` (`gemini-3.5-flash`) when `OPENAI_API_KEY` is unset. |
| `src/app/api/openai/multi/route.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Fall back to `getGenAIClient('global')` (`gemini-3.5-flash`) when `OPENAI_API_KEY` is unset. |
| `src/app/api/openai/vision/route.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Fall back to `getGenAIClient('global')` (`gemini-3.5-flash` multimodal) when `OPENAI_API_KEY` is unset. |
| `src/app/api/openai/generate-image/route.ts` | Modify | `primer-4wb` (`primer-4wb.2`) | Fall back to `getGenAIClient('global')` (`gemini-3.1-flash-image-preview`) when `OPENAI_API_KEY` is unset. |
| `src/app/lib/voices.ts` | Modify | `primer-wio` (`primer-wio.1`) | Keep `VALID_VOICES` intact for existing tests; export `GEMINI_VOICES`, `OPENAI_TO_GEMINI_VOICE_MAP` (all 10 OpenAI voices), and `resolveGeminiVoice(voice)`. |
| `src/app/types/socket.ts` | Modify | `primer-wio` (`primer-wio.1`) | Add `live:connect`, `live:audio_in`, `live:client_event`, `live:disconnect`, `live:audio_out`, `live:server_event`, and `live:error` to `ClientToServerEvents` and `ServerToClientEvents`. |
| `src/server/gemini-live-bridge.ts` | Create | `primer-wio` (`primer-wio.1`) | Socket.IO <-> Vertex AI `gemini-3.8-live` (`us-central1`) bidirectional bridge, audio/transcript/tool translator, smart `session.update` diffing, and session resumption. |
| `src/server/__tests__/gemini-live-bridge.test.ts` | Create | `primer-wio` (`primer-wio.1`) | Unit tests for `GeminiLiveBridge` event translation, mic mute `session.update` no-op, tool call round-trip, and interruption handling. |
| `server.ts` | Modify | `primer-wio` (`primer-wio.1`) | Register `GeminiLiveBridge` handlers on Socket.IO and allow same-origin / `*.int.aaie.cloud` CORS (reusing upstream `createSocketAuthMiddleware()` and `internalApiAuth.ts`). |
| `src/app/lib/live/pcm-mic.ts` | Create | `primer-wio` (`primer-wio.2`) | 16 kHz mono Int16 PCM `AudioWorkletNode` microphone capture (adapted from `gemini-avatar`). |
| `src/app/lib/live/pcm-player.ts` | Create | `primer-wio` (`primer-wio.2`) | 24 kHz mono Int16 PCM Web Audio scheduled player with instant `flush()` on barge-in and `setMuted(muted)` speaker control. |
| `src/app/lib/geminiLiveConnection.ts` | Create | `primer-wio` (`primer-wio.2`) | Browser connection adapter implementing `{ pc, dc, cleanup }` over Socket.IO + `PcmMic` + `PcmPlayer`. |
| `src/app/components/SocketController.tsx` | Modify | `primer-wio` (`primer-wio.2`) | Default Socket.IO URL to `env.NEXT_PUBLIC_SOCKET_SERVER_URL || undefined` (same-origin) with `transports: ['websocket', 'polling']`. |
| `src/app/hooks/useAdminSocket.ts` | Modify | `primer-wio` (`primer-wio.2`) | Default Socket.IO URL to `env.NEXT_PUBLIC_SOCKET_SERVER_URL || undefined` (same-origin). |
| `src/app/hooks/useRealtimeConnection.ts` | Modify | `primer-wio` (`primer-wio.2`) | Select `createGeminiLiveConnection` when `EPHEMERAL_KEY === 'gemini-live-session'` or `NEXT_PUBLIC_REALTIME_PROVIDER !== 'openai'`, and sync `isAudioPlaybackEnabled` to `PcmPlayer`. |
| `src/app/api/session/route.ts` | Modify | `primer-wio` (`primer-wio.2`) | Return `{ provider: 'gemini-live', model: 'gemini-3.8-live', client_secret: { value: 'gemini-live-session' } }` when `NEXT_PUBLIC_REALTIME_PROVIDER === 'gemini' || (isGoogleAIConfigured() && !env.OPENAI_API_KEY)`. |
| `src/lib/iap-auth.ts` | Create | `primer-ief` (`primer-ief.1`) | Verify `x-goog-iap-jwt-assertion` (ES256 via `google-auth-library`) and optional Firebase Auth ID tokens (`FIREBASE_PROJECT_ID`). |
| `src/lib/__tests__/iap-auth.test.ts` | Create | `primer-ief` (`primer-ief.1`) | Unit tests for IAP header extraction, JWT verification, and Firebase token fallback. |
| `src/config/auth.ts` | Modify | `primer-ief` (`primer-ief.1`) | Change `DEFAULT_USER_ROLE` to `(process.env.DEFAULT_USER_ROLE as Role) || 'EDUCATOR'`. |
| `src/config/user-storage.ts` | Modify | `primer-ief` (`primer-ief.1`) & `primer-59q` (`primer-59q.2`) | Add in-memory write-through `firestoreUsersCache`, `refreshUsersCacheFromFirestore()`, `saveUserToStore()`, `deleteUserFromStore()`, and `ensureUserProvisioned(email)`. |
| `src/lib/devAuth.ts` | Modify | `primer-ief` (`primer-ief.1`) | Update `getEffectiveUserEmail(session, headers)` and export `resolveRequestUserEmail(request)` supporting NextAuth JWT cookie, IAP/Firebase headers, and dev bypass. |
| `src/lib/getCachedSession.ts` | Modify | `primer-ief` (`primer-ief.1`) | Fall back to `verifyRequestIdentity(await headers())` + `ensureUserProvisioned(email)` when `getServerSession(authOptions)` returns `null`. |
| `src/lib/authOptions.ts` | Modify | `primer-ief` (`primer-ief.1`) | Hydrate user cache in callbacks and provide deterministic runtime fallback secret when `IAP_ENABLED === 'true'` and `NEXTAUTH_SECRET` is unset. |
| `src/lib/socketAuth.ts` | Modify | `primer-ief` (`primer-ief.1`) | Extend upstream `resolveSocketUser(headers)` to fall back to `verifyRequestIdentity(headers)` + `ensureUserProvisioned(email)` under Cloud Run IAP / Firebase Auth. |
| `src/app/api/auth/[...nextauth]/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Synthesize NextAuth session response AND mint a signed `next-auth.session-token` cookie for verified IAP / Firebase requests. |
| `src/middleware.ts` | Modify | `primer-ief` (`primer-ief.1`) | Permit requests carrying `x-goog-iap-jwt-assertion` (when `IAP_ENABLED=true`) or `primer-firebase-token` (when `FIREBASE_PROJECT_ID` is set). |
| `src/app/components/Header.tsx` | Modify | `primer-ief` (`primer-ief.2`) | Use `session.user.authProvider === 'iap'` to route sign-out to `/?gcp-iap-mode=CLEAR_LOGIN_COOKIE`. |
| `src/app/admin/users/page.tsx` | Modify | `primer-ief` (`primer-ief.2`) | Change `u.source === "file"` filter to `u.source !== "env"` and display source badge (`firestore` / `auto` / `file` / `env`). |
| `src/app/api/admin/users/route.ts` | Modify | `primer-ief` (`primer-ief.2`) | Hydrate from Firestore (`refreshUsersCacheFromFirestore()`) and persist role changes via `saveUserToStore()` / `deleteUserFromStore()`. |
| `src/app/api/experience/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` so IAP/Firebase users without a pre-existing NextAuth cookie are authenticated. |
| `src/app/api/file-info/[...path]/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` for IAP/Firebase authentication compatibility. |
| `src/app/api/backend-agent/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` for IAP/Firebase authentication compatibility. |
| `src/app/api/user-upload/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` for IAP/Firebase authentication compatibility. |
| `src/app/api/user-upload/list/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` for IAP/Firebase authentication compatibility. |
| `src/app/api/upload/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` for IAP/Firebase authentication compatibility. |
| `src/app/api/analytics/sessions-index/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` for IAP/Firebase authentication compatibility. |
| `src/app/api/analytics/run/route.ts` | Modify | `primer-ief` (`primer-ief.1`) | Use `resolveRequestUserEmail(request)` for IAP/Firebase authentication compatibility. |
| `src/app/lib/storage/GCSStorageService.ts` | Create | `primer-59q` (`primer-59q.1`) | Google Cloud Storage implementation of `StorageService` with write-through local disk cache. |
| `src/app/lib/storage/StorageServiceFactory.ts` | Modify | `primer-59q` (`primer-59q.1`) | Instantiate `GCSStorageService` when `STORAGE_PROVIDER === 'gcs'` or `GCS_BUCKET_NAME` is configured. |
| `src/app/lib/storage/__tests__/GCSStorageService.test.ts` | Create | `primer-59q` (`primer-59q.1`) | Unit tests for `GCSStorageService` with mocked `@google-cloud/storage`. |
| `src/lib/firestore.ts` | Create | `primer-59q` (`primer-59q.2`) | Firestore singleton client (`ADC`) + `FirestoreUserStore`, `FirestoreSessionStore` (with 1 MiB overflow guard), and `FirestoreClassStore`. |
| `src/lib/__tests__/firestore.test.ts` | Create | `primer-59q` (`primer-59q.2`) | Unit tests for Firestore stores with in-memory collection mocks. |
| `src/app/lib/sessions/readSessionMetadata.ts` | Create | `primer-59q` (`primer-59q.2`) | Shared session reader checking `FirestoreSessionStore.get(sessionId)` first with local disk `session.json` fallback. |
| `src/app/lib/sessions/sessionOwnership.ts` | Modify | `primer-59q` (`primer-59q.2`) | Route `readSessionOwnerEmail` and `sessionExists` through `readSessionMetadata` so Firestore-backed sessions validate ownership across Cloud Run instances. |
| `src/app/lib/sessions/createFreshSessionRow.ts` | Modify | `primer-59q` (`primer-59q.2`) | Synchronously `await` both `FirestoreSessionStore.create` and local disk `atomicWriteJson`. |
| `src/app/lib/sessions/mutateSessionMetadata.ts` | Modify | `primer-59q` (`primer-59q.2`) | Synchronously `await` both `FirestoreSessionStore.mutate` (seeding from disk if needed) and local disk `atomicWriteJson`. |
| `src/app/lib/sessions/findUserSession.ts` | Modify | `primer-59q` (`primer-59q.2`) | Query Firestore `primer_sessions` by `(experienceId, userId)` first when `isFirestoreEnabled()` is true. |
| `src/app/lib/sessions/getInitialSessionState.ts` | Modify | `primer-59q` (`primer-59q.2`) | Load session metadata from Firestore when `isFirestoreEnabled()` is true. |
| `src/app/api/workflow-phases/state/route.ts` | Modify | `primer-59q` (`primer-59q.2`) | Use `readSessionMetadata(experienceId, sessionId)` instead of raw `fs.readFile`. |
| `src/app/api/session-events/route.ts` | Modify | `primer-59q` (`primer-59q.2`) | Use `readSessionMetadata(experienceId, sessionId)` in `GET` instead of raw `fs.readFile`. |
| `src/app/api/session-metadata/route.ts` | Modify | `primer-59q` (`primer-59q.2`) | Route `GET` through `readSessionMetadata` and `POST` through `FirestoreSessionStore.create` + `atomicWriteJson`. |
| `src/app/api/sessions/[id]/panel-state/route.ts` | Modify | `primer-59q` (`primer-59q.2`) | Use `readSessionMetadata` for ownership check and sync `panelState` with `FirestoreSessionStore` + `panel-state.json`. |
| `src/app/lib/artifacts/storage.ts` | Modify | `primer-59q` (`primer-59q.2`) | Use `readSessionMetadata` in `readWorkflowPhaseId` instead of raw `fs.readFile`. |
| `src/app/api/backend-agent/utils/context.ts` | Modify | `primer-59q` (`primer-59q.2`) | Use `readSessionMetadata` instead of raw `fs.readFile`. |
| `src/app/api/artifacts/create/route.ts` | Modify | `primer-59q` (`primer-59q.2`) | Sync fallback session creation with `FirestoreSessionStore.create` when `isFirestoreEnabled()` is true. |
| `src/app/api/classes/route.ts` | Modify | `primer-59q` (`primer-59q.2`) | Use `resolveRequestUserEmail`, read/write `FirestoreClassStore` when `isFirestoreEnabled()` is true, and write-through to `{experienceId}/classes.json`. |
| `src/app/api/classes/[classId]/route.ts` | Modify | `primer-59q` (`primer-59q.2`) | Use `resolveRequestUserEmail` and read class details from `FirestoreClassStore` when `isFirestoreEnabled()` is true. |
| `Dockerfile` | Modify | `primer-2ao` (`primer-2ao.1`) | Pass `ARG NEXT_PUBLIC_REALTIME_PROVIDER=gemini` at build time and configure `/tmp/primer-storage` defaults. |
| `deploy/cloudrun-deploy.sh` | Create | `primer-2ao` (`primer-2ao.1`) | Automated provisioning script for GCS bucket, Firestore database, Service Account IAM, Cloud Run `--iap` deployment with `IAP_JWT_AUDIENCE`, custom domain `*.int.aaie.cloud`, and colleague group IAM binding. |
| `docs/deployment/cloud-run-iap.md` | Create | `primer-2ao` (`primer-2ao.1`) | Runbook for deploying and operating Primer on Cloud Run with IAP, Vertex AI Gemini 3.8 Live, Firestore, and GCS. |

---

### 6.2 Phased Implementation Tasks & Checkpoints

#### Phase 1: Security & Dependency Hardening (`primer-0n3` — **COMPLETED**)
- Upgraded Next.js (`15.5.29`), NextAuth (`4.24.15`), Sharp (`0.35.5`), Zod (`4.6.7`), Mermaid (`11.17.2`), Docusaurus (`3.10.2`), TypeDoc (`0.28.20`); remediated SSRF, path traversal, CORS, auth bypass, and regex injection findings; `0` production vulnerabilities.

#### Phase 2: Vertex AI ADC Foundation & Backend Gemini Migration (`primer-4wb`, Priority: P1)

- **Task 2.1: Environment Schema, Health Check & Location-Aware `GoogleGenAI` Client Pool (`primer-4wb.1`)**
  1. In `src/config/env.ts`:
     - Add to `isEdgeRuntime` object (lines 23–48) and `envSchema` (lines 70–103):
       ```ts
       GOOGLE_CLOUD_PROJECT: z.string().optional().default(''),
       GOOGLE_CLOUD_LOCATION: z.string().optional().default('global'),
       GOOGLE_CLOUD_LIVE_LOCATION: z.string().optional().default('us-central1'),
       GOOGLE_GENAI_USE_VERTEXAI: z.string().optional().default('true'),
       GEMINI_LIVE_MODEL: z.string().optional().default('gemini-3.8-live'),
       GEMINI_REASONING_MODEL: z.string().optional().default('gemini-3.5-pro'),
       GEMINI_FAST_MODEL: z.string().optional().default('gemini-3.5-flash'),
       GEMINI_LITE_MODEL: z.string().optional().default('gemini-3.1-flash-lite'),
       NEXT_PUBLIC_REALTIME_PROVIDER: z.enum(['gemini', 'openai']).optional().default('gemini'),
       IAP_ENABLED: z.string().optional().default('false'),
       IAP_JWT_AUDIENCE: z.string().optional().default(''),
       IAP_ALLOW_UNVERIFIED_HEADERS: z.string().optional().default('false'),
       DEFAULT_USER_ROLE: z.enum(['ADMIN', 'EDUCATOR', 'STUDENT', 'PLAYER']).optional().default('EDUCATOR'),
       FIREBASE_PROJECT_ID: z.string().optional().default(''),
       FIRESTORE_ENABLED: z.string().optional().default('false'),
       FIRESTORE_DATABASE_ID: z.string().optional().default('(default)'),
       GCS_BUCKET_NAME: z.string().optional().default(''),
       ```
     - Add `NEXT_PUBLIC_REALTIME_PROVIDER: (process.env.NEXT_PUBLIC_REALTIME_PROVIDER as 'gemini' | 'openai') || 'gemini'` to all three `!isServer` browser `validatedEnv` object literals (lines 150–157, 193–200, and 205–212).
     - Update the production startup check (lines 125–146) so `OPENAI_API_KEY` is not required when `GOOGLE_CLOUD_PROJECT` or `GOOGLE_AI_API_KEY` is set, and `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `NEXTAUTH_SECRET` are not required to exit when `IAP_ENABLED === 'true'` or `FIREBASE_PROJECT_ID` is non-empty.
  2. Create `src/lib/google-ai.ts`:
     - Export `GenAILocationMode = 'global' | 'live'`.
     - Export `isVertexAIConfigured(customEnv = env): boolean` (`customEnv.GOOGLE_GENAI_USE_VERTEXAI !== 'false' && Boolean(customEnv.GOOGLE_CLOUD_PROJECT?.trim())`).
     - Export `isGoogleAIConfigured(customEnv = env): boolean` (`isVertexAIConfigured(customEnv) || Boolean(customEnv.GOOGLE_AI_API_KEY?.trim())`).
     - Export `getGenAIClient(mode: GenAILocationMode = 'global'): GoogleGenAI` caching instances by `(project, location, mode)`:
       - When `isVertexAIConfigured()` is true: `new GoogleGenAI({ vertexai: true, project: env.GOOGLE_CLOUD_PROJECT, location: mode === 'live' ? (env.GOOGLE_CLOUD_LIVE_LOCATION || 'us-central1') : (env.GOOGLE_CLOUD_LOCATION || 'global') })`.
       - Otherwise if `env.GOOGLE_AI_API_KEY` is set: `new GoogleGenAI({ apiKey: env.GOOGLE_AI_API_KEY })`.
     - Export `resolveGeminiModel(requestedModel?: string, fallbackModel?: string): string` mapping legacy OpenAI/Gemini 2.5 names (`gpt-4o` -> `env.GEMINI_REASONING_MODEL || 'gemini-3.5-pro'`, `gpt-4o-mini` -> `env.GEMINI_FAST_MODEL || 'gemini-3.5-flash'`, `gemini-2.5-pro` -> `gemini-3.5-pro`, `gemini-2.5-flash` -> `gemini-3.5-flash`).
  3. Update `src/app/api/health/route.ts`:
     - Pass AI health check when `isGoogleAIConfigured() || Boolean(env.OPENAI_API_KEY?.trim())`.
     - Pass Auth health check when `env.IAP_ENABLED === 'true' || Boolean(env.FIREBASE_PROJECT_ID?.trim()) || (Boolean(env.NEXTAUTH_SECRET) && env.NEXTAUTH_SECRET.length >= 32)`.
  4. Create unit tests in `src/lib/__tests__/google-ai.test.ts`.
  - **Verification**: `npx jest src/lib/__tests__/google-ai.test.ts && npx tsc --noEmit`

- **Task 2.2: Migrate Backend Agent, Image Generator, Web Search, Built-In Tools & Experience Validation to Vertex AI Gemini (`primer-4wb.2`)**
  1. In `src/app/api/backend-agent/utils/provider-adapter.ts`:
     - Replace `new GoogleGenAI({ apiKey: env.GOOGLE_AI_API_KEY })` with `getGenAIClient('global')`.
     - Export `shouldUseGemini(aiConfig?: { provider?: string; model?: string }): boolean` returning `true` when `aiConfig?.provider === 'google' || aiConfig?.provider === 'gemini'` OR when `(!aiConfig?.provider || aiConfig?.provider === 'openai') && isGoogleAIConfigured() && !env.OPENAI_API_KEY`.
     - Update `getModelName` to call `resolveGeminiModel(aiConfig?.model)`.
  2. In `src/app/api/backend-agent/managers/AIRequestHandler.ts`:
     - Update `getProviderConfig` to check `const useGemini = typeof shouldUseGemini === 'function' ? shouldUseGemini(experience.aiConfig) : false;` and only spread `...(useGemini ? { useGemini: true } : {})` when `useGemini` is true (preserving exact return shape for `AIRequestHandler.test.ts`), and route `executeNonStreamingRequest` / `executeStreamingRequest` to `sendGeminiRequest` when `useGemini` is true.
  3. In `src/app/lib/tools/image-generator/strategies/ImageGenerationStrategy.ts`, `NanoBananaStrategy.ts`, and `image.ts`:
     - Add `model?: string;` to `MultiTurnGenerationOptions` in `ImageGenerationStrategy.ts`.
     - Update `NanoBananaStrategy` to call `getGenAIClient('global')` and use `options.model || env.IMAGE_GENERATION_MODEL || 'gemini-3.1-flash-image-preview'` in both `generateSingleImage` and `generateMultiTurn`.
     - Update `image.ts` `getStrategy()` so `NanoBananaStrategy` is selected by default when `isGoogleAIConfigured()` is true.
  4. In `src/app/lib/tools/builtin/builtin-server.ts`:
     - Update `getSceneDescription` (lines 105–123) so when `isGoogleAIConfigured() && !env.OPENAI_API_KEY`, it calls `getGenAIClient('global').models.generateContent` with `env.GEMINI_FAST_MODEL || 'gemini-3.5-flash'`.
  5. In `src/app/api/openai/{websearch,text,multi,vision,generate-image}/route.ts`:
     - `websearch/route.ts`: When `isGoogleAIConfigured() && !env.OPENAI_API_KEY`, call `getGenAIClient('global').models.generateContent({ model: env.GEMINI_FAST_MODEL || 'gemini-3.5-flash', contents: query, config: { tools: [{ googleSearch: {} }] } })` and return `{ output_text, citations }`.
     - `text/route.ts` & `multi/route.ts` (`task === 'text'`): When `isGoogleAIConfigured() && !env.OPENAI_API_KEY`, call `getGenAIClient('global').models.generateContent` and return `{ id: 'resp_' + Date.now(), output_text: text, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }`.
     - `vision/route.ts` & `multi/route.ts` (`task === 'vision'`): Parse `imageUrls` into `inlineData` parts and call `getGenAIClient('global').models.generateContent` with `gemini-3.5-flash`.
     - `generate-image/route.ts`: When `isGoogleAIConfigured() && !env.OPENAI_API_KEY`, call `getGenAIClient('global').models.generateContent` with `gemini-3.1-flash-image-preview` and `responseModalities: ['TEXT', 'IMAGE']`, returning `{ url: 'data:image/png;base64,...', revisedPrompt }`.
  6. In `src/app/lib/tools/envRequirements.ts`, `src/app/lib/ToolRegistry.ts`, and `src/app/lib/experiences/validateExperienceForStart.ts`:
     - Update `isToolEnabled` in `envRequirements.ts` so `webSearch` and `generateImages` return `true` when `Boolean(env.GOOGLE_CLOUD_PROJECT?.trim() || env.GOOGLE_AI_API_KEY?.trim() || env.OPENAI_API_KEY?.trim())`.
     - Update `ToolRegistry.register()` (`src/app/lib/ToolRegistry.ts`) to check `if (envKey && !isToolEnabled(toolOrResource.name, process.env))` instead of `!process.env[envKey]`.
     - Update `validateExperienceForStart.ts` to check `if (!isToolEnabled(toolName, env as Record<string, string | undefined>))` before requiring `TOOL_ENV_KEYS[toolName]`, and treat `google`/`gemini`/`openai` providers as satisfied when `isGoogleAIConfigured(env)` is true.
  - **Verification**: `npx jest src/app/api/backend-agent src/app/lib/tools src/app/lib/experiences && npx tsc --noEmit`

#### Phase 3: Gemini 3.8 Live Realtime Bridge & Browser Audio (`primer-wio`, Priority: P1)

- **Task 3.1: Server-Side `GeminiLiveBridge` (`us-central1`) & Voice Mapping (`primer-wio.1`)**
  1. In `src/app/lib/voices.ts`:
     - Keep `VALID_VOICES` as the 10 OpenAI voices so `src/app/lib/__tests__/voices.test.ts` passes unmodified.
     - Export `GEMINI_VOICES = new Set(['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr'])`, `OPENAI_TO_GEMINI_VOICE_MAP: Record<string, string>` (`ballad: 'Aoede'`, `alloy: 'Puck'`, `coral: 'Kore'`, `sage: 'Leda'`, `echo: 'Charon'`, `shimmer: 'Aoede'`, `verse: 'Orus'`, `ash: 'Fenrir'`, `marin: 'Zephyr'`, `cedar: 'Orus'`), and `resolveGeminiVoice(voice?: string): string`.
  2. In `src/app/types/socket.ts`:
     - Add `live:connect`, `live:audio_in`, `live:client_event`, and `live:disconnect` to `ClientToServerEvents`, and `live:audio_out`, `live:server_event`, and `live:error` to `ServerToClientEvents`.
  3. Create `src/server/gemini-live-bridge.ts`:
     - Implement `GeminiLiveBridge` managing per-socket Vertex AI Live sessions via `getGenAIClient('live').live.connect({ model: env.GEMINI_LIVE_MODEL || 'gemini-3.8-live', config, callbacks })`.
     - Implement smart `session.update` diffing (reconnecting upstream only when `(instructions, tools, voice)` changes, and immediately emitting `{ type: 'session.updated', session: { id } }` on mic mute/unmute `turn_detection` updates).
     - Treat `response.create` as a no-op when the pending text message buffer is empty.
     - Implement `live:audio_in`, `live:client_event`, and `live:disconnect` handlers and `live:audio_out`, `live:server_event`, and `live:error` emitters, plus automatic session resumption (`sessionResumptionUpdate.newHandle`).
  4. Register `attachGeminiLiveBridge(io, socket)` inside `server.ts`, update `buildAllowedOrigins()` and CORS check to permit same-origin / `*.int.aaie.cloud` requests, add `io.use(...)` handshake auth verification, and make `const openai` optional in `server.ts`.
  5. Create unit tests in `src/server/__tests__/gemini-live-bridge.test.ts`.
  - **Verification**: `npx jest src/server/__tests__/gemini-live-bridge.test.ts src/app/lib/__tests__/voices.test.ts && npx tsc --noEmit`

- **Task 3.2: Browser 16kHz/24kHz PCM Audio Pipeline & `geminiLiveConnection.ts` Adapter (`primer-wio.2`)**
  1. Create `src/app/lib/live/pcm-mic.ts` (16 kHz mono Int16 PCM `AudioWorkletNode` capture with inline Blob worklet processor, ported from `gemini-avatar/frontend/src/lib/live/pcm-mic.ts`).
  2. Create `src/app/lib/live/pcm-player.ts` (24 kHz mono Int16 PCM Web Audio scheduled player with `enqueueBase64Pcm(b64)`, `flush()` on barge-in, and `setMuted(muted)` speaker control, ported from `gemini-avatar/frontend/src/lib/live/pcm-player.ts`).
  3. Create `src/app/lib/geminiLiveConnection.ts` implementing `createGeminiLiveConnection(options): Promise<{ pc: RTCPeerConnection; dc: RTCDataChannel; cleanup: () => void }>`:
     - Connects to `/api/socketio` using `env.NEXT_PUBLIC_SOCKET_SERVER_URL || undefined` with `transports: ['websocket', 'polling']`.
     - Emits `live:connect`, streams mic chunks to `live:audio_in` when the virtual audio track is enabled, plays `live:audio_out` chunks via `PcmPlayer` (respecting `setMuted`), flushes `PcmPlayer` on `input_audio_buffer.speech_started`, and dispatches `live:server_event` messages as `MessageEvent`s on the virtual `dc`.
  4. Update `src/app/components/SocketController.tsx` and `src/app/hooks/useAdminSocket.ts` to use `env.NEXT_PUBLIC_SOCKET_SERVER_URL || undefined` with `transports: ['websocket', 'polling']`.
  5. Update `src/app/hooks/useRealtimeConnection.ts` to call `createGeminiLiveConnection` when `EPHEMERAL_KEY === 'gemini-live-session'` or `env.NEXT_PUBLIC_REALTIME_PROVIDER !== 'openai'`, and sync `isAudioPlaybackEnabled` to `audioElementRef.current` / `PcmPlayer`.
  6. Update `src/app/api/session/route.ts` to return `{ provider: 'gemini-live', model: env.GEMINI_LIVE_MODEL || 'gemini-3.8-live', client_secret: { value: 'gemini-live-session' } }` when `env.NEXT_PUBLIC_REALTIME_PROVIDER === 'gemini' || (isGoogleAIConfigured() && !env.OPENAI_API_KEY)`.
  - **Verification**: `npx jest src/app/api/session && npx tsc --noEmit`

#### Phase 4: Direct Cloud Run IAP, Optional Firebase Auth, Default `EDUCATOR` Role & Admin View (`primer-ief`, Priority: P1)

- **Task 4.1: IAP JWT Verification, Optional Firebase Auth, Cookie Minting & API Route Identity Resolution (`primer-ief.1`)**
  1. Create `src/lib/iap-auth.ts`:
     - Export `extractIapUserEmail(headers: Headers): string | null` (stripping `accounts.google.com:` prefix from `x-goog-authenticated-user-email`).
     - Export `verifyIapJwtAssertion(assertion: string | null, expectedAudience?: string): Promise<{ email: string; sub: string } | null>` using `OAuth2Client` from `google-auth-library`.
     - Export `verifyFirebaseIdToken(idToken: string): Promise<{ email: string; sub: string } | null>` when `env.FIREBASE_PROJECT_ID` is configured.
     - Export `verifyRequestIdentity(headers: Headers): Promise<{ email: string; provider: 'iap' | 'firebase' } | null>`.
  2. Update `src/config/auth.ts`:
     - Set `DEFAULT_USER_ROLE: Role = (process.env.DEFAULT_USER_ROLE as Role) || 'EDUCATOR'`.
  3. Update `src/lib/devAuth.ts` and `src/lib/getCachedSession.ts`:
     - Update `getEffectiveUserEmail(session, headers)` and add `resolveRequestUserEmail(request)` in `src/lib/devAuth.ts`.
     - Update `src/lib/getCachedSession.ts` to fall back to `verifyRequestIdentity(await headers())` + `ensureUserProvisioned(email)` when `getServerSession(authOptions)` returns `null`.
     - Wire `resolveRequestUserEmail(request)` into `src/app/api/experience/route.ts`, `src/app/api/file-info/[...path]/route.ts`, `src/app/api/backend-agent/route.ts`, `src/app/api/user-upload/route.ts`, `src/app/api/user-upload/list/route.ts`, `src/app/api/upload/route.ts`, `src/app/api/analytics/sessions-index/route.ts`, and `src/app/api/analytics/run/route.ts`.
  4. Update `src/app/api/auth/[...nextauth]/route.ts` and `src/middleware.ts`:
     - In `GET /api/auth/session`, when `getServerSession(authOptions)` returns `null` and `verifyRequestIdentity(req.headers)` succeeds, call `await ensureUserProvisioned(email)`, return a populated NextAuth session JSON with `user.authProvider`, and set a signed `next-auth.session-token` cookie on the response.
     - In `src/middleware.ts`, allow requests with `x-goog-iap-jwt-assertion` (when `IAP_ENABLED === 'true'`) or `primer-firebase-token` (when `FIREBASE_PROJECT_ID` is set).
  5. Create unit tests in `src/lib/__tests__/iap-auth.test.ts`.
  - **Verification**: `npx jest src/lib/__tests__/iap-auth.test.ts && npx tsc --noEmit`

- **Task 4.2: Auto-Provisioning as `EDUCATOR` & `/admin/users` Role Management Integration (`primer-ief.2`)**
  1. In `src/config/user-storage.ts`, add `ensureUserProvisioned(email: string): Promise<Role[]>`:
     - Refreshes the in-memory `firestoreUsersCache` via `refreshUsersCacheFromFirestore()`, checks if `email` exists in `USER_ROLE_MAPPINGS`, `firestoreUsersCache`, or `users.json`, and if absent persists `{ roles: [DEFAULT_USER_ROLE], createdAt: now, updatedAt: now, updatedBy: 'system:auto-provision' }` via `saveUserToStore`.
  2. In `src/app/api/admin/users/route.ts` and `src/app/admin/users/page.tsx`:
     - Call `await refreshUsersCacheFromFirestore()` in `GET /api/admin/users` and persist mutations via `await saveUserToStore(...)` / `await deleteUserFromStore(...)`.
     - Update `src/app/admin/users/page.tsx` line 248 to `const fileUsers = users.filter((u) => u.source !== "env");` and display source badges (`firestore` / `auto` / `file` / `env`).
  3. In `src/app/components/Header.tsx`:
     - When `(session?.user as { authProvider?: string })?.authProvider === 'iap'`, route `'Sign Out'` to `/?gcp-iap-mode=CLEAR_LOGIN_COOKIE`.
  - **Verification**: `npx jest && npx tsc --noEmit`

#### Phase 5: GCS Bucket & Firestore State Persistence (`primer-59q`, Priority: P2)

- **Task 5.1: Dedicated GCS Bucket Storage Service (`GCSStorageService.ts`) (`primer-59q.1`)**
  1. Create `src/app/lib/storage/GCSStorageService.ts` implementing `StorageService` using `@google-cloud/storage` (`new Storage()` with ADC and bucket `env.GCS_BUCKET_NAME`) with write-through caching to `STORAGE_ROOT_PATH`.
  2. Update `src/app/lib/storage/StorageServiceFactory.ts` to instantiate `GCSStorageService` when `env.STORAGE_PROVIDER === 'gcs'` or `(Boolean(env.GCS_BUCKET_NAME) && env.STORAGE_PROVIDER !== 'local')`.
  3. Create unit tests in `src/app/lib/storage/__tests__/GCSStorageService.test.ts`.
  - **Verification**: `npx jest src/app/lib/storage/__tests__/GCSStorageService.test.ts && npx tsc --noEmit`

- **Task 5.2: Firestore Persistence Adapter (`src/lib/firestore.ts`) for Users, Sessions & Classes (`primer-59q.2`)**
  1. Create `src/lib/firestore.ts` exporting `isFirestoreEnabled()`, ` getFirestoreClient()`, `FirestoreUserStore`, `FirestoreSessionStore` (with 1 MiB document size guard + `events` subcollection spillover), and `FirestoreClassStore`.
  2. Create `src/app/lib/sessions/readSessionMetadata.ts` and wire `FirestoreSessionStore` + synchronous write-through `atomicWriteJson` into `createFreshSessionRow.ts`, `mutateSessionMetadata.ts`, `findUserSession.ts`, `getInitialSessionState.ts`, `workflow-phases/state/route.ts`, `session-events/route.ts`, `session-metadata/route.ts`, `sessions/[id]/panel-state/route.ts`, `artifacts/storage.ts`, `backend-agent/utils/context.ts`, and `artifacts/create/route.ts`.
  3. Wire `FirestoreClassStore` (with `{experienceId}/classes.json` write-through) into `src/app/api/classes/route.ts` and `src/app/api/classes/[classId]/route.ts`.
  4. Create unit tests in `src/lib/__tests__/firestore.test.ts`.
  - **Verification**: `npx jest src/lib/__tests__/firestore.test.ts && npx tsc --noEmit`

#### Phase 6: Cloud Run + IAP Deployment Automation & Documentation (`primer-2ao`, Priority: P2)

- **Task 6.1: Cloud Run Deployment Script (`deploy/cloudrun-deploy.sh`), Dockerfile & Runbook (`primer-2ao.1`)**
  1. Update `Dockerfile` to accept `ARG NEXT_PUBLIC_REALTIME_PROVIDER=gemini` and default `STORAGE_ROOT_PATH=/tmp/primer-storage`.
  2. Create `deploy/cloudrun-deploy.sh` automating:
     - Enabling required APIs (`run.googleapis.com`, `iap.googleapis.com`, `aiplatform.googleapis.com`, `firestore.googleapis.com`, `storage.googleapis.com`, `cloudbuild.googleapis.com`).
     - Creating dedicated GCS bucket `gs://${GCS_BUCKET_NAME}` with uniform bucket-level access.
     - Creating Firestore `(default)` database in `nam5` / `us-central1` if not already initialized.
     - Creating Service Account `primer-runner@${PROJECT_ID}.iam.gserviceaccount.com` and binding least-privilege IAM roles (`roles/aiplatform.user`, `roles/datastore.user`, `roles/storage.objectAdmin`).
     - Resolving `PROJECT_NUMBER=$(gcloud projects describe "${PROJECT_ID}" --format='value(projectNumber)')` and deploying to Cloud Run with `--iap`, `--session-affinity`, `--timeout=3600`, `--min-instances=1`, and `--set-env-vars="NODE_ENV=production,GOOGLE_CLOUD_PROJECT=${PROJECT_ID},GOOGLE_CLOUD_LOCATION=global,GOOGLE_CLOUD_LIVE_LOCATION=us-central1,GOOGLE_GENAI_USE_VERTEXAI=true,IAP_ENABLED=true,IAP_JWT_AUDIENCE=/projects/${PROJECT_NUMBER}/locations/${REGION}/services/primer,DEFAULT_USER_ROLE=EDUCATOR,FIRESTORE_ENABLED=true,STORAGE_PROVIDER=gcs,GCS_BUCKET_NAME=${GCS_BUCKET_NAME},NEXTAUTH_URL=https://${CUSTOM_DOMAIN}"`.
     - Binding `roles/iap.httpsResourceAccessor` for `group:${COLLEAGUE_GROUP_EMAIL}` and mapping custom domain `*.int.aaie.cloud`.
  3. Create `docs/deployment/cloud-run-iap.md` documenting architecture, deployment steps, custom domain DNS setup, and `/admin/users` operations.
  - **Verification**: `npx tsc --noEmit && npm run lint && npm test && npm run build && cd docs && npm run typecheck && npm run build`

---

## 7. Test Plan & Verification Gates

| Test Suite | Target Files | What It Verifies |
|---|---|---|
| **Vertex AI ADC & Model Routing** | `src/lib/__tests__/google-ai.test.ts`, `src/app/api/backend-agent/utils/__tests__/provider-adapter.gemini.test.ts` | `GoogleGenAI` initializes with `{ vertexai: true, project, location }`, routes `gemini-3.8-live` to `us-central1` and `gemini-3.5-pro`/`flash`/`image` to `global`, and maps legacy model names. |
| **Gemini 3.8 Live Bridge** | `src/server/__tests__/gemini-live-bridge.test.ts` | Translates `session.update` (including no-op on mic mute toggle), `live:audio_in` (16kHz PCM), `live:audio_out` (24kHz PCM), transcripts, tool calls (`response.function_call_arguments.done` -> `sendToolResponse`), and barge-in (`interrupted` -> `input_audio_buffer.speech_started`). |
| **IAP & Firebase Auth + Default `EDUCATOR` Role** | `src/lib/__tests__/iap-auth.test.ts` | Verifies `x-goog-iap-jwt-assertion` JWT signature, strips `accounts.google.com:` prefix, auto-provisions new colleagues with `EDUCATOR` role, mints `next-auth.session-token` cookie, and rejects spoofed headers in production. |
| **GCS & Firestore Persistence** | `src/app/lib/storage/__tests__/GCSStorageService.test.ts`, `src/lib/__tests__/firestore.test.ts` | Verifies `GCSStorageService` read/write/list with local cache write-through and `FirestoreUserStore` / `FirestoreSessionStore` (including 1 MiB overflow guard) / `FirestoreClassStore` operations. |
| **Full Quality Gates** | Repository-wide | `npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run build`, `cd docs && npm run typecheck && npm run build`. |
