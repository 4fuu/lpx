import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { findBinary } from '@lightpanda/browser'
import { runPage } from '../dist/page.js'

const ARTICLES = {
  1: {
    title: 'Fixture Article One',
    author: 'Ada Fixture',
    date: '2026-01-02',
    body: [
      'The first fixture article is rendered after the page has loaded, so a reader must wait for the article or for the network to settle before extracting its prose. This paragraph gives the extraction model enough natural language context to identify the page as an article.',
      'A second paragraph explains that the delayed shell contains only a loading placeholder and navigation links, which should not be mistaken for article content by the extraction model.',
      'The third paragraph describes a client side article change: clicking the next button replaces the article element, updates the title, and calls history.pushState without requesting a new document from the server.',
      'The fourth paragraph notes that reading the current rendered HTML after that click must return the new article, while reading the old snapshot would return stale prose from the first article.',
      'The final paragraph of the first fixture article closes with ordinary publication style prose, a byline, and a machine readable time element so the local model has realistic signals to score.'
    ]
  },
  2: {
    title: 'Fixture Article Two After Swap',
    author: 'Grace Fixture',
    date: '2026-02-14',
    body: [
      'The second fixture article was installed by a click handler with no navigation. The document URL changed through history.pushState and the article heading and body were replaced while the same JavaScript context stayed alive.',
      'Reading the current page after the swap must return this new headline and this new body text. The extraction model receives the current rendered HTML and should report the new title, author, publication date, and these sentences.',
      'A snapshot reference captured before the swap can become stale when the old nodes are detached. A fresh snapshot or a stable CSS selector still resolves the new article, while an old backend node identifier fails with NodeNotFound.',
      'This paragraph continues the article with details about client side routing, DOM replacement, and the need to synchronize reads after an action, keeping the prose natural enough for the model.',
      'The final paragraph of the second fixture article confirms that the live rendered HTML and the model output agree on the changed content even though the server never received a request for the new document path.'
    ]
  },
  3: {
    title: 'Fixture Article Three After Backend Reference',
    author: 'Linus Fixture',
    date: '2026-03-21',
    body: [
      'The third fixture article was reached by clicking an element located through a backend node identifier from a semantic tree snapshot. That path exercises snapshot references separately from clicking by a plain CSS selector.',
      'The content changed in place with history.pushState again, so the server still served only the original document while the visible article, title, and URL advanced to the next item in the sequence.',
      'This paragraph gives the extractor additional prose to work with and confirms that the backend node identifier route produces the same client side transition as the selector route.',
      'Readers that keep a snapshot of the page should treat it as a historical view and fetch a new snapshot after every action that changes the article, because the previous article nodes are no longer attached to the live document.',
      'The final paragraph records that the page still holds the same boot token, proving that the JavaScript environment survived both client side article changes without a reload.'
    ]
  }
}

function articleHtml(article, n) {
  const paragraphs = article.body.map((p) => `<p>${p}</p>`).join('\n')
  return `<article id="article" data-article="${n}">
  <h1 id="article-title" data-article="${n}">${article.title}</h1>
  <p class="byline">By <span class="author">${article.author}</span></p>
  <time id="article-date" datetime="${article.date}">${article.date}</time>
  <div id="article-body">
    ${paragraphs}
  </div>
  <nav class="article-nav">
    <button id="next" type="button">Next article</button>
    <button id="next-delayed" type="button">Delayed next article</button>
    <button id="next-fetch" type="button">Fetch next article</button>
  </nav>
</article>`
}

function articlesPayload() {
  const articles = {}
  for (const [key, article] of Object.entries(ARTICLES)) {
    articles[key] = { ...article, html: articleHtml(article, Number(key)) }
  }
  return { articles }
}

function spaShell(n, { delay, swapDelay, fetchDelay, timer }) {
  const embedded = JSON.stringify(articlesPayload().articles)
  const initialLoad = timer > 0
    ? `setTimeout(function () { install(${n}, window.__articleData[${n}]); }, ${timer});`
    : `fetch('/api/article?n=${n}&delay=${delay}')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        window.__articleData = data.articles;
        install(${n}, data.articles[${n}]);
      });`
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Fixture SPA Article</title>
  <meta name="description" content="Local delayed SPA article fixture">
</head>
<body>
  <header>
    <nav><a href="/">Home</a> <a href="/nonarticle">Directory</a> <a href="/article">Article</a></nav>
  </header>
  <main id="app"><p id="loading">Loading article...</p></main>
  <footer>Fixture footer</footer>
  <script>
    window.__boot = 'boot-' + Math.random().toString(36).slice(2);
    window.__renderCount = 0;
    window.__articleNumber = ${n};
    window.__articleData = ${embedded};
    function install(n, article) {
      window.__renderCount += 1;
      window.__articleNumber = n;
      document.title = article.title;
      document.getElementById('app').innerHTML = article.html;
      document.getElementById('next').addEventListener('click', function () {
        var next = window.__articleNumber + 1;
        if (next > 3) next = 1;
        history.pushState({ article: next }, '', '/article/' + next);
        install(next, window.__articleData[next]);
      });
      document.getElementById('next-delayed').addEventListener('click', function () {
        var next = window.__articleNumber + 1;
        if (next > 3) next = 1;
        document.getElementById('article-body').setAttribute('data-swapping', 'true');
        setTimeout(function () {
          history.pushState({ article: next }, '', '/article/' + next);
          install(next, window.__articleData[next]);
        }, ${swapDelay});
      });
      document.getElementById('next-fetch').addEventListener('click', function () {
        var next = window.__articleNumber + 1;
        if (next > 3) next = 1;
        document.getElementById('article-body').setAttribute('data-fetching', 'true');
        fetch('/api/article?n=' + next + '&delay=${fetchDelay}')
          .then(function (r) { return r.json(); })
          .then(function (data) {
            window.__articleData = data.articles;
            history.pushState({ article: next }, '', '/article/' + next);
            install(next, data.articles[next]);
          });
      });
    }
    window.addEventListener('popstate', function () {
      var match = location.pathname.match(/^\\/article\\/(\\d+)$/);
      var n = match ? Number(match[1]) : 1;
      if (window.__articleData && window.__articleData[n]) {
        install(n, window.__articleData[n]);
      }
    });
    ${initialLoad}
  </script>
</body>
</html>`
}

function nonArticleHtml() {
  const links = Array.from({ length: 60 }, (_, i) => {
    const n = i + 1
    return `<li><a href="/result/${n}">Result link ${n}</a></li>`
  }).join('\n')
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Directory - Fixture</title></head>
<body>
  <main>
    <h1>Directory</h1>
    <ul>
      ${links}
    </ul>
  </main>
</body>
</html>`
}

function formHtml() {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Form Fixture</title></head>
<body>
  <main>
    <h1>Form Fixture</h1>
    <label for="name">Name</label>
    <input id="name" name="name" type="text">
    <button id="submit" type="button">Submit</button>
    <div id="result"></div>
  </main>
  <script>
    document.getElementById('submit').addEventListener('click', function () {
      document.getElementById('result').textContent = 'Submitted: ' + document.getElementById('name').value;
    });
  </script>
</body>
</html>`
}

function largePageHtml(kb) {
  const target = Math.max(1, Number(kb) || 100) * 1024
  const paragraph = 'This generated paragraph exists to exercise browser output size and extraction behavior. It repeats ordinary words about local documents, rendered HTML, snapshots, and extraction models so the body grows predictably while remaining readable prose. '
  const paragraphs = []
  let size = 0
  let i = 0
  while (size < target) {
    i += 1
    const p = `<p>Paragraph ${i}. ${paragraph.repeat(2)}</p>`
    paragraphs.push(p)
    size += Buffer.byteLength(p, 'utf8')
  }
  paragraphs.push('<p id="large-end">Final large marker paragraph.</p>')
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Large Fixture Article</title></head>
<body>
  <article id="article">
    <h1 id="article-title">Large Fixture Article</h1>
    <p class="byline">By Limit Fixture</p>
    <time datetime="2026-04-01">2026-04-01</time>
    ${paragraphs.join('\n')}
  </article>
  <!--END-OF-LARGE-->
</body>
</html>`
}

async function startFixtureServer() {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({ method: req.method, path: url.pathname, query: url.search })
    if (url.pathname === '/api/article') {
      const delay = Number(url.searchParams.get('delay') || 0)
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(articlesPayload()))
      return
    }
    if (url.pathname === '/nonarticle') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(nonArticleHtml())
      return
    }
    if (url.pathname === '/form') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(formHtml())
      return
    }
    if (url.pathname === '/large') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(largePageHtml(url.searchParams.get('kb')))
      return
    }
    if (url.pathname === '/status/404') {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><body><h1>Not Found</h1></body></html>')
      return
    }
    if (url.pathname === '/status/500') {
      res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><body><h1>Server Error</h1></body></html>')
      return
    }
    if (url.pathname === '/article' || /^\/article\/\d+$/.test(url.pathname)) {
      const match = url.pathname.match(/^\/article\/(\d+)$/)
      const n = match ? Number(match[1]) : 1
      const delay = Number(url.searchParams.get('delay') || 0)
      const swapDelay = Number(url.searchParams.get('swapdelay') || 600)
      const fetchDelay = Number(url.searchParams.get('fetchdelay') || 800)
      const timer = Number(url.searchParams.get('timer') || 0)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(spaShell(n, { delay, swapDelay, fetchDelay, timer }))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    origin: `http://127.0.0.1:${address.port}`,
    requests,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

class RawMcpPage {
  constructor(proc) {
    this.proc = proc
    this.nextId = 0
    this.buffer = ''
    this.pending = new Map()
    this.calls = []
    this.closed = false
  }

  static async start() {
    const proc = spawn(findBinary(), ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'] })
    const page = new RawMcpPage(proc)
    proc.stdout.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => page.onData(chunk))
    proc.on('error', (error) => page.failPending(error))
    proc.on('exit', () => page.failPending(new Error('Lightpanda MCP exited')))
    await page.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'lpx-page-test', version: '1' }
    })
    page.notify('notifications/initialized')
    return page
  }

  onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.id !== undefined && this.pending.has(message.id)) {
        const pending = this.pending.get(message.id)
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error) pending.reject(new Error(message.error.message))
        else pending.resolve(message.result)
      }
    }
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  notify(method, params) {
    if (this.closed) return
    const message = { jsonrpc: '2.0', method }
    if (params !== undefined) message.params = params
    this.proc.stdin.write(`${JSON.stringify(message)}\n`)
  }

  request(method, params) {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('Lightpanda MCP closed'))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP request timed out: ${method}`))
      }, 30000)
      this.pending.set(id, { resolve, reject, timer })
      const message = { jsonrpc: '2.0', id, method }
      if (params !== undefined) message.params = params
      this.proc.stdin.write(`${JSON.stringify(message)}\n`)
    })
  }

  async call(tool, args = {}) {
    this.calls.push({ tool, args })
    const result = await this.request('tools/call', { name: tool, arguments: args })
    const text = (result.content ?? [])
      .filter((item) => item.type === 'text')
      .map((item) => item.text ?? '')
      .join('\n')
    if (result.isError) throw new Error(text || `${tool} failed`)
    return text
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.failPending(new Error('Lightpanda MCP closed'))
    try {
      this.proc.stdin.end()
    } catch {}
    this.proc.kill('SIGTERM')
    await new Promise((resolve) => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        resolve()
        return
      }
      const timer = setTimeout(resolve, 1000)
      this.proc.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}

let server

before(async () => {
  server = await startFixtureServer()
})

after(async () => {
  await server.close()
})

async function withPage(fn) {
  const page = await RawMcpPage.start()
  try {
    return await fn(page)
  } finally {
    await page.close()
  }
}

function requestCount() {
  return server.requests.length
}

function docRequests() {
  return server.requests.filter((request) => request.path !== '/api/article')
}

function parseLeadingId(line) {
  const match = line?.match(/^\s*(\d+)\s/)
  assert.ok(match, `expected numeric node id in tree line: ${line}`)
  return match[1]
}

test('open, read plain and JSON, and current-page reads do not reload', async () => {
  await withPage(async (page) => {
    const opened = await runPage(page, 'open', [`${server.origin}/article?delay=50`])
    assert.equal(opened, 'Navigated. HTTP 200 OK.')
    const boot = await page.call('evaluate', { script: 'window.__boot' })
    const beforeReads = requestCount()

    const plain = await runPage(page, 'read', [])
    assert.match(plain, /first fixture article is rendered/)
    assert.ok(!plain.includes('<article'))

    const jsonText = await runPage(page, 'read', ['--json'])
    assert.ok(jsonText.startsWith(`{"url":"${server.origin}/article?delay=50"`))
    const parsed = JSON.parse(jsonText)
    assert.equal(parsed.url, `${server.origin}/article?delay=50`)
    assert.equal(parsed.modelVersion, 'webxtract-0.0.3')
    assert.equal(parsed.isArticle, true)
    assert.equal(parsed.title, 'Fixture Article One')
    assert.deepEqual(parsed.authors, ['Ada Fixture'])
    assert.equal(parsed.publishedAt, '2026-01-02')
    assert.match(parsed.bodyText, /first fixture article is rendered/)
    assert.equal(jsonText, JSON.stringify(parsed))

    const html = await runPage(page, 'html', [])
    assert.match(html, /<h1 id="article-title" data-article="1">Fixture Article One<\/h1>/)
    const markdown = await runPage(page, 'markdown', [])
    assert.match(markdown, /# Fixture Article One/)
    const snapshot = await runPage(page, 'snapshot', [])
    assert.match(snapshot, /^\s*\d+\s+article/m)

    assert.equal(requestCount(), beforeReads)
    assert.equal(await page.call('evaluate', { script: 'window.__boot' }), boot)
    assert.deepEqual(page.calls.map((call) => call.tool), [
      'goto', 'evaluate', 'getUrl', 'html', 'getUrl', 'html', 'html', 'markdown', 'tree', 'evaluate'
    ])
  })
})

test('open and read with trailing --wait-selector wait for delayed rendering', async () => {
  await withPage(async (page) => {
    const opened = await runPage(page, 'open', [
      `${server.origin}/article?delay=0&timer=900`,
      '--wait-selector',
      '#article-title[data-article="1"]'
    ])
    assert.equal(opened, 'Navigated. HTTP 200 OK.')
    const read = await runPage(page, 'read', [])
    assert.match(read, /first fixture article is rendered/)
  })

  await withPage(async (page) => {
    const read = await runPage(page, 'read', [
      `${server.origin}/article?delay=0&timer=900`,
      '--wait-selector',
      '#article-title[data-article="1"]'
    ])
    assert.match(read, /first fixture article is rendered/)
  })
})

test('click swaps the article in place and read sees it without reload', async () => {
  await withPage(async (page) => {
    await runPage(page, 'open', [`${server.origin}/article?delay=50`])
    const boot = await page.call('evaluate', { script: 'window.__boot' })
    const before = requestCount()

    const clicked = await runPage(page, 'click', ['#next'])
    assert.match(clicked, /Clicked element \(selector: #next\)/)
    assert.match(clicked, /\/article\/2/)
    assert.equal(requestCount(), before)
    assert.equal(await page.call('evaluate', { script: 'window.__boot' }), boot)

    const plain = await runPage(page, 'read', [])
    assert.match(plain, /second fixture article was installed by a click handler/)
    assert.ok(!plain.includes('first fixture article is rendered'))

    const parsed = JSON.parse(await runPage(page, 'read', ['--json']))
    assert.equal(parsed.url, `${server.origin}/article/2`)
    assert.equal(parsed.isArticle, true)
    assert.equal(parsed.title, 'Fixture Article Two After Swap')
    assert.deepEqual(parsed.authors, ['Grace Fixture'])
    assert.equal(parsed.publishedAt, '2026-02-14')
    assert.match(parsed.bodyText, /second fixture article was installed/)

    const html = await runPage(page, 'html', [])
    assert.match(html, /<h1 id="article-title" data-article="2">Fixture Article Two After Swap<\/h1>/)
    const markdown = await runPage(page, 'markdown', [])
    assert.match(markdown, /# Fixture Article Two After Swap/)
    assert.equal(requestCount(), before)
    assert.equal(await page.call('evaluate', { script: 'window.__boot' }), boot)
  })
})

test('snapshot numeric IDs work, stale IDs fail, and delayed swaps need wait', async () => {
  await withPage(async (page) => {
    await runPage(page, 'open', [`${server.origin}/article?delay=50&swapdelay=1200`])
    const boot = await page.call('evaluate', { script: 'window.__boot' })
    const before = requestCount()
    const firstTree = await runPage(page, 'snapshot', [])
    const nextLine = firstTree.split('\n').find((line) => line.includes("button 'Next article'"))
    const oldNextId = parseLeadingId(nextLine)

    const clicked = await runPage(page, 'click', [`@${oldNextId}`])
    assert.match(clicked, /Clicked element \(backendNodeId:/)
    assert.match(clicked, /\/article\/2/)

    await assert.rejects(
      runPage(page, 'click', [`@${oldNextId}`]),
      (error) => {
        assert.match(error.message, /NodeNotFound/)
        return true
      }
    )

    const secondTree = await runPage(page, 'snapshot', [])
    const freshNextId = parseLeadingId(secondTree.split('\n').find((line) => line.includes("button 'Next article'")))
    assert.notEqual(freshNextId, oldNextId)
    const clickedAgain = await runPage(page, 'click', [`@${freshNextId}`])
    assert.match(clickedAgain, /\/article\/3/)
    assert.equal(requestCount(), before)
    assert.equal(await page.call('evaluate', { script: 'window.__boot' }), boot)

    const delayed = await runPage(page, 'click', ['#next-delayed'])
    assert.match(delayed, /\/article\/3/)
    const immediate = await runPage(page, 'read', [])
    assert.match(immediate, /third fixture article was reached/)

    const waited = await runPage(page, 'wait', ['#article-title[data-article="1"]'])
    assert.match(waited, /^Element found\. backendNodeId: \d+$/)
    const afterWait = await runPage(page, 'read', [])
    assert.match(afterWait, /first fixture article is rendered/)
    assert.equal(requestCount(), before)
    assert.equal(await page.call('evaluate', { script: 'window.__boot' }), boot)
  })
})

test('fill, press, scroll, and back use real tools without leaking values', async () => {
  await withPage(async (page) => {
    await runPage(page, 'open', [`${server.origin}/form`])
    const tree = await runPage(page, 'snapshot', [])
    const textboxLine = tree.split('\n').find((line) => line.includes('textbox'))
    const inputId = parseLeadingId(textboxLine)
    const secret = 'super-secret-value-987'
    const before = requestCount()

    const filled = await runPage(page, 'fill', [`@${inputId}`, secret])
    assert.match(filled, /Filled element/)
    assert.ok(!filled.includes(secret))
    assert.match(filled, /\[redacted\]/)
    assert.equal(await page.call('evaluate', { script: "document.getElementById('name').value" }), secret)

    const filledCss = await runPage(page, 'fill', ['#name', 'hello', 'world'])
    assert.ok(!filledCss.includes('hello world'))
    assert.match(filledCss, /\[redacted\]/)
    assert.equal(await page.call('evaluate', { script: "document.getElementById('name').value" }), 'hello world')

    const pressed = await runPage(page, 'press', ['Tab'])
    assert.match(pressed, /Pressed key 'Tab'/)
    const submitted = await runPage(page, 'click', ['#submit'])
    assert.match(submitted, /Clicked element \(selector: #submit\)/)
    const resultText = await page.call('evaluate', { script: "document.getElementById('result').textContent" })
    assert.equal(resultText, 'Submitted: hello world')
    assert.equal(requestCount(), before)
  })

  await withPage(async (page) => {
    await runPage(page, 'open', [`${server.origin}/large?kb=120`])
    const before = requestCount()
    const down = await runPage(page, 'scroll', ['down'])
    const downMatch = down.match(/Scrolled window to x: \d+, y: (\d+)/)
    assert.ok(downMatch)
    assert.ok(Number(downMatch[1]) > 0)
    const afterDown = await page.call('evaluate', { script: 'window.scrollY' })
    assert.equal(afterDown, downMatch[1])
    const up = await runPage(page, 'scroll', ['up'])
    assert.match(up, /Scrolled window to x: 0, y: 0/)
    assert.equal(await page.call('evaluate', { script: 'window.scrollY' }), '0')
    assert.equal(requestCount(), before)
  })

  await withPage(async (page) => {
    await runPage(page, 'open', [`${server.origin}/article?delay=50`])
    const boot = await page.call('evaluate', { script: 'window.__boot' })
    const before = requestCount()
    await runPage(page, 'click', ['#next'])
    assert.match(await page.call('getUrl'), /\/article\/2$/)
    const backUrl = await runPage(page, 'back', [])
    assert.equal(backUrl, `${server.origin}/article?delay=50`)
    const read = await runPage(page, 'read', [])
    assert.match(read, /first fixture article is rendered/)
    assert.equal(requestCount(), before)
    assert.equal(await page.call('evaluate', { script: 'window.__boot' }), boot)
  })
})

test('html and markdown return full current output with no truncation', async () => {
  await withPage(async (page) => {
    await runPage(page, 'open', [`${server.origin}/large?kb=120`])
    const before = requestCount()
    const html = await runPage(page, 'html', [])
    assert.ok(html.length > 100000)
    assert.match(html, /Final large marker paragraph\./)
    assert.ok(html.includes('<!--END-OF-LARGE-->'))
    assert.ok(!html.includes('[truncated]'))
    const markdown = await runPage(page, 'markdown', [])
    assert.ok(markdown.length > 50000)
    assert.match(markdown, /Final large marker paragraph\./)
    assert.ok(!markdown.includes('[truncated]'))
    assert.equal(requestCount(), before)
  })
})

test('non-article control succeeds with empty plain output and preserved JSON', async () => {
  await withPage(async (page) => {
    await runPage(page, 'open', [`${server.origin}/nonarticle`])
    const before = requestCount()
    assert.equal(await runPage(page, 'read', []), '')
    const jsonText = await runPage(page, 'read', ['--json'])
    const parsed = JSON.parse(jsonText)
    assert.equal(Object.keys(parsed)[0], 'url')
    assert.equal(parsed.url, `${server.origin}/nonarticle`)
    assert.equal(parsed.modelVersion, 'webxtract-0.0.3')
    assert.equal(parsed.isArticle, false)
    assert.equal(parsed.title, null)
    assert.deepEqual(parsed.authors, [])
    assert.equal(parsed.publishedAt, null)
    assert.equal(parsed.bodyText, null)
    assert.equal(requestCount(), before)
    assert.ok(!page.calls.some((call) => call.tool === 'markdown' || call.tool === 'extract'))
  })
})

test('read URL navigates once and no-page errors map to NO_PAGE', async () => {
  await withPage(async (page) => {
    for (const op of ['read', 'html', 'markdown', 'snapshot', 'back']) {
      await assert.rejects(
        runPage(page, op, []),
        (error) => {
          assert.equal(error.code, 'NO_PAGE')
          assert.match(error.message, /NO_PAGE/)
          return true
        }
      )
    }
    const beforeDocs = docRequests().length
    const read = await runPage(page, 'read', [`${server.origin}/article?delay=50`, '--json'])
    const parsed = JSON.parse(read)
    assert.equal(parsed.url, `${server.origin}/article?delay=50`)
    assert.equal(parsed.title, 'Fixture Article One')
    assert.equal(docRequests().length, beforeDocs + 1)
    assert.deepEqual(page.calls.slice(-3).map((call) => call.tool), ['goto', 'getUrl', 'html'])
  })
})

test('argument, protocol, HTTP, timeout, and extraction errors are checked', async () => {
  const neverPage = { call: async () => { throw new Error('validation should not call the page') } }
  const invalidCases = [
    ['open', []],
    ['open', ['ftp://example.test/a']],
    ['open', ['file:///tmp/x']],
    ['open', ['javascript:alert(1)']],
    ['open', ['not a url']],
    ['open', ['http://example.test', 'extra']],
    ['open', ['http://example.test', '--wait-selector']],
    ['open', ['--wait-selector', '#x']],
    ['read', ['http://example.test/a', 'http://example.test/b']],
    ['read', ['--unknown']],
    ['click', []],
    ['click', ['@0']],
    ['click', ['@abc']],
    ['click', ['a', 'b']],
    ['fill', ['#x']],
    ['fill', []],
    ['press', []],
    ['press', ['a', 'b']],
    ['scroll', []],
    ['scroll', ['left']],
    ['wait', []],
    ['wait', ['a', 'b']],
    ['back', ['extra']],
    ['unknown-op', []]
  ]
  for (const [op, args] of invalidCases) {
    await assert.rejects(runPage(neverPage, op, args), TypeError, `${op} ${args.join(' ')}`)
  }
  await assert.rejects(runPage(neverPage, 'html', null), TypeError)

  await withPage(async (page) => {
    await assert.rejects(
      runPage(page, 'open', [`${server.origin}/status/404`]),
      (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        assert.match(error.message, /HTTP 404/)
        return true
      }
    )
    await assert.rejects(
      runPage(page, 'open', [`${server.origin}/status/500`]),
      (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        assert.match(error.message, /HTTP 500/)
        return true
      }
    )
  })

  const timeoutPage = {
    calls: [],
    async call(tool, args) {
      this.calls.push(tool)
      if (tool === 'goto') {
        return 'Navigation started (HTTP 200 OK) but the page did not finish loading before the timeout.'
      }
      return ''
    }
  }
  await assert.rejects(
    runPage(timeoutPage, 'open', ['http://example.test/']),
    (error) => {
      assert.equal(error.code, 'TIMEOUT')
      assert.match(error.message, /TIMEOUT/)
      return true
    }
  )

  const httpTextPage = {
    async call(tool) {
      if (tool === 'goto') return 'Navigated. HTTP 503 Service Unavailable.'
      return ''
    }
  }
  await assert.rejects(
    runPage(httpTextPage, 'open', ['http://example.test/']),
    (error) => {
      assert.equal(error.code, 'HTTP_ERROR')
      assert.match(error.message, /HTTP 503/)
      return true
    }
  )

  const fillErrorPage = {
    async call() {
      throw new Error('fill failed for secret-fill-value-321')
    }
  }
  await assert.rejects(
    runPage(fillErrorPage, 'fill', ['#x', 'secret-fill-value-321']),
    (error) => {
      assert.ok(!error.message.includes('secret-fill-value-321'))
      assert.match(error.message, /\[redacted\]/)
      return true
    }
  )

  const noFallbackPage = {
    calls: [],
    async call(tool) {
      this.calls.push(tool)
      if (tool === 'getUrl') return 'http://example.test/a'
      if (tool === 'html') return '<html><body><p>plain</p></body></html>'
      throw new Error(`unexpected tool ${tool}`)
    }
  }
  assert.equal(await runPage(noFallbackPage, 'read', []), '')
  assert.deepEqual(noFallbackPage.calls, ['getUrl', 'html'])

  const emptyPage = {
    calls: [],
    async call(tool) {
      this.calls.push(tool)
      if (tool === 'getUrl') return 'http://example.test/a'
      if (tool === 'html') return ''
      throw new Error(`unexpected tool ${tool}`)
    }
  }
  await assert.rejects(
    runPage(emptyPage, 'read', []),
    (error) => {
      assert.equal(error.code, 'emptyInput')
      return true
    }
  )
  assert.deepEqual(emptyPage.calls, ['getUrl', 'html'])

  const plainTextPage = {
    calls: [],
    async call(tool) {
      this.calls.push(tool)
      if (tool === 'getUrl') return 'http://example.test/a'
      if (tool === 'html') return 'plain text without markup'
      throw new Error(`unexpected tool ${tool}`)
    }
  }
  await assert.rejects(
    runPage(plainTextPage, 'read', []),
    (error) => {
      assert.equal(error.code, 'parseError')
      return true
    }
  )
  assert.deepEqual(plainTextPage.calls, ['getUrl', 'html'])

  const hugePage = {
    calls: [],
    async call(tool) {
      this.calls.push(tool)
      if (tool === 'getUrl') return 'http://example.test/a'
      if (tool === 'html') return `<html><body>${'a'.repeat(10 * 1024 * 1024)}</body></html>`
      throw new Error(`unexpected tool ${tool}`)
    }
  }
  await assert.rejects(
    runPage(hugePage, 'read', []),
    (error) => {
      assert.equal(error.code, 'inputTooLarge')
      assert.match(error.message, /10 MB/)
      return true
    }
  )
  assert.deepEqual(hugePage.calls, ['getUrl', 'html'])
})
