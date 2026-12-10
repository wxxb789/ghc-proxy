// Structural CSP checks for the built Dashboard, shared by scripts/build-ui.ts
// and its unit tests. HTML is inspected through jsdom's DOM; emitted JavaScript
// is parsed with the TypeScript compiler and walked as an AST.
import { JSDOM } from 'jsdom'
import * as ts from 'typescript'

type StyleViolation = 'element' | 'attribute'

interface DomElement {
  localName: string
  textContent: string | null
  getAttribute: (name: string) => string | null
  hasAttribute: (name: string) => boolean
}

interface DomDocument {
  querySelectorAll: (selector: string) => ArrayLike<DomElement>
}

interface DomWindow {
  document: DomDocument
}

export interface JavaScriptPolicyViolation {
  description: string
  line: number
  column: number
}

const STYLE = 'style'
const MARKUP_RE = /<\/?[a-z!]/i
const GLOBAL_OBJECTS: Readonly<Record<string, true>> = { globalThis: true, self: true, window: true }
// First argument of the DOM call whose string value names an element or attribute.
const ELEMENT_NAME_ARGUMENTS: Readonly<Record<string, readonly number[]>> = {
  createElement: [0],
  createElementNS: [1],
  setAttribute: [0],
  setAttributeNS: [1],
}
const HTML_DESCRIPTIONS: Readonly<Record<StyleViolation, string>> = {
  element: 'UI output contains an inline style element',
  attribute: 'UI output contains an inline style attribute',
}
const TEMPLATE_DESCRIPTIONS: Readonly<Record<StyleViolation, string>> = {
  element: 'a <style> element in a template',
  attribute: 'an inline style attribute in a template',
}
const INLINE_SCRIPT_DESCRIPTION = 'UI output contains an inline script'
const STYLE_TEXT_DESCRIPTION = 'a runtime <style> element or style attribute'
const STYLE_PROPERTY_DESCRIPTION = 'an inline style attribute in a template tree'

// Shapes the scan must keep catching, and clean ones it must pass.
export const javascriptPolicyViolationSamples: readonly string[] = [
  '$.from_html(`<div class="a" style="color:red">`)',
  `$.from_html(\`<div style="color=\${t}">\`)`,
  '$.from_html(`<div><style>a{color:red}</style></div>`)',
  '[[`div`,{class:`a`,style:`color:red`}]]',
  '[[`div`,null,[`style`,null,`a{color:red}`]]]',
  'document.createElement(`style`)',
  'document.createElement("style")',
  'e.setAttribute(`style`,t)',
  'e.setAttributeNS(null,`style`,t)',
  'Symbol.call(null,`style`)',
  'document.createElement(`sty`+`le`)',
  'eval(`1`)',
  'new Function(`return 1`)',
]
export const javascriptPolicyCleanSamples: readonly string[] = [
  'pe=Symbol(`style`)',
  '{[Symbol(`style`)]:1}',
  '[[`div`,{class:`styled`,"aria-label":`Style`}]]',
  'e.style.setProperty(`--pct`,t)',
  `$.from_html(\`<div class="\${cls}">\`)`,
  'const {style}=props',
  '// mentions "style" and style= in a comment\nconst a=1',
  '/* <style>a{}</style> style="x" */ const b=2',
]
export const htmlPolicyViolationSamples: readonly string[] = [
  '<!doctype html><html><head><script>alert(1)</script></head></html>',
  '<!doctype html><html><head><script src="/dashboard/assets/app.js">alert(1)</script></head></html>',
  '<!doctype html><html><head><style>a{color:red}</style></head></html>',
  '<!doctype html><html><body><div style="color:red"></div></body></html>',
  '<!doctype html><html><body><div STYLE="color:red"></div></body></html>',
]
export const htmlPolicyCleanSamples: readonly string[] = [
  '<!doctype html><html><head><link rel="icon" href="data:,"><script src="/dashboard/theme-init.js"></script><script type="module" crossorigin src="/dashboard/assets/app.js"></script><link rel="stylesheet" href="/dashboard/assets/app.css"></head><body><div id="app"></div></body></html>',
  '<p>the style attribute is blocked</p>',
  '<!-- <style>a{}</style> <div style="x"></div> -->',
]

function parseDocument(html: string): DomDocument {
  const { window } = new JSDOM(html)
  return (window as unknown as DomWindow).document
}

function findStyleViolations(document: DomDocument): StyleViolation[] {
  const violations: StyleViolation[] = []
  for (const element of Array.from(document.querySelectorAll('*'))) {
    if (element.localName.toLowerCase() === STYLE)
      violations.push('element')
    if (element.hasAttribute(STYLE))
      violations.push('attribute')
  }
  return violations
}

export function findHtmlPolicyViolations(html: string): string[] {
  const document = parseDocument(html)
  const descriptions = new Set(findStyleViolations(document).map(kind => HTML_DESCRIPTIONS[kind]))
  for (const script of Array.from(document.querySelectorAll('script'))) {
    if (!script.getAttribute('src') || script.textContent?.trim())
      descriptions.add(INLINE_SCRIPT_DESCRIPTION)
  }
  return [...descriptions]
}

function calledName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression))
    return expression.text
  if (ts.isPropertyAccessExpression(expression))
    return expression.name.text
  return undefined
}

// Only a direct `Symbol('style')` call is Svelte's allowed internal key;
// `Symbol.call(null, 'style')` and every other shape stay violations.
function isSymbolCallee(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression))
    return expression.text === 'Symbol'
  if (ts.isPropertyAccessExpression(expression) && expression.name.text === 'Symbol')
    return ts.isIdentifier(expression.expression) && GLOBAL_OBJECTS[expression.expression.text] === true
  return false
}

function isSymbolStyleArgument(node: ts.Node): boolean {
  const call = node.parent
  return ts.isCallExpression(call) && call.arguments[0] === node && isSymbolCallee(call.expression)
}

function staticPropertyName(name: ts.PropertyName, cache: Map<ts.Node, string | undefined>): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
    return name.text
  if (ts.isComputedPropertyName(name))
    return foldStaticString(name.expression, cache)
  return undefined
}

function isStaticStringCandidate(node: ts.Node): node is ts.Expression {
  return ts.isStringLiteral(node)
    || ts.isNoSubstitutionTemplateLiteral(node)
    || ts.isParenthesizedExpression(node)
    || ts.isTemplateExpression(node)
    || (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
}

function foldTemplateExpression(node: ts.TemplateExpression, cache: Map<ts.Node, string | undefined>): string | undefined {
  let value = node.head.text
  for (const span of node.templateSpans) {
    const part = foldStaticString(span.expression, cache)
    if (part === undefined)
      return undefined
    value += part + span.literal.text
  }
  return value
}

function foldStaticString(node: ts.Expression, cache: Map<ts.Node, string | undefined>): string | undefined {
  if (cache.has(node))
    return cache.get(node)

  let value: string | undefined
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    value = node.text
  }
  else if (ts.isParenthesizedExpression(node)) {
    value = foldStaticString(node.expression, cache)
  }
  else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = foldStaticString(node.left, cache)
    const right = foldStaticString(node.right, cache)
    value = left === undefined || right === undefined ? undefined : left + right
  }
  else if (ts.isTemplateExpression(node)) {
    value = foldTemplateExpression(node, cache)
  }

  cache.set(node, value)
  return value
}

export function findJavaScriptPolicyViolations(source: string): JavaScriptPolicyViolation[] {
  const sourceFile = ts.createSourceFile('ui-output.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const violations: JavaScriptPolicyViolation[] = []
  const folds = new Map<ts.Node, string | undefined>()
  const reportedRanges: Array<readonly [number, number]> = []

  const report = (node: ts.Node, description: string): void => {
    const start = node.getStart(sourceFile)
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(start)
    reportedRanges.push([start, node.getEnd()])
    violations.push({ description, line: line + 1, column: character + 1 })
  }

  const alreadyReported = (node: ts.Node): boolean => {
    const start = node.getStart(sourceFile)
    return reportedRanges.some(([from, to]) => start >= from && start < to)
  }

  const checkMarkupText = (text: string, node: ts.Node): void => {
    // Cheap gate for fragment strings; jsdom decides whether any element or
    // attribute survives parsing, so operator text like `a<b` never decides alone.
    if (!MARKUP_RE.test(text) || alreadyReported(node))
      return
    const [violation] = findStyleViolations(parseDocument(text))
    if (violation)
      report(node, TEMPLATE_DESCRIPTIONS[violation])
  }

  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (!ts.isSpreadAssignment(property) && staticPropertyName(property.name, folds) === STYLE)
          report(property, STYLE_PROPERTY_DESCRIPTION)
      }
    }

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const name = calledName(node.expression)
      if (name === 'eval')
        report(node, 'eval()')
      else if (name === 'Function')
        report(node, ts.isNewExpression(node) ? 'new Function()' : 'Function()')

      const nameArguments = name !== undefined && Object.hasOwn(ELEMENT_NAME_ARGUMENTS, name)
        ? ELEMENT_NAME_ARGUMENTS[name]
        : undefined
      for (const index of nameArguments ?? []) {
        const argument = node.arguments?.[index]
        const value = argument && foldStaticString(argument, folds)
        if (argument && value?.toLowerCase() === STYLE && !alreadyReported(argument))
          report(argument, STYLE_TEXT_DESCRIPTION)
      }
    }

    if (isStaticStringCandidate(node) && !alreadyReported(node)) {
      const value = foldStaticString(node, folds)
      if (value === STYLE && !isSymbolStyleArgument(node))
        report(node, STYLE_TEXT_DESCRIPTION)
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      checkMarkupText(node.text, node)
    }
    else if (ts.isTemplateExpression(node)) {
      // Substitutions become `x` so `<div style="${v}">` still parses as markup.
      let text = node.head.text
      for (const span of node.templateSpans)
        text += `x${span.literal.text}`
      checkMarkupText(text, node)
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

export function assertHtmlPolicy(html: string): void {
  const [violation] = findHtmlPolicyViolations(html)
  if (violation)
    throw new Error(violation)
}

export function assertJavaScriptPolicy(path: string, content: string): void {
  const [violation] = findJavaScriptPolicyViolations(content)
  if (violation)
    throw new Error(`UI output contains ${violation.description}: ${path}:${violation.line}:${violation.column}`)
}

export function assertPolicySelfTest(): void {
  const missed = [
    ...javascriptPolicyViolationSamples.filter(sample => !findJavaScriptPolicyViolations(sample).length),
    ...htmlPolicyViolationSamples.filter(sample => !findHtmlPolicyViolations(sample).length),
  ]
  const flagged = [
    ...javascriptPolicyCleanSamples.filter(sample => findJavaScriptPolicyViolations(sample).length),
    ...htmlPolicyCleanSamples.filter(sample => findHtmlPolicyViolations(sample).length),
  ]
  if (missed.length || flagged.length)
    throw new Error(`CSP scan self-test failed. Missed: ${missed.join(' | ') || 'none'}. Flagged: ${flagged.join(' | ') || 'none'}.`)
}
