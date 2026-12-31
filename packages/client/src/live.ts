// @schemaforge/client — following schema changes on a running server.

import type { FieldResponse, SchemaResponse } from "./types"

const FIRST_RETRY_MS = 500
const MAX_RETRY_MS = 10_000
/** The server sends a keep-alive well within this. */
const SILENCE_MS = 60_000
/** Asking again cannot help: signed out, not allowed, or events are turned off. */
const FINAL_STATUSES = new Set([401, 403, 404])

/**
 * Call `onChange` every time the event stream says that schemas changed, and
 * after every (re)connection, because changes may have been missed before it.
 * Reconnects until `signal` aborts. Resolves early when the server does not
 * offer the stream.
 */
export async function followSchemaEvents(
  open: (signal: AbortSignal) => Promise<Response>,
  onChange: () => void,
  signal: AbortSignal,
): Promise<void> {
  let retry = FIRST_RETRY_MS
  while (!signal.aborted) {
    const attempt = new AbortController()
    const abort = () => attempt.abort()
    signal.addEventListener("abort", abort)
    let watchdog = setTimeout(abort, SILENCE_MS)
    try {
      const response = await open(attempt.signal)
      if (FINAL_STATUSES.has(response.status)) return
      if (response.ok && response.body) {
        onChange()
        for await (const event of readEvents(response.body, () => {
          clearTimeout(watchdog)
          watchdog = setTimeout(abort, SILENCE_MS)
          retry = FIRST_RETRY_MS
        })) {
          if (event === "schemas.changed") onChange()
        }
      }
    } catch {
      // Lost or refused connection: try again below.
    } finally {
      clearTimeout(watchdog)
      signal.removeEventListener("abort", abort)
    }
    await sleep(retry, signal)
    retry = Math.min(retry * 2, MAX_RETRY_MS)
  }
}

/** Yield the name of each server-sent event that carries data. */
async function* readEvents(
  body: ReadableStream<Uint8Array>,
  onActivity: () => void,
): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let name = "message"
  let hasData = false
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    onActivity()
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const raw of lines) {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      if (line === "") {
        if (hasData) yield name
        name = "message"
        hasData = false
      } else if (line.startsWith("event:")) {
        name = line.slice("event:".length).trim()
      } else if (line.startsWith("data:")) {
        hasData = true
      }
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener("abort", finish)
  })
}

/** Say in short sentences what differs between two schema lists. */
export function summarizeSchemaChanges(before: SchemaResponse[], after: SchemaResponse[]): string[] {
  const old = new Map(before.map((schema) => [schema.name, schema]))
  const current = new Set(after.map((schema) => schema.name))
  const summary: string[] = []
  for (const schema of after) {
    const previous = old.get(schema.name)
    if (!previous) {
      summary.push(`Added ${schema.name}`)
      continue
    }
    const parts = fieldChanges(previous.fields, schema.fields)
    if (parts.length > 0) summary.push(`${schema.name}: ${parts.join("; ")}`)
    else if (!same(previous.annotations, schema.annotations)) summary.push(`${schema.name}: changed settings`)
  }
  for (const schema of before) if (!current.has(schema.name)) summary.push(`Removed ${schema.name}`)
  return summary
}

function fieldChanges(before: FieldResponse[], after: FieldResponse[]): string[] {
  const old = new Map(before.map((field) => [field.name, field]))
  const current = new Set(after.map((field) => field.name))
  const groups: [string, string[]][] = [
    ["added", after.filter((field) => !old.has(field.name)).map((field) => field.name)],
    [
      "changed",
      after.filter((field) => old.has(field.name) && !same(old.get(field.name), field)).map((field) => field.name),
    ],
    ["removed", before.filter((field) => !current.has(field.name)).map((field) => field.name)],
  ]
  return groups.filter(([, names]) => names.length > 0).map(([verb, names]) => `${verb} ${names.join(", ")}`)
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}
