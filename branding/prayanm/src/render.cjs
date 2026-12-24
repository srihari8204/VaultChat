// Rasterise SVG / HTML to PNG with headless Chromium.
// usage: node render.cjs manifest.json
// manifest: [{ src, out, width, height, transparent?, scale?, pdf?, pdfWidth?, pdfHeight? }]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

(async () => {
  const jobs = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const browser = await chromium.launch();
  for (const job of jobs) {
    const page = await browser.newPage({
      viewport: { width: job.width, height: job.height },
      deviceScaleFactor: job.scale || 1,
    });
    const src = path.resolve(job.src);
    if (src.endsWith('.svg')) {
      const svg = fs.readFileSync(src, 'utf8')
        .replace(/<svg([^>]*?)\swidth="[^"]*"/, '<svg$1')
        .replace(/<svg([^>]*?)\sheight="[^"]*"/, '<svg$1');
      await page.setContent(
        `<!doctype html><html><head><style>html,body{margin:0;padding:0;background:transparent}` +
        `svg{display:block;width:100vw;height:100vh}</style></head><body>${svg}</body></html>`
      );
    } else {
      await page.goto('file://' + src);
      await page.evaluate(() => document.fonts.ready);
    }
    fs.mkdirSync(path.dirname(path.resolve(job.out)), { recursive: true });
    await page.screenshot({ path: path.resolve(job.out), omitBackground: !!job.transparent });
    if (job.pdf) {
      await page.emulateMedia({ media: 'screen' });
      await page.pdf({ path: path.resolve(job.pdf), width: job.pdfWidth, height: job.pdfHeight, printBackground: true, pageRanges: '1' });
    }
    await page.close();
    console.log('  ' + path.relative(process.cwd(), path.resolve(job.out)), `${job.width * (job.scale || 1)}x${job.height * (job.scale || 1)}`);
  }
  await browser.close();
})();
