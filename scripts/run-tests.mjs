import { spawnSync } from "node:child_process"
import { readdir } from "node:fs/promises"
import { resolve } from "node:path"

const testRoot = resolve("dist/test")
const tests = []

async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) await collect(path)
    else if (entry.isFile() && entry.name.endsWith(".test.js")) tests.push(path)
  }
}

await collect(testRoot)
tests.sort()
if (tests.length === 0) throw new Error(`No compiled tests found below ${testRoot}`)

const result = spawnSync(process.execPath, ["--test", ...tests], { stdio: "inherit" })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
