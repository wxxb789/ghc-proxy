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
  getAttributeNames: () => string[]
  hasAttribute: (name: string) => boolean
  readonly content?: DomRoot
}

interface DomRoot {
  querySelectorAll: (selector: string) => ArrayLike<DomElement>
}

interface DomWindow {
  document: DomRoot
  close: () => void
}

export interface JavaScriptPolicyViolation {
  description: string
  line: number
  column: number
}

const STYLE = 'style'
const SYMBOL = 'Symbol'
const FUNCTION_NAME = 'Function'
const EVAL = 'eval'
const MARKUP_RE = /<\/?[a-z!]/i
const SCRIPT_PROTOCOL_RE = /^(?:data|javascript):/i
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
const INLINE_EVENT_HANDLER_DESCRIPTION = 'UI output contains an inline event handler'
const STYLE_TEXT_DESCRIPTION = 'a runtime <style> element or style attribute'
const STYLE_PROPERTY_DESCRIPTION = 'an inline style attribute in a template tree'

// Shapes the scan must keep catching, and clean ones it must pass.
export const javascriptPolicyViolationSamples: readonly string[] = [
  '$.from_html(`<div class="a" style="color:red">`)',
  `$.from_html(\`<div style="color=\${t}">\`)`,
  '$.from_html(`<div><style>a{color:red}</style></div>`)',
  '`<tr style="color:red"><td>a</td></tr>`',
  '`<sty` + `le>a{}</style>`',
  '[[`div`,{class:`a`,style:`color:red`}]]',
  '[[`div`,{STYLE:`color:red`}]]',
  '[[`div`,null,[`style`,null,`a{color:red}`]]]',
  'document.createElement(`style`)',
  'document.createElement("style")',
  'document.createElement(`STYLE`)',
  'document["createElement"](`style`)',
  'e.setAttribute(`style`,t)',
  'e.setAttributeNS(null,`style`,t)',
  'Symbol.call(null,`style`)',
  'Symbol?.(`style`)',
  'document.createElement(`sty`+`le`)',
  'document.createElement("\\u0073tyle")',
  'eval(`1`)',
  '(0, eval)(`1`)',
  'eval.call(null,`1`)',
  'new Function(`return 1`)',
  'function shadowed(Symbol){return Symbol(`style`)}',
]
export const javascriptPolicyCleanSamples: readonly string[] = [
  'pe=Symbol(`style`)',
  'globalThis.Symbol(`style`)',
  'window.Symbol(`style`)',
  '{[Symbol(`style`)]:1}',
  '[[`div`,{class:`styled`,"aria-label":`Style`}]]',
  'e.style.setProperty(`--pct`,t)',
  `$.from_html(\`<div class="\${cls}">\`)`,
  '$.from_html(`<div class="a"><span>t</span></div>`)',
  'const {style}=props',
  'function shadowed(Symbol){return 1};Symbol(`style`)',
  '// mentions "style" and style= in a comment\nconst a=1',
  '/* <style>a{}</style> style="x" */ const b=2',
]
export const htmlPolicyViolationSamples: readonly string[] = [
  '<!doctype html><html><head><script>alert(1)</script></head></html>',
  '<!doctype html><html><head><script src="/dashboard/assets/app.js">alert(1)</script></head></html>',
  '<!doctype html><html><head><script src="   "></script></head></html>',
  '<!doctype html><html><head><script src="javascript:alert(1)"></script></head></html>',
  '<!doctype html><html><head><script src="data:text/javascript,alert(1)"></script></head></html>',
  '<!doctype html><html><head><style>a{color:red}</style></head></html>',
  '<!doctype html><html><body><div style="color:red"></div></body></html>',
  '<!doctype html><html><body><div STYLE="color:red"></div></body></html>',
  '<!doctype html><html><body><div onclick="alert(1)"></div></body></html>',
  '<template><style>a{color:red}</style></template>',
  '<template><div style="color:red"></div></template>',
  '<template><script>alert(1)</script></template>',
]
export const htmlPolicyCleanSamples: readonly string[] = [
  '<!doctype html><html><head><link rel="icon" href="data:,"><script src="/dashboard/theme-init.js"></script><script type="module" crossorigin src="/dashboard/assets/app.js"></script><link rel="stylesheet" href="/dashboard/assets/app.css"></head><body><div id="app"></div></body></html>',
  '<p>the style attribute is blocked</p>',
  '<!-- <style>a{}</style> <div style="x"></div> -->',
  '<template><div class="a"><span>ok</span></div></template>',
  '<script src="/dashboard/assets/app.js" defer></script>',
]

// The fragment parser keeps table-only elements (`<tr>`, `<td>`, `<col>`) that
// a full-document parse would foster-parent out of the fragment.
function parseFragment(html: string): DomRoot {
  return JSDOM.fragment(html) as unknown as DomRoot
}

function* descendantElements(root: DomRoot): Generator<DomElement> {
  for (const element of Array.from(root.querySelectorAll('*'))) {
    yield element
    if (element.localName.toLowerCase() === 'template' && element.content)
      yield* descendantElements(element.content)
  }
}

function findStyleViolations(root: DomRoot): StyleViolation[] {
  const violations = new Set<StyleViolation>()
  for (const element of descendantElements(root)) {
    if (element.localName.toLowerCase() === STYLE)
      violations.add('element')
    if (element.hasAttribute(STYLE))
      violations.add('attribute')
  }
  return [...violations]
}

function hasInlineScript(root: DomRoot): boolean {
  for (const element of descendantElements(root)) {
    if (element.localName.toLowerCase() !== 'script')
      continue
    const source = element.getAttribute('src')?.trim()
    if (!source || SCRIPT_PROTOCOL_RE.test(source) || element.textContent?.trim())
      return true
  }
  return false
}

function hasInlineEventHandler(root: DomRoot): boolean {
  for (const element of descendantElements(root)) {
    if (element.getAttributeNames().some(name => name.toLowerCase().startsWith('on')))
      return true
  }
  return false
}

export function findHtmlPolicyViolations(html: string): string[] {
  const dom = new JSDOM(html)
  try {
    const root = (dom.window as unknown as DomWindow).document
    const descriptions = new Set(findStyleViolations(root).map(kind => HTML_DESCRIPTIONS[kind]))
    if (hasInlineScript(root))
      descriptions.add(INLINE_SCRIPT_DESCRIPTION)
    if (hasInlineEventHandler(root))
      descriptions.add(INLINE_EVENT_HANDLER_DESCRIPTION)
    return [...descriptions]
  }
  finally {
    (dom.window as unknown as DomWindow).close()
  }
}

function unwrapParentheses(expression: ts.Expression): ts.Expression {
  let current = expression
  while (ts.isParenthesizedExpression(current))
    current = current.expression
  return current
}

// `(0, eval)` and `(0, window.Function)` reach the same builtins as the direct calls.
function callTarget(expression: ts.Expression): ts.Expression {
  let current = unwrapParentheses(expression)
  while (ts.isBinaryExpression(current) && current.operatorToken.kind === ts.SyntaxKind.CommaToken)
    current = unwrapParentheses(current.right)
  return current
}

function calledName(expression: ts.Expression, cache: Map<ts.Node, string | undefined>): string | undefined {
  const target = unwrapParentheses(expression)
  if (ts.isIdentifier(target))
    return target.text
  if (ts.isPropertyAccessExpression(target))
    return target.name.text
  if (ts.isElementAccessExpression(target))
    return foldStaticString(target.argumentExpression, cache)
  return undefined
}

// Only a direct, unshadowed `Symbol('style')` call is Svelte's allowed internal
// key; `Symbol.call(null, 'style')` and every other shape stay violations.
function isSymbolCallee(expression: ts.Expression, shadowed: (name: string) => boolean): boolean {
  if (ts.isIdentifier(expression))
    return expression.text === SYMBOL && !shadowed(SYMBOL)
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== SYMBOL)
    return false
  const owner = expression.expression
  return ts.isIdentifier(owner) && Object.hasOwn(GLOBAL_OBJECTS, owner.text) && !shadowed(owner.text)
}

function isTrackedGlobal(name: string): boolean {
  return name === SYMBOL || Object.hasOwn(GLOBAL_OBJECTS, name)
}

function collectBindingNames(name: ts.BindingName, names: string[]): void {
  if (ts.isIdentifier(name)) {
    names.push(name.text)
    return
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element))
      collectBindingNames(element.name, names)
  }
}

function collectVariableNames(list: ts.VariableDeclarationList, names: string[]): void {
  for (const declaration of list.declarations)
    collectBindingNames(declaration.name, names)
}

function collectDeclarationNames(statement: ts.Node, names: string[]): void {
  if (ts.isVariableStatement(statement)) {
    collectVariableNames(statement.declarationList, names)
    return
  }
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isImportEqualsDeclaration(statement)) {
    if (statement.name)
      names.push(statement.name.text)
    return
  }
  if (!ts.isImportDeclaration(statement) || !statement.importClause)
    return
  const clause = statement.importClause
  if (clause.name)
    names.push(clause.name.text)
  const bindings = clause.namedBindings
  if (!bindings)
    return
  if (ts.isNamespaceImport(bindings)) {
    names.push(bindings.name.text)
  }
  else {
    for (const element of bindings.elements)
      names.push(element.name.text)
  }
}

function isScopeNode(node: ts.Node): boolean {
  return ts.isSourceFile(node)
    || ts.isBlock(node)
    || ts.isModuleBlock(node)
    || ts.isFunctionLike(node)
    || ts.isClassLike(node)
    || ts.isCatchClause(node)
    || ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
}

function scopeBindings(node: ts.Node): string[] {
  const names: string[] = []
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) {
    for (const statement of node.statements)
      collectDeclarationNames(statement, names)
  }
  if (ts.isFunctionLike(node)) {
    for (const parameter of node.parameters)
      collectBindingNames(parameter.name, names)
  }
  if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name)
    names.push(node.name.text)
  if (ts.isClassLike(node) && node.name)
    names.push(node.name.text)
  if (ts.isCatchClause(node) && node.variableDeclaration)
    collectBindingNames(node.variableDeclaration.name, names)
  if (ts.isForStatement(node) && node.initializer && ts.isVariableDeclarationList(node.initializer))
    collectVariableNames(node.initializer, names)
  if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && ts.isVariableDeclarationList(node.initializer))
    collectVariableNames(node.initializer, names)
  return names.filter(name => isTrackedGlobal(name))
}

// `var` hoists out of its block, so any hoisted declaration of a tracked name
// disables the Symbol allowance for the whole file.
function findHoistedGlobals(sourceFile: ts.SourceFile): Set<string> {
  const shadowed = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
      for (const declaration of node.declarations) {
        const names: string[] = []
        collectBindingNames(declaration.name, names)
        for (const name of names) {
          if (isTrackedGlobal(name))
            shadowed.add(name)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return shadowed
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
  const hoistedGlobals = findHoistedGlobals(sourceFile)
  const scopes: Array<Set<string>> = []

  const isShadowed = (name: string): boolean =>
    hoistedGlobals.has(name) || scopes.some(scope => scope.has(name))

  const isSymbolStyleArgument = (node: ts.Node): boolean => {
    const call = node.parent
    return ts.isCallExpression(call)
      && call.arguments.length === 1
      && call.arguments[0] === node
      && !call.questionDotToken
      && isSymbolCallee(call.expression, isShadowed)
  }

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
    const [violation] = findStyleViolations(parseFragment(text))
    if (violation)
      report(node, TEMPLATE_DESCRIPTIONS[violation])
  }

  const dynamicCode = (node: ts.CallExpression | ts.NewExpression): string | undefined => {
    const target = callTarget(node.expression)
    const name = calledName(target, folds)
    if (name === EVAL || name === FUNCTION_NAME)
      return name
    if (ts.isPropertyAccessExpression(target) && (target.name.text === 'call' || target.name.text === 'apply')) {
      const inner = calledName(callTarget(target.expression), folds)
      if (inner === EVAL || inner === FUNCTION_NAME)
        return inner
    }
    return undefined
  }

  const visit = (node: ts.Node): void => {
    if (isScopeNode(node))
      scopes.push(new Set(scopeBindings(node)))

    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isSpreadAssignment(property))
          continue
        if (staticPropertyName(property.name, folds)?.toLowerCase() === STYLE)
          report(property, STYLE_PROPERTY_DESCRIPTION)
      }
    }

    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const dynamic = dynamicCode(node)
      if (dynamic === EVAL)
        report(node, 'eval()')
      else if (dynamic === FUNCTION_NAME)
        report(node, ts.isNewExpression(node) ? 'new Function()' : 'Function()')

      const name = calledName(node.expression, folds)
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

    const folded = isStaticStringCandidate(node) ? foldStaticString(node, folds) : undefined
    if (folded === STYLE && !isSymbolStyleArgument(node) && !alreadyReported(node))
      report(node, STYLE_TEXT_DESCRIPTION)
    if (folded !== undefined) {
      checkMarkupText(folded, node)
    }
    else if (ts.isTemplateExpression(node)) {
      // Substitutions become `x` so `<div style="${v}">` still parses as markup.
      let text = node.head.text
      for (const span of node.templateSpans)
        text += `x${span.literal.text}`
      checkMarkupText(text, node)
    }

    ts.forEachChild(node, visit)

    if (isScopeNode(node))
      scopes.pop()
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
