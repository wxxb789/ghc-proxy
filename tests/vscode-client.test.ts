import type { VSCodeVersionSources } from '~/clients/vscode-client'

import path from 'node:path'
import { describe, expect, test } from 'bun:test'

import { createVSCodeVersionResolver } from '~/clients/vscode-client'

interface CommandCall {
  file: string
  args: string[]
  options: { timeout: number, windowsHide: boolean }
}

interface ProbeCalls {
  commands: CommandCall[]
  readFiles: string[]
}

function createProbeSources(): { sources: VSCodeVersionSources, calls: ProbeCalls } {
  const calls: ProbeCalls = { commands: [], readFiles: [] }
  const sources: VSCodeVersionSources = {
    fetch: async () => {
      throw new Error('offline')
    },
    execFile: async (file, args, options) => {
      calls.commands.push({ file, args, options })
      throw new Error(`missing ${file}`)
    },
    readFile: async (file) => {
      calls.readFiles.push(file)
      throw new Error(`missing ${file}`)
    },
    platform: 'linux',
    homedir: () => '/home/dev',
    env: {},
  }
  return { sources, calls }
}

function recordCommands(calls: ProbeCalls, stdout: string) {
  return async (file: string, args: string[], options: { timeout: number, windowsHide: boolean }) => {
    calls.commands.push({ file, args, options })
    return { stdout }
  }
}

describe('getVSCodeVersion probes', () => {
  test('prefers the remote pkgver over a local install', async () => {
    const { sources, calls } = createProbeSources()
    sources.fetch = async () => new Response('pkgname=visual-studio-code-bin\npkgver=1.200.0\npkgrel=1')
    sources.execFile = recordCommands(calls, '1.199.0\ncommit-hash\nx64\n')

    expect(await createVSCodeVersionResolver(sources)()).toBe('1.200.0')
    expect(calls.commands).toHaveLength(1)
  })

  test('falls back to the first semantic version reported by the command', async () => {
    const { sources, calls } = createProbeSources()
    sources.fetch = async () => new Response('pkgname=visual-studio-code-bin')
    sources.execFile = recordCommands(calls, '1.98.2\r\n9d9b9f2\r\nx64\r\n')

    expect(await createVSCodeVersionResolver(sources)()).toBe('1.98.2')
    expect(calls.readFiles).toEqual([])
  })

  test('tries the Linux commands in order before reading package files', async () => {
    const { sources, calls } = createProbeSources()
    sources.execFile = async (file, args, options) => {
      calls.commands.push({ file, args, options })
      if (file === 'code')
        throw new Error('spawn code ENOENT')
      return { stdout: '1.97.1\nabc\nx64\n' }
    }

    expect(await createVSCodeVersionResolver(sources)()).toBe('1.97.1')
    expect(calls.commands.map(call => call.file)).toEqual(['code', 'code-insiders'])
    expect(calls.commands[0]?.args).toEqual(['--version'])
    expect(calls.commands[0]?.options).toEqual({ timeout: 3000, windowsHide: true })
    expect(calls.readFiles).toEqual([])
  })

  test('tries the Windows commands and skips malformed package files', async () => {
    const { sources, calls } = createProbeSources()
    sources.platform = 'win32'
    sources.readFile = async (file) => {
      calls.readFiles.push(file)
      if (file === '/usr/share/code/resources/app/package.json')
        return '{not json'
      if (file === '/usr/share/code-insiders/resources/app/package.json')
        return '{"name":"code"}'
      if (file === '/var/lib/flatpak/app/com.visualstudio.code/current/active/files/extra/vscode/resources/app/package.json')
        return '{"version":"1.96.4"}'
      throw new Error(`missing ${file}`)
    }

    expect(await createVSCodeVersionResolver(sources)()).toBe('1.96.4')
    expect(calls.commands.map(call => call.file)).toEqual(['code.cmd', 'code-insiders.cmd', 'code'])
    expect(calls.readFiles).toEqual([
      '/usr/share/code/resources/app/package.json',
      '/usr/share/code-insiders/resources/app/package.json',
      '/var/lib/flatpak/app/com.visualstudio.code/current/active/files/extra/vscode/resources/app/package.json',
    ])
  })

  test('includes the Windows install roots from the environment', async () => {
    const { sources, calls } = createProbeSources()
    sources.platform = 'win32'
    sources.homedir = () => 'C:/Users/dev'
    sources.env = {
      'LOCALAPPDATA': 'C:/Users/dev/AppData/Local',
      'PROGRAMFILES': 'C:/Program Files',
      'PROGRAMFILES(X86)': 'C:/Program Files (x86)',
    }
    const expectedLastCandidate = path.join(
      'C:/Program Files (x86)',
      'Microsoft VS Code Insiders',
      'resources',
      'app',
      'package.json',
    )
    sources.readFile = async (file) => {
      calls.readFiles.push(file)
      if (file === expectedLastCandidate)
        return '{"version":"1.95.3"}'
      throw new Error(`missing ${file}`)
    }

    expect(await createVSCodeVersionResolver(sources)()).toBe('1.95.3')
    expect(calls.readFiles).toHaveLength(7 + 3 * 4)
    expect(calls.readFiles.at(-1)).toBe(expectedLastCandidate)
    expect(calls.readFiles).toContain(
      path.join('C:/Users/dev', 'Applications', 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'package.json'),
    )
  })

  test('uses the bundled fallback when every probe fails', async () => {
    const { sources, calls } = createProbeSources()

    expect(await createVSCodeVersionResolver(sources)()).toBe('1.104.3')
    expect(calls.commands.map(call => call.file)).toEqual(['code', 'code-insiders'])
    expect(calls.readFiles).toHaveLength(7)
  })
})
