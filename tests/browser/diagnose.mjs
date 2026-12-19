// Temporary: drives the built content script in real Chrome to find why captures fail.
import { chromium } from 'playwright-core'
import { readFileSync } from 'node:fs'
const script = readFileSync(process.argv[2], 'utf8')
const ok = 'color:oklch(0.5 0.2 250);background-color:oklch(0.9 0.05 250);'
const fixture = (css, body = '<div id=t class=x>Hello <b>there</b></div>') =>
  `<!doctype html><style>#t{width:200px;height:80px}${css}</style>${body}`
const fixtures = {
  plain: fixture(''),
  oklch: fixture(`.x{${ok}}`),
  'oklch + transition': fixture(`.x{${ok}transition:color .15s,background-color .15s}`),
  'oklch + transition important': fixture(`.x{${ok}transition:all .15s!important}`),
  'oklch on body, child transition': fixture(`body{${ok}} .x{transition:all .15s}`),
  'plain + transition': fixture('.x{color:red;transition:all .15s}'),
  'oklch animation': fixture(`@keyframes k{from{${ok}}to{color:oklch(0.2 0.1 20)}} .x{animation:k 2s infinite}`),
  'gradient in oklab': fixture('.x{background-image:linear-gradient(to right in oklab,oklch(0.5 0.2 250),red)}'),
  'color-mix': fixture('.x{background:color-mix(in oklab,red 50%,transparent)}'),
  'lazy image far below': fixture('', '<div id=t>Hello</div><div style="height:9000px"></div><img loading=lazy src="/i.png" width=50 height=50>'),
  'image that never answers': fixture('', '<div id=t>Hello</div><img src="/hang.png" width=50 height=50>'),
  '::before oklch + transition': fixture(`.x::before{content:"a";${ok}transition:all .2s}`),
}
const sites = ['https://github.com/ericfurspan/NodeSnip', 'https://tailwindcss.com', 'https://ui.shadcn.com',
  'https://linear.app', 'https://stripe.com', 'https://web.dev', 'https://react.dev', 'https://developer.mozilla.org/en-US/', 'https://www.bbc.com/news', 'https://vercel.com', 'https://www.theverge.com', 'https://news.ycombinator.com', 'https://en.wikipedia.org/wiki/HTML']
const browser = await chromium.launch({ channel: 'chrome' })
console.log('Chrome', browser.version())
async function attempt(name, load, action) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true })
  const page = await context.newPage()
  try {
    await load(page)
    await page.waitForTimeout(500)
    const cdp = await context.newCDPSession(page)
    const logs = []
    cdp.on('Runtime.consoleAPICalled', e => {
      const t = e.args.map(a => a.description ?? a.value).join(' ')
      if (t.includes('[NodeSnip]')) logs.push(t.split('\n').slice(0, 4).join(' | '))
    })
    await cdp.send('Runtime.enable')
    const { frameTree } = await cdp.send('Page.getFrameTree')
    const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'nodesnip' })
    const run = expression => cdp.send('Runtime.evaluate', { contextId: executionContextId, expression, awaitPromise: true })
    const target = page.locator('#t, h1:visible, main:visible, header:visible').first()
    await target.scrollIntoViewIfNeeded({ timeout: 5000 })
    const box = await target.boundingBox()
    await run('globalThis.chrome={runtime:{onMessage:{addListener(){}},sendMessage(){}}}')
    const injected = await run(script)
    if (injected.exceptionDetails) logs.push('inject: ' + injected.exceptionDetails.exception?.description)
    const x = box.x + Math.min(box.width / 2, 100), y = box.y + Math.min(box.height / 2, 20)
    await page.mouse.move(x, y); await page.mouse.move(x + 1, y + 1)
    await page.mouse.click(x + 1, y + 1)
    const download = action === 'download' ? page.waitForEvent('download', { timeout: 20000 }).then(() => 'saved', () => 'no file') : null
    const started = Date.now()
    await page.locator(`#ns-btn-${action}`).click({ timeout: 5000 })
    const ended = await Promise.race([download ?? new Promise(() => {}), page.locator('#nodesnip-error').waitFor({ timeout: 20000 }).then(() => 'error', () => 'no file'),
      ...(download ? [] : [page.locator('#nodesnip-spinner').waitFor({ state: 'detached', timeout: 20000 }).then(() => 'copied', () => 'HUNG')])])
    await page.waitForTimeout(100)
    const shown = await page.locator('#nodesnip-error').textContent({ timeout: 300 }).catch(() => '')
    if (ended === 'no file' || ended === 'HUNG') logs.push(ended + ' ' + JSON.stringify(await page.evaluate(() => {
      const d = document.querySelector('iframe.html2canvas-container')?.contentDocument
      const imgs = [...(d?.images ?? [])]
      return { clone: !!d, ready: d?.readyState, fonts: d?.fonts.status, images: imgs.length, pending: imgs.filter(i => !i.complete).length, lazyPending: imgs.filter(i => !i.complete && i.loading === 'lazy').length }
    })))
    console.log(`${shown || logs.length ? 'FAIL' : 'ok  '} ${action} ${name} (${Date.now() - started} ms) ${shown} ${logs.join(' || ')}`)
  } catch (err) {
    console.log(`?    ${action} ${name}: ${err.message.split('\n')[0]}`)
  } finally { await context.close() }
}
for (const [name, html] of Object.entries(fixtures)) {
  await attempt(name, async p => {
    await p.route('https://fixture.test/', r => r.fulfill({ contentType: 'text/html', body: html }))
    await p.route('**/i.png', r => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>' }))
    await p.route('**/hang.png', () => {})
    await p.goto('https://fixture.test/', { waitUntil: 'commit' })
  }, 'download')
}
await attempt('plain', async p => {
  await p.route('https://fixture.test/', r => r.fulfill({ contentType: 'text/html', body: fixtures.plain }))
  await p.goto('https://fixture.test/')
}, 'copy')
for (const url of sites) for (const action of ['download', 'copy'])
  await attempt(url, p => p.goto(url, { waitUntil: 'load', timeout: 30000 }), action)
await browser.close()
