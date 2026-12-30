/**
 * dsh-doctor diagnosis engine: read-only checks returning a structured report.
 * All checks are read-only; the tool returns fix hints rather than mutating state.
 *
 * @module @jorinyang/dsh-doctor/diagnose
 */

import type { Context } from '@deepseek-ai/cordis'
import { exec, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import net from 'node:net'
import http from 'node:http'

const execFileAsync = promisify(execFile)
const execAsync = promisify(exec)

export interface DiagnosticCheck {
  kind: string
  status: 'ok' | 'fail' | 'warn'
  detail: string
  fixHint?: string
}

export interface DiagnosticReport {
  profile: string
  port: number
  dshHome: string
  checks: DiagnosticCheck[]
  passCount: number
  failCount: number
  warnCount: number
  summary: string
}

function resolveDshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

async function runVersion(cmd: string, args: string[]): Promise<string | null> {
  try {
    // exec uses the platform shell, which resolves npm global .cmd shims
    // (pnpm, dsh) on Windows. cmd and args are hardcoded here, never user
    // input, so concatenation is not an injection vector.
    const { stdout } = await execAsync(cmd + ' ' + args.join(' '), { timeout: 10000 })
    return stdout.trim()
  } catch {
    return null
  }
}

function checkPort(port: number): Promise<{ free: boolean; error?: string }> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolve({ free: false, error: 'port ' + port + ' is in use' })
      } else {
        resolve({ free: true })
      }
    })
    server.once('listening', () => {
      server.close(() => resolve({ free: true }))
    })
    server.listen(port, '127.0.0.1')
  })
}

function checkHealth(port: number): Promise<{ ok: boolean; status?: number }> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 5000 }, (res) => {
      resolve({ ok: res.statusCode === 200, status: res.statusCode })
      res.resume()
    })
    req.on('timeout', () => { req.destroy(); resolve({ ok: false }) })
    req.on('error', () => resolve({ ok: false }))
  })
}

function readPackageJson(path: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>
  } catch {
    return null
  }
}

// Only use the running host for its own profile. DSH_INSTALL_DIR is also
// exported by the npm CLI and is not by itself evidence of Desktop.
interface DesktopProfile {
  name: string
  dir?: string
  home?: string
  installAnchor?: string
  runtimeVersion?: string
  startedBundles?: readonly string[]
}

function desktopModules(anchor?: string): string[] {
  const fromShell = !process.env.DSH_PROFILE || process.env.DSH_PROFILE === 'desktop'
  const dir = anchor ? dirname(anchor) : fromShell && process.env.DSH_INSTALL_DIR
  const local = process.env.LOCALAPPDATA
  const root = dir || (local && join(local, 'Programs', 'DeepSeek Harness'))
  if (!root) return []
  // The launcher uses <runtime>/node_modules/@deepseek-ai/dsh/package.json
  // as its anchor. A standalone CLI may only know the app or runtime root.
  const paths = [join(root, 'node_modules'), join(root, 'resources', 'app.asar', 'dsh', 'node_modules')]
  if (basename(dirname(root)) === '@deepseek-ai') paths.push(dirname(dirname(root)))
  return paths
}

function desktopPort(): number | undefined {
  const url = process.env.DSH_WEB_URL
  if (!url || (process.env.DSH_PROFILE && process.env.DSH_PROFILE !== 'desktop')) return
  try {
    const { protocol, hostname, port } = new URL(url)
    if (protocol === 'http:' && (hostname === '127.0.0.1' || hostname === 'localhost') && port) return Number(port)
  } catch { /* No usable local URL; never guess a Desktop port. */ }
}

/** Resolve the running Desktop profile and listener at call time, after host startup. */
export function diagnoseInHost(ctx: Context, profile?: string, port?: number, defaultPort = 3080) {
  const current: DesktopProfile | undefined = ctx.get('profileContext')
  const target = profile?.trim() || (current?.name === 'desktop' ? 'desktop' : 'web')
  if (target !== 'desktop') return runDiagnostic(target, port ?? defaultPort)
  if (current?.name !== target) return runDiagnostic(target, port)
  return diagnose(target, port ?? ctx.get('webServer')?.port, current)
}

/** Read-only diagnosis. An unknown dynamic Desktop port is reported as 0. */
export function runDiagnostic(profile: string, port?: number): Promise<DiagnosticReport> {
  return diagnose(profile, port)
}

async function diagnose(profile: string, requestedPort?: number, host?: DesktopProfile): Promise<DiagnosticReport> {
  const desktop = profile === 'desktop'
  const port = requestedPort ?? (desktop ? desktopPort() ?? 0 : 3080)
  const dshHome = host?.home ?? resolveDshHome()
  const shellDir = desktop && process.env.DSH_PROFILE === profile ? process.env.DSH_PROFILE_DIR : undefined
  const profileDir = host?.dir ?? shellDir ?? join(dshHome, 'profiles', profile)
  const checks: DiagnosticCheck[] = []

  // 1. Environment
  if (desktop) {
    checks.push({ kind: 'env', status: 'ok', detail: 'Desktop profile' + (host?.runtimeVersion ? ' ' + host.runtimeVersion : '') + ' uses its own runtime; global CLI checks skipped' })
  } else {
    const nodeVersion = await runVersion('node', ['--version'])
    const pnpmVersion = await runVersion('pnpm', ['--version'])
    const dshVersion = await runVersion('dsh', ['--version'])

    if (nodeVersion) checks.push({ kind: 'env', status: 'ok', detail: 'Node.js ' + nodeVersion })
    else checks.push({ kind: 'env', status: 'fail', detail: 'Node.js not found in PATH', fixHint: 'Install Node.js >= 20' })
    if (pnpmVersion) checks.push({ kind: 'env', status: 'ok', detail: 'pnpm ' + pnpmVersion })
    else checks.push({ kind: 'env', status: 'fail', detail: 'pnpm not found in PATH', fixHint: 'npm install -g pnpm' })
    if (dshVersion) checks.push({ kind: 'env', status: 'ok', detail: 'DSH ' + dshVersion })
    else checks.push({ kind: 'env', status: 'fail', detail: 'dsh command unavailable', fixHint: 'npm install -g @deepseek-ai/dsh' })
  }

  // 2. DSH Home
  if (existsSync(dshHome)) {
    checks.push({ kind: 'home', status: 'ok', detail: 'DSH home exists: ' + dshHome })
    for (const dir of ['profiles', 'sessions', 'storages', 'skills', 'scripts', 'cache']) {
      const p = join(dshHome, dir)
      if (existsSync(p)) checks.push({ kind: 'home', status: 'ok', detail: 'dir exists: ' + dir })
      else checks.push({ kind: 'home', status: 'warn', detail: 'dir missing: ' + dir + ' (auto-created on first launch)' })
    }
  } else {
    checks.push({ kind: 'home', status: 'fail', detail: 'DSH home missing: ' + dshHome, fixHint: 'First dsh run auto-creates it' })
  }

  // 3. Profile structure
  if (existsSync(profileDir)) {
    checks.push({ kind: 'profile', status: 'ok', detail: 'profile dir exists: ' + profile })
    for (const f of ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'cordis.yml', 'cordis.patch.yml']) {
      const p = join(profileDir, f)
      if (existsSync(p)) checks.push({ kind: 'profile', status: 'ok', detail: 'file exists: ' + f })
      else checks.push({ kind: 'profile', status: 'fail', detail: 'file missing: ' + f, fixHint: 'Re-run dsh --profile ' + profile + ' to re-init' })
    }
    if (existsSync(join(profileDir, 'node_modules'))) checks.push({ kind: 'profile', status: 'ok', detail: 'node_modules exists' })
    else if (desktop) checks.push({ kind: 'profile', status: 'warn', detail: 'No profile node_modules; checking Desktop host bundles' })
    else checks.push({ kind: 'profile', status: 'warn', detail: 'node_modules missing', fixHint: 'Run pnpm install in profile dir' })
  } else {
    checks.push({ kind: 'profile', status: 'fail', detail: 'profile dir missing: ' + profileDir, fixHint: 'Run dsh --profile ' + profile + ' to init' })
  }

  // 4. Config syntax
  const pkgPath = join(profileDir, 'package.json')
  const pkg = readPackageJson(pkgPath)
  if (pkg === null) {
    if (existsSync(pkgPath)) checks.push({ kind: 'config', status: 'fail', detail: 'package.json JSON parse error', fixHint: 'Backup and rebuild package.json' })
  } else {
    checks.push({ kind: 'config', status: 'ok', detail: 'package.json JSON valid' })
  }

  const wsPath = join(profileDir, 'pnpm-workspace.yaml')
  if (existsSync(wsPath)) {
    const ws = readFileSync(wsPath, 'utf8')
    if (ws.includes('set this to true or false')) {
      checks.push({ kind: 'config', status: 'fail', detail: 'pnpm-workspace.yaml has allowBuilds placeholder', fixHint: 'Replace placeholder with true/false' })
    } else {
      checks.push({ kind: 'config', status: 'ok', detail: 'pnpm-workspace.yaml no allowBuilds placeholder' })
    }
  }

  // 5. Bundle dependencies
  if (pkg?.dsh?.profile?.bundles) {
    const bundles: string[] = pkg.dsh.profile.bundles
    checks.push({ kind: 'deps', status: 'warn', detail: 'declared bundles: ' + bundles.join(', ') })
    const nm = join(profileDir, 'node_modules')
    const coreBundles = new Set(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'])
    const modules = desktop ? desktopModules(host?.installAnchor) : []
    const hostVisible = modules.some(dir => existsSync(join(dir, '@deepseek-ai')))
    for (const b of bundles) {
      if (desktop && host?.startedBundles?.includes(b)) {
        checks.push({ kind: 'deps', status: 'ok', detail: 'bundle loaded by Desktop host: ' + b })
        continue
      }
      if (!desktop && coreBundles.has(b)) {
        checks.push({ kind: 'deps', status: 'ok', detail: 'core bundle (provided by global dsh): ' + b })
        continue
      }
      // Follow DSH's installation-first resolution. A manifest can declare
      // the same package even when the host supplies the active copy.
      const installedByHost = modules.some(dir => existsSync(join(dir, b)))
      const installedLocally = !installedByHost && existsSync(join(nm, b))
      if (host?.startedBundles && (installedByHost || installedLocally)) {
        // The running list was checked above. Installed packages can be
        // skipped at startup, e.g. when unsupported on the current platform.
        checks.push({ kind: 'deps', status: 'warn', detail: 'Desktop bundle installed but not started: ' + b, fixHint: 'Check list_bundles and Desktop startup diagnostics' })
      } else if (installedByHost) {
        checks.push({ kind: 'deps', status: 'ok', detail: 'bundle provided by Desktop host: ' + b })
      } else if (installedLocally) {
        checks.push({ kind: 'deps', status: 'ok', detail: 'bundle installed: ' + b })
      } else if (desktop && b.startsWith('@deepseek-ai/dsh-') && !Object.hasOwn(pkg.dependencies ?? {}, b)) {
        if (!hostVisible && !host?.startedBundles) {
          // A standalone Node process may not be able to read Electron's ASAR.
          checks.push({ kind: 'deps', status: 'warn', detail: 'Desktop bundle unverified: ' + b, fixHint: 'Check list_bundles in the running Desktop host' })
        } else {
          checks.push({ kind: 'deps', status: 'fail', detail: 'Desktop bundle missing: ' + b, fixHint: 'Check the Desktop installation and list_bundles' })
        }
      } else {
        checks.push({ kind: 'deps', status: 'fail', detail: 'bundle missing: ' + b, fixHint: 'Run pnpm install in profile dir' })
      }
    }
    const deps = pkg.dependencies as Record<string, string> | undefined
    if (deps) {
      for (const [depName, depSpec] of Object.entries(deps)) {
        if (depSpec.startsWith('link:')) {
          const target = depSpec.slice('link:'.length)
          const resolved = target.startsWith('.') ? join(profileDir, target) : target
          if (existsSync(resolved)) checks.push({ kind: 'deps', status: 'ok', detail: 'link dependency valid: ' + depName })
          else checks.push({ kind: 'deps', status: 'fail', detail: 'link dependency broken: ' + depName + ' -> ' + resolved, fixHint: 'Re-link or remove the dependency' })
        }
      }
    }
  }

  // 6. Config mount
  if (desktop) {
    checks.push({ kind: 'mount', status: 'ok', detail: 'Desktop manages configuration; CLI --dump-config skipped' })
  } else {
    try {
      const { stdout } = await execAsync('dsh --profile ' + profile + ' --dump-config', { timeout: 30000 })
      checks.push({ kind: 'mount', status: 'ok', detail: '--dump-config succeeded' })
      for (const core of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']) {
        if (stdout.includes(core)) checks.push({ kind: 'mount', status: 'ok', detail: 'core bundle mounted: ' + core })
        else checks.push({ kind: 'mount', status: 'fail', detail: 'core bundle not mounted: ' + core, fixHint: 'Check package.json dsh.profile.bundles' })
      }
    } catch (err: any) {
      checks.push({ kind: 'mount', status: 'fail', detail: '--dump-config failed: ' + (err?.message ?? String(err)), fixHint: 'Check cordis.patch.yml and bundle config' })
    }
  }

  // 7–8. Desktop already owns its listener. Do not bind it or probe 3080 by default.
  if (desktop && !port) {
    checks.push({ kind: 'port', status: 'warn', detail: 'Desktop port unknown; HTTP check skipped', fixHint: 'Run dsh_doctor in Desktop or supply its current port' })
  } else {
    if (!desktop) {
      const portResult = await checkPort(port)
      if (portResult.free) checks.push({ kind: 'port', status: 'ok', detail: 'port ' + port + ' is free' })
      else checks.push({ kind: 'port', status: 'warn', detail: portResult.error ?? 'port ' + port + ' in use', fixHint: 'Stop the occupying process or use --port' })
    }
    const health = await checkHealth(port)
    if (desktop && health.status === 401) {
      checks.push({ kind: 'health', status: 'ok', detail: 'HTTP 401 - Desktop listener reachable, authentication required' })
    } else if (health.ok) {
      checks.push({ kind: 'health', status: 'ok', detail: 'HTTP ' + health.status + ' - DSH web running' })
    } else {
      checks.push({ kind: 'health', status: 'warn', detail: 'no HTTP 200 on port ' + port, fixHint: desktop ? 'Check the current Desktop port' : 'Start DSH: dsh web' })
    }
  }

  // 9. Disk space (best-effort)
  try {
    const { execFileSync } = await import('node:child_process')
    if (process.platform === 'win32') {
      const drive = dshHome.slice(0, 2)
      const out = execFileSync('wmic', ['logicaldisk', 'where', 'DeviceID=\'' + drive + '\'', 'get', 'FreeSpace,Size', '/value'], { timeout: 10000 }).toString()
      const free = Number(out.match(/FreeSpace=(\d+)/)?.[1] ?? '0')
      const freeGB = free / 1024 ** 3
      checks.push({ kind: 'disk', status: freeGB < 1 ? 'fail' : 'ok', detail: 'disk ' + drive + ' free: ' + freeGB.toFixed(2) + ' GB', fixHint: freeGB < 1 ? 'Clean disk or migrate DSH_HOME' : undefined })
    } else {
      const { stdout } = await execFileAsync('df', ['-h', dshHome], { timeout: 10000 })
      checks.push({ kind: 'disk', status: 'ok', detail: 'disk: ' + stdout.trim().split('\n').pop() })
    }
  } catch {
    checks.push({ kind: 'disk', status: 'warn', detail: 'disk space check skipped' })
  }

  // Summary
  const passCount = checks.filter((c) => c.status === 'ok').length
  const failCount = checks.filter((c) => c.status === 'fail').length
  const warnCount = checks.filter((c) => c.status === 'warn').length
  const summary = failCount === 0
    ? 'No blocking issues found; DSH should start normally.'
    : failCount + ' blocking issue(s) found; review fix hints.'

  return { profile, port, dshHome, checks, passCount, failCount, warnCount, summary }
}
