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

  test('decodes escaped style literals', () => {
    for (const source of ['document.createElement("\\x73tyle")', 'document.createElement("\\u0073tyle")'])
      expect(descriptions(source)).toEqual(['a runtime <style> element or style attribute'])
  })

  test('flags DOM element and attribute names case-insensitively', () => {
    expect(descriptions('e.setAttributeNS(null, `STYLE`, t)')).toHaveLength(1)
    expect(descriptions('document.createElement(`STYLE`)')).toHaveLength(1)
  })

  test('resolves element-access DOM calls', () => {
    for (const source of [
      'document["createElement"]("STYLE")',
      'el["setAttribute"]("style", v)',
      'document[`createElement`](`st` + `yle`)',
    ])
      expect(findJavaScriptPolicyViolations(source).length).toBeGreaterThan(0)
  })

  test('flags every static style property shape exactly once', () => {
    for (const source of ['[{style: 1}]', '[{style}]', '[{[\'style\']: 1}]', '[{ STYLE: 1 }]', '[{ ["STYLE"]: 1 }]'])
      expect(findJavaScriptPolicyViolations(source)).toHaveLength(1)
  })

  test('allows member style access and destructuring', () => {
    for (const source of ['e.style.setProperty(`--pct`, t)', 'const { style } = props', 'props.style.display = `none`'])
      expect(findJavaScriptPolicyViolations(source)).toEqual([])
  })

  test('flags shadowed Symbol and global objects', () => {
    const shadowed = [
      'function f(Symbol) { return Symbol(`style`) }',
      'const f = (Symbol) => Symbol(`style`)',
      'function f() { const Symbol = 0; return Symbol(`style`) }',
      'function f(globalThis) { return globalThis.Symbol(`style`) }',
      'function f(window) { return window.Symbol(`style`) }',
      'function f(self) { return self.Symbol(`style`) }',
      'var Symbol; Symbol(`style`)',
    ]
    expect(shadowed.length).toBeGreaterThan(0)
    for (const source of shadowed)
      expect(findJavaScriptPolicyViolations(source).length).toBeGreaterThan(0)
  })

  test('allows Symbol outside an unrelated shadowing scope', () => {
    const clean = [
      'Symbol(`style`)',
      'globalThis.Symbol(`style`)',
      'window.Symbol(`style`)',
      'self.Symbol(`style`)',
      'function f(Symbol) { return 1 }; Symbol(`style`)',
    ]
    expect(clean.length).toBeGreaterThan(0)
    for (const source of clean)
      expect(findJavaScriptPolicyViolations(source)).toEqual([])
  })

  test('rejects optional Symbol calls and extra arguments', () => {
    for (const source of ['Symbol?.(`style`)', 'Symbol(`style`, 1)'])
      expect(findJavaScriptPolicyViolations(source).length).toBeGreaterThan(0)
  })

  test('flags folded markup concatenations', () => {
    expect(descriptions('`<sty` + `le>a{}</style>`')).toEqual(['a <style> element in a template'])
    expect(descriptions(`'<div style' + '="color:red">'`)).toEqual(['an inline style attribute in a template'])
  })

  test('parses table fragments', () => {
    const tableFragments = [
      '$.from_html(`<tr style="color:red"><td>a</td></tr>`)',
      '$.from_html(`<td STYLE="color:red">a</td>`)',
      '$.from_html(`<col style="x">`)',
    ]
    expect(tableFragments.length).toBeGreaterThan(0)
    for (const source of tableFragments)
      expect(findJavaScriptPolicyViolations(source).length).toBeGreaterThan(0)
    expect(findJavaScriptPolicyViolations('$.from_html(`<tr><td class="a">x</td></tr>`)')).toEqual([])
  })

  test('flags indirect eval and Function forms', () => {
    const indirect = [
      '(0, eval)(`1`)',
      'eval.call(null, `1`)',
      'eval.apply(null, [`1`])',
      'globalThis["eval"](`1`)',
      'new window["Function"](`return 1`)',
    ]
    expect(indirect.length).toBeGreaterThan(0)
    for (const source of indirect)
      expect(findJavaScriptPolicyViolations(source).length).toBeGreaterThan(0)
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
    expect(findHtmlPolicyViolations('<div onclick="alert(1)"></div>'))
      .toEqual(['UI output contains an inline event handler'])
  })

  test('walks template contents', () => {
    expect(findHtmlPolicyViolations('<template><style>a{}</style></template>'))
      .toEqual(['UI output contains an inline style element'])
    expect(findHtmlPolicyViolations('<template><div style="color:red"></div></template>'))
      .toEqual(['UI output contains an inline style attribute'])
    expect(findHtmlPolicyViolations('<template><script>alert(1)</script></template>'))
      .toEqual(['UI output contains an inline script'])
    expect(findHtmlPolicyViolations('<template><div class="a"></div></template>')).toEqual([])
  })

  test('rejects blank and script-scheme external sources', () => {
    const rejected = ['   ', 'javascript:alert(1)', 'data:text/javascript,alert(1)']
    expect(rejected.length).toBeGreaterThan(0)
    for (const source of rejected)
      expect(findHtmlPolicyViolations(`<script src="${source}"></script>`)).toEqual(['UI output contains an inline script'])
    expect(findHtmlPolicyViolations('<script src="/dashboard/assets/app.js" defer></script>')).toEqual([])
  })

  test('flags inline event handlers inside templates', () => {
    expect(findHtmlPolicyViolations('<template><button onmouseover="x()"></button></template>'))
      .toEqual(['UI output contains an inline event handler'])
  })

  test('rejects a violating document with the blocked construct', () => {
    expect(() => assertHtmlPolicy('<div style="color:red"></div>')).toThrow('inline style attribute')
  })
})
