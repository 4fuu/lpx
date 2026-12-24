import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { ROOT_HELP } from '../dist/help.js'
import { Runtime } from '../dist/runtime.js'
import { runPage } from '../dist/page.js'

const ARTICLES = {
  1: {
    title: 'Fixture Article One',
    author: 'Ada Fixture',
    date: '2026-01-02',
    body: [
      'The first fixture article is rendered after the page has loaded, so readers must wait for the article or for the network to settle before extracting its prose.',
      'A delayed shell contains only a loading placeholder and navigation links, which should not be mistaken for article content by the extraction model.',
      'Clicking the next button replaces the article element, updates the title, and calls history.pushState without requesting a new document from the server.',
      'Reading the current rendered HTML after that click must return the new article, while reading an old snapshot would return stale prose.',
      'The final paragraph closes with ordinary publication style prose, a byline, and a machine readable time element so the local model has realistic signals.'
    ]
  },
  2: {
    title: 'Fixture Article Two After Swap',
    author: 'Grace Fixture',
    date: '2026-02-14',
    body: [
      'The second fixture article was installed by a click handler with no navigation, and the document URL changed through history.pushState.',
      'Reading the current page after the swap must return this new headline and body text, and the extraction model should report the new title, author, date, and these sentences.',
      'A snapshot reference captured before the swap can become stale when old nodes are detached, while a fresh snapshot or stable CSS selector still resolves the new article.',
      'This paragraph continues the article with details about client side routing, DOM replacement, and the need to synchronize reads after an action.',
      'The final paragraph confirms that the live rendered HTML and model output agree on the changed content even though the server never received a new document request.'
    ]
  },
  3: {
    title: 'Fixture Article Three After Backend Reference',
    author: 'Linus Fixture',
    date: '2026-03-21',
    body: [
      'The third fixture article was reached by clicking an element located through a backend node identifier from a semantic tree snapshot.',
      'The content changed in place with history.pushState again, so the server still served only the original document while the article, title, and URL advanced.',
      'This paragraph gives the extractor additional prose to work with and confirms that the backend node identifier route produces the same client side transition as the selector route.',
      'Readers that keep a snapshot should treat it as a historical view and fetch a new snapshot after every action that changes the article.',
      'The final paragraph records that the page still holds the same boot token, proving that the JavaScript environment survived both client side article changes without a reload.'
    ]
  }
}

const NOT_FOUND_ARTICLE = {
  title: 'Missing Article 404',
  author: 'Error Fixture',
  date: '2026-01-03',
  body: [
    'This article-shaped error page is returned with an HTTP 404 status, yet it still contains a heading, byline, date, and several prose paragraphs that look like a real publication article.',
    'A reader that ignores the failed navigation could extract this prose and report a successful article even though the server returned an error status for the requested URL.',
    'The page shell keeps the error content in the live browser document after the navigation tool rejects, so later reads without a URL must remember that the current page failed.',
    'Inspecting the raw HTML or markdown remains useful for diagnosing the error page, but the read operation must refuse to treat the failed page as valid article content until a later navigation succeeds.',
    'This final paragraph gives the extraction model enough natural language signals that it would classify the error page as an article if the failed navigation state were forgotten.'
  ]
}

function articleHtml(article, n) {
  const paragraphs = article.body.map((p) => `<p>${p}</p>`).join('')
  return `<article id="article" data-article="${n}"><h1 id="article-title" data-article="${n}">${article.title}</h1><p class="byline">By <span class="author">${article.author}</span></p><time id="article-date" datetime="${article.date}">${article.date}</time><div id="article-body">${paragraphs}</div><nav><button id="next" type="button">Next article</button><button id="next-delayed" type="button">Delayed next article</button></nav></article>`
}

function articlesPayload() {
  const articles = {}
  for (const [key, article] of Object.entries(ARTICLES)) {
    articles[key] = { ...article, html: articleHtml(article, Number(key)) }
  }
  return { articles }
}

function spaShell(n, { delay, swapDelay, timer }) {
  const initialLoad = timer > 0
    ? `setTimeout(function () { install(${n}, window.__articleData[${n}]); }, ${timer});`
    : `fetch('/api/article?n=${n}&delay=${delay}').then(function (r) { return r.json(); }).then(function (data) { window.__articleData = data.articles; install(${n}, data.articles[${n}]); });`
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Fixture SPA Article</title></head>
<body>
  <header><nav><a href="/">Home</a> <a href="/nonarticle">Directory</a> <a href="/article">Article</a></nav></header>
  <main id="app"><p id="loading">Loading article...</p></main>
  <script>
    window.__boot = 'boot-' + Math.random().toString(36).slice(2);
    window.__renderCount = 0;
    window.__articleNumber = ${n};
    window.__articleData = ${JSON.stringify(articlesPayload().articles)};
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
    }
    window.addEventListener('popstate', function () {
      var match = location.pathname.match(/^\\/article\\/(\\d+)$/);
      var n = match ? Number(match[1]) : 1;
      if (window.__articleData && window.__articleData[n]) install(n, window.__articleData[n]);
    });
    ${initialLoad}
  </script>
</body>
</html>`
}

function nonArticleHtml() {
  const links = Array.from({ length: 40 }, (_, i) => `<li><a href="/result/${i + 1}">Result link ${i + 1}</a></li>`).join('')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Directory - Fixture</title></head><body><main><h1>Directory</h1><ul>${links}</ul></main></body></html>`
}

function formHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Form Fixture</title></head><body><main><h1>Form Fixture</h1><label for="name">Name</label><input id="name" name="name" type="text"><button id="submit" type="button">Submit</button><div id="result"></div></main><script>document.getElementById('submit').addEventListener('click', function () { document.getElementById('result').textContent = 'Submitted: ' + document.getElementById('name').value; });</script></body></html>`
}

function largePageHtml(kb) {
  const target = Math.max(1, Number(kb) || 64) * 1024
  const paragraph = 'This generated paragraph exists to exercise browser output size and extraction behavior with ordinary words about local documents, rendered HTML, snapshots, and extraction models. '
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
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Large Fixture Article</title></head><body><article id="article"><h1 id="article-title">Large Fixture Article</h1><p class="byline">By Limit Fixture</p><time datetime="2026-04-01">2026-04-01</time>${paragraphs.join('')}</article><!--END-OF-LARGE--></body></html>`
}

function title404Html() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page url: HTTP 404</title></head><body><main><h1>Page url: HTTP 404</h1><button id="go" type="button">Go</button><div id="out"></div></main><script>document.getElementById('go').addEventListener('click', function () { document.getElementById('go').setAttribute('data-clicked', 'yes'); document.getElementById('out').textContent = 'clicked'; });</script></body></html>`
}

function notFoundArticleHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Missing Article 404</title></head><body>${articleHtml(NOT_FOUND_ARTICLE, 404)}</body></html>`
}

async function startFixtureServer() {
  const requests = []
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({ method: req.method, path: url.pathname, query: url.search })
    const html = (body) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(body)
    }
    if (url.pathname === '/api/article') {
      const delay = Number(url.searchParams.get('delay') || 0)
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(articlesPayload()))
      return
    }
    if (url.pathname === '/nonarticle') return html(nonArticleHtml())
    if (url.pathname === '/form') return html(formHtml())
    if (url.pathname === '/large') return html(largePageHtml(url.searchParams.get('kb')))
    if (url.pathname === '/title404') return html(title404Html())
    const statusMatch = url.pathname.match(/^\/status\/(404|500)$/)
    if (statusMatch) {
      const status = Number(statusMatch[1])
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
      res.end(status === 404
        ? notFoundArticleHtml()
        : '<!doctype html><html><body><h1>Status 500</h1></body></html>')
      return
    }
    if (url.pathname === '/article' || /^\/article\/\d+$/.test(url.pathname)) {
      const match = url.pathname.match(/^\/article\/(\d+)$/)
      return html(spaShell(match ? Number(match[1]) : 1, {
        delay: Number(url.searchParams.get('delay') || 0),
        swapDelay: Number(url.searchParams.get('swapdelay') || 600),
        timer: Number(url.searchParams.get('timer') || 0)
      }))
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

let server
before(async () => { server = await startFixtureServer() })
after(async () => { await server.close() })

async function withRuntime(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lpx-page-test-'))
  const runtime = new Runtime(path.join(root, 'session'))
  try {
    return await fn(runtime)
  } finally {
    await runtime.close().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}

function tracked(runtime) {
  const calls = []
  return {
    calls,
    get active() {
      return runtime.active
    },
    call(tool, args) {
      calls.push({ tool, args })
      return runtime.call(tool, args)
    }
  }
}

function requestCount() {
  return server.requests.length
}

function parseLeadingId(line) {
  const match = line?.match(/^\s*(\d+)\s/)
  assert.ok(match, `expected numeric node id in tree line: ${line}`)
  return match[1]
}

test('the help workflow reads the next article using the live snapshot ID', async () => {
  const example = ROOT_HELP.split('USAGE AND OUTPUT')[0]
  const steps = [...example.matchAll(/^ +lpx (.+)$/gm)].map(([, command]) => command.split(' '))
  assert.deepEqual(steps.map(([op]) => op), ['open', 'snapshot', 'click', 'wait', 'read'])
  await withRuntime(async (runtime) => {
    const values = { URL: `${server.origin}/article` }
    let result
    for (const [op, ...args] of steps) {
      result = await runPage(runtime, op, args.map(arg => values[arg] ?? arg.replace(/^'|'$/g, '')))
      if (op === 'snapshot') {
        const button = result.split('\n').find(line => line.includes("[i] button 'Next article'"))
        values['@ID'] = `@${parseLeadingId(button)}`
      }
    }
    assert.equal(JSON.parse(result).title, 'Fixture Article Two After Swap')
  })
})

test('open, read plain and JSON, and current-page reads stay on the live page', async () => {
  await withRuntime(async (runtime) => {
    const page = tracked(runtime)
    assert.equal(await runPage(page, 'open', [`${server.origin}/article?delay=50`]), 'Navigated. HTTP 200 OK.')
    const boot = await runtime.call('evaluate', { script: 'window.__boot' })
    const before = requestCount()

    const plain = await runPage(page, 'read', [])
    assert.match(plain, /first fixture article is rendered/)
    assert.ok(!plain.includes('<article'))

    const jsonText = await runPage(page, 'read', ['--json'])
    const parsed = JSON.parse(jsonText)
    assert.equal(parsed.url, `${server.origin}/article?delay=50`)
    assert.equal(parsed.modelVersion, 'webxtract-0.0.6')
    assert.equal(parsed.isArticle, true)
    assert.equal(parsed.title, 'Fixture Article One')
    assert.deepEqual(parsed.authors, ['Ada Fixture'])
    assert.equal(parsed.publishedAt, '2026-01-02')
    assert.match(parsed.bodyText, /first fixture article is rendered/)
    assert.equal(jsonText, JSON.stringify(parsed))

    assert.match(await runPage(page, 'html', []), /<h1 id="article-title" data-article="1">Fixture Article One<\/h1>/)
    assert.match(await runPage(page, 'markdown', []), /# Fixture Article One/)
    assert.match(await runPage(page, 'snapshot', []), /^\s*\d+\s+article/m)
    assert.equal(requestCount(), before)
    assert.equal(await runtime.call('evaluate', { script: 'window.__boot' }), boot)
    assert.ok(!page.calls.some((call) => call.tool === 'extract'))
  })
})

test('read --format chooses article body format and rich JSON fields', async () => {
  await withRuntime(async (runtime) => {
    const page = tracked(runtime)
    await runPage(page, 'open', [`${server.origin}/article?delay=50`])
    const before = requestCount()

    const markdown = await runPage(page, 'read', ['--format', 'markdown'])
    assert.match(markdown, /first fixture article is rendered/)
    assert.ok(!markdown.includes('<article'))
    const html = await runPage(page, 'read', ['--format', 'html'])
    assert.match(html, /first fixture article is rendered/)
    assert.ok(!html.includes('<script'))

    const rich = JSON.parse(await runPage(page, 'read', ['--json', '--format', 'markdown']))
    assert.equal(rich.url, `${server.origin}/article?delay=50`)
    assert.equal(rich.modelVersion, 'webxtract-0.0.6')
    assert.equal(rich.title, 'Fixture Article One')
    assert.equal(rich.bodyText, undefined)
    assert.match(rich.markdown, /first fixture article is rendered/)
    assert.ok(Array.isArray(rich.images))
    assert.ok(Array.isArray(rich.codeBlocks))
    assert.ok(Array.isArray(rich.footnotes))

    const plain = JSON.parse(await runPage(page, 'read', ['--json', '--format', 'text']))
    assert.match(plain.bodyText, /first fixture article is rendered/)
    assert.equal(plain.markdown, undefined)
    assert.equal(requestCount(), before)

    await assert.rejects(runPage(page, 'read', ['--format', 'yaml']), /unknown format yaml/)
    await assert.rejects(runPage(page, 'read', ['--format']), /requires text, markdown or html/)
    await assert.rejects(runPage(page, 'read', ['--format', 'html', '--format', 'text']), /more than once/)
  })
})

test('open and read with trailing --wait-selector wait for delayed rendering', async () => {
  await withRuntime(async (runtime) => {
    assert.equal(await runPage(runtime, 'open', [
      `${server.origin}/article?delay=0&timer=900`,
      '--wait-selector',
      '#article-title[data-article="1"]'
    ]), 'Navigated. HTTP 200 OK.')
    assert.match(await runPage(runtime, 'read', []), /first fixture article is rendered/)
  })
  await withRuntime(async (runtime) => {
    const read = await runPage(runtime, 'read', [
      `${server.origin}/article?delay=0&timer=900`,
      '--wait-selector',
      '#article-title[data-article="1"]'
    ])
    assert.match(read, /first fixture article is rendered/)
  })
})

test('click swaps the article without reload, snapshot IDs work, and delayed swaps need wait', async () => {
  await withRuntime(async (runtime) => {
    await runPage(runtime, 'open', [`${server.origin}/article?delay=50&swapdelay=1200`])
    const boot = await runtime.call('evaluate', { script: 'window.__boot' })
    const before = requestCount()
    const oldNextId = parseLeadingId((await runPage(runtime, 'snapshot', [])).split('\n').find((line) => line.includes("button 'Next article'")))

    assert.match(await runPage(runtime, 'click', ['#next']), /Clicked element \(selector: #next\).*\/article\/2/)
    assert.match(await runPage(runtime, 'read', []), /second fixture article was installed by a click handler/)
    const parsed = JSON.parse(await runPage(runtime, 'read', ['--json']))
    assert.equal(parsed.url, `${server.origin}/article/2`)
    assert.equal(parsed.title, 'Fixture Article Two After Swap')
    assert.deepEqual(parsed.authors, ['Grace Fixture'])
    assert.match(await runPage(runtime, 'html', []), /Fixture Article Two After Swap/)
    assert.match(await runPage(runtime, 'markdown', []), /# Fixture Article Two After Swap/)

    await assert.rejects(runPage(runtime, 'click', [`@${oldNextId}`]), /NodeNotFound/)
    const freshNextId = parseLeadingId((await runPage(runtime, 'snapshot', [])).split('\n').find((line) => line.includes("button 'Next article'")))
    assert.notEqual(freshNextId, oldNextId)
    assert.match(await runPage(runtime, 'click', [`@${freshNextId}`]), /Clicked element \(backendNodeId:/)
    assert.match(await runPage(runtime, 'read', []), /third fixture article was reached/)

    assert.match(await runPage(runtime, 'click', ['#next-delayed']), /\/article\/3/)
    assert.match(await runPage(runtime, 'read', []), /third fixture article was reached/)
    assert.match(await runPage(runtime, 'wait', ['#article-title[data-article="1"]']), /^Element found\. backendNodeId: \d+$/)
    assert.match(await runPage(runtime, 'read', []), /first fixture article is rendered/)
    assert.equal(requestCount(), before)
    assert.equal(await runtime.call('evaluate', { script: 'window.__boot' }), boot)
  })
})

test('title containing Page url: HTTP 404 does not reject a successful click', async () => {
  await withRuntime(async (runtime) => {
    await runPage(runtime, 'open', [`${server.origin}/title404`])
    const clicked = await runPage(runtime, 'click', ['#go'])
    assert.match(clicked, /HTTP 200 OK, title: Page url: HTTP 404/)
    assert.equal(await runtime.call('evaluate', { script: "document.getElementById('go').getAttribute('data-clicked')" }), 'yes')
    assert.match(await runPage(runtime, 'html', []), /data-clicked="yes"/)
    const parsed = JSON.parse(await runPage(runtime, 'read', ['--json']))
    assert.equal(typeof parsed.isArticle, 'boolean')
    assert.equal(parsed.url, `${server.origin}/title404`)
  })
})

test('fill, press, scroll, and back respect value redaction and history limits', async () => {
  await withRuntime(async (runtime) => {
    await runPage(runtime, 'open', [`${server.origin}/form`])
    const inputId = parseLeadingId((await runPage(runtime, 'snapshot', [])).split('\n').find((line) => line.includes('textbox')))
    const secret = 'super-secret-value-987'
    const before = requestCount()

    const filled = await runPage(runtime, 'fill', [`@${inputId}`, secret])
    assert.match(filled, /Filled element/)
    assert.ok(!filled.includes(secret))
    assert.match(filled, /\[redacted\]/)
    assert.equal(await runtime.call('evaluate', { script: "document.getElementById('name').value" }), secret)

    const filledCss = await runPage(runtime, 'fill', ['#name', 'hello', 'world'])
    assert.ok(!filledCss.includes('hello world'))
    assert.match(await runPage(runtime, 'press', ['Tab']), /Pressed key 'Tab'/)
    assert.match(await runPage(runtime, 'click', ['#submit']), /Clicked element \(selector: #submit\)/)
    assert.equal(await runtime.call('evaluate', { script: "document.getElementById('result').textContent" }), 'Submitted: hello world')
    assert.equal(requestCount(), before)
  })

  await withRuntime(async (runtime) => {
    await runPage(runtime, 'open', [`${server.origin}/large?kb=64`])
    const before = requestCount()
    const down = await runPage(runtime, 'scroll', ['down'])
    const y = down.match(/Scrolled window to x: \d+, y: (\d+)/)
    assert.ok(y && Number(y[1]) > 0)
    assert.equal(await runtime.call('evaluate', { script: 'window.scrollY' }), y[1])
    assert.match(await runPage(runtime, 'scroll', ['up']), /Scrolled window to x: 0, y: 0/)
    assert.equal(await runtime.call('evaluate', { script: 'window.scrollY' }), '0')
    assert.equal(requestCount(), before)
  })

  await withRuntime(async (runtime) => {
    await runPage(runtime, 'open', [`${server.origin}/article?delay=50`])
    const boot = await runtime.call('evaluate', { script: 'window.__boot' })
    const before = requestCount()
    await assert.rejects(
      runPage(runtime, 'back', []),
      (error) => {
        assert.equal(error.code, 'NO_HISTORY')
        assert.match(error.message, /same-document/)
        assert.match(error.message, /pushState/)
        return true
      }
    )
    assert.equal(await runtime.call('getUrl'), `${server.origin}/article?delay=50`)
    await runPage(runtime, 'click', ['#next'])
    assert.equal(await runtime.call('getUrl'), `${server.origin}/article/2`)
    assert.equal(await runPage(runtime, 'back', []), `${server.origin}/article?delay=50`)
    await assert.rejects(runPage(runtime, 'back', []), (error) => {
      assert.equal(error.code, 'NO_HISTORY')
      return true
    })
    assert.match(await runPage(runtime, 'read', []), /first fixture article is rendered/)
    assert.equal(requestCount(), before)
    assert.equal(await runtime.call('evaluate', { script: 'window.__boot' }), boot)
  })

  await withRuntime(async (runtime) => {
    const url = `${server.origin}/article?delay=50`
    await runPage(runtime, 'open', [url])
    await runtime.call('evaluate', { script: "history.pushState(null, '', location.href); 'ok'" })
    assert.equal(await runPage(runtime, 'back', []), url)
    await assert.rejects(runPage(runtime, 'back', []), (error) => {
      assert.equal(error.code, 'NO_HISTORY')
      return true
    })
  })
})

test('html and markdown return full current output with no truncation', async () => {
  await withRuntime(async (runtime) => {
    await runPage(runtime, 'open', [`${server.origin}/large?kb=64`])
    const before = requestCount()
    const html = await runPage(runtime, 'html', [])
    assert.ok(html.length > 50000)
    assert.match(html, /Final large marker paragraph\./)
    assert.ok(html.includes('<!--END-OF-LARGE-->'))
    assert.ok(!html.includes('[truncated]'))
    const markdown = await runPage(runtime, 'markdown', [])
    assert.ok(markdown.length > 20000)
    assert.match(markdown, /Final large marker paragraph\./)
    assert.ok(!markdown.includes('[truncated]'))
    assert.equal(requestCount(), before)
  })
})

test('non-article control returns empty plain output and preserved JSON', async () => {
  await withRuntime(async (runtime) => {
    const page = tracked(runtime)
    await runPage(page, 'open', [`${server.origin}/nonarticle`])
    const before = requestCount()
    assert.equal(await runPage(page, 'read', []), '')
    const parsed = JSON.parse(await runPage(page, 'read', ['--json']))
    assert.equal(Object.keys(parsed)[0], 'url')
    assert.equal(parsed.url, `${server.origin}/nonarticle`)
    assert.equal(parsed.modelVersion, 'webxtract-0.0.6')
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
  await withRuntime(async (runtime) => {
    for (const op of ['read', 'html', 'markdown', 'snapshot', 'back']) {
      await assert.rejects(
        runPage(runtime, op, []),
        (error) => {
          assert.equal(error.code, 'NO_PAGE')
          assert.match(error.message, /NO_PAGE/)
          return true
        }
      )
    }
    const page = tracked(runtime)
    const beforeDocs = server.requests.filter((request) => request.path !== '/api/article').length
    const parsed = JSON.parse(await runPage(page, 'read', [`${server.origin}/article?delay=50`, '--json']))
    assert.equal(parsed.url, `${server.origin}/article?delay=50`)
    assert.equal(parsed.title, 'Fixture Article One')
    assert.equal(server.requests.filter((request) => request.path !== '/api/article').length, beforeDocs + 1)
    assert.deepEqual(page.calls.slice(-3).map((call) => call.tool), ['goto', 'getUrl', 'html'])
  })
})

test('failed HTTP navigation blocks read until recovery, stays isolated, and clears after close', async () => {
  await withRuntime(async (runtimeA) => {
    await withRuntime(async (runtimeB) => {
      const pageA = tracked(runtimeA)
      await assert.rejects(runPage(pageA, 'read', [`${server.origin}/status/404`]), (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        assert.match(error.message, /HTTP 404/)
        return true
      })

      const requestsAfterFailure = requestCount()
      const html = await runPage(pageA, 'html', [])
      assert.match(html, /Missing Article 404/)
      const markdown = await runPage(pageA, 'markdown', [])
      assert.match(markdown, /# Missing Article 404/)
      assert.equal(requestCount(), requestsAfterFailure)

      await assert.rejects(runPage(pageA, 'click', ['#next']), (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        assert.match(error.message, /HTTP 404/)
        return true
      })
      assert.equal(requestCount(), requestsAfterFailure)

      const callsBeforeRejectedRead = pageA.calls.length
      for (const args of [[], ['--json']]) {
        await assert.rejects(runPage(pageA, 'read', args), (error) => {
          assert.equal(error.code, 'HTTP_ERROR')
          assert.match(error.message, /HTTP 404/)
          return true
        })
      }
      assert.equal(pageA.calls.length, callsBeforeRejectedRead)

      assert.equal(await runPage(runtimeB, 'open', [`${server.origin}/article?delay=50`]), 'Navigated. HTTP 200 OK.')
      assert.match(await runPage(runtimeB, 'read', []), /first fixture article is rendered/)
      await assert.rejects(runPage(pageA, 'read', []), (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        return true
      })

      assert.match(await runPage(pageA, 'read', [`${server.origin}/article?delay=50`]), /first fixture article is rendered/)
      assert.match(await runPage(pageA, 'read', []), /first fixture article is rendered/)

      await assert.rejects(runPage(pageA, 'open', [`${server.origin}/status/404`]), (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        return true
      })
      await assert.rejects(runPage(pageA, 'read', ['--json']), (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        return true
      })
      assert.equal(await runPage(pageA, 'open', [`${server.origin}/article?delay=50`]), 'Navigated. HTTP 200 OK.')
      assert.match(await runPage(pageA, 'read', []), /first fixture article is rendered/)

      await assert.rejects(runPage(pageA, 'open', [`${server.origin}/status/404`]), (error) => {
        assert.equal(error.code, 'HTTP_ERROR')
        return true
      })
      await runtimeA.close()
      await assert.rejects(runPage(pageA, 'html', []), (error) => {
        assert.equal(error.code, 'NO_PAGE')
        return true
      })
      await assert.rejects(runPage(pageA, 'read', []), (error) => {
        assert.equal(error.code, 'NO_PAGE')
        return true
      })
    })
  })
})

test('argument, protocol, HTTP, timeout, extraction, and fill errors are checked', async () => {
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

  await withRuntime(async (runtime) => {
    for (const status of ['404', '500']) {
      await assert.rejects(
        runPage(runtime, 'open', [`${server.origin}/status/${status}`]),
        (error) => {
          assert.equal(error.code, 'HTTP_ERROR')
          assert.match(error.message, new RegExp(`HTTP ${status}`))
          return true
        }
      )
    }
  })

  const timeoutPage = {
    async call(tool) {
      return tool === 'goto'
        ? 'Navigation started (HTTP 200 OK) but the page did not finish loading before the timeout.'
        : ''
    }
  }
  await assert.rejects(runPage(timeoutPage, 'open', ['http://example.test/']), (error) => {
    assert.equal(error.code, 'TIMEOUT')
    return true
  })

  const httpTextPage = {
    async call(tool) {
      return tool === 'goto' ? 'Navigated. HTTP 503 Service Unavailable.' : ''
    }
  }
  await assert.rejects(runPage(httpTextPage, 'open', ['http://example.test/']), (error) => {
    assert.equal(error.code, 'HTTP_ERROR')
    assert.match(error.message, /HTTP 503/)
    return true
  })

  const fillErrorPage = {
    async call() { throw new Error('fill failed for secret-fill-value-321') }
  }
  await assert.rejects(runPage(fillErrorPage, 'fill', ['#x', 'secret-fill-value-321']), (error) => {
    assert.ok(!error.message.includes('secret-fill-value-321'))
    assert.match(error.message, /\[redacted\]/)
    return true
  })

  const fakeReadPage = (html) => ({
    calls: [],
    async call(tool) {
      this.calls.push(tool)
      if (tool === 'getUrl') return 'http://example.test/a'
      if (tool === 'html') return html
      throw new Error(`unexpected tool ${tool}`)
    }
  })
  const noFallbackPage = fakeReadPage('<html><body><p>plain</p></body></html>')
  assert.equal(await runPage(noFallbackPage, 'read', []), '')
  assert.deepEqual(noFallbackPage.calls, ['getUrl', 'html'])

  for (const [html, code] of [
    ['', 'emptyInput'],
    ['plain text without markup', 'parseError'],
    [`<html><body>${'a'.repeat(10 * 1024 * 1024)}</body></html>`, 'inputTooLarge']
  ]) {
    const page = fakeReadPage(html)
    await assert.rejects(runPage(page, 'read', []), (error) => {
      assert.equal(error.code, code)
      return true
    })
    assert.deepEqual(page.calls, ['getUrl', 'html'])
  }
})
