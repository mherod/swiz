import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { getGitClient } from "../src/git/client.ts"
import { initTestGitRepo } from "../src/utils/test-utils.ts"

/** Seed a temporary hook test repository with a tracked file and an initial commit. */
export async function initGitRepo(dir: string): Promise<void> {
  await initTestGitRepo(dir)
  await getGitClient().run(["config", "user.email", "test@test.com"], { cwd: dir })
  await getGitClient().run(["config", "user.name", "Test"], { cwd: dir })
  await writeFile(join(dir, ".gitkeep"), "")
  await getGitClient().run(["add", "."], { cwd: dir })
  await getGitClient().run(["commit", "-m", "init", "--no-verify"], { cwd: dir })
}
