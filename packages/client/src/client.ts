// @schemaforge/client — the HTTP client, framework-agnostic and injectable.
//
// DECISION (auth/tenant injection): the current admin api-client reaches into
// `sessionStorage` directly and hard-codes the refresh-redirect. That cannot
// be reused by a customer app that authenticates with cookies, next-auth, or
// an SSR session. So the client takes its token + active-tenant from injected
// providers and surfaces auth failure as a typed error the *host* handles.
//
// The admin console wires sessionStorage providers; a Next.js app wires its
// own. Same client, same wire logic, different host integration.

import {
  getDashboard,
  getDisplayField,
  toFieldMeta,
} from "./field-meta"
import { followSchemaEvents } from "./live"
import type {
  EntityEnvelope,
  EntityRow,
  ListEntitiesEnvelope,
  ListEntitiesParams,
  ListEntitiesResult,
  ListSchemasResponse,
  MeResponse,
  SchemaResponse,
  SchemaView,
} from "./types"

/** Synchronous accessors the host provides. Kept sync so the client can build
 *  headers without awaiting; the host caches its own session state. */
export type ForgeClientConfig = {
  /** Base URL of the schemaforge server, e.g. "" (same-origin) or "https://api…". */
  baseUrl?: string
  /** Current bearer token, or null when signed out. */
  getToken: () => string | null
  /** Current `<type>:<id>` active-tenant header value, or null. */
  getActiveTenant?: () => string | null
  /** Invoked once on a 401 the client could not satisfy. The host decides
   *  whether to refresh-and-retry, redirect to login, etc. Returning a fresh
   *  token tells the client to retry once; returning null means give up. */
  onUnauthorized?: () => Promise<string | null>
}

const FORGE_PREFIX = "/api/v1/forge"
export const ACTIVE_TENANT_HEADER = "X-Active-Tenant"

export class ForgeApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Forge API ${status}: ${body}`)
    this.name = "ForgeApiError"
  }
}
export class ForgeUnauthorizedError extends Error {
  constructor() {
    super("Forge API 401: unauthorized")
    this.name = "ForgeUnauthorizedError"
  }
}

export interface ForgeClient {
  listSchemas(): Promise<SchemaResponse[]>
  describeSchema(name: string): Promise<SchemaView>
  listEntities(schema: string, params?: ListEntitiesParams): Promise<ListEntitiesResult>
  getEntity(schema: string, id: string): Promise<EntityRow>
  /** Resolve a presigned file field; the host owns cancellation and URL use. */
  getPresignedFileUrl(schema: string, id: string, field: string, options?: { signal?: AbortSignal }): Promise<string>
  createEntity(schema: string, body: Record<string, unknown>): Promise<EntityRow>
  updateEntity(schema: string, id: string, body: Record<string, unknown>): Promise<EntityRow>
  deleteEntity(schema: string, id: string): Promise<void>
  me(): Promise<MeResponse>
  /** Call `onChange` whenever schemas may have changed, until `signal` aborts.
   *  Resolves early when the server does not offer schema events. */
  watchSchemas(onChange: () => void, signal: AbortSignal): Promise<void>
}

export type VersionedEntityResult = { row: EntityRow; revision: string }
export type RecordRequestOptions = { signal?: AbortSignal }
export type RecordRevisionErrorCode = "invalid_revision" | "unavailable" | "invalid_response" | "conflict" | "context_changed"
export class ForgeRecordRevisionError extends Error {
  constructor(readonly code: RecordRevisionErrorCode, message: string) {
    super(message)
    this.name = "ForgeRecordRevisionError"
  }
}
/** Additive facet; existing hosts implementing only ForgeClient remain compatible. */
export interface RecordRevisionClient {
  getVersionedEntity(schema: string, id: string, options?: RecordRequestOptions): Promise<VersionedEntityResult>
  updateEntityIfRevision(schema: string, id: string, body: Record<string, unknown>, revision: string, options?: RecordRequestOptions): Promise<VersionedEntityResult>
  replaceEntityIfRevision(schema: string, id: string, body: Record<string, unknown>, revision: string, options?: RecordRequestOptions): Promise<VersionedEntityResult>
  deleteEntityIfRevision(schema: string, id: string, revision: string, options?: RecordRequestOptions): Promise<void>
}
const RECORD_REVISION_HEADER = "Entity-Revision"
const EXPECTED_REVISION_HEADER = "If-Entity-Revision"
function validRevision(value: string | null): value is string {
  return value !== null && /^revision_[0-9a-hjkmnp-tv-z]{26}$/.test(value)
}

export function createForgeClient(config: ForgeClientConfig): ForgeClient & RecordRevisionClient {
  const base = config.baseUrl ?? ""

  function buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...extra }
    const token = config.getToken()
    if (token) headers["Authorization"] = `Bearer ${token}`
    const tenant = config.getActiveTenant?.()
    if (tenant && !(ACTIVE_TENANT_HEADER in headers)) headers[ACTIVE_TENANT_HEADER] = tenant
    return headers
  }

  async function send(path: string, init?: RequestInit): Promise<Response> {
    return fetch(`${base}${path}`, { ...init, headers: buildHeaders(init?.headers as Record<string, string>) })
  }

  async function requestResponse(path: string, init?: RequestInit, allowRefresh = true): Promise<Response> {
    let res = await send(path, init)
    if (res.status === 401 && allowRefresh && config.onUnauthorized) {
      const refreshed = await config.onUnauthorized()
      if (refreshed) res = await send(path, init)
    }
    if (res.status === 401) throw new ForgeUnauthorizedError()
    if (!res.ok) throw new ForgeApiError(res.status, await res.text())
    return res
  }

  async function request<T>(path: string, init?: RequestInit, requireJson = false): Promise<T> {
    const res = await requestResponse(path, init)
    if (requireJson && res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      await res.body?.cancel()
      throw new Error("Expected a presigned file URL response")
    }
    if (res.status === 204) return undefined as T
    try { return (await res.json()) as T }
    catch (error) {
      if (requireJson && error instanceof SyntaxError) throw new Error("Invalid presigned file URL response")
      throw error
    }
  }

  function flatten(env: EntityEnvelope): EntityRow {
    const flat: EntityRow = { id: env.id, ...env.fields } as EntityRow
    if (env.permissions !== undefined) flat.__permissions = env.permissions
    return flat
  }
  function wrap(body: Record<string, unknown>): { fields: Record<string, unknown> } {
    const { id: _id, ...fields } = body
    void _id
    return { fields }
  }

  function entityPath(schema: string, id: string): string {
    return `${FORGE_PREFIX}/schemas/${encodeURIComponent(schema)}/entities/${encodeURIComponent(id)}`
  }
  function revisionInit(options: RecordRequestOptions): RequestInit {
    return { signal: options.signal, cache: "no-store", redirect: "error", headers: { Accept: "application/json" } }
  }
  async function decodeVersioned(res: Response, id: string): Promise<VersionedEntityResult> {
    const revision = res.headers.get(RECORD_REVISION_HEADER)
    if (revision === null) {
      await res.body?.cancel()
      throw new ForgeRecordRevisionError("unavailable", "Record revision support is unavailable. No unconditional fallback is provided.")
    }
    if (!validRevision(revision) || res.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      await res.body?.cancel()
      throw new ForgeRecordRevisionError("invalid_response", "Invalid record revision response.")
    }
    let value: unknown
    try { value = await res.json() }
    catch (error) {
      if (error instanceof SyntaxError) throw new ForgeRecordRevisionError("invalid_response", "Invalid record revision response.")
      throw error
    }
    if (!value || typeof value !== "object" || !("id" in value) || value.id !== id || !("fields" in value) || !value.fields || typeof value.fields !== "object" || Array.isArray(value.fields)) throw new ForgeRecordRevisionError("invalid_response", "Invalid record revision response.")
    return { row: { ...flatten(value as EntityEnvelope), id }, revision }
  }
  async function getVersionedEntity(schema: string, id: string, options: RecordRequestOptions = {}): Promise<VersionedEntityResult> {
    options.signal?.throwIfAborted()
    return decodeVersioned(await requestResponse(entityPath(schema, id), revisionInit(options)), id)
  }
  async function conditionalResponse(schema: string, id: string, revision: string, method: "PATCH" | "PUT" | "DELETE", body: Record<string, unknown> | undefined, options: RecordRequestOptions): Promise<Response> {
    if (!validRevision(revision)) throw new ForgeRecordRevisionError("invalid_revision", "A valid observed record revision is required.")
    const encoded = body === undefined ? undefined : JSON.stringify(wrap(body))
    const token = config.getToken(), tenant = config.getActiveTenant?.() ?? null
    const baseline = await getVersionedEntity(schema, id, options)
    options.signal?.throwIfAborted()
    if (token !== config.getToken() || tenant !== (config.getActiveTenant?.() ?? null)) throw new ForgeRecordRevisionError("context_changed", "The account context changed. Reload the record before editing.")
    if (baseline.revision !== revision) throw new ForgeRecordRevisionError("conflict", "The record changed. Reload it before editing.")
    // A mutation is never automatically retried, including after a 401.
    return requestResponse(entityPath(schema, id), { ...revisionInit(options), method, body: encoded, headers: { Accept: "application/json", [EXPECTED_REVISION_HEADER]: revision } }, false)
  }

  return {
    getVersionedEntity,
    async updateEntityIfRevision(schema, id, body, revision, options = {}) {
      return decodeVersioned(await conditionalResponse(schema, id, revision, "PATCH", body, options), id)
    },
    async replaceEntityIfRevision(schema, id, body, revision, options = {}) {
      return decodeVersioned(await conditionalResponse(schema, id, revision, "PUT", body, options), id)
    },
    async deleteEntityIfRevision(schema, id, revision, options = {}) {
      const response = await conditionalResponse(schema, id, revision, "DELETE", undefined, options)
      if (response.status !== 204) {
        await response.body?.cancel()
        throw new ForgeRecordRevisionError("invalid_response", "Unexpected conditional delete response. Reload current state before trying again.")
      }
    },
    async listSchemas() {
      const res = await request<ListSchemasResponse>(`${FORGE_PREFIX}/schemas`)
      // The server's order is arbitrary, so without this, menus would reshuffle
      // on every refetch.
      return res.schemas.sort((a, b) => a.name.localeCompare(b.name))
    },
    async describeSchema(name) {
      const schema = await request<SchemaResponse>(
        `${FORGE_PREFIX}/schemas/${encodeURIComponent(name)}`,
      )
      return {
        schema,
        fields: schema.fields.map(toFieldMeta),
        displayField: getDisplayField(schema.annotations),
        dashboard: getDashboard(schema.annotations),
      }
    },
    async listEntities(schema, params = { limit: 50 }) {
      const qs = new URLSearchParams()
      if (params.limit !== undefined) qs.set("limit", String(params.limit))
      if (params.offset !== undefined) qs.set("offset", String(params.offset))
      if (params.sort) qs.set("sort", params.sort)
      for (const [k, v] of Object.entries(params.filters ?? {})) if (v !== "") qs.set(k, v)
      const suffix = qs.toString() ? `?${qs}` : ""
      const env = await request<ListEntitiesEnvelope>(
        `${FORGE_PREFIX}/schemas/${encodeURIComponent(schema)}/entities${suffix}`,
      )
      return { rows: env.entities.map(flatten), count: env.total_count ?? env.count, permissions: env.permissions }
    },
    async getEntity(schema, id) {
      return flatten(
        await request<EntityEnvelope>(
          `${FORGE_PREFIX}/schemas/${encodeURIComponent(schema)}/entities/${encodeURIComponent(id)}`,
        ),
      )
    },
    async getPresignedFileUrl(schema, id, field, options = {}) {
      const value = await request<unknown>(
        `${FORGE_PREFIX}/schemas/${encodeURIComponent(schema)}/entities/${encodeURIComponent(id)}/fields/${encodeURIComponent(field)}?redirect=false`,
        { headers: { Accept: "application/json" }, signal: options.signal, redirect: "error", cache: "no-store" },
        true,
      )
      if (!value || typeof value !== "object" || !("url" in value) || typeof value.url !== "string" || value.url.length > 8192 || /[\u0000-\u0020\u007f]/.test(value.url)) {
        throw new Error("Invalid presigned file URL response")
      }
      let url: URL
      try { url = new URL(value.url) } catch { throw new Error("Invalid presigned file URL response") }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid presigned file URL response")
      return url.href
    },
    async createEntity(schema, body) {
      return flatten(
        await request<EntityEnvelope>(`${FORGE_PREFIX}/schemas/${encodeURIComponent(schema)}/entities`, {
          method: "POST",
          body: JSON.stringify(wrap(body)),
        }),
      )
    },
    async updateEntity(schema, id, body) {
      return flatten(
        await request<EntityEnvelope>(
          `${FORGE_PREFIX}/schemas/${encodeURIComponent(schema)}/entities/${encodeURIComponent(id)}`,
          { method: "PATCH", body: JSON.stringify(wrap(body)) },
        ),
      )
    },
    async deleteEntity(schema, id) {
      await request<void>(
        `${FORGE_PREFIX}/schemas/${encodeURIComponent(schema)}/entities/${encodeURIComponent(id)}`,
        { method: "DELETE" },
      )
    },
    async me() {
      return request<MeResponse>(`${FORGE_PREFIX}/auth/me`)
    },
    watchSchemas(onChange, signal) {
      return followSchemaEvents((s) => send(`${FORGE_PREFIX}/schemas/events`, { signal: s }), onChange, signal)
    },
  }
}
