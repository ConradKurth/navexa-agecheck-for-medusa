// Checks what `npm pack` puts in the published package (port of the forecasting repo's
// medusa-navexa-plugin/scripts/check-pack.mjs, CYC-2154, plus required-file and exports checks).
// The package is public, so it may hold only the built plugin (.medusa/server) plus package.json,
// README.md and LICENSE: a source map would carry the TypeScript source, and a spec, test or
// build-info file is never needed at runtime. It must also hold every file a host resolves:
// the main entry and its types, the opt-in hook module, the module, the admin bundle (Medusa
// loads admin extensions only when exports["./admin"] resolves) and the migrations.
//
//   npm pack --json > pack.json && node scripts/check-pack.mjs pack.json [package.tgz]
//
// With a tarball path it also lists the tarball itself (tar -tzf) and compares.
import { readFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"

const ALWAYS = new Set(["package.json", "README.md", "LICENSE"])
const NEVER = /\.(map|tsbuildinfo)$|\.spec\.(js|d\.ts)$|(^|\/)__tests__\//

/** Files every release must carry. */
export const REQUIRED = [
  "package.json",
  "README.md",
  "LICENSE",
  ".medusa/server/src/index.js",
  ".medusa/server/src/index.d.ts",
  ".medusa/server/src/hooks/complete-cart.js",
  ".medusa/server/src/hooks/complete-cart.d.ts",
  ".medusa/server/src/modules/navexa_agecheck/index.js",
  ".medusa/server/src/modules/navexa_agecheck/service.js",
  ".medusa/server/src/api/middlewares.js",
  ".medusa/server/src/api/webhooks/agecheck/route.js",
  ".medusa/server/src/api/store/carts/[id]/agecheck/start/route.js",
  ".medusa/server/src/api/store/carts/[id]/agecheck/refresh/route.js",
  ".medusa/server/src/api/admin/orders/[id]/agecheck/route.js",
  ".medusa/server/src/subscribers/agecheck-order-placed.js",
  ".medusa/server/src/subscribers/agecheck-shipment-created.js",
  ".medusa/server/src/jobs/agecheck-release-sweep.js",
  ".medusa/server/src/jobs/agecheck-report-shipments.js",
  ".medusa/server/src/admin/index.mjs",
  ".medusa/server/src/admin/index.js",
]

/** The paths that must not be in the published package. */
export function unexpectedFiles(paths) {
  return paths.filter((p) => !ALWAYS.has(p) && !(p.startsWith(".medusa/server/") && !NEVER.test(p)))
}

/** Required files the package lacks; a migration under the module is required too. */
export function missingFiles(paths) {
  const have = new Set(paths)
  const missing = REQUIRED.filter((p) => !have.has(p))
  if (!paths.some((p) => /^\.medusa\/server\/src\/modules\/navexa_agecheck\/migrations\/Migration\d+\.js$/.test(p))) {
    missing.push(".medusa/server/src/modules/navexa_agecheck/migrations/Migration*.js")
  }
  return missing
}

/** Every concrete (non-wildcard) export target that is not in the package. */
export function unresolvedExports(pkg, paths) {
  const have = new Set(paths)
  const targets = []
  const walk = (value) => {
    if (typeof value === "string") targets.push(value)
    else if (value && typeof value === "object") Object.values(value).forEach(walk)
  }
  for (const [key, value] of Object.entries(pkg.exports ?? {})) {
    if (key.includes("*")) continue
    walk(value)
  }
  return targets.map((t) => t.replace(/^\.\//, "")).filter((t) => !t.includes("*") && !have.has(t))
}

/** The file paths in `npm pack --json` output. */
export function packedPaths(packJson) {
  const entries = JSON.parse(packJson)
  if (!Array.isArray(entries) || entries.length !== 1 || !Array.isArray(entries[0].files)) {
    throw new Error("expected the output of `npm pack --json` for one package")
  }
  return entries[0].files.map((f) => f.path)
}

/** The file paths inside a packed tarball (package/ prefix removed). */
export function tarballPaths(tgz) {
  return execFileSync("tar", ["-tzf", tgz], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line && !line.endsWith("/"))
    .map((line) => line.replace(/^package\//, ""))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = packedPaths(readFileSync(process.argv[2], "utf8"))
  const root = path.dirname(fileURLToPath(import.meta.url))
  const pkg = JSON.parse(readFileSync(path.join(root, "..", "package.json"), "utf8"))
  const problems = []
  const bad = unexpectedFiles(paths)
  if (bad.length) problems.push(`Unexpected files in the package:\n  ${bad.join("\n  ")}`)
  const missing = missingFiles(paths)
  if (missing.length) problems.push(`Missing from the package (run npm run build first):\n  ${missing.join("\n  ")}`)
  const unresolved = unresolvedExports(pkg, paths)
  if (unresolved.length) problems.push(`package.json exports point at files the package lacks:\n  ${unresolved.join("\n  ")}`)
  if (process.argv[3]) {
    const inTar = tarballPaths(process.argv[3]).sort()
    const listed = [...paths].sort()
    if (JSON.stringify(inTar) !== JSON.stringify(listed)) problems.push("The tarball's files differ from npm pack's list")
  }
  if (problems.length) {
    console.error(problems.join("\n"))
    process.exit(1)
  }
  console.log(`${paths.length} files, all expected; required files and exports present`)
}
