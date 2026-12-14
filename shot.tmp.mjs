const puppeteer = (await import('/home/user/testing/app/node_modules/puppeteer/lib/esm/puppeteer/puppeteer.js')).default;
const chromium = require('/home/user/testing/app/node_modules/@sparticuz/chromium').default;
const path = require('path');
(async () => {
  const browser = await puppeteer.launch({
    args: [...chromium.args, '--no-sandbox', '--disable-dev-shm-usage'],
    executablePath: await chromium.executablePath(),
    headless: true,
  });
  const shots = [
    ['/', 'landing'], ['/album/random-access-memories/', 'album'],
    ['/artist/radiohead/', 'artist'], ['/song/the-fate-of-ophelia/', 'song'],
    ['/member/reelnotes/', 'member'], ['/members/', 'members'],
    ['/search?q=radio', 'search'], ['/lists/', 'reviews'], ['/reviews/', 'reviews-list'],
  ];
  for (const [path, name] of shots) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto('http://localhost:3000' + path, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await new Promise(r => setTimeout(r, 500));
    await page.screenshot({ path: `/tmp/${name}.png` });
    await page.close();
    console.log('shot', name);
  }
  const m = await browser.newPage();
  await m.setViewport({ width: 390, height: 844, isMobile: true });
  await m.goto('http://localhost:3000/album/random-access-memories/', { waitUntil: 'domcontentloaded' });
  await new Promise(r => setTimeout(r, 500));
  await m.screenshot({ path: '/tmp/mobile-album.png' });
  await browser.close();
  console.log('done');
})();
