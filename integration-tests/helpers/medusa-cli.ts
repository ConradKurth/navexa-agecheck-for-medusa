// Runs the fixture app through the Medusa CLI in its own processes, as a store's deploy does
// (mode-off.spec boots the store with mode "off" this way before the suite's own boot).
import { spawn, type ChildProcess } from "child_process"
import { createServer } from "net"
import path from "path"

export const APP = path.join(__dirname, "../app")

function cliEnv(env: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, NODE_OPTIONS: "", MEDUSA_DISABLE_TELEMETRY: "true", ...env }
}

function collect(child: ChildProcess): () => string {
  let output = ""
  child.stdout?.on("data", (d) => (output = (output + d).slice(-20000)))
  child.stderr?.on("data", (d) => (output = (output + d).slice(-20000)))
  return () => output
}

/** `medusa <args>` in the fixture app; rejects with its output when it fails. */
export function medusaCli(args: string[], env: Record<string, string>): Promise<void> {
  const cli = require.resolve("@medusajs/cli/cli.js")
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: APP, env: cliEnv(env), stdio: ["ignore", "pipe", "pipe"] })
    const output = collect(child)
    child.on("error", reject)
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`medusa ${args.join(" ")} exited ${code}:\n${output()}`))))
  })
}

/** A free local TCP port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port
      srv.close(() => resolve(port))
    })
  })
}

/**
 * `medusa start` in the fixture app (worker mode shared: routes, subscribers and jobs in one
 * process), resolved once /health answers. `stop` ends it and waits for the exit.
 */
export async function startMedusa(port: number, env: Record<string, string>): Promise<{ url: string; stop: () => Promise<void>; output: () => string }> {
  const cli = require.resolve("@medusajs/cli/cli.js")
  const child = spawn(process.execPath, [cli, "start", "--port", String(port)], { cwd: APP, env: cliEnv(env), stdio: ["ignore", "pipe", "pipe"] })
  const output = collect(child)
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.race([exited, new Promise((r) => setTimeout(r, 10000))])
    if (child.exitCode === null) child.kill("SIGKILL")
  }
  const url = `http://localhost:${port}`
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`medusa start exited ${child.exitCode}:\n${output()}`)
    try {
      if ((await fetch(`${url}/health`)).ok) return { url, stop, output }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  await stop()
  throw new Error(`medusa start did not answer /health:\n${output()}`)
}
