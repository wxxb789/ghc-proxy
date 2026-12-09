import { describe, expect, test } from 'bun:test'

import { readSourceCoverage } from '../scripts/check-coverage'

describe('readSourceCoverage', () => {
  test('sums only src entries across absolute and relative paths', () => {
    const lcov = [
      'SF:C:\\repo\\src\\a.ts',
      'LF:10',
      'LH:9',
      'FNF:2',
      'FNH:1',
      'SF:C:\\repo\\tests\\a.test.ts',
      'LF:100',
      'LH:100',
      'FNF:10',
      'FNH:10',
      'SF:/repo/src/nested/b.ts',
      'LF:5',
      'LH:4',
      'FNF:1',
      'FNH:1',
      'SF:src/c.ts',
      'LF:2',
      'LH:0',
      'FNF:1',
      'FNH:0',
      'end_of_record',
    ].join('\n')

    expect(readSourceCoverage(lcov)).toEqual({
      linesFound: 13,
      linesTotal: 17,
      functionsFound: 2,
      functionsTotal: 4,
    })
  })

  test('returns zero totals when the report has no src entries', () => {
    const lcov = [
      'SF:C:\\repo\\tests\\a.test.ts',
      'LF:100',
      'LH:100',
      'FNF:10',
      'FNH:10',
    ].join('\n')

    expect(readSourceCoverage(lcov)).toEqual({
      linesFound: 0,
      linesTotal: 0,
      functionsFound: 0,
      functionsTotal: 0,
    })
  })
})
