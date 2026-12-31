// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import type { FieldMeta } from "@schemaforge/client"
import { EntityForm } from "./entity-form"

afterEach(cleanup)

const title: FieldMeta = { name: "title", kind: "text", required: true }
const stage: FieldMeta = { name: "stage", kind: "enum", required: false, enumVariants: ["open", "done"] }
const size: FieldMeta = { name: "size", kind: "text", required: false }

it("keeps focus and unsaved input when the schema and record change", async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  const { rerender } = render(
    <EntityForm fields={[title]} initialValues={{ title: "Old" }} onSubmit={onSubmit} />,
  )
  const input = screen.getByLabelText(/title/)
  await user.clear(input)
  await user.type(input, "Mine")

  rerender(
    <EntityForm fields={[size, title]} initialValues={{ title: "Theirs", size: "L" }} onSubmit={onSubmit} />,
  )

  expect(document.activeElement).toBe(screen.getByLabelText(/title/))
  await user.type(screen.getByLabelText(/title/), "!")
  await user.keyboard("{Enter}")
  expect(onSubmit).toHaveBeenCalledWith({ title: "Mine!", size: "L" })
})

it("drops an edit its field can no longer hold", async () => {
  const user = userEvent.setup()
  const onSubmit = vi.fn()
  const { rerender } = render(<EntityForm fields={[stage, size]} onSubmit={onSubmit} />)
  await user.selectOptions(screen.getByLabelText(/stage/), "done")
  await user.type(screen.getByLabelText(/size/), "large")

  rerender(
    <EntityForm
      fields={[
        { ...stage, enumVariants: ["open", "closed"] },
        { ...size, kind: "integer" },
      ]}
      onSubmit={onSubmit}
    />,
  )

  await user.click(screen.getByRole("button", { name: "Save" }))
  expect(onSubmit).toHaveBeenCalledWith({ stage: undefined, size: undefined })
})
