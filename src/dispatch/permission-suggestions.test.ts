import { beforeEach, describe, expect, test } from "bun:test"
import {
  evaluatePermissionrequestInfractionRecord,
  resetPermissionRequestCounts,
} from "../../hooks/permissionrequest-infraction-record.ts"
import { permissionRequestHookInputSchema } from "../schemas.ts"
import { assertNormalizedDispatchPayload } from "./dispatch-zod-surfaces.ts"

const rule = { toolName: "Read", ruleContent: "docs/**" }
const suggestions = [
  { type: "addRules", rules: [rule], behavior: "allow", destination: "session" },
  { type: "replaceRules", rules: [rule], behavior: "ask", destination: "userSettings" },
  { type: "removeRules", rules: [rule], behavior: "deny", destination: "projectSettings" },
  { type: "setMode", mode: "default", destination: "session" },
  { type: "setMode", mode: "manual", destination: "session" },
  { type: "addDirectories", directories: ["/project/docs"], destination: "session" },
  { type: "removeDirectories", directories: ["/project/docs"], destination: "session" },
]

function request(permission_suggestions: unknown) {
  return {
    hook_event_name: "PermissionRequest",
    session_id: "permission-suggestions-contract",
    cwd: "/project",
    tool_name: "Bash",
    tool_input: { command: "cat docs/guide.md" },
    permission_suggestions,
    extension: { enabled: false, count: 0 },
  }
}

describe("Claude permission suggestions", () => {
  beforeEach(resetPermissionRequestCounts)

  for (const suggestion of suggestions) {
    test(`dispatch preserves ${suggestion.type} ${"mode" in suggestion ? suggestion.mode : ""}`, () => {
      const payload = request([suggestion])
      expect(assertNormalizedDispatchPayload("permissionRequest", payload)).toEqual(payload)
    })
  }

  test("accepts a mixed list without dropping suggestion extensions", () => {
    const payload = request(
      suggestions.map((suggestion) => ({ ...suggestion, explanation: "Requested by host" }))
    )
    expect(assertNormalizedDispatchPayload("permissionRequest", payload)).toEqual(payload)
  })

  test.each([undefined, null, []].map((value) => [value]))(
    "tolerates absent suggestions %j",
    (value) => {
      expect(permissionRequestHookInputSchema.safeParse(request(value)).success).toBe(true)
    }
  )

  test.each([
    { type: "addDirectories", directories: [42], destination: "session" },
    { type: "removeDirectories", destination: "session" },
    { type: "replaceRules", rules: "Read", behavior: "allow", destination: "session" },
    { type: "removeRules", rules: [rule], behavior: "approve", destination: "session" },
    { type: "setMode", mode: 42, destination: "session" },
    { type: "addRules", rules: [rule], behavior: "allow", destination: 42 },
    { type: "unknownUpdate", destination: "session" },
  ])("rejects malformed known permission data %j", (suggestion) => {
    expect(() =>
      assertNormalizedDispatchPayload("permissionRequest", request([suggestion]))
    ).toThrow("permission_suggestions")
  })

  test("valid suggestions reach the advisory hook without granting permission", () => {
    const payload = assertNormalizedDispatchPayload("permissionRequest", request(suggestions))
    expect(evaluatePermissionrequestInfractionRecord(payload)).toEqual({})
    const output = evaluatePermissionrequestInfractionRecord(payload)
    expect(output).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining("needed permission 2 times"),
      },
    })
    expect(output).not.toHaveProperty("hookSpecificOutput.decision")
    expect(output).not.toHaveProperty("hookSpecificOutput.permissionDecision")
  })
})
