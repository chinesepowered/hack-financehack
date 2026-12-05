/** Renders the title, architecture and closing slides to PNG (3840x2160). */
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..", "..");
const OUT = path.join(ROOT, "recordings", "slides");
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const css = fs.readFileSync(path.join(ROOT, "public", "styles.css"), "utf8");
  const html = fs.readFileSync(path.join(__dirname, "slides.html"), "utf8").replace('<link rel="stylesheet" href="/styles.css" />', () => `<style>${css}</style>`);
  const browser = await chromium.launch();
  for (const slide of ["title", "arch", "close"]) {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 });
    await page.setContent(html.replace('get("slide") || "title"', () => `get("slide") || "${slide}"`), { waitUntil: "load" });
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(OUT, `${slide}.png`) });
    console.log("rendered", slide);
    await page.close();
  }
  await browser.close();
})();
