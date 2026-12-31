import type { DiagnosticCheck } from "../types.ts"
import { agentBinaryAndSettingsCheck } from "./agent-binary-and-settings.ts"
import { agentConfigSyncCheck } from "./agent-config-sync.ts"
import { bunRuntimeCheck } from "./bun-runtime.ts"
import { cleanupLaunchAgentCheck } from "./cleanup-launch-agent.ts"
import { codexHookSourcesCheck } from "./codex-hook-sources.ts"
import { codexMemoryCheck } from "./codex-memory.ts"
import { codexPluginTimeoutCheck } from "./codex-plugin-timeout.ts"
import { configScriptsCheck } from "./config-scripts.ts"
import { daemonLaunchAgentEnvCheck } from "./daemon-launch-agent-env.ts"
import { diskSpaceCheck } from "./disk-space.ts"
import { enforcementCheck } from "./enforcement.ts"
import { gateRequiredSkillsCheck } from "./gate-required-skills.ts"
import { ghAuthCheck } from "./gh-auth.ts"
import { hookScriptsCheck } from "./hook-scripts.ts"
import { invalidSkillEntriesCheck } from "./invalid-skill-entries.ts"
import { manifestPathsCheck } from "./manifest-paths.ts"
import { pluginCacheCheck } from "./plugin-cache.ts"
import { scriptPermissionsCheck } from "./script-permissions.ts"
import { shellShimCheck } from "./shell-shim.ts"
import { skillConflictsCheck } from "./skill-conflicts.ts"
import { splitTaskStoresCheck } from "./split-task-stores.ts"
import { swizSettingsCheck } from "./swiz-settings.ts"
import { ttsBackendCheck } from "./tts-backend.ts"

/** All pluggable diagnostic checks. Order determines display order. */
export const DIAGNOSTIC_CHECKS: DiagnosticCheck[] = [
  bunRuntimeCheck,
  diskSpaceCheck,
  ghAuthCheck,
  ttsBackendCheck,
  daemonLaunchAgentEnvCheck,
  cleanupLaunchAgentCheck,
  agentBinaryAndSettingsCheck,
  hookScriptsCheck,
  manifestPathsCheck,
  configScriptsCheck,
  scriptPermissionsCheck,
  shellShimCheck,
  agentConfigSyncCheck,
  codexHookSourcesCheck,
  codexPluginTimeoutCheck,
  enforcementCheck,
  codexMemoryCheck,
  gateRequiredSkillsCheck,
  skillConflictsCheck,
  invalidSkillEntriesCheck,
  pluginCacheCheck,
  swizSettingsCheck,
  splitTaskStoresCheck,
]
