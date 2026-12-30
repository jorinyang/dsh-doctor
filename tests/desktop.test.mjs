import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { apply, runDiagnostic } from '../lib/index.js'

const cli = fileURLToPath(new URL('../lib/cli.bundle.js', import.meta.url))
const bundles = [
  '@deepseek-ai/dsh-desktop-host',
  '@deepseek-ai/dsh-experimental-voice-input-bundle',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-experimental-forge-bundle',
]

function fixture(t, name = 'desktop', extra = [], dependencies = {}) {
  const home = mkdtempSync(join(tmpdir(), 'doctor-'))
  const dir = join(home, 'profiles', name)
  const env = ['DSH_HOME', 'DSH_INSTALL_DIR', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_WEB_URL', 'LOCALAPPDATA', 'PATH']
  const original = new Map(env.map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  // Never run dsh, pnpm or disk utilities from the developer's machine.
  for (const key of env) delete process.env[key]
  process.env.PATH = join(home, 'bin')
  process.env.DSH_HOME = home
  process.env.LOCALAPPDATA = home
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    dsh: { profile: { bundles: [...bundles, ...extra] } }, dependencies,
  }))
  for (const file of ['pnpm-workspace.yaml', 'pnpm-lock.yaml', 'cordis.yml', 'cordis.patch.yml']) {
    writeFileSync(join(dir, file), '')
  }
  return { home, dir, name }
}

async function listener(t, status) {
  const server = createServer((req, res) => {
    assert.equal(req.url, '/')
    res.writeHead(status).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return server.address().port
}

// Exercise the packaged tool and Cordis service through their registration path.
function plugin(profileContext, webServer) {
  const services = { profileContext, webServer }
  const tools = {}
  apply({
    get: name => services[name],
    tools: { register: tool => { tools[tool.name] = tool } },
    provide: (name, service) => { services[name] = service },
    effect: fn => fn(),
    on: () => () => {},
  }, { defaultPort: 3080 })
  return { tool: tools.dsh_doctor, service: services['dsh-doctor'] }
}

test('issue #1: Desktop tool uses its running bundles and dynamic port without any global CLI', async t => {
  const profile = fixture(t)
  const webServer = {}
  const { tool, service } = plugin({ ...profile, startedBundles: bundles }, webServer)
  webServer.port = await listener(t, 401)
  const report = await tool.execute({ profile: 'desktop' }, {})
  assert.equal(report.failCount, 0)
  assert.equal(report.port, webServer.port)
  assert.equal(report.checks.filter(c => c.detail.includes('bundle loaded by Desktop')).length, 5)
  assert.ok(report.checks.some(c => c.kind === 'health' && c.status === 'ok' && c.detail.includes('401')))
  assert.ok(!report.checks.some(c => c.fixHint?.includes('pnpm install') || c.detail.includes('in use')))
  assert.equal((await service.diagnose()).port, webServer.port)
  const other = await listener(t, 500)
  const override = await tool.execute({ port: other }, {})
  assert.equal(override.port, other)
  assert.equal(override.checks.find(c => c.kind === 'health').status, 'warn')
})

test('Desktop resolves sibling packages from the install anchor and reports a genuinely missing bundle', async t => {
  const profile = fixture(t)
  const modules = join(profile.home, 'app.asar', 'dsh', 'node_modules')
  const installAnchor = join(modules, '@deepseek-ai', 'dsh', 'package.json')
  for (const name of bundles.slice(1)) mkdirSync(join(modules, name), { recursive: true })
  const { service } = plugin({ ...profile, installAnchor })
  const report = await service.diagnose('desktop')
  assert.equal(report.failCount, 1)
  assert.ok(report.checks.some(c => c.status === 'fail' && c.detail.includes(bundles[0])))
  assert.equal(report.checks.filter(c => c.detail.includes('provided by Desktop')).length, 4)
  assert.equal(report.port, 0)
  assert.equal(report.checks.some(c => c.kind === 'health'), false)
})

test('standalone CLI handles the Windows app layout, local shell URL and HTTP 200', async t => {
  const { home } = fixture(t)
  const modules = join(home, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules')
  for (const name of bundles) mkdirSync(join(modules, name), { recursive: true })
  const port = await listener(t, 200)
  process.env.DSH_WEB_URL = 'http://127.0.0.1:' + port + '/'
  const { stdout } = await promisify(execFile)(process.execPath, [cli, '--profile', 'desktop'])
  assert.equal(stdout.match(/bundle provided by Desktop/g)?.length, 5)
  assert.ok(stdout.includes('port: ' + port))
  assert.match(stdout, /HTTP 200/)
  assert.match(stdout, /0 fail/)
})

test('DSH_INSTALL_DIR may point at the runtime root or the scoped dsh package', async t => {
  const { home } = fixture(t)
  const root = join(home, 'runtime')
  for (const name of bundles) mkdirSync(join(root, 'node_modules', name), { recursive: true })
  for (const dir of [root, join(root, 'node_modules', '@deepseek-ai', 'dsh')]) {
    process.env.DSH_INSTALL_DIR = dir
    const report = await runDiagnostic('desktop')
    assert.equal(report.failCount, 0)
    assert.equal(report.checks.filter(c => c.detail.includes('provided by Desktop')).length, 5)
  }
})

test('the installation can supply a bundle also listed in profile dependencies', async t => {
  const { home } = fixture(t, 'desktop', [], { [bundles[0]]: '0.3.0-rc.4' })
  process.env.DSH_INSTALL_DIR = join(home, 'runtime')
  for (const name of bundles) mkdirSync(join(process.env.DSH_INSTALL_DIR, 'node_modules', name), { recursive: true })
  const report = await runDiagnostic('desktop')
  assert.equal(report.failCount, 0)
  assert.equal(report.checks.filter(c => c.detail.includes('provided by Desktop')).length, 5)
})

test('a package present on disk but absent from the startup list is flagged for review', async t => {
  const profile = fixture(t)
  mkdirSync(join(profile.dir, 'node_modules', bundles[0]), { recursive: true })
  const { tool } = plugin({ ...profile, startedBundles: bundles.slice(1) })
  const report = await tool.execute({ profile: 'desktop' }, {})
  assert.equal(report.failCount, 0)
  assert.ok(report.checks.some(c => c.status === 'warn' && c.detail.includes('not started') && c.detail.includes(bundles[0])))
})

test('an unreadable Desktop host cannot hide missing profile dependencies or broken links', async t => {
  const local = '@deepseek-ai/dsh-user-installed'
  const extra = '@example/plugin'
  fixture(t, 'desktop', [local, extra], { [local]: '1.0.0', broken: 'link:./missing' })
  process.env.DSH_WEB_URL = 'http://example.invalid:1234/'
  const report = await runDiagnostic('desktop')
  assert.equal(report.port, 0)
  assert.equal(report.checks.filter(c => c.status === 'warn' && c.detail.includes('unverified')).length, 5)
  assert.equal(report.failCount, 3)
  for (const name of [local, extra, 'link dependency broken']) {
    assert.ok(report.checks.some(c => c.status === 'fail' && c.detail.includes(name)))
  }
})

test('an explicit web profile retains CLI, mount, missing bundle and HTTP checks even inside Desktop', async t => {
  const { home } = fixture(t, 'web')
  process.env.DSH_INSTALL_DIR = join(home, 'runtime')
  for (const name of bundles) mkdirSync(join(process.env.DSH_INSTALL_DIR, 'node_modules', name), { recursive: true })
  const { tool } = plugin({ name: 'desktop', startedBundles: bundles })
  const report = await tool.execute({ profile: 'web', port: await listener(t, 401) }, {})
  for (const name of ['dsh command unavailable', '--dump-config failed', ...bundles]) {
    assert.ok(report.checks.some(c => c.status === 'fail' && c.detail.includes(name)))
  }
  assert.equal(report.checks.find(c => c.kind === 'health').status, 'warn')
})
