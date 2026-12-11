import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function canonicalizePath(value: string): string {
  return realpathSync.native(value)
}

export function resolveRepoRootFrom(metaUrl: string, levelsUp = 1): string {
  const file = canonicalizePath(fileURLToPath(metaUrl))
  let directory = path.dirname(file)
  for (let level = 0; level < levelsUp; level += 1)
    directory = path.dirname(directory)
  return directory
}

export function isDirectRun(metaUrl: string, argv1: string | undefined): boolean {
  if (!argv1)
    return false
  try {
    return canonicalizePath(fileURLToPath(metaUrl)) === canonicalizePath(argv1)
  }
  catch {
    return false
  }
}

export const REPO_ROOT = resolveRepoRootFrom(import.meta.url, 2)
