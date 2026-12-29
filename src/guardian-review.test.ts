import { describe, expect, spyOn, test } from "bun:test"
import { evaluateGuardianAwareness } from "../hooks/pretooluse-guardian-awareness.ts"
import {
  detectGuardianReviewRequest,
  enrichPayloadWithGuardianReview,
  GIT_ADD_GUARDIAN_DENIAL_MARKER,
  GIT_ADD_GUARDIAN_DENIAL_TOKEN,
} from "./guardian-review.ts"
import type { JsonLike } from "./schemas.ts"
import { getHookSpecificOutput } from "./utils/hook-specific-output.ts"

const COMMAND = "SWIZ_DIRECT=1 bun run index.ts push-wait origin main"
const GIT_ADD_COMMAND = "git add -- hooks/shim.sh src/commands/shim.test.ts"
const WRAPPED_BOOTSTRAP_COMMAND = 'bun ./src/cli.ts --timeout 15 --verbose say "hello"'
const WRAPPED_BOOTSTRAP_OUTPUT = [
  "launchctl bootstrap gui/501 failed (exit 5): Bootstrap failed: 5: Input/output error",
  "Exit 5 alone does not identify the cause; launchd may have denied the caller.",
  "Use a logged-in macOS GUI session as your normal user (not sudo).",
  "If a sandbox blocks launchctl, use your host's approval flow; this CLI cannot grant that permission.",
  "Retry with --verbose --keep-logs to retain agent.plist and any job logs for inspection.",
].join("\n")

function wrapperCall(callId: string, command: string, escalated: boolean): string {
  const sandbox = escalated ? ',sandbox_permissions:"require_escalated"' : ""
  return wrapperCode(
    callId,
    `const r = await tools.exec_command({cmd:${JSON.stringify(command)}${sandbox}}); text(r.output)`
  )
}

function wrapperCode(callId: string, code: string): string {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: callId,
      input: code,
    },
  })
}

function wrapperResult(callId: string, output: JsonLike, timestamp?: string): string {
  return JSON.stringify({
    ...(timestamp ? { timestamp } : {}),
    type: "response_item",
    payload: {
      type: "custom_tool_call_output",
      call_id: callId,
      output,
    },
  })
}

function wrapperOutput(callId: string, text: string | string[], timestamp?: string): string {
  const blocks = Array.isArray(text) ? text : [text]
  return wrapperResult(
    callId,
    blocks.map((block) => ({ type: "input_text", text: block })),
    timestamp
  )
}

function guardianDeniedOutput(callId: string, timestamp: string): string {
  return wrapperOutput(
    callId,
    [
      "Script failed\nWall time: 0.3 seconds\nOutput:\n",
      `Script error:\nCommand blocked by PreToolUse hook: ${GIT_ADD_GUARDIAN_DENIAL_MARKER} only needs escalation because the sandbox cannot write Git's index lock.`,
    ],
    timestamp
  )
}

function multiCommandWrapperCall(
  callId: string,
  commands: Array<{ command: string; escalated?: boolean }>
): string {
  const calls = commands
    .map(({ command, escalated }) => {
      const sandbox = escalated ? ',sandbox_permissions:"require_escalated"' : ""
      return `tools.exec_command({cmd:${JSON.stringify(command)}${sandbox}})`
    })
    .join(",")
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      call_id: callId,
      input: `const results = await Promise.all([${calls}]); results.forEach(text)`,
    },
  })
}

describe("guardian review transcript detection", () => {
  test.each([
    "Accessibility: unavailable here.",
    "Keyboard input: unavailable here.",
    "Accessibility: unavailable here. Keyboard input: unavailable here.",
  ])("recognizes an explicit execution-context permission failure: %s", async (capability) => {
    const command = "source /repo/hooks/shim.sh\nbun skills/slack-desktop/scripts/slack.mjs inspect"
    const output = `Slack permissions: required in this execution context.\n${capability}\nSlack AX: not checked.\n`
    const payload = { tool_name: "Bash", tool_input: { command } }
    const lines = [
      wrapperCall("prior", command, false),
      wrapperResult("prior", { exit_code: 3, output }),
      wrapperCall("current", command, true),
    ]
    expect(
      enrichPayloadWithGuardianReview(payload, { sessionLines: lines })?.priorSandboxAttempt
    ).toBe("permission-failed")
    const specific = getHookSpecificOutput(await evaluateGuardianAwareness(payload))
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.additionalContext).toContain("narrowly scoped")

    lines[1] = wrapperResult("prior", { exit_code: 0, output })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("succeeded")

    lines[1] = wrapperOutput("prior", output)
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("unknown")

    lines[0] = multiCommandWrapperCall("prior", [{ command }, { command: "unrelated" }])
    lines[1] = wrapperResult("prior", { exit_code: 3, output })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("unknown")
  })

  test.each([
    "Accessibility: unavailable here.",
    "Slack permissions: required in this execution context.\nSlack AX: not checked.",
    "Slack permissions: ready.\nAccessibility: unavailable here.",
    "Slack permissions: required in this execution context.\nServer: unavailable here.",
    "Documentation: Slack permissions: required in this execution context.\nExample: Accessibility: unavailable here.",
  ])("does not infer a permission failure from incomplete capability evidence: %s", (output) => {
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperResult("prior", { exit_code: 3, output }),
      wrapperCall("current", COMMAND, true),
    ]
    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("failed")
  })

  test.each([
    { accessibilityTrusted: false, postEventAccess: false },
    { accessibilityTrusted: false, postEventAccess: true },
    { accessibilityTrusted: true, postEventAccess: false },
  ])("recognizes structured execution-context permission evidence: %j", async (capabilities) => {
    const command = "bun skills/slack-desktop/scripts/slack.mjs inspect --format=json"
    const output = JSON.stringify(
      {
        operation: "permissions",
        status: "permission-required",
        permissionScope: "current-execution-context",
        ...capabilities,
        accessibilityProbe: { status: "not-checked", reason: "accessibility-trust-missing" },
      },
      null,
      2
    )
    const payload = { tool_name: "Bash", tool_input: { command } }
    const lines = [
      wrapperCall("prior", command, false),
      wrapperOutput("prior", JSON.stringify({ exit_code: 3, output })),
      wrapperCall("current", command, true),
    ]
    expect(
      enrichPayloadWithGuardianReview(payload, { sessionLines: lines })?.priorSandboxAttempt
    ).toBe("permission-failed")
    const specific = getHookSpecificOutput(await evaluateGuardianAwareness(payload))
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.additionalContext).toContain("narrowly scoped")

    lines[1] = wrapperResult("prior", { exit_code: 3, output: JSON.parse(output) })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe(
      "permission-failed"
    )

    lines[1] = wrapperResult("prior", { exit_code: 0, output })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("succeeded")

    lines[1] = wrapperOutput("prior", output)
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("unknown")

    lines[0] = multiCommandWrapperCall("prior", [{ command }, { command: "unrelated" }])
    lines[1] = wrapperResult("prior", { exit_code: 3, output })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("unknown")
  })

  test.each([
    { operation: "inspect" },
    { status: "ready" },
    { permissionScope: "other-context" },
    { accessibilityTrusted: true, postEventAccess: true },
    { accessibilityTrusted: "false" },
    { postEventAccess: null },
  ])("rejects incomplete or contradictory structured permission evidence: %j", (overrides) => {
    const output = JSON.stringify({
      operation: "permissions",
      status: "permission-required",
      permissionScope: "current-execution-context",
      accessibilityTrusted: false,
      postEventAccess: false,
      ...overrides,
    })
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperResult("prior", { exit_code: 3, output }),
      wrapperCall("current", COMMAND, true),
    ]
    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("failed")
  })

  test("does not mistake quoted permission examples for a capability probe", () => {
    const example = {
      operation: "permissions",
      status: "permission-required",
      permissionScope: "current-execution-context",
      accessibilityTrusted: false,
      postEventAccess: false,
    }
    for (const output of [
      `Documentation: ${JSON.stringify(example)}`,
      JSON.stringify({ example }),
      JSON.stringify({ examples: [example] }),
    ]) {
      const lines = [
        wrapperCall("prior", COMMAND, false),
        wrapperResult("prior", { exit_code: 3, output }),
        wrapperCall("current", COMMAND, true),
      ]
      expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("failed")
    }
  })

  test.each(["don't", "don’t"])("recognizes macOS file permission wording: %s", (wording) => {
    const command =
      "plutil -remove WatchPaths /Users/example/Library/LaunchAgents/com.swiz.daemon.plist"
    const output = `You ${wording} have permission to save the file “com.swiz.daemon.plist” in the folder “LaunchAgents”.`
    const lines = [
      wrapperCall("prior", command, false),
      wrapperResult("prior", { exit_code: 1, output }),
      wrapperCall("current", command, true),
    ]
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe(
      "permission-failed"
    )
    lines[1] = wrapperResult("prior", { exit_code: 0, output })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("succeeded")
  })

  test.each(["gui/501", 'gui/"$UID"'])(
    "lets approval review decide a failed user LaunchAgent bootstrap: %s",
    async (domain) => {
      const command = `launchctl bootstrap ${domain} /Users/example/Library/LaunchAgents/com.swiz.daemon.plist`
      const payload = { tool_name: "Bash", tool_input: { command } }
      const context = enrichPayloadWithGuardianReview(payload, {
        sessionLines: [
          wrapperCall("prior", command, false),
          wrapperResult("prior", {
            exit_code: 5,
            output:
              "Bootstrap failed: 5: Input/output error\nTry re-running the command as root for richer errors.\n",
          }),
          wrapperCall("current", command, true),
        ],
      })
      expect(context?.priorSandboxAttempt).toBe("service-manager-failed")
      const specific = getHookSpecificOutput(await evaluateGuardianAwareness(payload))
      expect(specific?.permissionDecision).toBe("allow")
      expect(specific?.additionalContext).toContain("grants no privilege")
    }
  )

  test("lets approval review decide the exact failed CLI-wrapped GUI bootstrap", async () => {
    const payload = { tool_name: "Bash", tool_input: { command: WRAPPED_BOOTSTRAP_COMMAND } }
    const context = enrichPayloadWithGuardianReview(payload, {
      sessionLines: [
        wrapperCall("prior", WRAPPED_BOOTSTRAP_COMMAND, false),
        wrapperResult("prior", { exit_code: 5, output: WRAPPED_BOOTSTRAP_OUTPUT }),
        wrapperCall("current", WRAPPED_BOOTSTRAP_COMMAND, true),
      ],
    })
    expect(context?.priorSandboxAttempt).toBe("service-manager-failed")
    const specific = getHookSpecificOutput(await evaluateGuardianAwareness(payload))
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.additionalContext).toContain("operation reported")
    expect(specific?.additionalContext).toContain("does not establish")
    expect(specific?.additionalContext).toContain("normal approval review")
    expect(specific?.additionalContext).toContain("does not override a denied approval")
  })

  test.each([
    { exit_code: 0, output: WRAPPED_BOOTSTRAP_OUTPUT, expected: "succeeded" },
    { exit_code: 1, output: WRAPPED_BOOTSTRAP_OUTPUT, expected: "failed" },
    { exit_code: 5, output: "Bootstrap failed: 5: Input/output error", expected: "failed" },
    {
      exit_code: 5,
      output: WRAPPED_BOOTSTRAP_OUTPUT.replace("gui/501", "system"),
      expected: "failed",
    },
    {
      exit_code: 5,
      output: WRAPPED_BOOTSTRAP_OUTPUT.replace("(exit 5)", "(exit 7)"),
      expected: "failed",
    },
    { exit_code: 5, output: `Documentation: ${WRAPPED_BOOTSTRAP_OUTPUT}`, expected: "failed" },
  ])(
    "keeps unsupported wrapped bootstrap evidence classified as $expected",
    ({ expected, ...output }) => {
      const lines = [
        wrapperCall("prior", WRAPPED_BOOTSTRAP_COMMAND, false),
        wrapperResult("prior", output),
        wrapperCall("current", WRAPPED_BOOTSTRAP_COMMAND, true),
      ]
      expect(
        detectGuardianReviewRequest(lines, WRAPPED_BOOTSTRAP_COMMAND)?.priorSandboxAttempt
      ).toBe(expected)
    }
  )

  test("does not transfer separate diagnostic permission evidence to a failed wrapper", () => {
    const lines = [
      wrapperCall("prior", WRAPPED_BOOTSTRAP_COMMAND, false),
      wrapperResult("prior", { exit_code: 5, output: "Some other error" }),
      wrapperCall("diagnostic", "/usr/bin/log show --last 5m", true),
      wrapperResult("diagnostic", {
        exit_code: 0,
        output: "Caller not allowed: Operation not permitted",
      }),
      wrapperCall("current", WRAPPED_BOOTSTRAP_COMMAND, true),
    ]
    expect(detectGuardianReviewRequest(lines, WRAPPED_BOOTSTRAP_COMMAND)?.priorSandboxAttempt).toBe(
      "failed"
    )
  })

  test("does not attribute a wrapped bootstrap failure across batched or compound commands", () => {
    const batched = [
      multiCommandWrapperCall("prior", [
        { command: WRAPPED_BOOTSTRAP_COMMAND },
        { command: "unrelated" },
      ]),
      wrapperResult("prior", { exit_code: 5, output: WRAPPED_BOOTSTRAP_OUTPUT }),
      wrapperCall("current", WRAPPED_BOOTSTRAP_COMMAND, true),
    ]
    expect(
      detectGuardianReviewRequest(batched, WRAPPED_BOOTSTRAP_COMMAND)?.priorSandboxAttempt
    ).toBe("unknown")
    const compound = `${WRAPPED_BOOTSTRAP_COMMAND}; touch /restricted`
    const lines = [
      wrapperCall("prior", compound, false),
      wrapperResult("prior", { exit_code: 5, output: WRAPPED_BOOTSTRAP_OUTPUT }),
      wrapperCall("current", compound, true),
    ]
    expect(detectGuardianReviewRequest(lines, compound)?.priorSandboxAttempt).toBe("failed")
  })

  test.each([
    "launchctl bootstrap system /Library/LaunchDaemons/com.example.plist",
    "launchctl bootstrap gui/501 /tmp/unverified.plist",
    "launchctl bootstrap gui/501 /Users/example/Library/LaunchAgents/com.example.plist; touch /restricted",
    "cat /Users/example/Library/LaunchAgents/com.example.plist",
  ])("keeps generic EIO failures gated outside user-agent bootstrap: %s", (command) => {
    const lines = [
      wrapperCall("prior", command, false),
      wrapperResult("prior", { exit_code: 5, output: "Bootstrap failed: 5: Input/output error\n" }),
      wrapperCall("current", command, true),
    ]
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("failed")
  })

  test("does not parse old history for an ordinary sandboxed call", () => {
    const largeOutput = wrapperOutput("old", "unrelated output ".repeat(100_000))
    const parse = spyOn(Bun.JSONL, "parse")
    try {
      expect(
        detectGuardianReviewRequest(
          [wrapperCall("old", COMMAND, false), largeOutput, wrapperCall("current", COMMAND, false)],
          COMMAND
        )
      ).toBeNull()
      expect(parse).not.toHaveBeenCalledWith(`${largeOutput}\n`)
    } finally {
      parse.mockRestore()
    }
  })

  test("preserves unicode-escaped tool-call records", () => {
    const line = wrapperCall("current", COMMAND, true).replace(
      "custom_tool_call",
      "\\u0063ustom_tool_call"
    )
    expect(detectGuardianReviewRequest([line], COMMAND)?.requested).toBe(true)
  })

  test.each(["corepack pnpm@12.10.1 exec husky", "pnpm run prepare", "pnpm install --offline"])(
    "recognizes failed Git-hook preparation despite exit zero: %s",
    async (command) => {
      const payload = { tool_name: "Bash", tool_input: { command } }
      enrichPayloadWithGuardianReview(payload, {
        sessionLines: [
          wrapperCall("prior", command, false),
          wrapperResult("prior", {
            exit_code: 0,
            output:
              "error: could not lock config file /repo/.git/config: Operation not permitted\n",
          }),
          wrapperCall("current", command, true),
        ],
      })
      const specific = getHookSpecificOutput(await evaluateGuardianAwareness(payload))
      expect(specific?.permissionDecision).toBe("allow")
      expect(specific?.additionalContext).toContain("narrowly scoped")
    }
  )

  test.each(["cat prepare.log", "pnpm run test", "echo 'husky'"])(
    "does not reinterpret successful diagnostic output as failed preparation: %s",
    (command) => {
      const lines = [
        wrapperCall("prior", command, false),
        wrapperResult("prior", {
          exit_code: 0,
          output: "error: could not lock config file /repo/.git/config: Operation not permitted\n",
        }),
        wrapperCall("current", command, true),
      ]
      expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("succeeded")
    }
  )

  test("detects a proactive Codex escalation before a sandboxed attempt", () => {
    expect(detectGuardianReviewRequest([wrapperCall("current", COMMAND, true)], COMMAND)).toEqual({
      requested: true,
      source: "codex-transcript",
      priorSandboxAttempt: "not-attempted",
      recentGitAddGuardianDenialCount: 0,
    })
  })

  test("preserves the retry budget when prescribed checks take longer than a minute", () => {
    const nowMs = Date.parse("2026-08-11T12:01:00.000Z")
    const lines = [
      wrapperCall("old", GIT_ADD_COMMAND, true),
      guardianDeniedOutput("old", "2026-08-11T11:59:59.000Z"),
      wrapperCall("recent-a", GIT_ADD_COMMAND, true),
      guardianDeniedOutput("recent-a", "2026-08-11T12:00:10.000Z"),
      wrapperCall("recent-b", GIT_ADD_COMMAND, true),
      guardianDeniedOutput("recent-b", "2026-08-11T12:00:30.000Z"),
      wrapperOutput(
        "quoted",
        `Search output mentioning ${GIT_ADD_GUARDIAN_DENIAL_MARKER} without being a denied tool call.`,
        "2026-08-11T12:00:40.000Z"
      ),
      wrapperCall("current", GIT_ADD_COMMAND, true),
    ]

    expect(
      detectGuardianReviewRequest(lines, GIT_ADD_COMMAND, nowMs)?.recentGitAddGuardianDenialCount
    ).toBe(3)
  })

  test("resets prior denials after the same attributable command succeeds", () => {
    const nowMs = Date.parse("2026-08-11T12:05:00.000Z")
    const lines = [
      wrapperCall("old-denial", GIT_ADD_COMMAND, true),
      guardianDeniedOutput("old-denial", "2026-08-11T12:00:00.000Z"),
      wrapperCall("success", GIT_ADD_COMMAND, true),
      wrapperResult("success", { exit_code: 0, output: "" }, "2026-08-11T12:01:00.000Z"),
      wrapperCall("new-denial", GIT_ADD_COMMAND, true),
      guardianDeniedOutput("new-denial", "2026-08-11T12:02:00.000Z"),
      wrapperCall("current", GIT_ADD_COMMAND, true),
    ]
    expect(
      detectGuardianReviewRequest(lines, GIT_ADD_COMMAND, nowMs)?.recentGitAddGuardianDenialCount
    ).toBe(1)
  })

  test("counts humanised denials once per matching escalation, excluding unrelated output", () => {
    const nowMs = Date.parse("2026-08-11T12:01:00.000Z")
    const timestamp = "2026-08-11T12:00:30.000Z"
    const denial =
      "Script error:\nCommand blocked by PreToolUse hook: Guardian review was avoided " +
      "because this `git add` retry needs escalation only because the sandbox cannot " +
      `write Git's index lock.\nDiagnostic: ${GIT_ADD_GUARDIAN_DENIAL_TOKEN}`
    const lines = [
      wrapperCall("matching", GIT_ADD_COMMAND, true),
      wrapperOutput("matching", denial, timestamp),
      wrapperOutput("matching", denial, timestamp),
      wrapperCall("other-command", "git add -- other.ts", true),
      wrapperOutput("other-command", denial, timestamp),
      wrapperCall("sandboxed", GIT_ADD_COMMAND, false),
      wrapperOutput("sandboxed", denial, timestamp),
      wrapperOutput("unmatched", denial, timestamp),
      multiCommandWrapperCall("ambiguous", [
        { command: GIT_ADD_COMMAND, escalated: true },
        { command: "git status --short" },
      ]),
      wrapperOutput("ambiguous", denial, timestamp),
      wrapperCall("quoted", GIT_ADD_COMMAND, true),
      wrapperOutput("quoted", `Documentation: ${denial}`, timestamp),
      wrapperCall("missing-timestamp", GIT_ADD_COMMAND, true),
      wrapperOutput("missing-timestamp", denial),
      wrapperCall("future", GIT_ADD_COMMAND, true),
      wrapperOutput("future", denial, "2026-08-11T12:01:01.000Z"),
      wrapperCall("approval-denied", GIT_ADD_COMMAND, true),
      wrapperOutput("approval-denied", "Approval review denied the request.", timestamp),
      wrapperCall("current", GIT_ADD_COMMAND, true),
      wrapperOutput("current", denial, timestamp),
    ]
    expect(
      detectGuardianReviewRequest(lines, GIT_ADD_COMMAND, nowMs)?.recentGitAddGuardianDenialCount
    ).toBe(1)
  })

  test("treats successful work as sandbox success even when output contains an incidental denial", () => {
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperOutput(
        "prior",
        "✓ Push succeeded\nerror: update_ref failed: Operation not permitted\nexit=0"
      ),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("succeeded")
  })

  test("allows a narrow escalation after a concrete sandbox failure", () => {
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperOutput("prior", [
        "Script completed\nOutput:\n",
        "fatal: cannot create lock file: Operation not permitted\n",
        "exit=1",
      ]),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe(
      "permission-failed"
    )
  })

  test("recognizes a doubly encoded structured sandbox failure", () => {
    const encodedResult = JSON.stringify(
      JSON.stringify({ exit_code: 1, output: "Operation not permitted" })
    )
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperOutput("prior", encodedResult),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe(
      "permission-failed"
    )
  })

  test("classifies typed and encoded structured sandbox failures identically", () => {
    const typedLines = [
      wrapperCall("prior", COMMAND, false),
      wrapperResult("prior", { exit_code: 1, output: "Operation not permitted" }),
      wrapperCall("current", COMMAND, true),
    ]
    const encodedLines = [
      wrapperCall("prior", COMMAND, false),
      wrapperOutput(
        "prior",
        JSON.stringify(JSON.stringify({ exit_code: 1, output: "Operation not permitted" }))
      ),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(typedLines, COMMAND)?.priorSandboxAttempt).toBe(
      detectGuardianReviewRequest(encodedLines, COMMAND)?.priorSandboxAttempt
    )
  })

  test("recognizes explicit EPERM and EACCES failures", () => {
    for (const output of [
      "EPERM: operation not permitted, mkdir '/restricted'",
      "Error: EACCES, permission denied '/restricted'",
    ]) {
      const lines = [
        wrapperCall("prior", COMMAND, false),
        wrapperOutput("prior", output),
        wrapperCall("current", COMMAND, true),
      ]

      expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe(
        "permission-failed"
      )
    }
  })

  test("recognizes an output-only Git permission failure", () => {
    const lines = [
      wrapperCall("prior", GIT_ADD_COMMAND, false),
      wrapperOutput(
        "prior",
        "Script completed\nWall time: 0.5 seconds\nOutput:\nfatal: Unable to create '/repo/.git/index.lock': Operation not permitted\n"
      ),
      wrapperCall("current", GIT_ADD_COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, GIT_ADD_COMMAND)?.priorSandboxAttempt).toBe(
      "permission-failed"
    )
  })

  test.each(["EPERM", "EACCES"])("recognizes Bun cache errors ending in %s", async (code) => {
    const command = "bun add --dev --registry=https://registry.npmjs.org/ typescript"
    const output = `bun add v1.4.4\nerror: cannot write files to cache directory "/restricted/cache/": ${code}\n`
    const lines = [
      wrapperCall("prior", command, false),
      wrapperResult("prior", { exit_code: 1, output }),
      wrapperCall("current", command, true),
    ]
    const payload = { tool_name: "Bash", tool_input: { command } }
    expect(
      enrichPayloadWithGuardianReview(payload, { sessionLines: lines })?.priorSandboxAttempt
    ).toBe("permission-failed")
    expect(
      getHookSpecificOutput(await evaluateGuardianAwareness(payload))?.permissionDecision
    ).toBe("allow")

    lines[1] = wrapperResult("prior", { exit_code: 0, output })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("succeeded")
  })

  test("recognizes Bun's tempdir PermissionDenied without reclassifying success or examples", async () => {
    const command =
      "./node_modules/.bin/bun add semver@7.8.5 --registry=https://registry.npmjs.org/"
    const diagnostic = "error: bun is unable to write files to tempdir: PermissionDenied"
    const output = `bun add v1.3.14\n${diagnostic}\n`
    const lines = [
      wrapperCall("prior", command, false),
      wrapperResult("prior", { exit_code: 1, output }),
      wrapperCall("current", command, true),
    ]
    const payload = { tool_name: "Bash", tool_input: { command } }
    expect(
      enrichPayloadWithGuardianReview(payload, { sessionLines: lines })?.priorSandboxAttempt
    ).toBe("permission-failed")
    expect(
      getHookSpecificOutput(await evaluateGuardianAwareness(payload))?.permissionDecision
    ).toBe("allow")
    lines[1] = wrapperResult("prior", { exit_code: 0, output })
    expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("succeeded")
    for (const example of [
      `Documentation: ${diagnostic}`,
      "error: dependency resolver failed: PermissionDenied",
    ]) {
      lines[1] = wrapperResult("prior", { exit_code: 1, output: example })
      expect(detectGuardianReviewRequest(lines, command)?.priorSandboxAttempt).toBe("failed")
    }
  })

  test("does not transfer a compound command permission failure to one contained command", () => {
    const containedCommand = "git status --short"
    const compoundCommand = `${containedCommand} && touch ~/.swiz-guardian-test`
    const lines = [
      wrapperCall("prior", compoundCommand, false),
      wrapperOutput("prior", "touch: Operation not permitted\nexit=1"),
      wrapperCall("current", containedCommand, true),
    ]

    expect(detectGuardianReviewRequest(lines, containedCommand)?.priorSandboxAttempt).toBe(
      "not-attempted"
    )
  })

  test("does not transfer an ambiguous parallel wrapper failure to one command", () => {
    const lines = [
      multiCommandWrapperCall("prior", [
        { command: COMMAND },
        { command: "touch ~/.swiz-guardian-test" },
      ]),
      wrapperOutput("prior", "touch: Operation not permitted\nexit=1"),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("unknown")
  })

  test("does not mix a continuation's success with another command's failure", async () => {
    const lines = [
      wrapperCode(
        "prior",
        `text(await tools.write_stdin({session_id:123})); text(await tools.exec_command({cmd:${JSON.stringify(COMMAND)}}));`
      ),
      wrapperResult("prior", [
        { exit_code: 0, output: "" },
        { exit_code: 1, output: "error: cannot write files to cache directory: EPERM\n" },
      ]),
      wrapperCall("current", COMMAND, true),
    ]
    const payload = { tool_name: "Bash", tool_input: { command: COMMAND } }
    expect(
      enrichPayloadWithGuardianReview(payload, { sessionLines: lines })?.priorSandboxAttempt
    ).toBe("unknown")
    const specific = getHookSpecificOutput(await evaluateGuardianAwareness(payload))
    expect(specific?.permissionDecision).toBeUndefined()
    expect(specific?.additionalContext).toContain("Normal approval review must decide access")
  })

  test("does not treat permission wording in successful output as a sandbox failure", () => {
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperOutput(
        "prior",
        "Script completed\nOutput:\nOperation not permitted is documented here"
      ),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("unknown")
  })

  test("keeps explicit success ahead of incidental OS permission error codes", () => {
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperOutput("prior", "EPERM: documented platform behavior\nexit=0"),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("succeeded")
  })

  test("does not treat OS permission error names in documentation as a failure", () => {
    const lines = [
      wrapperCall("prior", COMMAND, false),
      wrapperOutput("prior", "Documentation lists EPERM, EACCES, and ENOENT error names."),
      wrapperCall("current", COMMAND, true),
    ]

    expect(detectGuardianReviewRequest(lines, COMMAND)?.priorSandboxAttempt).toBe("unknown")
  })

  test("does not reuse an older escalation for the current sandboxed retry", () => {
    const lines = [wrapperCall("old", COMMAND, true), wrapperCall("current", COMMAND, false)]
    expect(detectGuardianReviewRequest(lines, COMMAND)).toBeNull()
  })

  test("does not transfer escalation from a later command to the preceding read-only call", () => {
    const status = "git status --short"
    const current = multiCommandWrapperCall("current", [
      { command: status },
      { command: GIT_ADD_COMMAND, escalated: true },
    ])
    const lines = [
      wrapperCall("status", status, false),
      wrapperResult("status", { exit_code: 0, output: "" }),
      wrapperCall("add", GIT_ADD_COMMAND, false),
      wrapperResult("add", { exit_code: 128, output: "Operation not permitted" }),
      current,
    ]
    expect(detectGuardianReviewRequest(lines, status)).toBeNull()
    expect(detectGuardianReviewRequest(lines, GIT_ADD_COMMAND)?.priorSandboxAttempt).toBe(
      "permission-failed"
    )
  })

  test("ignores escalation text in comments, nested options and quoted examples", () => {
    const examples = [
      `// {sandbox_permissions:"require_escalated"}\n`,
      `const example = '{sandbox_permissions:"require_escalated"}';`,
    ]
    for (const example of examples) {
      const code = `${example} await tools.exec_command({cmd:${JSON.stringify(COMMAND)}})`
      expect(detectGuardianReviewRequest([wrapperCode("current", code)], COMMAND)).toBeNull()
    }
    const code = `await tools.exec_command({cmd:${JSON.stringify(COMMAND)},env:{sandbox_permissions:"require_escalated"}})`
    expect(detectGuardianReviewRequest([wrapperCode("current", code)], COMMAND)).toBeNull()
  })

  test("does not reuse a completed escalation when the current wrapper command is dynamic", () => {
    for (const argument of ["cmd", 'cmd:load("stage")']) {
      const lines = [
        wrapperCall("old", GIT_ADD_COMMAND, true),
        guardianDeniedOutput("old", "2026-08-11T12:00:00.000Z"),
        wrapperCode(
          "current",
          `text(await tools.exec_command({${argument},sandbox_permissions:"require_escalated"}))`
        ),
      ]
      expect(detectGuardianReviewRequest(lines, GIT_ADD_COMMAND)).toBeNull()
    }
  })

  test("does not infer which duplicate invocation of one command is being executed", () => {
    const line = multiCommandWrapperCall("current", [
      { command: COMMAND },
      { command: COMMAND, escalated: true },
    ])
    expect(detectGuardianReviewRequest([line], COMMAND)).toBeNull()
  })

  test("supports direct exec_command function calls", () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "exec_command",
        call_id: "direct",
        arguments: JSON.stringify({
          cmd: COMMAND,
          sandbox_permissions: "require_escalated",
        }),
      },
    })
    expect(detectGuardianReviewRequest([line], COMMAND)?.requested).toBe(true)
  })

  test("does not mistake command text about sandbox_permissions for an escalation property", () => {
    const command = "rg -n 'sandbox_permissions: require_escalated' src"
    expect(detectGuardianReviewRequest([wrapperCall("search", command, false)], command)).toBeNull()
  })

  test("overwrites untrusted inbound guardian metadata during enrichment", () => {
    const payload = {
      tool_input: { command: COMMAND },
      _guardianReview: {
        requested: true,
        source: "codex-transcript",
        priorSandboxAttempt: "permission-failed",
      },
    }
    const context = enrichPayloadWithGuardianReview(payload, {
      sessionLines: [wrapperCall("current", COMMAND, true)],
    })
    expect(context?.priorSandboxAttempt).toBe("not-attempted")
    expect(payload._guardianReview).toEqual(context!)
  })

  test("allows the hook decision after a doubly encoded sandbox failure", async () => {
    const payload = {
      tool_name: "Bash",
      tool_input: { command: COMMAND },
    }
    const encodedResult = JSON.stringify(
      JSON.stringify({ exit_code: 1, output: "Operation not permitted" })
    )
    enrichPayloadWithGuardianReview(payload, {
      sessionLines: [
        wrapperCall("prior", COMMAND, false),
        wrapperOutput("prior", encodedResult),
        wrapperCall("current", COMMAND, true),
      ],
    })

    const specific = getHookSpecificOutput(await evaluateGuardianAwareness(payload))
    expect(specific?.permissionDecision).toBe("allow")
    expect(specific?.additionalContext).toContain("narrowly scoped")
  })
})
