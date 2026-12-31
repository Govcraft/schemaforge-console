import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { followSchemaEvents, summarizeSchemaChanges } from "./live"
import type { FieldResponse, SchemaResponse } from "./types"

/** A response whose body is `chunks`, left open when `hold` is set. */
function stream(chunks: string[], hold = false): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
        if (!hold) controller.close()
      },
    }),
  )
}

describe("followSchemaEvents", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it("reports each change, whatever way the bytes are split", async () => {
    const stop = new AbortController()
    const onChange = vi.fn()
    const event = "event: schemas.changed\r\ndata: {}\r\n\r\n"
    const open = async () => stream([": keep-alive\n\n", event.slice(0, 9), event.slice(9), "event: other\ndata: 1\n\n"], true)
    void followSchemaEvents(open, onChange, stop.signal)
    await vi.advanceTimersByTimeAsync(10)
    // Once for connecting, once for the event.
    expect(onChange).toHaveBeenCalledTimes(2)
    stop.abort()
  })

  it("reconnects after a lost connection and assumes something was missed", async () => {
    const stop = new AbortController()
    const onChange = vi.fn()
    const open = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(stream([]))
      .mockRejectedValueOnce(new TypeError("refused"))
      .mockResolvedValue(stream([], true))
    void followSchemaEvents(open, onChange, stop.signal)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(open).toHaveBeenCalledTimes(3)
    expect(onChange).toHaveBeenCalledTimes(2)
    stop.abort()
  })

  it.each([401, 403, 404])("stops when the server answers %i", async (status) => {
    const open = vi.fn(async () => new Response(null, { status }))
    await followSchemaEvents(open, vi.fn(), new AbortController().signal)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("stops when aborted", async () => {
    const stop = new AbortController()
    const open = vi.fn(async () => new Response(null, { status: 503 }))
    const done = followSchemaEvents(open, vi.fn(), stop.signal)
    await vi.advanceTimersByTimeAsync(10)
    stop.abort()
    await done
    expect(open).toHaveBeenCalledTimes(1)
  })
})

describe("summarizeSchemaChanges", () => {
  const field = (name: string, type = "Text"): FieldResponse => ({ name, field_type: { type }, modifiers: [] })
  const schema = (name: string, ...fields: FieldResponse[]): SchemaResponse => ({ id: name, name, fields, annotations: [] })

  it("names what was added, changed and removed", () => {
    const before = [schema("Task", field("title"), field("size"), field("old")), schema("Note", field("body"))]
    const after = [schema("Task", field("title"), field("size", "Integer"), field("due")), schema("Tag", field("label"))]
    expect(summarizeSchemaChanges(before, after)).toEqual([
      "Task: added due; changed size; removed old",
      "Added Tag",
      "Removed Note",
    ])
  })

  it("is empty when nothing differs", () => {
    expect(summarizeSchemaChanges([schema("Task", field("a"))], [schema("Task", field("a"))])).toEqual([])
  })
})
