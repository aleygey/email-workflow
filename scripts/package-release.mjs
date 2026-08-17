import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
const version = String(manifest.version)
const target = resolve(root, "release", `email-workflow-v${version}`)
const excludedConnectorNames = new Set(["bin", "obj", "publish", "state", "exports", "connector.json"])

await rm(resolve(root, "release"), { recursive: true, force: true })
await mkdir(target, { recursive: true })
for (const item of ["dist", "migrations", "public", "docs", "connector", "examples", "scripts"]) {
  await cp(resolve(root, item), resolve(target, item), {
    recursive: true,
    filter: item === "connector" ? includeConnectorReleaseFile : undefined,
  })
}
for (const item of ["package.json", "package-lock.json", "global.json", "README.md", "CHANGELOG.md", "SECURITY.md", "LICENSE", ".env.example", "config.example.json"]) {
  await cp(resolve(root, item), resolve(target, item))
}
await writeFile(resolve(target, "VERSION"), `${version}\n`)
console.log(target)

function includeConnectorReleaseFile(source) {
  const name = basename(source).toLocaleLowerCase()
  return !excludedConnectorNames.has(name)
}
