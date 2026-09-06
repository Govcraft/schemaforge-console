---
"@schemaforge/client": minor
---

Add getPresignedFileUrl for authorized presigned file fields. It forwards current token and tenant providers, accepts a caller AbortSignal, prevents redirects and caching, and validates the returned HTTP(S) URL. Proxied file bytes and malformed or unsafe metadata are rejected. Custom implementations of the ForgeClient interface must provide the new method.
