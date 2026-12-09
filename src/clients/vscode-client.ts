import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'

const FALLBACK = '1.104.3'
const execFileAsync = promisify(execFile)
const NEWLINE_RE = /\r?\n/
const SEMVER_RE = /^\d+\.\d+\.\d+$/
const PKGVER_RE = /pkgver=([0-9.]+)/
const REMOTE_VERSION_URL = 'https://aur.archlinux.org/cgit/aur.git/plain/PKGBUILD?h=visual-studio-code-bin'

/**
 * Environment the version probes run against. Production uses the real
 * process; tests replace individual probes to exercise the fallback order.
 */
export interface VSCodeVersionSources {
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  execFile: (file: string, args: string[], options: { timeout: number, windowsHide: boolean }) => Promise<{ stdout: string }>
  readFile: (file: string, encoding: 'utf8') => Promise<string>
  platform: NodeJS.Platform
  homedir: () => string
  env: NodeJS.ProcessEnv
}

function defaultSources(): VSCodeVersionSources {
  return {
    fetch: (input, init) => fetch(input, init),
    execFile: execFileAsync,
    readFile: (file, encoding) => fs.readFile(file, encoding),
    platform: process.platform,
    homedir: () => os.homedir(),
    env: process.env,
  }
}

function extractVersion(text: string): string | undefined {
  const versionLine = text
    .split(NEWLINE_RE)
    .map(line => line.trim())
    .find(line => SEMVER_RE.test(line))

  return versionLine || undefined
}

export function createVSCodeVersionResolver(
  overrides: Partial<VSCodeVersionSources> = {},
): () => Promise<string> {
  const sources = { ...defaultSources(), ...overrides }

  async function getRemoteVSCodeVersion(): Promise<string | undefined> {
    const controller = new AbortController()
    const timeout = setTimeout(() => {
      controller.abort()
    }, 5000)

    try {
      const response = await sources.fetch(REMOTE_VERSION_URL, {
        signal: controller.signal,
      })

      const pkgbuild = await response.text()
      return pkgbuild.match(PKGVER_RE)?.[1]
    }
    catch {
      return undefined
    }
    finally {
      clearTimeout(timeout)
    }
  }

  async function getVSCodeVersionFromCommand(): Promise<string | undefined> {
    const commands = sources.platform === 'win32'
      ? ['code.cmd', 'code-insiders.cmd', 'code']
      : ['code', 'code-insiders']

    for (const command of commands) {
      try {
        const result = await sources.execFile(command, ['--version'], {
          timeout: 3000,
          windowsHide: true,
        })
        const version = extractVersion(result.stdout)
        if (version) {
          return version
        }
      }
      catch {
        continue
      }
    }

    return undefined
  }

  function getVSCodePackageJsonCandidates(): string[] {
    const homeDirectory = sources.homedir()
    const candidates = new Set<string>([
      '/usr/share/code/resources/app/package.json',
      '/usr/share/code-insiders/resources/app/package.json',
      '/var/lib/flatpak/app/com.visualstudio.code/current/active/files/extra/vscode/resources/app/package.json',
      '/Applications/Visual Studio Code.app/Contents/Resources/app/package.json',
      '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/package.json',
      path.join(homeDirectory, 'Applications', 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'package.json'),
      path.join(homeDirectory, 'Applications', 'Visual Studio Code - Insiders.app', 'Contents', 'Resources', 'app', 'package.json'),
    ])

    const windowsRoots = [
      sources.env.LOCALAPPDATA,
      sources.env.PROGRAMFILES,
      sources.env['PROGRAMFILES(X86)'],
    ].filter((value): value is string => Boolean(value))

    for (const root of windowsRoots) {
      candidates.add(
        path.join(root, 'Programs', 'Microsoft VS Code', 'resources', 'app', 'package.json'),
      )
      candidates.add(
        path.join(root, 'Programs', 'Microsoft VS Code Insiders', 'resources', 'app', 'package.json'),
      )
      candidates.add(
        path.join(root, 'Microsoft VS Code', 'resources', 'app', 'package.json'),
      )
      candidates.add(
        path.join(root, 'Microsoft VS Code Insiders', 'resources', 'app', 'package.json'),
      )
    }

    return [...candidates]
  }

  async function getVSCodeVersionFromPackageJson(): Promise<string | undefined> {
    for (const candidate of getVSCodePackageJsonCandidates()) {
      try {
        const parsed = JSON.parse(await sources.readFile(candidate, 'utf8')) as { version?: string }
        if (parsed.version) {
          return parsed.version
        }
      }
      catch {
        continue
      }
    }

    return undefined
  }

  async function getLocalVSCodeVersion(): Promise<string | undefined> {
    return (
      await getVSCodeVersionFromCommand()
      ?? await getVSCodeVersionFromPackageJson()
    )
  }

  return async function resolveVSCodeVersion() {
    const [remoteVersion, localVersion] = await Promise.all([
      getRemoteVSCodeVersion(),
      getLocalVSCodeVersion(),
    ])

    return remoteVersion ?? localVersion ?? FALLBACK
  }
}

const resolveVSCodeVersion = createVSCodeVersionResolver()

export async function getVSCodeVersion() {
  return resolveVSCodeVersion()
}
