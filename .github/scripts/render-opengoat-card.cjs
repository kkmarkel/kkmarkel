const fs = require('node:fs');
const path = require('node:path');
const { crc32, inflateSync } = require('node:zlib');

const PROFILE_URL = 'https://opengoat.com/u/kkmarkel';
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

function isExpectedProfileUrl(value) {
  try {
    const url = new URL(value);
    return url.origin === 'https://opengoat.com' &&
      !url.username && !url.password &&
      url.pathname.replace(/\/+$/, '') === '/u/kkmarkel';
  } catch {
    return false;
  }
}

function validatePng(png) {
  if (!Buffer.isBuffer(png) || png.length < 24 ||
      !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error('OpenGoat card output is not a PNG');
  }

  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (width !== 1200 || height !== 630) {
    throw new Error(`OpenGoat card must be 1200x630, got ${width}x${height}`);
  }

  if (png.length < 33 || !png.subarray(24, 29).equals(Buffer.from([8, 6, 0, 0, 0]))) {
    throw new Error('OpenGoat card must be a non-interlaced RGBA PNG');
  }
  const imageData = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    const checksum = offset + 8 + length;
    if (checksum + 4 > png.length) break;
    if (crc32(png.subarray(offset + 4, checksum)) !== png.readUInt32BE(checksum)) {
      throw new Error('OpenGoat card has a damaged PNG chunk');
    }
    const type = png.toString('ascii', offset + 4, offset + 8);
    if (offset === 8 && length !== 13) break;
    if (type === 'IDAT') imageData.push(png.subarray(offset + 8, checksum));
    if (type === 'IEND') {
      if (length !== 0 || checksum + 4 !== png.length) break;
      const stride = 1 + width * 4;
      const expectedSize = stride * height;
      let pixels;
      try {
        pixels = inflateSync(Buffer.concat(imageData), { maxOutputLength: expectedSize });
      } catch {
        throw new Error('OpenGoat card has invalid PNG image data');
      }
      if (pixels.length !== expectedSize) break;
      for (let row = 0; row < pixels.length; row += stride) {
        if (pixels[row] > 4) throw new Error('OpenGoat card has an invalid PNG row filter');
      }
      return;
    }
    offset = checksum + 4;
  }
  throw new Error('OpenGoat card is not a complete PNG');
}

function decodePngDataUrl(value) {
  if (typeof value !== 'string' || !value.startsWith(PNG_DATA_URL_PREFIX)) {
    throw new Error('OpenGoat card did not return a PNG data URL');
  }

  const base64 = value.slice(PNG_DATA_URL_PREFIX.length);
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 !== 0) {
    throw new Error('OpenGoat card returned invalid base64');
  }

  const png = Buffer.from(base64, 'base64');
  if (png.toString('base64') !== base64) {
    throw new Error('OpenGoat card returned invalid base64');
  }
  return png;
}

function writePngAtomically(outputPath, png) {
  validatePng(png);
  const directory = path.dirname(outputPath);
  fs.mkdirSync(directory, { recursive: true });
  const temporaryDirectory = fs.mkdtempSync(path.join(directory, `.${path.basename(outputPath)}-`));
  const temporaryPath = path.join(temporaryDirectory, path.basename(outputPath));

  try {
    fs.writeFileSync(temporaryPath, png, { flag: 'wx' });
    fs.renameSync(temporaryPath, outputPath);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function render(outputPath) {
  if (!outputPath) throw new Error('Usage: node render-opengoat-card.cjs <output.png>');

  const { chromium } = require('playwright');
  const browser = await chromium.launch({ timeout: 30000 });
  try {
    const page = await browser.newPage();
    const response = await page.goto(PROFILE_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (!response || response.status() !== 200 || !isExpectedProfileUrl(page.url())) {
      throw new Error(`Unexpected OpenGoat profile response: ${response?.status()} ${page.url()}`);
    }

    await page.waitForFunction(
      () => typeof window.ogCardPng === 'function' && document.body?.innerText.includes('@kkmarkel'),
      null,
      { timeout: 45000 },
    );
    if (!isExpectedProfileUrl(page.url())) {
      throw new Error(`Unexpected OpenGoat profile URL after render: ${page.url()}`);
    }

    let timer;
    let dataUrl;
    try {
      dataUrl = await Promise.race([
        page.evaluate(() => window.ogCardPng('dark', 'wide')),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('OpenGoat card rendering timed out')), 30000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }

    writePngAtomically(outputPath, decodePngDataUrl(dataUrl));
  } finally {
    await browser.close();
  }
}

if (require.main === module) {
  render(process.argv[2]).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { isExpectedProfileUrl, validatePng, writePngAtomically };
