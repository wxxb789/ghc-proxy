import { describe, expect, test } from 'bun:test'

import {
  assertHtmlPolicy,
  assertJavaScriptPolicy,
  assertPolicySelfTest,
  findHtmlPolicyViolations,
  findJavaScriptPolicyViolations,
  htmlPolicyCleanSamples,
  htmlPolicyViolationSamples,
  javascriptPolicyCleanSamples,
  javascriptPolicyViolationSamples,
} from '../scripts/lib/ui-policy'

function descriptions(source: string): string[] {
  return findJavaScriptPolicyViolations(source).map(violation => violation.description)
}

describe('CSP scan self-test', () => {
  test('has non-empty violation and clean fixtures for both formats', () => {
    expect(javascriptPolicyViolationSamples.length).toBeGreaterThan(0)
    expect(javascriptPolicyCleanSamples.length).toBeGreaterThan(0)
    expect(htmlPolicyViolationSamples.length).toBeGreaterThan(0)
    expect(htmlPolicyCleanSamples.length).toBeGreaterThan(0)
    expect(() => assertPolicySelfTest()).not.toThrow()
  })
})

describe('JavaScript policy', () => {
  for (const sample of javascriptPolicyViolationSamples) {
    test(`flags ${sample}`, () => {
      expect(findJavaScriptPolicyViolations(sample).length).toBeGreaterThan(0)
    })
  }

  for (const sample of javascriptPolicyCleanSamples) {
    test(`passes ${sample}`, () => {
      expect(findJavaScriptPolicyViolations(sample)).toEqual([])
    })
  }

  test('reports eval() with its source position', () => {
    expect(findJavaScriptPolicyViolations('const a = 1\neval(`x`)')).toEqual([
      { description: 'eval()', line: 2, column: 1 },
    ])
  })

  test('treats Symbol.call as a dynamic style key, not the allowed Symbol key', () => {
    expect(descriptions('Symbol.call(null, `style`)')).toEqual(['a runtime <style> element or style attribute'])
  })

  test('folds a concatenated style literal exactly once', () => {
    expect(descriptions('document.createElement(`st` + `yle`)')).toEqual(['a runtime <style> element or style attribute'])
  })

  test('decodes an escaped style literal', () => {
    expect(descriptions('document.createElement("\\x73tyle")')).toEqual(['a runtime <style> element or style attribute'])
  })

  test('flags DOM element and attribute names case-insensitively', () => {
    expect(descriptions('e.setAttributeNS(null, `STYLE`, t)')).toHaveLength(1)
    expect(descriptions('document.createElement(`STYLE`)')).toHaveLength(1)
  })

  test('flags every static style property shape exactly once', () => {
    for (const source of ['[{style: 1}]', '[{style}]', '[{[\'style\']: 1}]'])
      expect(findJavaScriptPolicyViolations(source)).toHaveLength(1)
  })

  test('allows member style access and destructuring', () => {
    for (const source of ['e.style.setProperty(`--pct`, t)', 'const { style } = props', 'props.style.display = `none`'])
      expect(findJavaScriptPolicyViolations(source)).toEqual([])
  })

  test('rejects a violating file with its path and position', () => {
    expect(() => assertJavaScriptPolicy('/dashboard/assets/app.js', 'let a = 1\neval(`x`)'))
      .toThrow('/dashboard/assets/app.js:2:1')
  })
})

describe('HTML policy', () => {
  for (const sample of htmlPolicyViolationSamples) {
    test(`flags ${sample}`, () => {
      expect(findHtmlPolicyViolations(sample).length).toBeGreaterThan(0)
    })
  }

  for (const sample of htmlPolicyCleanSamples) {
    test(`passes ${sample}`, () => {
      expect(findHtmlPolicyViolations(sample)).toEqual([])
    })
  }

  test('names each blocked construct', () => {
    expect(findHtmlPolicyViolations('<div style="color:red"></div>'))
      .toEqual(['UI output contains an inline style attribute'])
    expect(findHtmlPolicyViolations('<style>a{color:red}</style>'))
      .toEqual(['UI output contains an inline style element'])
    expect(findHtmlPolicyViolations('<script>alert(1)</script>'))
      .toEqual(['UI output contains an inline script'])
  })

  test('rejects a violating document with the blocked construct', () => {
    expect(() => assertHtmlPolicy('<div style="color:red"></div>')).toThrow('inline style attribute')
  })
})
