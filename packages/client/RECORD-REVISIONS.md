# Conditional record mutations

`createForgeClient` now returns `ForgeClient & RecordRevisionClient`. Existing hosts that implement or accept the original `ForgeClient` interface remain compatible. The additional facet provides fresh versioned reads, conditional PATCH/PUT, and conditional DELETE for SchemaForge's `record-revision-v1` protocol.

```ts
const baseline = await client.getVersionedEntity("Example", id, { signal })
const updated = await client.updateEntityIfRevision(
  "Example", id, { name: "Updated label" }, baseline.revision, { signal },
)
```

`updateEntityIfRevision` sends PATCH, matching the existing `updateEntity` method. `replaceEntityIfRevision` sends PUT with a complete field payload. Both return `{ row, revision }`; `deleteEntityIfRevision` returns void after a 204 response. The returned row uses the existing flattened entity and permission representation.

Each conditional mutation first performs a fresh authorized GET. It requires an `Entity-Revision` response header and compares that baseline with the supplied opaque revision before sending `If-Entity-Revision`. An older or unprepared backend therefore receives no mutation from these methods. This preflight is an availability and context check; the backend's atomic comparison remains the protection against a record changing between GET and mutation.

The current upstream implementation supports prepared PostgreSQL schemas. Its metadata capability describes adapter support; the detail response header establishes schema readiness. Other or unprepared adapters must refuse conditional writes. Mixed old/new writers, direct database writes that do not maintain revisions, and schema/policy changes concurrent with a request are outside the protocol's bounded guarantee. Do not substitute HTTP `If-Match` or treat the token as a timestamp, audit history or strong representation ETag.

Reads and mutations use `cache: "no-store"`, reject redirects, and accept an optional AbortSignal. Inputs are serialized before the preflight, so later caller edits do not change the submitted fields. A token or active-program change during the preflight stops the mutation. Already-started requests cannot be revoked merely by switching context or aborting browser transport; the host must discard late feedback using its own session boundary.

The preflight read can use the existing one-time unauthorized callback. A context change during that renewal stops the pending mutation. The mutation request itself is never automatically retried, including after 401. The host may renew its session and deliberately reload/review current state. It must not blindly resubmit a write after a network failure, cancellation, malformed success response or missing success revision: the mutation may already have committed.

`ForgeRecordRevisionError.code` identifies local `invalid_revision`, `unavailable`, `invalid_response`, `conflict` and `context_changed` failures. HTTP denials and conflicts retain `ForgeApiError`/`ForgeUnauthorizedError`; the upstream conflict body distinguishes `revision_conflict` and `conditional_mutation_unsupported`. No conflict causes automatic overwriting, fallback to unconditional operations, or record deletion. Preserve unsaved input and offer current-state recovery.

The SDK does not persist revisions or record contents. It does not infer authorization from a revision, a successful past read, or a permission flag. Current backend authorization remains authoritative for every request. Host-owned deadlines and UI decisions remain outside this transport facet.
