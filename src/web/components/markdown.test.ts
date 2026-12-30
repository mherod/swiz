import { describe, expect, it } from "bun:test"
import { renderInline, renderMarkdown } from "./markdown.tsx"

describe("markdown lists", () => {
  const render = (source: string) => renderMarkdown(source).replaceAll("\n", "")

  it("nests indented items inside the item above them", () => {
    expect(render("1. one\n   - inner\n2. two")).toBe(
      '<ol class="md-list"><li>one<ul class="md-list"><li>inner</li></ul></li><li>two</li></ol>'
    )
  })

  it("keeps the written number when a paragraph splits a numbered list", () => {
    expect(render("1. one\n\nNote.\n\n2. two")).toBe(
      '<ol class="md-list"><li>one</li></ol><p>Note.</p><ol class="md-list" start="2"><li>two</li></ol>'
    )
  })

  it("starts a new list when bullets follow numbers at the same depth", () => {
    expect(render("1. one\n- two")).toBe(
      '<ol class="md-list"><li>one</li></ol><ul class="md-list"><li>two</li></ul>'
    )
  })

  it("returns to the outer list after uneven indentation", () => {
    expect(render("- a\n      - far\n   - near\n- z")).toBe(
      '<ul class="md-list"><li>a<ul class="md-list"><li>far</li><li>near</li></ul></li><li>z</li></ul>'
    )
  })
})

describe("inline markdown placeholders", () => {
  it("preserves incomplete literal placeholder markers without hanging", () => {
    expect(renderInline("literal __PLACEHOLDER_ marker")).toBe("literal __PLACEHOLDER_ marker")
  })

  it("preserves unknown placeholder tokens", () => {
    expect(renderInline("literal __PLACEHOLDER_42__ marker")).toBe(
      "literal __PLACEHOLDER_42__ marker"
    )
  })

  it("restores generated code and link placeholders", () => {
    expect(renderInline("`sample` and [docs](https://example.com)")).toContain(
      '<code class="md-code">sample</code>'
    )
    expect(renderInline("`sample` and [docs](https://example.com)")).toContain(
      '<a href="https://example.com"'
    )
  })
})
