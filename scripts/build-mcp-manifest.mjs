/**
 * Generate mcp/tools.generated.json from plugin/browser-bridge.ts so the MCP
 * server advertises exactly the tools opencode gets.
 *
 * Usage:
 *   node scripts/build-mcp-manifest.mjs          # write the manifest
 *   node scripts/build-mcp-manifest.mjs --check  # fail when it is out of date
 */
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const extensionRequire = createRequire(join(root, 'extension', 'package.json'))
const ts = extensionRequire('typescript')
const pluginSource = join(root, 'plugin', 'browser-bridge.ts')
const manifestPath = join(root, 'mcp', 'tools.generated.json')

export async function generateManifest() {
  const source = readFileSync(pluginSource, 'utf8')
  const output = ts.transpileModule(source, {
    fileName: 'browser-bridge.ts',
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      isolatedModules: true,
    },
  })
  const dir = mkdtempSync(join(tmpdir(), 'ocb-mcp-manifest-'))
  const file = join(dir, 'browser-bridge.mjs')
  try {
    writeFileSync(file, output.outputText, 'utf8')
    const moduleUrl = `${pathToFileURL(file).href}?t=${Date.now()}`
    const mod = await import(moduleUrl)
    if (typeof mod.makeTools !== 'function') throw new Error('plugin/browser-bridge.ts does not export makeTools')
    const definitions = mod.makeTools({})
    return definitions.map((definition) => ({
      name: definition.name,
      description: definition.description,
      inputSchema: definition.input,
    }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function main(argv = process.argv.slice(2)) {
  const tools = await generateManifest()
  const payload = `${JSON.stringify(tools, null, 2)}\n`
  if (argv.includes('--check')) {
    let current = ''
    try {
      // Normalize line endings so the check behaves the same on Windows checkouts.
      current = readFileSync(manifestPath, 'utf8').replace(/\r\n/g, '\n')
    } catch {
      current = ''
    }
    if (current !== payload) {
      console.error('mcp/tools.generated.json is out of date — run: node scripts/build-mcp-manifest.mjs')
      process.exitCode = 1
      return false
    }
    console.log(`mcp/tools.generated.json is up to date (${tools.length} tools)`)
    return true
  }
  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, payload, 'utf8')
  console.log(`wrote ${manifestPath} (${tools.length} tools)`)
  return true
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (entryPath && resolve(fileURLToPath(import.meta.url)) === entryPath) {
  await main()
}
