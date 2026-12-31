// @schemaforge/react — keeping an open app in step with its schemas.

import { useEffect, useRef } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { ForgeApiError, summarizeSchemaChanges, type SchemaResponse } from "@schemaforge/client"
import { useForgeClient } from "./context"

/**
 * Refetch everything on screen whenever a schema changes on the server. Call it
 * once, near the root. `onChanged` receives a summary for the host to announce;
 * it is not called when nothing the user can see differs.
 */
export function useLiveSchemas(onChanged?: (summary: string[]) => void) {
  const client = useForgeClient()
  const queries = useQueryClient()
  const callback = useRef(onChanged)
  callback.current = onChanged

  useEffect(() => {
    const stop = new AbortController()
    const key = ["forge", "schemas"]
    async function refresh() {
      const before = queries.getQueryData<SchemaResponse[]>(key)
      await queries.invalidateQueries({ queryKey: ["forge"] })
      const after = queries.getQueryData<SchemaResponse[]>(key)
      if (stop.signal.aborted || !before || !after) return
      const summary = summarizeSchemaChanges(before, after)
      if (summary.length > 0) callback.current?.(summary)
    }
    void client.watchSchemas(() => void refresh(), stop.signal)
    return () => stop.abort()
  }, [client, queries])
}

/**
 * The error that should replace the content of a screen, if any. A background
 * refetch that fails keeps the data already shown, so that a short interruption
 * does not close a form someone is filling in, unless the thing itself is gone.
 */
export function blockingError(query: { data: unknown; error: Error | null }): Error | null {
  const gone = query.error instanceof ForgeApiError && query.error.status === 404
  return query.data === undefined || gone ? query.error : null
}
