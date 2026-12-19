// src/capture.js
//
// Turning a DOM element into a PNG Blob, and deciding what to say when that fails.
//
// The picker owns selection and UI; this module owns rendering. It holds the
// html2canvas configuration, the workarounds that configuration needs (backdrop
// resolution, the negative-SVG-rect clamp), and the classification of what went
// wrong — including the user-facing wording, since the pre-flight checks below are
// already the place that knows *why* a capture can't happen.
//
// Nothing here touches the picker's DOM or its state: capture takes an element and
// returns a Blob.

import html2canvas from 'html2canvas'
import { firstOpaqueBackgroundColor, normalizeDocumentColors } from './color-utils.js'

// Messages for failures we don't recognise, keyed by the action the user chose.
// Expected limitations carry their own userMessage from the pre-flight checks.
const ACTION_FALLBACK_MESSAGE = {
  Copy: 'Copy failed — capture or clipboard error.',
  Download: 'Download failed — please try again.',
}
const EXPECTED_LIMIT_MESSAGE =
  'Can\'t capture — the element may be inside a protected or cross-origin frame.'
const UNKNOWN_FAILURE_MESSAGE = 'Capture failed.'

// Fail fast on slow/blocked images instead of waiting html2canvas's 15 s default.
// Complex SPAs (e.g. Cloudflare-protected pages) can have CDN assets that hang on
// CORS preflight for a long time before the browser gives up.
const IMAGE_TIMEOUT_MS = 3000

// Determines the backdrop to capture a node-scoped element against. html2canvas
// otherwise defaults to opaque WHITE, which makes a translucent element (e.g. a
// shadcn card with a semi-transparent fill, or any element with no background of
// its own) composite over white and render as a washed-out grey box. Instead we
// walk from the target up through its ancestors (and on to body/html) and use the
// first fully opaque background colour we find — the page's real backdrop — so
// translucent fills composite over the colour they actually sit on. Falls back to
// white when nothing opaque is found (e.g. a genuinely transparent page).
function resolveCaptureBackground(target) {
  const view = target.ownerDocument.defaultView || window
  const colors = []
  for (let el = target; el; el = el.parentElement) {
    colors.push(view.getComputedStyle(el).backgroundColor)
  }
  return firstOpaqueBackgroundColor(colors) ?? '#ffffff'
}

// Clamps negative SVG <rect> width/height in a cloned document.
//
// Sub-pixel layout and CSS transforms can produce negative values. These cause
// browser SVG validation errors and may abort html2canvas. Both the HTML
// presentation attribute and the CSS-applied value have to be checked — either can
// carry the negative on its own.
//
// A document with no defaultView has no getComputedStyle, so there is nothing to
// read and this is a no-op. Exported for testing; in production it runs from the
// onclone hook below.
export function clampNegativeSvgRects(doc) {
  const view = doc?.defaultView
  if (!view) return

  doc.querySelectorAll('rect').forEach(rect => {
    const aw = parseFloat(rect.getAttribute('width'))
    const ah = parseFloat(rect.getAttribute('height'))
    if (!isNaN(aw) && aw < 0) rect.setAttribute('width', '0')
    if (!isNaN(ah) && ah < 0) rect.setAttribute('height', '0')
    const cs = view.getComputedStyle(rect)
    const cw = parseFloat(cs.width)
    const ch = parseFloat(cs.height)
    if (!isNaN(cw) && cw < 0) rect.style.setProperty('width', '0px', 'important')
    if (!isNaN(ch) && ch < 0) rect.style.setProperty('height', '0px', 'important')
  })
}

// html2canvas waits for every image in its hidden clone of the page to finish
// loading, and nothing limits that wait: one image that never answers and the
// capture never ends. While html2canvas runs, this gives those images
// IMAGE_TIMEOUT_MS, then drops the ones still loading from the clone, so the
// capture goes on without them. Returns a function that stops the watch.
function limitCloneImageWait(doc) {
  const existing = new Set(doc.querySelectorAll('iframe.html2canvas-container'))
  let deadline = null
  const timer = setInterval(() => {
    const frame = [...doc.querySelectorAll('iframe.html2canvas-container')]
      .find(el => !existing.has(el))
    if (!frame) return
    deadline ??= Date.now() + IMAGE_TIMEOUT_MS
    if (Date.now() < deadline) return
    for (const img of frame.contentDocument?.images ?? []) {
      if (img.complete) continue
      img.closest('picture')?.querySelectorAll('source').forEach(source => source.remove())
      img.removeAttribute('srcset')
      img.removeAttribute('src')
    }
  }, 100)
  return () => clearInterval(timer)
}

// html2canvas copies every computed style of most elements one by one. Chrome lists
// a page's custom properties (--*) among them, and a site with a large design system
// has thousands, which froze the tab for many seconds. The copied values are already
// resolved, so the copy doesn't need them. Chrome lists them after the standard
// properties: while html2canvas runs, this ends each list before the first one.
// Content scripts have their own `window`, so the page never sees the replacement.
// Returns a function that puts the original back.
function hideCustomProperties(view) {
  const original = view.getComputedStyle
  const names = [...original.call(view, view.document.documentElement)]
  const firstCustom = names.findIndex(name => name.startsWith('--'))
  const standardCount = firstCustom === -1 ? names.length : firstCustom
  view.getComputedStyle = (...args) => {
    const style = original.apply(view, args)
    if (style.length > standardCount) {
      Object.defineProperty(style, 'length', { value: standardCount, configurable: true })
    }
    return style
  }
  return () => { view.getComputedStyle = original }
}

// html2canvas finds each font's baseline by placing this 1x1 image beside text in the
// page. Where the page makes images `display: block`, as Tailwind does, the image drops
// to the next line, and all text is drawn too low and cut off. This keeps that one
// image inline. Returns a function that removes the rule.
const BASELINE_IMAGE =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
function keepBaselineImageInline(doc) {
  const style = doc.createElement('style')
  style.textContent = `img[src="${BASELINE_IMAGE}"] { display: inline !important }`
  doc.documentElement.appendChild(style)
  return () => style.remove()
}

// html2canvas keeps a box's shadow off the box by clipping to everything around it, but
// takes "everything" to be the canvas's own size, measured from the top left of the
// page. A box further across or down than that gets its shadow painted on top of it.
// This sizes `canvas` as html2canvas would, then reports a size that reaches past the
// end of the page, which is what the clipping reads.
function sizeCanvas(canvas, { width, height }) {
  const page = document.documentElement
  for (const [side, size, extent] of [
    ['width', width, page.scrollWidth],
    ['height', height, page.scrollHeight],
  ]) {
    canvas[side] = Math.floor(size * window.devicePixelRatio)
    Object.defineProperty(canvas, side, { value: canvas[side] + extent })
  }
}

// html2canvas's clone of the page has the style sheets and fonts found in the page's
// HTML, but not those a script added: without them a page that is styled this way comes
// out with no styles at all, and text in such a font is measured in another one, so its
// words overlap. This adds both to the clone and waits, IMAGE_TIMEOUT_MS at most, for
// the fonts the clone then starts to load.
async function copyScriptedStyles(from, to) {
  const sheets = [...from.adoptedStyleSheets ?? []].map(sheet => {
    // A sheet belongs to the document it was made for, so the clone needs its own.
    const copy = new to.defaultView.CSSStyleSheet({ media: sheet.media.mediaText, disabled: sheet.disabled })
    copy.replaceSync([...sheet.cssRules].map(rule => rule.cssText).join('\n'))
    return copy
  })
  const fonts = [...from.fonts ?? []].filter(font => {
    // Fonts from the page's own CSS are in the clone already, and can't be added by hand.
    try { return to.fonts.add(font) } catch { return false }
  })
  if (!sheets.length && !fonts.length) return

  to.adoptedStyleSheets = sheets
  to.documentElement.getBoundingClientRect() // lays the clone out, which starts the fonts loading
  await Promise.race([to.fonts.ready, new Promise(resolve => setTimeout(resolve, IMAGE_TIMEOUT_MS))])
}

// html2canvas can only be pointed at an HTML element. For an SVG element (an icon,
// a logo, one shape in a chart) this returns the HTML element around it, plus the
// crop that leaves just the element the user picked.
function resolveRenderTarget(target) {
  let host = target
  while (host.parentElement && !(host instanceof HTMLElement)) host = host.parentElement
  if (host === target) return { host, crop: {} }
  // For <body>, html2canvas measures from the top left of the whole document.
  const outer = host === host.ownerDocument.body
    ? { left: -window.scrollX, top: -window.scrollY }
    : host.getBoundingClientRect()
  const inner = target.getBoundingClientRect()
  return {
    host,
    crop: {
      x: inner.left - outer.left,
      y: inner.top - outer.top,
      width: Math.ceil(inner.width),
      height: Math.ceil(inner.height),
    },
  }
}

// True when an error represents an expected browser limitation (cross-origin frame,
// detached element) rather than a genuine defect. Errors we raise ourselves are
// tagged with `expected`; html2canvas exports no typed errors, so its own failures
// can only be matched on message text.
export function isExpectedCaptureLimit(err) {
  if (err?.expected === true) return true
  const msg = err?.message ?? String(err ?? '')
  return msg.includes('Unable to find element in cloned iframe') ||
         msg.includes('cross-origin') ||
         msg.includes('no longer in the document')
}

// Classifies a capture failure and picks what the user should be told.
// `expected` distinguishes a browser limitation (warn, explain) from a defect
// (error, log it). `action` is the dialog action in progress ('Copy' | 'Download').
export function classifyCaptureError(err, action) {
  const expected = isExpectedCaptureLimit(err)
  const message = err?.userMessage ??
    (expected
      ? EXPECTED_LIMIT_MESSAGE
      : ACTION_FALLBACK_MESSAGE[action] ?? UNKNOWN_FAILURE_MESSAGE)
  return { expected, message }
}

// Renders `target` to a PNG Blob. Rejects on the pre-flight limits below, on any
// html2canvas failure, and when the canvas can't produce a blob — classify the
// rejection with classifyCaptureError.
export async function captureElement(target) {
  // Pre-flight: reject detached elements before paying the cost of html2canvas.
  // A fast-updating page can remove the selected node between click and capture.
  if (!target.isConnected) {
    const err = new Error('Element is no longer in the document.')
    err.expected = true
    err.userMessage = 'Can\'t capture — the element was removed before the screenshot was taken.'
    throw err
  }

  // Pre-flight: cross-origin iframes cannot be cloned by html2canvas.
  // elementsFromPoint returns the <iframe> element itself for cross-origin frames,
  // and html2canvas will reject with "Unable to find element in cloned iframe".
  if (target.tagName === 'IFRAME') {
    try { void target.contentWindow?.location?.href }
    catch {
      const err = new Error('Cross-origin iframe cannot be captured.')
      err.expected = true
      err.userMessage = 'Can\'t capture — this element is inside a cross-origin frame.'
      throw err
    }
  }

  const { host, crop } = resolveRenderTarget(target)
  const stopImageWait = limitCloneImageWait(target.ownerDocument)
  const removeBaselineRule = keepBaselineImageInline(target.ownerDocument)
  const restoreComputedStyle = hideCustomProperties(target.ownerDocument.defaultView)
  const sizedCanvas = document.createElement('canvas')
  const canvas = await html2canvas(host, {
    ...crop,
    canvas: sizedCanvas,
    scale: window.devicePixelRatio,
    useCORS: true,
    logging: false,
    // Capture against the page's real background instead of html2canvas's default
    // white, so translucent backgrounds keep their true tone (see helper above).
    backgroundColor: resolveCaptureBackground(target),
    imageTimeout: IMAGE_TIMEOUT_MS,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    windowWidth: window.innerWidth,
    windowHeight: window.innerHeight,
    async onclone(doc, clonedHost) {
      await copyScriptedStyles(target.ownerDocument, doc)
      // Two things abort a capture outright and both are fixable in the clone:
      // invalid SVG geometry, and colour functions html2canvas can't parse
      // (oklch(), color(), color-mix(), and any future CSS colour syntax — it
      // only knows rgb/rgba/hsl/hsla). Each belongs to the module named for it.
      clampNegativeSvgRects(doc)
      normalizeDocumentColors(doc)
      const { width, height } = clonedHost.getBoundingClientRect()
      sizeCanvas(sizedCanvas, {
        width: crop.width ?? Math.ceil(width),
        height: crop.height ?? Math.ceil(height),
      })
    },
  }).finally(() => {
    stopImageWait()
    removeBaselineRule()
    restoreComputedStyle()
  })

  return new Promise((resolve, reject) =>
    canvas.toBlob(b => b ? resolve(b) : reject(new Error('toBlob failed')), 'image/png')
  )
}
