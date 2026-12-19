// Runs the built content script in real Chrome against pages that used to break
// captures, and checks each saved PNG. jsdom can't see these faults: they come from
// Chrome's own computed styles, image loading and rendering.
//
//   npm run build && npm install --no-save playwright-core && node tests/browser/capture.mjs
//
// The script is injected into an isolated world, as chrome.scripting does. The
// toolbar click and the extension's own clipboard permission are not covered.

import { chromium } from 'playwright-core'
import { mkdirSync, readFileSync } from 'node:fs'
import { PNG } from 'pngjs'

const OUT = 'browser-captures'
const script = readFileSync('dist/content.js', 'utf8')
const BLUE = 'oklch(0.5 0.2 260)'
const box = (css, body = '<div id="t"></div>') =>
  `<!doctype html><style>#t{width:200px;height:80px;background:${BLUE}}${css}</style>${body}`
const manyVariables = Array.from({ length: 2000 }, (_, i) => `--v${i}:${i}px`).join(';')

const cases = {
  'plain element': { html: box('') },
  'color with an important transition': { html: box('#t{transition:all .2s!important}') },
  'pseudo-element color with a transition': {
    html: box(`#t::before{content:"a";color:${BLUE};background:${BLUE};transition:all .2s}`),
  },
  'image that never answers': { html: box('', '<div id="t"></div><img src="/hang.png">') },
  'shape inside an SVG': {
    html: `<!doctype html><svg width="300" height="200"><rect width="300" height="200" fill="red"/>
      <rect id="t" x="50" y="60" width="200" height="80" fill="blue"/></svg>`,
  },
  'shadowed box far down the page': {
    html: box('#t{margin:1500px 0 0 900px;box-shadow:0 4px 8px red}'),
  },
  'text where images are blocks': {
    html: box('img{display:block}#t{color:white;font:40px/80px sans-serif;text-indent:120px}', '<div id="t">HH</div>'),
    check: textIsCentered,
  },
  'page with thousands of custom properties': {
    html: box(`:root{${manyVariables}}`, `<div id="t"></div><x-page>${'<p>text</p>'.repeat(1500)}</x-page>`),
  },
}

// The white letters' top and bottom edges are about as far from the box's edges.
function textIsCentered(png) {
  const rows = Array.from({ length: png.height }, (_, y) => y).filter(y =>
    Array.from({ length: png.width }, (_, x) => (y * png.width + x) * 4)
      .some(at => png.data[at] > 200 && png.data[at + 1] > 200))
  const above = rows[0]
  const below = png.height - 1 - rows.at(-1)
  if (!rows.length || Math.abs(above - below) > 6) {
    throw new Error(`letters are ${above} px from the top and ${below} px from the bottom`)
  }
}

const isBlue = ([r, g, b]) => b > 120 && b > r + 60 && b > g + 40

async function capture(page, name, { html, check }) {
  await page.route('https://fixture.test/**', route =>
    route.request().url().endsWith('/hang.png') ? undefined
      : route.fulfill({ contentType: 'text/html', body: html }))
  await page.goto('https://fixture.test/', { waitUntil: 'commit' })
  await page.locator('#t').waitFor()

  const cdp = await page.context().newCDPSession(page)
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const { executionContextId: contextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id })
  const { exceptionDetails } = await cdp.send('Runtime.evaluate', {
    contextId,
    expression: `globalThis.chrome = { runtime: { onMessage: { addListener() {} }, sendMessage() {} } };\n${script}`,
  })
  if (exceptionDetails) throw new Error(`content script failed: ${exceptionDetails.exception?.description}`)

  await page.locator('#t').scrollIntoViewIfNeeded()
  const { x, y, width, height } = await page.locator('#t').boundingBox()
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.click(x + width / 2, y + height / 2)
  const shownError = page.locator('#nodesnip-error').waitFor({ timeout: 15000 })
    .then(async () => { throw new Error(await page.locator('#nodesnip-error').textContent()) })
  const download = page.waitForEvent('download', { timeout: 15000 })
  shownError.catch(() => {})
  download.catch(() => {})
  await page.locator('#ns-btn-download').click()

  const path = `${OUT}/${name.replaceAll(' ', '-')}.png`
  await (await Promise.race([download, shownError])).saveAs(path)
  const png = PNG.sync.read(readFileSync(path))
  if (png.width !== 200 || png.height !== 80) throw new Error(`saved ${png.width}x${png.height}, expected 200x80`)
  for (const [px, py] of [[100, 40], [195, 5], [195, 75]]) {
    const at = (py * png.width + px) * 4
    const color = [...png.data.subarray(at, at + 3)]
    if (!isBlue(color)) throw new Error(`pixel ${px},${py} is rgb(${color}), expected blue`)
  }
  check?.(png)
}

mkdirSync(OUT, { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
console.log(`Chrome ${browser.version()}`)
let failed = 0
for (const [name, test] of Object.entries(cases)) {
  const page = await browser.newPage()
  const started = Date.now()
  try {
    await capture(page, name, test)
    console.log(`✓ ${name} (${Date.now() - started} ms)`)
  } catch (err) {
    failed++
    console.log(`✗ ${name} (${Date.now() - started} ms): ${err.message.split('\n')[0]}`)
  }
  await page.close()
}
await browser.close()
process.exit(failed ? 1 : 0)
