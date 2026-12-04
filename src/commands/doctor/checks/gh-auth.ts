import { GhCallLimitReached } from "../../../gh-call-window.ts"
import { githubIdentities } from "../../../github-identity.ts"
import type { DiagnosticCheck } from "../types.ts"
import { whichExists } from "../utils.ts"

export const ghAuthCheck: DiagnosticCheck = {
  name: "gh-auth",
  async run() {
    const ghPath = await whichExists("gh")
    if (!ghPath) {
      return {
        name: "GitHub CLI auth",
        status: "warn",
        detail: "gh not installed — some hooks require it",
      }
    }

    try {
      const account = await githubIdentities.resolve([], {
        cwd: process.cwd(),
        signal: AbortSignal.timeout(4_000),
      })
      return {
        name: "GitHub CLI auth",
        status: "pass",
        detail: `${account.host}/${account.login} for ${account.email}`,
      }
    } catch (error) {
      if (error instanceof GhCallLimitReached) return []
      return {
        name: "GitHub CLI auth",
        status: "fail",
        detail: error instanceof Error ? error.message : "GitHub identity verification failed",
      }
    }
  },
}
