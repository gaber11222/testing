const puppeteer = require('./app/node_modules/puppeteer/lib/puppeteer/puppeteer.js');
const chromium = require('./app/node_modules/@sparticuz/chromium/build/index.js').default;
(async () => {
  const browser = await puppeteer.launch({
    args: [...chromium.args, '--no-sandbox', '--disable-dev-shm-usage'], env: { ...process.env, LD_LIBRARY_PATH: '/tmp/al2023/lib:/tmp/al2023' },
    executablePath: await chromium.executablePath(),
    headless: true,
    defaultViewport: { width: 1280, height: 900 },
  });
  const shots = [
    ['/member/reelnotes/?tab=overview', 'member'], ['/', 'landing'],
    ['/artist/radiohead/', 'artist'], ['/song/the-fate-of-ophelia/', 'song'],
    ['/member/reelnotes/', 'member'], ['/members/', 'members'],
    ['/search?q=radio', 'search'], ['/lists/', 'lists'], ['/reviews/', 'reviews'],
  ];
  for (const [p, name] of shots) {
    const page = await browser.newPage();
    await page.goto('http://localhost:3000' + p, { waitUntil: 'domcontentloaded', timeout: 25000 });
    await new Promise((r) => setTimeout(r, 600));
    await page.screenshot({ path: `/tmp/${name}.png` });
    await page.close();
    console.log('shot', name);
  }
  const m = await browser.newPage();
  await m.setViewport({ width: 390, height: 844, isMobile: true });
  await m.goto('http://localhost:3000/album/random-access-memories/', { waitUntil: 'domcontentloaded' });
  await new Promise((r) => setTimeout(r, 600));
  await m.screenshot({ path: '/tmp/mobile-album.png' });
  await browser.close();
  console.log('done');
})();
