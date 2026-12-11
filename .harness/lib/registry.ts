import type { CheckSpec } from './types'
import { buildCheck, packageContentsCheck, packagedSmokeCheck } from '../checks/build'
import { ciParityCheck, enginesNodeCheck, eolCheck, eslintCheck } from '../checks/lint'
import { harnessTestsCheck, uiTestsCheck, unitTestsCheck } from '../checks/tests'
import { typecheckCheck } from '../checks/toolchain'
import { CI_GROUPS } from './groups'

const CHECK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export const CHECKS: readonly CheckSpec[] = [
  eslintCheck,
  enginesNodeCheck,
  eolCheck,
  ciParityCheck,
  typecheckCheck,
  unitTestsCheck,
  uiTestsCheck,
  harnessTestsCheck,
  buildCheck,
  packageContentsCheck,
  packagedSmokeCheck,
]

export function selectChecks(group?: string): CheckSpec[] {
  if (group === undefined)
    return [...CHECKS]
  return CHECKS.filter(spec => spec.groups.includes(group))
}

export function validateRegistry(checks: readonly CheckSpec[]): string[] {
  const errors: string[] = []
  const ids = new Set<string>()
  const groups = new Set<string>(CI_GROUPS)

  for (const spec of checks) {
    if (!CHECK_ID.test(spec.id))
      errors.push(`check id must be kebab-case: ${spec.id}`)
    if (ids.has(spec.id))
      errors.push(`duplicate check id: ${spec.id}`)
    ids.add(spec.id)
    if (spec.groups.length === 0)
      errors.push(`check ${spec.id} has no groups`)
    for (const group of spec.groups) {
      if (!groups.has(group))
        errors.push(`check ${spec.id} uses unknown group: ${group}`)
    }
  }

  return errors
}
