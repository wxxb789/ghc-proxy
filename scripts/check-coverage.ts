import fs from 'node:fs'
import process from 'node:process'

const COVERAGE_FILE = 'coverage/lcov.info'
const MIN_LINES = 0.85
const MIN_FUNCTIONS = 0.9

interface Totals {
  linesFound: number
  linesTotal: number
  functionsFound: number
  functionsTotal: number
}

function isSourceFile(file: string): boolean {
  const normalized = file.replaceAll('\\', '/')
  return normalized.startsWith('src/') || normalized.includes('/src/')
}

export function readSourceCoverage(lcov: string): Totals {
  const totals: Totals = { linesFound: 0, linesTotal: 0, functionsFound: 0, functionsTotal: 0 }
  let inSourceFile = false

  for (const line of lcov.split('\n')) {
    if (line.startsWith('SF:'))
      inSourceFile = isSourceFile(line.slice('SF:'.length))
    else if (!inSourceFile)
      continue
    else if (line.startsWith('LF:'))
      totals.linesTotal += Number(line.slice('LF:'.length))
    else if (line.startsWith('LH:'))
      totals.linesFound += Number(line.slice('LH:'.length))
    else if (line.startsWith('FNF:'))
      totals.functionsTotal += Number(line.slice('FNF:'.length))
    else if (line.startsWith('FNH:'))
      totals.functionsFound += Number(line.slice('FNH:'.length))
  }

  return totals
}

function formatPercent(found: number, total: number): string {
  return total === 0 ? 'n/a' : `${(found / total * 100).toFixed(2)}%`
}

if (import.meta.main) {
  if (!fs.existsSync(COVERAGE_FILE)) {
    console.error(`Coverage report not found: ${COVERAGE_FILE}. Run "bun run test:coverage" first.`)
    process.exit(1)
  }

  const totals = readSourceCoverage(fs.readFileSync(COVERAGE_FILE, 'utf8'))
  if (totals.linesTotal === 0 || totals.functionsTotal === 0) {
    console.error(`Coverage report has no src/ entries: ${COVERAGE_FILE}`)
    process.exit(1)
  }

  const linesRatio = totals.linesFound / totals.linesTotal
  const functionsRatio = totals.functionsFound / totals.functionsTotal
  console.log(
    `Coverage (src/): ${formatPercent(totals.linesFound, totals.linesTotal)} lines, `
    + `${formatPercent(totals.functionsFound, totals.functionsTotal)} functions`,
  )

  if (linesRatio < MIN_LINES || functionsRatio < MIN_FUNCTIONS) {
    console.error(
      `Coverage below threshold: need ${MIN_LINES * 100}% lines and ${MIN_FUNCTIONS * 100}% functions.`,
    )
    process.exit(1)
  }
}
