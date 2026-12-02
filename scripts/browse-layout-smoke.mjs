import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function checkBrowseLayout(page, web, wait, check) {
  const output = process.env.BROWSE_CAPTURE_DIR
  const $ = selector => `document.querySelector(${JSON.stringify(selector)})`
  const click = async selector => {
    await wait($(selector))
    await page.evaluate($(selector) + '.click()')
  }
  async function measure(selector) {
    return page.evaluate(`(() => { const e=${$(selector)}, r=e.getBoundingClientRect()
      return {x:r.x,y:r.y,width:r.width,height:r.height} })()`)
  }
  async function capture(name) {
    if (!output) return
    await page.evaluate(`Promise.race([Promise.all([...document.images].filter(i=>i.getBoundingClientRect().top < innerHeight).map(i=>i.decode().catch(()=>{}))),new Promise(r=>setTimeout(r,1200))])`)
    await page.evaluate('document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))')
    const image = await page.cdp('Page.captureScreenshot', {format:'png'})
    await writeFile(join(output, name + '.png'), Buffer.from(image.result.data, 'base64'))
  }
  const sample = []
  const pictures = []
  await page.cdp('Page.enable')
  const tabs = 'nav[aria-label=收藏分类]'
  const atSameStart = (...boxes) => boxes.every(box=>Math.abs(box.x - boxes[0].x) < 2)
  for (const width of [1440,1100,380]) {
    await page.viewport(width, width === 380 ? 800 : 880)
    await page.cdp('Page.navigate', { url: web + '?loggedIn=1&favThree=1' })
    await wait($('[data-home-recommend]'))
    await click('[aria-label="第 1 张推荐"]')
    await page.evaluate(`document.querySelector('[aria-label=推荐轮播]').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}))`)
    const homeTab = await measure('nav[aria-label=发现分区] button')
    const hero = await measure('.discovery-lead-grid > :first-child')
    await capture(width + '-01-home')
    await click('.discovery-shortcut-list button:nth-child(2)')
    await wait($('[data-home-region] [data-track-card]'))
    const region = await measure('[data-home-region] [data-track-card]')
    const regionSelected = await page.evaluate("document.querySelector('.discovery-shortcut-list button:nth-child(2)').getAttribute('aria-pressed') === 'true'")
    await capture(width + '-02-region')
    await page.evaluate("import('/src/app/appStore.ts').then(m=>m.useAppStore.getState().navigate({kind:'favs'}))")
    await wait($('[data-fav-folder]'))
    const libraryTab = await measure(tabs + ' button')
    const directory = await measure('[data-fav-folder] .favorite-folder-picture')
    if (!pictures.length) {
      const imgs='.favorite-videos [data-track-card] .bili-card-media img.cover-frame'
      await wait(`[...document.querySelectorAll(${JSON.stringify(imgs)})].slice(0,4).filter(i=>i.complete && i.naturalWidth).length === 4`)
      const urls = await page.evaluate(`[...document.querySelectorAll(${JSON.stringify(imgs)})].slice(0,4).map(i=>i.currentSrc)`)
      const { frame, resources } = (await page.cdp('Page.getResourceTree')).result.frameTree
      for (const url of urls) {
        if (url.startsWith('data:')) {
          pictures.push(url)
          continue
        }
        const resource = resources.find(item => item.url === url)
        const image = await page.cdp('Page.getResourceContent', { frameId: frame.id, url })
        if (!resource || !image.result?.base64Encoded) throw Error('未取得封面 ' + url)
        pictures.push('data:' + resource.mimeType + ';base64,' + image.result.content)
      }
      await page.evaluate(`(async()=>{
        const {CATALOG}=await import('/src/shared/lib/mockCatalog.ts')
        const {saveHighlight}=await import('/src/features/watch/highlightStore.ts')
        const pictures=${JSON.stringify(pictures)}
        for (const [i,track] of CATALOG.slice(0,4).entries()) {
          const blob=await (await fetch(pictures[i])).blob()
          await saveHighlight({id:'browse-'+i, track, title:track.title, page:1, atMs:(i+1)*31000,
            thumbnail:pictures[i], quote:'', savedAt:10-i},blob)
        }
      })()`)
    }
    await capture(width + '-03-folders')
    await click('[data-fav-folder="2"]')
    await wait($('.favorite-videos [data-track-card]'))
    const contents = await measure('.favorite-videos [data-track-card]')
    const heading = await measure('.favorite-heading-title h2')
    await capture(width + '-04-folder-open')
    await click(tabs + ' button:last-child')
    await wait($('section[aria-label=名场面] article'))
    const highlight = await measure('section[aria-label=名场面] article')
    const activeStyle = await page.evaluate(`(() => {const e=document.querySelector('nav[aria-label=收藏分类] [aria-current=page]')
      return [e.textContent,getComputedStyle(e,'::after').backgroundColor]})()`)
    await capture(width + '-05-moments')
    sample.push({width, homeTab, hero, region, libraryTab, directory, contents, heading, highlight})
    check(width + ' 像素下，频道栏、推荐和分区投稿从同一位置开始', atSameStart(homeTab,hero,region))
    check(width + ' 像素下，收藏分类、目录、标题和夹内投稿对齐', atSameStart(libraryTab,directory,heading,contents))
    check(width + ' 像素下，发现与名场面的第一张封面位置一致', atSameStart(hero,highlight))
    check(width + ' 像素下，两个页面的分类栏按钮同高', Math.abs(homeTab.height-libraryTab.height)<2)
    check(width + ' 像素下，切换频道与名场面更新当前分类', regionSelected && activeStyle[0] === '名场面' && activeStyle[1] !== 'rgba(0, 0, 0, 0)')
  }
  if (output) await writeFile(join(output, 'layout.json'), JSON.stringify(sample,null,2))
}
