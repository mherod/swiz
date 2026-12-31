import { describe, expect, test } from "bun:test"
import { findInPlaceEditor } from "./in-place-edits.ts"

describe("findInPlaceEditor", () => {
  test.each([
    ["sed", `sed -i '' 's/a/b/' README.md`],
    ["sed", `sed -i.bak 's/a/b/' README.md`],
    ["sed", `sed -Ei 's/a/b/' README.md`],
    ["sed", `sed -I '' 's/a/b/' README.md`],
    ["sed", `sed 's/a/b/' --in-place=.bak README.md`],
    ["sed", `sed -e 's/a/b/' -i README.md`],
    ["sed", `/usr/bin/sed -i '' 's/a/b/' README.md`],
    ["sed", `gsed -i 's/a/b/' README.md`],
    ["sed", `rg -l foo | xargs sed -i '' 's/a/b/'`],
    ["sed", `rg -l foo | xargs -0 -I{} sed -i '' 's/a/b/' {}`],
    ["sed", `find . -name '*.md' -exec sed -i '' 's/a/b/' {} +`],
    ["sed", `for f in *.md; do sed -i '' 's/a/b/' "$f"; done`],
    ["sed", `for f in *.md\ndo\n  sed -i '' 's/a/b/' "$f"\ndone`],
    ["sed", `bash -c "sed -i '' s/a/b/ README.md"`],
    ["perl", `perl -pi -e 's/a/b/' README.md`],
    ["perl", `perl -i -pe 's/a/b/' README.md`],
    ["perl", `perl -0777 -i.bak -pe 's/a/b/' README.md`],
    ["perl", `perl -Mstrict -pi -e 's/a/b/' README.md`],
    ["ruby", `ruby -pi -e 'gsub("a", "b")' README.md`],
    ["ruby", `ruby -i -pe 'gsub("a", "b")' README.md`],
    ["awk", `gawk -i inplace '{ print }' README.md`],
  ])("finds %s in `%s`", (editor, command) => {
    expect(findInPlaceEditor(command)).toBe(editor)
  })

  test.each([
    `sed -n '1,10p' README.md`,
    `sed 's/-i/x/' README.md`,
    `sed -e '-i' README.md`,
    `sed -E 's/a/b/' README.md | head -20`,
    `rg -l foo | xargs sed -n '1,5p'`,
    `rg -i 'sed -i' docs`,
    `echo "never use sed -i"`,
    `git commit -m "block sed -i and perl -pi"`,
    `cat <<'EOF'\nsed -i '' x README.md\nEOF`,
    `perl -Mstrict -e 'print 1'`,
    `perl report.pl -i README.md`,
    `ruby -rfileutils -e 'puts 1'`,
    `awk '{ print $1 }' README.md`,
  ])("leaves out `%s`", (command) => {
    expect(findInPlaceEditor(command)).toBeNull()
  })
})
