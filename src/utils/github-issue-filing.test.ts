import { describe, expect, test } from "bun:test"
import { issueFilings } from "./github-issue-filing.ts"

const TITLE = `--title "stop-git-status: wrong" --body-file /tmp/report.md`
const repositories = (command: string) =>
  issueFilings(command).map(({ repository }) => repository ?? "inferred")

describe("issueFilings", () => {
  test.each([
    `gh issue create --repo mherod/swiz ${TITLE}`,
    `gh issue create --repo=mherod/swiz ${TITLE}`,
    `gh issue create ${TITLE} -R mherod/swiz`,
    `gh issue create -Rmherod/swiz ${TITLE}`,
    `gh issue -R mherod/swiz create ${TITLE}`,
    `gh issue new -R mherod/swiz ${TITLE}`,
    `gh issue create -R MHerod/Swiz ${TITLE}`,
    `gh issue create -R github.com/mherod/swiz ${TITLE}`,
    `gh issue create -R https://github.com/mherod/swiz.git ${TITLE}`,
    `GH_REPO=mherod/swiz gh issue create ${TITLE}`,
    `/opt/homebrew/bin/gh issue create -R mherod/swiz ${TITLE}`,
    `swiz gh issue create -R mherod/swiz ${TITLE}`,
    `swiz gh --account someone issue create -R mherod/swiz ${TITLE}`,
    `SWIZ_DIRECT=1 bun run index.ts gh issue create -R mherod/swiz ${TITLE}`,
    `bun /checkout/swiz/index.ts gh --account someone issue create -R mherod/swiz ${TITLE}`,
    `bunx swiz gh issue create -R mherod/swiz ${TITLE}`,
    `swiz cross-repo-issue --file hooks/x.ts ${TITLE} --repo mherod/swiz`,
    `swiz cross-repo-issue --file hooks/x.ts ${TITLE} -r mherod/swiz`,
    `sh "$HOME/skills/scripts/github-delivery.sh" gh issue create -R mherod/swiz ${TITLE}`,
    `sh /s/github-delivery.sh gh --account someone --incident-exit issue create -R mherod/swiz ${TITLE}`,
    `sh /s/github-delivery.sh gh --with-repo-account -- gh issue create -R mherod/swiz ${TITLE}`,
    `bun /s/gh-for-repo.mjs --account someone issue create -R mherod/swiz ${TITLE}`,
    `gh api repos/mherod/swiz/issues -f title="stop-git-status: wrong"`,
    `gh api repos/mherod/swiz/issues --input /tmp/issue.json`,
    `swiz gh api -X POST /repos/mherod/swiz/issues --raw-field title=x`,
    `cd /tmp && gh issue create -R mherod/swiz ${TITLE} | tee /tmp/out`,
    `URL=$(gh issue create -R mherod/swiz ${TITLE}); echo "$URL"`,
    `D="\${ROOT:-$HOME/skills}/scripts/github-delivery.sh"; test -f a.md && sh "$D" gh issue create -R mherod/swiz ${TITLE}`,
    `export D=/s/github-delivery.sh; sh "\${D}" gh issue create -R mherod/swiz ${TITLE}`,
    `GH="swiz gh"; $GH issue create -R mherod/swiz ${TITLE}`,
    `REPO=mherod/swiz; gh issue create -R "$REPO" ${TITLE}`,
    `export GH_REPO=mherod/swiz; gh issue create ${TITLE}`,
    `bash -lc "gh issue create -R mherod/swiz --title x"`,
    `timeout -k 5 30 gh issue create -R mherod/swiz ${TITLE}`,
    `gh issue create -R mherod/swiz --title x --body-file - <<EOF\nreport\nEOF`,
  ])("recognises %s", (command) => {
    expect(repositories(command)).toEqual(["mherod/swiz"])
  })

  test.each([
    `gh issue create ${TITLE}`,
    `swiz gh issue create ${TITLE}`,
    `swiz cross-repo-issue --file /home/me/.claude/skills/x/SKILL.md ${TITLE}`,
    `gh api "repos/{owner}/{repo}/issues" -f title=x`,
    `gh api repos/:owner/:repo/issues --method=POST`,
    `gh api graphql -f query='mutation { createIssue(input: {}) { issue { url } } }'`,
  ])("leaves the repository open in %s", (command) => {
    expect(repositories(command)).toEqual(["inferred"])
  })

  test("reports another repository as itself", () => {
    expect(repositories(`gh issue create -R someone/else ${TITLE}`)).toEqual(["someone/else"])
  })

  test("keeps the words of the filing apart from the rest of the command", () => {
    const [filing] = issueFilings(
      `gh issue list -R mherod/swiz --search stop-quality-checks; gh issue create ${TITLE}`
    )
    expect(filing?.text).toContain("stop-git-status: wrong")
    expect(filing?.text).not.toContain("stop-quality-checks")
  })

  test.each([
    "gh issue list -R mherod/swiz --search create",
    "gh issue view 5 -R mherod/swiz",
    "gh issue comment 5 -R mherod/swiz --body x",
    "gh issue close 5 -R mherod/swiz",
    "swiz issue comment 5 --body x",
    "gh pr create -R mherod/swiz --title x",
    "gh api repos/mherod/swiz/issues",
    "gh api repos/mherod/swiz/issues -X GET -f state=open",
    "gh api repos/mherod/swiz/issues/5/comments -f body=x",
    "gh api graphql -f query='query { viewer { login } }'",
    `echo "gh issue create -R mherod/swiz"`,
    "true # gh issue create -R mherod/swiz",
    "cat <<EOF\ngh issue create -R mherod/swiz\nEOF",
    "bun test index.ts gh issue create",
    `D=/s/other.sh; sh "$D" gh issue create`,
    `sh "$UNSET" gh issue create`,
    "",
  ])("ignores %s", (command) => {
    expect(issueFilings(command)).toEqual([])
  })
})
