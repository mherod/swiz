import { describe, expect, it } from "bun:test"
import type { Manifest } from "./model.ts"
import { Overrides, readOverrides } from "./overrides.ts"

describe("pnpm override selectors", () => {
  it("matches declared range intersections while preserving unrelated major versions", () => {
    const overrides = new Overrides({
      "brace-expansion@1": "^1.1.18",
      "brace-expansion@2": "^2.1.4",
      "@radix-ui/react-focus-scope@>=1.1.0 <1.1.9": "1.1.9",
    })
    const original: Manifest = {
      dependencies: { "brace-expansion": "^1.0.0", "@radix-ui/react-focus-scope": "^1.1.8" },
      devDependencies: { "brace-expansion": "^2.0.0" },
      optionalDependencies: { "brace-expansion": "^3.0.0" },
    }
    expect(overrides.apply(original)).toMatchObject({
      dependencies: { "brace-expansion": "^1.1.18", "@radix-ui/react-focus-scope": "1.1.9" },
      devDependencies: { "brace-expansion": "^2.1.4" },
      optionalDependencies: { "brace-expansion": "^3.0.0" },
    })
    expect(original.dependencies?.["brace-expansion"]).toBe("^1.0.0")
  })

  it("prefers an immediate parent rule regardless of generic rule order", () => {
    const rules = {
      typescript: "7.0.2",
      "@joshwooding/vite-plugin-react-docgen-typescript@>=1>typescript":
        "npm:@typescript/typescript6@^6.0.2",
    }
    for (const values of [rules, Object.fromEntries(Object.entries(rules).reverse())]) {
      const overrides = new Overrides(values)
      const manifest = {
        name: "@joshwooding/vite-plugin-react-docgen-typescript",
        version: "1.0.0",
        dependencies: { typescript: "^6.0.2" },
      }
      expect(overrides.apply(manifest).dependencies.typescript).toBe(
        "npm:@typescript/typescript6@^6.0.2"
      )
      expect(overrides.apply({ ...manifest, version: "0.9.0" }).dependencies.typescript).toBe(
        "7.0.2"
      )
      expect(overrides.apply({ ...manifest, name: "other" }).dependencies.typescript).toBe("7.0.2")
    }
  })

  it("distinguishes comparator characters from the parent separator", () => {
    const overrides = new Overrides({
      "parent@>1>leaf@>=2 <3": "4.0.0",
      "leaf@>4": "6.0.0",
    })
    expect(
      overrides.apply({ name: "parent", version: "2.0.0", dependencies: { leaf: "^2.0.0" } })
        .dependencies.leaf
    ).toBe("4.0.0")
    expect(overrides.apply({ dependencies: { leaf: "^5.0.0" } }).dependencies.leaf).toBe("6.0.0")
    expect(
      overrides.apply({ name: "parent", dependencies: { leaf: "^2.0.0" } }).dependencies.leaf
    ).toBe("^2.0.0")
  })

  it("does not range-match tags or npm alias specifiers", () => {
    const overrides = new Overrides({ "leaf@1": "2.0.0", "leaf@next": "3.0.0" })
    expect(overrides.apply({ dependencies: { leaf: "npm:fork@1.0.0" } }).dependencies.leaf).toBe(
      "npm:fork@1.0.0"
    )
    expect(overrides.apply({ dependencies: { leaf: "next" } }).dependencies.leaf).toBe("3.0.0")
    expect(overrides.apply({ dependencies: { leaf: "latest" } }).dependencies.leaf).toBe("latest")
  })

  it("removes overridden dependency entries and peer metadata without mutating inputs", () => {
    const original: Manifest = {
      dependencies: { unwanted: "1.0.0", kept: "1.0.0" },
      devDependencies: { unwanted: "1.0.0" },
      optionalDependencies: { unwanted: "1.0.0" },
      peerDependencies: { unwanted: "1.0.0" },
      peerDependenciesMeta: { unwanted: { optional: true } },
    }
    expect(new Overrides({ unwanted: "-" }).apply(original)).toEqual({
      dependencies: { kept: "1.0.0" },
      devDependencies: {},
      optionalDependencies: {},
      peerDependencies: {},
      peerDependenciesMeta: {},
    })
    expect(original.peerDependenciesMeta?.unwanted).toEqual({ optional: true })
  })

  it.each([
    "parent>middle>leaf",
    "parent@1>middle@2>leaf",
    "leaf@",
    "leaf:peer",
    "@scope/*",
    "parent@file:local>leaf",
    "../leaf",
  ])("rejects unsupported selector %s", (selector) =>
    expect(() => readOverrides({ [selector]: "1.0.0" })).toThrow(
      "Unsupported pnpm override selector"
    )
  )
})
