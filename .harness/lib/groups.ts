export const CI_GROUPS = [
  'lint',
  'typecheck',
  'test',
  'build',
  'node-current',
  'windows-bun-floor',
] as const

export type CiGroup = (typeof CI_GROUPS)[number]

export const EXEMPT_CI_JOBS = ['docker'] as const

export function isCiGroup(value: string): value is CiGroup {
  return (CI_GROUPS as readonly string[]).includes(value)
}
