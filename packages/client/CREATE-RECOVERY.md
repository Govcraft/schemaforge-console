# Recovering uncertain creates

`createForgeClient` provides an additive `CreateRecoveryClient` alongside the existing client and revision interfaces. It requires the SchemaForge `create-intent-v1` backend contract. The initial backend supports authenticated PostgreSQL operations on schemas without configured hooks or enabled global webhooks. A capability advertisement alone does not establish support for an individual schema.

```ts
const prepared = await client.prepareCreate('Example', { name: 'My record' })
const result = await client.commitPreparedCreate(prepared)
// If the result was lost, retain prepared and recover the same operation:
const receipt = await client.getCreateReceipt(prepared.schema, prepared.receipt.id)
```

Preparation reserves an operation without creating an entity. The returned object includes a deep-frozen JSON snapshot of the submitted fields and the server receipt. It contains application input, which may be private, but no credentials. Caller changes to the original input do not alter the reserved snapshot. The client performs no storage, polling, automatic mutation retries or replacement reservation. The host owns draft retention and must bind the prepared object to its original account, selected program and workspace. Do not automatically carry a draft into another account context.

Commitment first reads the current receipt with current authentication. Changes to token or program providers during an awaited operation reject the result; a context change during the receipt preflight prevents the commit request. A host that renews sessions must re-establish the original identity before deliberately retrying. Hosts must also prevent their own retry wrappers from automatically replaying mutations.

First commitment returns `outcome: 'created'`; an explicit replay returns `outcome: 'reconciled'`. Both include the current authorized entity, including any later edits. A `revision` is included only when the backend returns valid prepared revision support. Its absence is not permission to perform an unconditional overwrite. Receipt reads return `pending`, `committed`, or `committed_unavailable`; only `committed` includes a currently readable entity ID. A deleted result is not recreated.

## Recovery decisions

The receipt's `expires_at` and `recover_until` are server deadlines. Backend v1 admits a first commit for 15 minutes and permits receipt recovery for 24 hours from reservation. An admitted transaction may finish after its admission deadline. The SDK leaves deadline enforcement to the server rather than treating the browser clock as authoritative.

A pending receipt is a snapshot, not proof that an in-flight commit will fail. After a lost response, reconcile or explicitly submit the same prepared operation. An unavailable or expired receipt, an authorization denial, a malformed successful response, a timeout or a network failure does not justify automatically creating a replacement. The user or operator must resolve uncertainty within the supported recovery policy.

Validation or business-name conflicts leave the backend reservation pending until admission expires. A later identical submission can succeed if relevant state changes; changing fields requires a separate explicit create decision. Schema changes may invalidate an uncommitted reservation. Matching a live name does not prove that a particular create operation succeeded. Business-name uniqueness and conditional edits remain separate concerns.

## Transport and errors

Requests use encoded identities, current token/tenant providers, `cache: 'no-store'`, redirect refusal and the optional caller abort signal. Reservation and commit POST requests are never automatically refreshed or retried, including on HTTP 401. Receipt GET can use the existing host renewal callback, but a changed provider value prevents a subsequent commit in the same operation.

`ForgeCreateRecoveryError` distinguishes malformed input/response, context changes and deleted committed results. HTTP failures retain `ForgeApiError.status` and `.body`; authentication failures use `ForgeUnauthorizedError`. Classify documented structured error codes, not human messages. Ordinary create can use `error: "unique_violation"`; conditional and intent paths can use `error: "conflict"` with `reason: "unique_violation"` to avoid disclosing hidden constraint details. A request already sent can commit even if its response is rejected or cancelled. Cancelling a request does not roll back persistence.

The backend scopes receipts to the normalized principal, effective selected tenant and schema identity, rechecks current authorization, and atomically persists the entity, initial revision and receipt. Those server guarantees cannot be supplied by a client preflight. Direct database changes, partial restores and external side effects remain outside this protocol. This document describes development support and does not assert an upstream release or production acceptance.
