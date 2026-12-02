import { quotePosixShellArg } from "./shell-patterns.ts"

/** Add verified identity responses to a fake gh executable without changing its business responses. */
export function githubIdentityShellFixture(login = "fixture", email = "test@example.com"): string {
  const status = quotePosixShellArg(JSON.stringify({ hosts: { "github.com": [{ login }] } }))
  const profile = quotePosixShellArg(JSON.stringify({ login, id: 1 }))
  const emails = quotePosixShellArg(JSON.stringify([[{ email, verified: true }]]))
  return `
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then printf '%s\\n' ${status}; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "token" ]; then printf '%s\\n' 'fixture-credential'; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "--hostname" ]; then
  case "$4" in
    user) printf '%s\\n' ${profile}; exit 0 ;;
    user/emails*) printf '%s\\n' ${emails}; exit 0 ;;
  esac
fi
`
}
