// Temporary: reproduce two bad captures on the real sites.
import { chromium } from 'playwright-core'
import { mkdirSync, readFileSync } from 'node:fs'
const [, , bundle, OUT] = process.argv
mkdirSync(OUT, { recursive: true })
const script = readFileSync(bundle, 'utf8')
const browser = await chromium.launch({ channel: 'chrome', args: ['--disable-blink-features=AutomationControlled'] })
const ua = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version().split('.')[0]}.0.0.0 Safari/537.36`
async function capture(page, name, locator) {
  const cdp = await page.context().newCDPSession(page)
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const { executionContextId: contextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id })
  const run = async e => (await cdp.send('Runtime.evaluate', { contextId, expression: e, returnByValue: true })).result.value
  await run('globalThis.chrome={runtime:{onMessage:{addListener(){}},sendMessage(){}}}')
  await locator.evaluate(e => e.setAttribute('data-pick', ''))
  await run(`(()=>{const p=document.elementsFromPoint;Document.prototype.elementsFromPoint=function(){return [document.querySelector('[data-pick]')]}})()`)
  await run(`globalThis.__dump=(d)=>{const out=[];let e=d.querySelector('[data-pick]');const row=(e,k)=>{const r=e.getBoundingClientRect(),c=d.defaultView.getComputedStyle(e);return k+' '+e.tagName+'.'+String(e.className).slice(0,40)+' '+[r.x,r.y,r.width,r.height].map(Math.round)+' bg='+c.backgroundColor+' pos='+c.position+' ov='+c.overflow+' h='+c.height+' maxh='+c.maxHeight+' disp='+c.display+' box='+c.boxSizing};for(let a=e;a;a=a.parentElement||a.getRootNode().host)out.push(row(a,'up'));const walk=(n,k)=>{if(k>7||out.length>45)return;for(const c of n.children){const r=c.getBoundingClientRect();if(r.height>150){out.push(row(c,'down'+k));walk(c,k+1)}}};if(e)walk(e,1);return out.join('\\n')};
    setInterval(()=>{const f=document.querySelector('iframe.html2canvas-container');if(f&&f.contentDocument&&f.contentDocument.querySelector('[data-pick]'))globalThis.__clone=__dump(f.contentDocument)},15)`)
  console.log(`== ${name} LIVE\n` + await run('__dump(document)'))
  await run(script)
  await page.mouse.move(300, 300); await page.mouse.move(301, 301); await page.mouse.click(301, 301)
  const dl = page.waitForEvent('download', { timeout: 45000 })
  dl.catch(() => {})
  await page.locator('#ns-btn-download').click({ timeout: 8000 })
  try { await (await dl).saveAs(`${OUT}/${name}.png`); console.log(`== ${name} saved`) } catch (e) { console.log(`== ${name} no file ${await page.locator('#nodesnip-error').textContent({ timeout: 300 }).catch(() => '')}`) }
  console.log(`== ${name} CLONE\n` + await run('globalThis.__clone'))
}
async function site(name, url, pick) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2, userAgent: ua })
  const page = await ctx.newPage()
  try {
    const r = await page.goto(url, { waitUntil: 'load', timeout: 45000 })
    console.log(`== ${name} ${r?.status()} ${await page.title()}`)
    await page.waitForTimeout(5000)
    const target = await pick(page)
    await page.screenshot({ path: `${OUT}/${name}-page.png` })
    await capture(page, name, target)
  } catch (e) { console.log(`== ${name} ERROR ${e.message.split('\n')[0]}`); await page.screenshot({ path: `${OUT}/${name}-error.png` }).catch(() => {}) }
  await ctx.close()
}
await site('fidelity', 'https://digital.fidelity.com/prgw/digital/research/quote/dashboard/summary?symbol=INTC', async p => {
  await p.waitForTimeout(8000)
  for (let y = 0; y < 5000; y += 500) { await p.mouse.wheel(0, 500); await p.waitForTimeout(600) }
  const near = await p.evaluate(() => {
    const all = []; const walk = r => { for (const e of r.querySelectorAll('*')) { all.push(e); if (e.shadowRoot) walk(e.shadowRoot) } }; walk(document)
    return all.filter(e => /^(key statistics|more|view all|view more|see more|details?|view details|show more)/i.test((e.innerText || '').trim()) && (e.innerText || '').length < 60).map(e => e.tagName + '#' + e.id + '.' + String(e.className).slice(0, 50) + ' [' + e.innerText.trim() + '] ' + Math.round(e.getBoundingClientRect().y)).slice(0, 60)
  })
  console.log('near\n' + near.join('\n'))
  const open = () => p.getByText('Key statistics details').first().isVisible().catch(() => false)
  for (const b of await p.locator('button:visible, a:visible, [role=button]:visible').filter({ hasText: /^\s*(more|view all|view more|see more|view details|details|.*statistics.*)\s*$/i }).all()) {
    const label = (await b.innerText().catch(() => '')).trim()
    await b.click({ timeout: 3000, noWaitAfter: true }).catch(e => console.log('click', e.message.split('\n')[0])); await p.waitForTimeout(3000)
    console.log('clicked', label, await open(), p.url())
    if (await open()) break
  }
  const chain = await p.getByText('Key statistics details').first().evaluate(e => { const o = []; for (let a = e; a; a = a.parentElement || a.getRootNode().host) { const r = a.getBoundingClientRect(), c = getComputedStyle(a); o.push(a.tagName + '.' + String(a.className).slice(0, 60) + ' role=' + a.getAttribute('role') + ' ' + [r.x, r.y, r.width, r.height].map(Math.round) + ' bg=' + c.backgroundColor + ' pos=' + c.position + ' ov=' + c.overflow) } return o }, null, { timeout: 4000 })
  console.log('chain\n' + chain.join('\n'))
  return p.getByText('Key statistics details').first().locator('xpath=ancestor::*[contains(@class,"modal") or contains(@class,"dialog") or @role="dialog"][1]')
})
await browser.close()
