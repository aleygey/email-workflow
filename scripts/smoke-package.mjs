import { execFile } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const run = promisify(execFile)
const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const temporary = await mkdtemp(join(tmpdir(), "mailflow-package-smoke-"))
const npm = process.platform === "win32" ? "npm.cmd" : "npm"
const npmEnvironment = { ...process.env, NPM_CONFIG_CACHE: resolve(temporary, "npm-cache") }

try {
  let archive = process.argv[2] ? resolve(process.argv[2]) : undefined
  if (!archive) {
    const packed = await run(npm, ["pack", "--json", "--pack-destination", temporary], {
      cwd: root,
      env: npmEnvironment,
      maxBuffer: 10 * 1024 * 1024,
    })
    const manifest = JSON.parse(packed.stdout)
    archive = resolve(temporary, manifest[0].filename)
  }

  const installation = resolve(temporary, "installed")
  await mkdir(installation)
  await run(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", archive], {
    cwd: temporary,
    env: npmEnvironment,
    maxBuffer: 10 * 1024 * 1024,
  })
  const packageRoot = resolve(temporary, "node_modules", "@aleygey", "email-workflow")
  for (const path of [
    "dist/src/cli.js",
    "dist/src/mcp/cli.js",
    "dist/src/legacy/cli.js",
    "migrations/001_initial.sql",
    "migrations/005_connector_command_schedule.sql",
    "public/index.html",
    "examples/opencode-mailflow-complete.json",
    "docs/operations.md",
    "SECURITY.md",
    "CHANGELOG.md",
  ]) await access(resolve(packageRoot, path))

  const version = JSON.parse(await readFile(resolve(packageRoot, "package.json"), "utf8")).version
  const binDirectory = resolve(temporary, "node_modules", ".bin")
  const launch = async (name, arguments_) => process.platform === "win32"
    ? run("cmd.exe", ["/d", "/s", "/c", resolve(binDirectory, `${name}.cmd`), ...arguments_], { cwd: installation })
    : run(process.execPath, [resolve(binDirectory, name), ...arguments_], { cwd: installation })
  const cli = await launch("mailflow", ["version"])
  if (cli.stdout.trim() !== version) throw new Error(`CLI version ${cli.stdout.trim()} does not match package ${version}`)
  const mcpHelp = await launch("mailflow-mcp", ["--help"])
  if (!/Usage:/u.test(mcpHelp.stdout)) throw new Error("Installed mailflow-mcp launcher did not print help")
  const legacyHelp = await launch("mailflow-migrate-win-console", ["--help"])
  if (!/Usage:/u.test(legacyHelp.stdout)) throw new Error("Installed legacy migration launcher did not print help")
  process.stdout.write(`[package-smoke] installed and verified ${archive}\n`)
} finally {
  await rm(temporary, { recursive: true, force: true })
}
