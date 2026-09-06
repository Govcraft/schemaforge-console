# Resolve a presigned file field

`getPresignedFileUrl(schema, entityId, fieldName, { signal })` reads the runtime's existing file-field endpoint with `redirect=false`. Use it only for a field configured with presigned access. It returns the validated absolute HTTP(S) URL and leaves opening or downloading it to the host.

```ts
const url = await client.getPresignedFileUrl('MarketReport', report.id, 'pdf', {
  signal: AbortSignal.timeout(15_000),
})
```

The client reads token and active-tenant providers on each request and uses the existing single unauthorized retry callback. A 403 never triggers renewal. File responses must have JSON content type and contain a bounded absolute HTTP(S) URL without credentials or control characters. Redirects are rejected so the metadata request does not follow a file-store redirect with account authorization. Proxied file access requires a separate byte-stream integration.

The host must verify that the account, tenant and selected record still match before using a returned URL. Use an AbortSignal to bound loading and cancel on context changes. The method does not poll, cache or persist URLs, infer output permission from job status, or cancel a worker. Presigned URLs can remain usable until their backend-defined expiry; clearing a browser view does not revoke them.

The additive method is a minor pre-1.0 package change. Applications providing their own full ForgeClient implementation or typed mocks must add this method. Tests operate on the built package with synthetic fetch responses and do not contact an object store.
