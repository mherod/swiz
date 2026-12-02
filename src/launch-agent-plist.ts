/** Shared XML rendering for persistent and temporary user LaunchAgents. */
export type PlistValue = string | number | boolean | string[] | Record<string, string>

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

function plistValue(value: PlistValue): string {
  if (typeof value === "string") return `<string>${escapeXml(value)}</string>`
  if (typeof value === "number") return `<integer>${value}</integer>`
  if (typeof value === "boolean") return value ? "<true/>" : "<false/>"
  if (Array.isArray(value)) return `<array>${value.map(plistValue).join("\n")}</array>`
  return `<dict>${plistEntries(value)}</dict>`
}

function plistEntries(config: Record<string, PlistValue>): string {
  return Object.entries(config)
    .map(([key, value]) => `<key>${escapeXml(key)}</key>\n${plistValue(value)}`)
    .join("\n")
}

export function renderLaunchAgentPlist(config: Record<string, PlistValue>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${plistEntries(config)}
</dict></plist>\n`
}
