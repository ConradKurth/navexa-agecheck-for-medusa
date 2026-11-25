import { test } from "node:test"
import assert from "node:assert/strict"
import { missingFiles, packedPaths, REQUIRED, unexpectedFiles, unresolvedExports } from "./check-pack.mjs"

test("only the built plugin and the three root files are expected", () => {
  assert.deepEqual(
    unexpectedFiles([
      "package.json",
      "README.md",
      "LICENSE",
      ".medusa/server/src/index.js",
      ".medusa/server/src/index.js.map",
      ".medusa/server/src/lib/__tests__/x.unit.spec.js",
      ".medusa/server/src/lib/a.spec.js",
      ".medusa/server/tsconfig.tsbuildinfo",
      "src/index.ts",
    ]),
    [
      ".medusa/server/src/index.js.map",
      ".medusa/server/src/lib/__tests__/x.unit.spec.js",
      ".medusa/server/src/lib/a.spec.js",
      ".medusa/server/tsconfig.tsbuildinfo",
      "src/index.ts",
    ]
  )
})

test("required files and a migration must be present", () => {
  const complete = [...REQUIRED, ".medusa/server/src/modules/navexa_agecheck/migrations/Migration20261125000000.js"]
  assert.deepEqual(missingFiles(complete), [])
  assert.ok(missingFiles(REQUIRED).some((p) => p.includes("migrations")))
  assert.ok(missingFiles(complete.filter((p) => !p.includes("admin/index.mjs"))).includes(".medusa/server/src/admin/index.mjs"))
})

test("concrete exports must resolve; wildcard exports are skipped", () => {
  const pkg = {
    exports: {
      ".": { types: "./.medusa/server/src/index.d.ts", default: "./.medusa/server/src/index.js" },
      "./admin": { import: "./.medusa/server/src/admin/index.mjs" },
      "./*": "./.medusa/server/src/*.js",
    },
  }
  assert.deepEqual(unresolvedExports(pkg, [".medusa/server/src/index.js", ".medusa/server/src/index.d.ts"]), [
    ".medusa/server/src/admin/index.mjs",
  ])
})

test("packedPaths reads npm pack --json", () => {
  assert.deepEqual(packedPaths(JSON.stringify([{ files: [{ path: "a" }, { path: "b" }] }])), ["a", "b"])
  assert.throws(() => packedPaths("[]"))
})
