import { extract } from 'webxtract'

type Page = {
  call(tool: string, args?: object): Promise<string>
  readonly active?: boolean
}

type CodedError = Error & { code?: string }

type Target =
  | { selector: string }
  | { backendNodeId: number }

type NavigationFailure = {
  code: 'HTTP_ERROR'
  detail: string
}

const navigationFailures = new WeakMap<object, NavigationFailure>()

const NO_PAGE_PATTERN = /FrameNotLoaded|no page is loaded|NO_PAGE/i
const HTTP_ERROR_PATTERN = /\bHTTP\s+([45]\d\d)\b/i
const TIMEOUT_PATTERN = /did not finish loading before the timeout|navigation started.*timeout/i
const TIMEOUT_ERROR_PATTERN = /\bTimeout:/i

function invalid(message: string): never {
  throw new TypeError(message)
}

function codedError(code: string, message: string): CodedError {
  const error = new Error(`${code}: ${message}`) as CodedError
  error.code = code
  return error
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function statusText(text: string): string {
  const titleIndex = text.indexOf(', title:')
  const head = titleIndex === -1 ? text : text.slice(0, titleIndex)
  const pageUrlIndex = head.lastIndexOf('Page url:')
  return pageUrlIndex === -1 ? head : head.slice(pageUrlIndex)
}

function normalizeError(error: unknown): Error {
  const message = messageOf(error)
  if (NO_PAGE_PATTERN.test(message)) {
    return codedError('NO_PAGE', 'no page is loaded; run open first')
  }
  const statusMessage = statusText(message)
  const httpMatch = statusMessage.match(HTTP_ERROR_PATTERN)
  if (httpMatch) {
    return codedError('HTTP_ERROR', message)
  }
  if (TIMEOUT_ERROR_PATTERN.test(message) || TIMEOUT_PATTERN.test(statusMessage)) {
    return codedError('TIMEOUT', message)
  }
  if (error instanceof Error) return error
  return new Error(message)
}

function httpStatus(text: string): number | null {
  const match = statusText(text).match(/\bHTTP\s+(\d{3})\b/)
  return match ? Number(match[1]) : null
}

function checkActionText(text: string): void {
  const status = statusText(text)
  if (TIMEOUT_PATTERN.test(status)) {
    throw codedError('TIMEOUT', `Navigation timed out: ${text}`)
  }
  if (HTTP_ERROR_PATTERN.test(status)) {
    throw codedError('HTTP_ERROR', text)
  }
}

function finishAction(page: Page, text: string): string {
  checkActionText(text)
  const status = httpStatus(text)
  if (status !== null && status < 400) {
    clearNavigationFailure(page)
  }
  return text
}

async function callTool(page: Page, tool: string, args: object = {}): Promise<string> {
  try {
    const result = await page.call(tool, args)
    if (typeof result !== 'string') {
      throw new TypeError(`Tool ${tool} returned a non-string result`)
    }
    return result
  } catch (error) {
    throw normalizeError(error)
  }
}

function validateUrl(value: string, op: string): string {
  if (!value) invalid(`${op} requires a URL`)
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    invalid(`Invalid URL for ${op}: ${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    invalid(`Unsupported URL protocol for ${op}: ${parsed.protocol}`)
  }
  return value
}

function extractWaitSelector(args: string[], op: string): { rest: string[]; waitSelector?: string } {
  if (args.length >= 2 && args[args.length - 2] === '--wait-selector') {
    const selector = args[args.length - 1]
    if (!selector) invalid(`${op}: --wait-selector requires a CSS selector`)
    return { rest: args.slice(0, -2), waitSelector: selector }
  }
  if (args.includes('--wait-selector')) {
    invalid(`${op}: --wait-selector must be the final flag followed by a CSS selector`)
  }
  return { rest: args }
}

function parseTarget(token: string, op: string): Target {
  if (!token) invalid(`${op} requires a CSS selector or @ID`)
  if (token.startsWith('@')) {
    const idText = token.slice(1)
    if (!/^[1-9]\d*$/.test(idText)) {
      invalid(`Invalid snapshot reference for ${op}: ${token}`)
    }
    const backendNodeId = Number(idText)
    if (!Number.isSafeInteger(backendNodeId)) {
      invalid(`Invalid snapshot reference for ${op}: ${token}`)
    }
    return { backendNodeId }
  }
  return { selector: token }
}

function redact(text: string, secret: string): string {
  if (!secret) return text
  let result = text.split(secret).join('[redacted]')
  const escaped = JSON.stringify(secret).slice(1, -1)
  if (escaped && escaped !== secret) {
    result = result.split(escaped).join('[redacted]')
  }
  return result
}

function pageActive(page: Page): boolean | undefined {
  return typeof page.active === 'boolean' ? page.active : undefined
}

function clearNavigationFailure(page: Page): void {
  navigationFailures.delete(page)
}

function getNavigationFailure(page: Page): NavigationFailure | undefined {
  if (pageActive(page) === false) {
    clearNavigationFailure(page)
    return undefined
  }
  return navigationFailures.get(page)
}

function recordNavigationFailure(page: Page, error: Error): void {
  const coded = error as CodedError
  if (coded.code !== 'HTTP_ERROR') return
  const prefix = 'HTTP_ERROR: '
  const detail = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message
  navigationFailures.set(page, { code: 'HTTP_ERROR', detail })
}

async function navigate(page: Page, url: string): Promise<string> {
  try {
    const result = await callTool(page, 'goto', { url, waitUntil: 'networkidle' })
    checkActionText(result)
    clearNavigationFailure(page)
    return result
  } catch (error) {
    if (error instanceof Error) recordNavigationFailure(page, error)
    throw error
  }
}

async function open(page: Page, args: string[]): Promise<string> {
  const { rest, waitSelector } = extractWaitSelector(args, 'open')
  if (rest.length !== 1) {
    invalid('Usage: open URL [--wait-selector CSS]')
  }
  const url = validateUrl(rest[0], 'open')
  const navigation = await navigate(page, url)
  if (waitSelector) {
    await callTool(page, 'waitForSelector', { selector: waitSelector })
  }
  return navigation
}

type ReadFormat = 'text' | 'markdown' | 'html'

function readFormat(value: string): ReadFormat {
  if (value === 'text' || value === 'markdown' || value === 'html') return value
  invalid(`read: unknown format ${value}; expected text, markdown or html`)
}

async function read(page: Page, args: string[]): Promise<string> {
  const { rest, waitSelector } = extractWaitSelector(args, 'read')
  let url: string | undefined
  let json = false
  let format: ReadFormat = 'text'
  let formatSeen = false
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!
    if (token === '--json') {
      if (json) invalid('read: --json was specified more than once')
      json = true
    } else if (token === '--format') {
      if (formatSeen) invalid('read: --format was specified more than once')
      const value = rest[index + 1]
      if (value === undefined) invalid('read: --format requires text, markdown or html')
      format = readFormat(value)
      formatSeen = true
      index += 1
    } else if (token.startsWith('--')) {
      invalid(`read: unknown option ${token}`)
    } else {
      if (url !== undefined) invalid('read accepts at most one URL')
      url = token
    }
  }
  if (url !== undefined) {
    validateUrl(url, 'read')
    await navigate(page, url)
  } else {
    const failure = getNavigationFailure(page)
    if (failure) {
      throw codedError(failure.code, failure.detail)
    }
  }
  if (waitSelector) {
    await callTool(page, 'waitForSelector', { selector: waitSelector })
  }
  const finalUrl = await callTool(page, 'getUrl')
  const pageHtml = await callTool(page, 'html')
  if (format === 'markdown') {
    const result = await extract(pageHtml, { url: finalUrl, formats: ['markdown'] })
    return json ? JSON.stringify({ url: finalUrl, ...result }) : (result.markdown ?? '')
  }
  if (format === 'html') {
    const result = await extract(pageHtml, { url: finalUrl, formats: ['html'] })
    return json ? JSON.stringify({ url: finalUrl, ...result }) : (result.html ?? '')
  }
  const result = await extract(pageHtml, { url: finalUrl })
  return json ? JSON.stringify({ url: finalUrl, ...result }) : (result.bodyText ?? '')
}

async function html(page: Page, args: string[]): Promise<string> {
  if (args.length !== 0) invalid('html takes no arguments')
  return callTool(page, 'html')
}

async function markdown(page: Page, args: string[]): Promise<string> {
  if (args.length !== 0) invalid('markdown takes no arguments')
  return callTool(page, 'markdown')
}

async function snapshot(page: Page, args: string[]): Promise<string> {
  if (args.length !== 0) invalid('snapshot takes no arguments')
  return callTool(page, 'tree')
}

async function click(page: Page, args: string[]): Promise<string> {
  if (args.length !== 1) invalid('Usage: click CSS|@ID')
  const target = parseTarget(args[0], 'click')
  try {
    const result = await callTool(page, 'click', target)
    return finishAction(page, result)
  } catch (error) {
    if (error instanceof Error) recordNavigationFailure(page, error)
    throw error
  }
}

async function fill(page: Page, args: string[]): Promise<string> {
  if (args.length < 2) invalid('Usage: fill CSS|@ID TEXT')
  const target = parseTarget(args[0], 'fill')
  const value = args.slice(1).join(' ')
  let result: string
  try {
    result = await page.call('fill', { ...target, value })
  } catch (error) {
    const original = error instanceof Error ? error : new Error(String(error))
    const sanitized = redact(original.message, value)
    const safeError = new Error(sanitized) as CodedError
    if (typeof (original as CodedError).code === 'string') {
      safeError.code = (original as CodedError).code
    }
    if (original.name && original.name !== 'Error') safeError.name = original.name
    const normalized = normalizeError(safeError)
    recordNavigationFailure(page, normalized)
    throw normalized
  }
  if (typeof result !== 'string') {
    throw new TypeError('Tool fill returned a non-string result')
  }
  const safeResult = redact(result, value)
  try {
    return finishAction(page, safeResult)
  } catch (error) {
    if (error instanceof Error) recordNavigationFailure(page, error)
    throw error
  }
}

async function press(page: Page, args: string[]): Promise<string> {
  if (args.length !== 1 || !args[0]) invalid('Usage: press KEY')
  try {
    const result = await callTool(page, 'press', { key: args[0] })
    return finishAction(page, result)
  } catch (error) {
    if (error instanceof Error) recordNavigationFailure(page, error)
    throw error
  }
}

async function scroll(page: Page, args: string[]): Promise<string> {
  if (args.length !== 1 || (args[0] !== 'up' && args[0] !== 'down')) {
    invalid('Usage: scroll up|down')
  }
  const stateText = await callTool(page, 'evaluate', {
    script: '({ y: window.scrollY, h: window.innerHeight })'
  })
  let state: { y?: unknown; h?: unknown }
  try {
    state = JSON.parse(stateText) as { y?: unknown; h?: unknown }
  } catch {
    throw codedError('SCROLL_FAILED', `Could not read scroll position: ${stateText}`)
  }
  const currentY = typeof state.y === 'number' && Number.isFinite(state.y) ? state.y : 0
  const viewport = typeof state.h === 'number' && Number.isFinite(state.h) ? state.h : 0
  const targetY = args[0] === 'down'
    ? Math.max(0, currentY + viewport)
    : Math.max(0, currentY - viewport)
  try {
    const result = await callTool(page, 'scroll', { y: targetY })
    return finishAction(page, result)
  } catch (error) {
    if (error instanceof Error) recordNavigationFailure(page, error)
    throw error
  }
}

async function wait(page: Page, args: string[]): Promise<string> {
  if (args.length !== 1 || !args[0]) invalid('Usage: wait CSS')
  return callTool(page, 'waitForSelector', { selector: args[0] })
}

async function back(page: Page, args: string[]): Promise<string> {
  if (args.length !== 0) invalid('back takes no arguments')
  const result = await callTool(page, 'evaluate', {
    script: `new Promise(function (resolve) {
  var done = false;
  function onPop() {
    if (done) return;
    done = true;
    window.removeEventListener('popstate', onPop);
    resolve('moved');
  }
  window.addEventListener('popstate', onPop);
  history.back();
  setTimeout(function () {
    if (done) return;
    done = true;
    window.removeEventListener('popstate', onPop);
    resolve('stayed');
  }, 100);
})`
  })
  const outcome = result.trim().replace(/^"(.*)"$/, '$1')
  if (outcome === 'moved') {
    return callTool(page, 'getUrl')
  }
  if (outcome === 'stayed') {
    throw codedError(
      'NO_HISTORY',
      'no earlier page in this session history; Lightpanda records same-document history only, so back works after in-page navigation such as pushState, not across pages opened with open'
    )
  }
  throw codedError('BACK_FAILED', `Unexpected back result: ${result}`)
}

export async function runPage(
  page: Page,
  op: string,
  args: string[]
): Promise<string> {
  if (!page || typeof page.call !== 'function') {
    invalid('page must provide call(tool, args)')
  }
  if (pageActive(page) === false) {
    clearNavigationFailure(page)
  }
  if (typeof op !== 'string' || !op) {
    invalid('Operation is required')
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    invalid(`Arguments for ${op} must be strings`)
  }
  switch (op) {
    case 'open':
      return open(page, args)
    case 'read':
      return read(page, args)
    case 'html':
      return html(page, args)
    case 'markdown':
      return markdown(page, args)
    case 'snapshot':
      return snapshot(page, args)
    case 'click':
      return click(page, args)
    case 'fill':
      return fill(page, args)
    case 'press':
      return press(page, args)
    case 'scroll':
      return scroll(page, args)
    case 'wait':
      return wait(page, args)
    case 'back':
      return back(page, args)
    default:
      invalid(`Unknown page operation: ${op}`)
  }
}
