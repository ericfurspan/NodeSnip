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
// Any font that looks unlike the default one.
const FONT = '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf'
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
  'styles added by script': {
    html: `<!doctype html><div id="t">some text</div><script>
      const sheet = new CSSStyleSheet()
      sheet.replaceSync('#t{width:200px;height:80px;background:${BLUE};color:white;font:20px/80px sans-serif}')
      document.adoptedStyleSheets = [sheet]
    </script>`,
    check: looksLikePage,
  },
  'font added by script': {
    html: box('#t{color:white;font:30px/80px Added,sans-serif;white-space:nowrap}',
      `<div id="t">illi illi</div><script>
        new FontFace('Added', 'url(/font.ttf)').load().then(font => {
          document.fonts.add(font)
          document.body.className = 'ready'
        })
      </script>`),
    ready: '.ready',
    check: looksLikePage,
  },
  'part of the page drawn only on screen': {
    html: box('#t{height:3000px;color:white;font:40px/80px sans-serif}#t>p{margin:0 0 420px;content-visibility:auto;contain-intrinsic-size:auto 80px}',
      `<div id="t">${'<p>some text</p>'.repeat(6)}</div>`),
    height: 3000,
    check: looksLikePage,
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

// Nearly every pixel is close to what Chrome itself draws; letter edges may differ.
function looksLikePage(png, page) {
  let far = 0
  for (let at = 0; at < png.data.length; at += 4) {
    if ([0, 1, 2].some(i => Math.abs(png.data[at + i] - page.data[at + i]) > 90)) far++
  }
  const share = far / (png.width * png.height)
  console.log(`  ${(share * 100).toFixed(2)}% of pixels differ`)
  if (share > 0.04) throw new Error(`${(share * 100).toFixed(1)}% of pixels differ from the page`)
}

const isBlue = ([r, g, b]) => b > 120 && b > r + 60 && b > g + 40

async function capture(page, name, { html, check, ready = '#t', height: wanted = 80 }) {
  await page.route('https://fixture.test/**', route =>
    route.request().url().endsWith('/hang.png') ? undefined
      : route.request().url().endsWith('/font.ttf') ? route.fulfill({ contentType: 'font/ttf', path: FONT })
      : route.fulfill({ contentType: 'text/html', body: html }))
  await page.goto('https://fixture.test/', { waitUntil: 'commit' })
  await page.locator(ready).waitFor()
  // What Chrome draws, before NodeSnip is on the page.
  const shown = PNG.sync.read(await page.locator('#t').screenshot({ path: `${OUT}/${name.replaceAll(' ', '-')}-page.png` }))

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
  const point = [x + width / 2, y + Math.min(height / 2, 300)]
  await page.mouse.move(...point)
  await page.mouse.click(...point)
  const shownError = page.locator('#nodesnip-error').waitFor({ timeout: 15000 })
    .then(async () => { throw new Error(await page.locator('#nodesnip-error').textContent()) })
  const download = page.waitForEvent('download', { timeout: 15000 })
  shownError.catch(() => {})
  download.catch(() => {})
  await page.locator('#ns-btn-download').click()

  const path = `${OUT}/${name.replaceAll(' ', '-')}.png`
  await (await Promise.race([download, shownError])).saveAs(path)
  const png = PNG.sync.read(readFileSync(path))
  if (png.width !== 200 || png.height !== wanted) throw new Error(`saved ${png.width}x${png.height}, expected 200x${wanted}`)
  for (const [px, py] of [[100, 40], [195, 5], [195, 75]]) {
    const at = (py * png.width + px) * 4
    const color = [...png.data.subarray(at, at + 3)]
    if (!isBlue(color)) throw new Error(`pixel ${px},${py} is rgb(${color}), expected blue`)
  }
  check?.(png, shown)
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
