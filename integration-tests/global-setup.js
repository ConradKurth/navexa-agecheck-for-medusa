// Makes the fixture apps resolve the plugin by its package name, as a merchant's app does after
// `npm install @navexa/agecheck-medusa`: integration-tests/node_modules/@navexa/agecheck-medusa ->
// the repo root (its package.json exports point at the built plugin, so `npm run build` runs first).
const fs = require("fs")
const path = require("path")

module.exports = async () => {
  const root = path.resolve(__dirname, "..")
  if (!fs.existsSync(path.join(root, ".medusa/server/src/index.js"))) {
    throw new Error("The plugin is not built: run `npm run build` before the integration suite.")
  }
  const scope = path.join(__dirname, "node_modules", "@navexa")
  fs.mkdirSync(scope, { recursive: true })
  const link = path.join(scope, "agecheck-medusa")
  try {
    fs.unlinkSync(link)
  } catch {}
  fs.symlinkSync(path.relative(scope, root), link, "dir")
}
