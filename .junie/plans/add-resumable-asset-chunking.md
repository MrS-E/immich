---
sessionId: session-260828-173146-7l6y
---

# Requirements

### Overview & Goals
Add resumable, chunked asset uploads for the web and server while keeping the existing multipart `POST /assets` request unchanged for current mobile, CLI, web, and third-party clients. Define an additive API that generated SDKs—and later the mobile apps—can reuse.

### Scope
#### In scope
- Chunk primary asset files and paired sidecar files for large web uploads.
- Resume a bounded server-side upload session after transport failure, reload, or reselecting the same file.
- Preserve upload progress, retry, cancellation, duplicate checks, shared-link headers, live-photo linking, album behavior, and the existing completion response.
- Retain the current multipart path for small web assets and all existing clients.

#### Out of scope
- Migrating mobile upload implementations in this change.
- Chunking profile images or database backups.
- Replacing the protocol with TUS or changing the existing `POST /assets` schema.
- Persisting browser `File` objects; after reload the user must reselect the same file before resuming.

### Functional Requirements
- The web uses a single shared chunk-size constant/negotiated server value (initially approximately `10 MiB`) and retains the legacy path below the threshold.
- A session is owned by the authenticated user and captures the current asset metadata plus descriptors for `assetData` and optional `sidecarData` (name, byte size, SHA-1 checksum, and chunk count).
- Status reports accepted chunk indexes so an interrupted client sends only missing chunks. Re-sending a chunk is idempotent.
- Completion verifies sizes and full-file checksums before invoking the normal asset ingestion flow; malformed, incomplete, cross-user, expired, or unknown sessions fail without creating an asset.
- A completed session returns the same `AssetMediaResponseDto` semantics as `POST /assets`; repeated completion/status requests can recover a response lost in transit.
- Explicit cancellation removes staged data. Inactive sessions expire after a documented bounded TTL and are cleaned automatically.

### Compatibility & Acceptance Criteria
- `AssetMediaController.uploadAsset` and `AssetMediaCreateDto` remain behaviorally and structurally compatible.
- Existing clients continue uploading without knowing about sessions.
- The new web transport carries the same auth/custom headers used today, including `x-immich-share-key` and `x-immich-share-password`.
- Completion still routes through `AssetMediaService.uploadAsset`, preserving duplicate detection, sidecar persistence, live-photo handling, jobs, and response statuses.
- Chunk/session DTOs appear in OpenAPI and the generated TypeScript SDK so another client can implement the same protocol without web-specific knowledge.

# Technical Design

### Current Implementation
- `web/src/lib/utils/file-uploader.ts` prepares files, computes the asset SHA-1, performs bulk duplicate checks, and delegates each upload to `web/src/lib/utils.ts#uploadRequest`.
- `uploadRequest` sends one multipart `XMLHttpRequest` to `/assets`, tracks aggregate progress through `uploadAssetsStore`, and registers cancellation in `cancelableUploadRequest`.
- `server/src/controllers/asset-media.controller.ts#uploadAsset` uses `FileUploadInterceptor`, then calls `AssetMediaService.uploadAsset` with complete temporary files.
- `server/src/interceptors/file-upload.interceptor.ts` and `server/src/utils/file-uploader.ts` select upload destinations and filenames. `server/src/services/asset-media.service.ts` owns checksum validation, duplicate behavior, asset creation, sidecars, live-photo linkage, and job dispatch.
- Mobile foreground and background uploads in `mobile/lib/services/immich_asset.service.dart` and `mobile/lib/services/background.service.dart` use the same legacy `/assets` multipart contract, which must remain untouched.

### Key Decisions
- **Add native upload sessions:** introduce separate init/status/chunk/complete/cancel endpoints; do not overload `POST /assets` with partial-file semantics.
- **Keep staging filesystem-backed:** use a dedicated folder under `StorageCore`, immutable manifest data, and one atomically renamed file per chunk. This avoids a schema migration and makes status/retry safe across API workers sharing the media volume.
- **Reuse final ingestion:** after assembling into normal generated upload paths, construct the existing `UploadedFile` inputs and call `AssetMediaService.uploadAsset` rather than duplicating asset logic.
- **Keep the generic web upload manager contract:** add chunk transport below `fileUploadHandler`, while retaining `uploadRequest` as the small-file/legacy transport and preserving current progress/cancel callbacks.

### API Contracts
Add DTOs under `server/src/dtos/asset-media.dto.ts` (or a focused neighboring DTO file) and generated OpenAPI SDK methods for:

- `POST /assets/upload-sessions` — accepts the existing asset metadata plus typed file descriptors; returns `id`, `chunkSize`, expiry, and per-file status.
- `GET /assets/upload-sessions/:id` — returns accepted chunk indexes, expiry, and a completed `AssetMediaResponseDto` when applicable.
- `PUT /assets/upload-sessions/:id/:part/:index` — accepts `application/octet-stream`; validates part/index and exact expected length, then atomically stores the chunk.
- `POST /assets/upload-sessions/:id/complete` — validates/assembles both files and returns `AssetMediaResponseDto`.
- `DELETE /assets/upload-sessions/:id` — aborts the session and removes staged files.

`part` is constrained to `assetData | sidecarData`; indexes, sizes, chunk counts, filenames, and total session size are validated before any filesystem path is built. Every route uses the same `AssetUpload` permission and auth/shared-link context as the legacy route, with ownership checked from the server-created manifest.

### Server Components
- Extend `AssetMediaController` with additive session routes while leaving `uploadAsset` unchanged.
- Add a focused `AssetUploadSessionService` in `server/src/services/` and register it in `server/src/services/index.ts`. It owns manifests, chunk status, atomic writes, assembly, completion-result persistence, cancellation, and expiry cleanup.
- Extend `StorageFolder`/`StorageCore` conventions with an upload-session staging root so temporary chunks are isolated from library integrity scans and covered by existing mount checks.
- Use `IStorageRepository` primitives for all I/O; add only narrowly required streaming/atomic helpers to `server/src/repositories/storage.repository.ts` and its interface/mocks.
- Hook stale-session cleanup into the established scheduled job/event pattern, deleting only expired, server-owned session directories. Keep a short-lived completion record so completion is idempotent, then remove chunks immediately.
- Preserve exception cleanup: failed verification/ingestion removes assembled temporary files but leaves valid chunks resumable when failure is recoverable.

### Web Components
- Add a reusable resumable transport near `web/src/lib/utils/file-uploader.ts`/`web/src/lib/utils.ts`; it slices `File` objects, calls generated init/status/complete methods, and uses an `XMLHttpRequest` (or equivalent cancellable request) for binary chunks and progress events.
- Persist only safe resume metadata (`sessionId`, endpoint/user scope, file descriptor/checksum, expiry) in browser storage. Match it after the existing SHA-1 pass; discard stale or server-rejected entries and initialize a new session.
- Compute and describe the sidecar checksum when present, upload missing chunks sequentially, and aggregate completed bytes plus active-chunk bytes into the existing progress callback.
- Integrate abort handles with `cancelUploadRequests`; an explicit user cancellation calls the delete endpoint, while reload/network loss retains server state for later resume.
- Continue using the current bulk upload check before opening a session and pass `extraHeaders` on every session operation.

### Architecture
```mermaid
graph LR
  F[Web file uploader] -->|small file| L[POST /assets]
  F -->|large file| C[Chunk transport]
  C --> S[Session endpoints]
  S --> T[Session staging]
  T -->|verified assembly| A[AssetMediaService]
  L --> A
  A --> J[Existing asset jobs]
```

### Risks & Mitigations
- **Orphaned storage:** bounded expiry plus scheduled cleanup; cancellation eagerly removes state.
- **Concurrent retries/workers:** immutable manifests, atomic per-index chunk renames, idempotent writes, and an exclusive completion marker/result.
- **Corrupt assembly:** enforce expected chunk lengths and verify complete SHA-1 checksums before ingestion.
- **Path traversal/resource abuse:** server-generated session paths, strict part/index validation, descriptor limits, ownership checks, and existing request/auth limits.
- **Progress regressions:** report byte-weighted progress across primary and sidecar files and retain existing store transitions and cancellation behavior.

# Testing

### Validation Approach
Use focused Vitest server/web unit tests plus existing controller/service test patterns. Regenerate and validate OpenAPI/SDK output, then run the relevant server and web lint/type/test commands documented by the repository.

### Server Scenarios
- Session init validates descriptors and binds ownership/auth context.
- Chunk upload accepts exact expected data, reports it in status, and safely accepts an identical retry.
- Invalid part/index/length, cross-user access, and expired sessions are rejected.
- Completion rejects missing or checksum-invalid chunks and does not call asset ingestion.
- Valid primary-only and primary-plus-sidecar sessions assemble in order and delegate once to `AssetMediaService.uploadAsset` with unchanged DTO/file semantics.
- Repeated completion returns the persisted result; cancellation and expiry cleanup remove only session artifacts.
- Existing `AssetMediaController` and `AssetMediaService` upload tests continue passing to guard legacy compatibility.

### Web Scenarios
- Files below the threshold still use `uploadRequest`; large files initialize and upload chunks.
- Status causes already accepted chunks to be skipped after retry/reselection.
- Primary and sidecar byte progress is monotonic and reaches completion.
- Auth/shared-link headers are included on all session requests.
- Network errors retain resumable state; explicit cancellation aborts active work, deletes the session, and preserves existing upload-store transitions.
- Completed/expired/invalid persisted sessions are removed, with a safe fresh-session fallback.

# Delivery Steps

### ✓ Step 1: Implement resumable session storage and chunk endpoints
The server can create, inspect, receive, and cancel authenticated upload sessions through additive OpenAPI endpoints.

- Add validated session/file DTOs and routes to `AssetMediaController` without changing `POST /assets` or `AssetMediaCreateDto`.
- Implement `AssetUploadSessionService` manifest ownership, expiry, status, strict chunk bounds, and atomic idempotent chunk storage.
- Add the isolated staging folder and minimal `IStorageRepository` operations needed for safe binary streaming/renames.
- Register the service and regenerate OpenAPI/TypeScript SDK contracts for reuse by web and future app clients.
- Add controller/service tests for validation, auth ownership, status, retries, cancellation, and filesystem failure cleanup.

### ✓ Step 2: Finalize sessions through existing asset ingestion
A complete, checksum-valid session produces exactly the same asset result and processing behavior as a legacy multipart upload.

- Assemble ordered primary and optional sidecar chunks into the existing generated upload-path convention.
- Verify descriptor sizes and full SHA-1 hashes before constructing `UploadedFile` values and delegating to `AssetMediaService.uploadAsset`.
- Persist a bounded completion result for idempotent recovery, remove consumed chunks, and handle recoverable versus terminal failures safely.
- Add scheduled expiry cleanup using the repository’s established job/event pattern.
- Test primary, sidecar, duplicate/error, corrupt/incomplete, repeated-completion, and expiry flows while retaining legacy upload regression coverage.

### ✓ Step 3: Integrate resumable chunking into the web uploader
Large web asset and sidecar uploads resume by missing chunk while small assets continue using the current multipart request.

- Add the reusable chunk transport, binary progress reporting, retry/status reconciliation, and cancellable request registration near `file-uploader.ts` and `utils.ts`.
- Persist scoped session metadata and match it using the existing asset checksum plus sidecar descriptors after reload/reselection.
- Preserve bulk duplicate checks, shared-link/custom headers, live-photo metadata, aggregate progress, concurrency limits, and upload-store states.
- Delete sessions on explicit cancellation but retain them after transient interruption; clear local entries after completion/expiry.
- Extend `file-uploader.spec.ts` and focused utility tests for threshold fallback, resume, sidecars, headers, progress, errors, and cancellation.