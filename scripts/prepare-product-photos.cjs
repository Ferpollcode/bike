const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

async function main() {
  const source = path.resolve(__dirname, '../images');
  const destination = path.join(source, 'webp');
  await fs.mkdir(destination, { recursive: true });
  const files = (await fs.readdir(source, { withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.(jpe?g|png|webp|avif)$/i.test(entry.name));
  const report = [];
  for (const file of files) {
    const input = path.join(source, file.name);
    const outputName = file.name.replace(/\.[^.]+$/, '.webp');
    const output = path.join(destination, outputName);
    const info = await sharp(input).rotate().resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 }).toFile(output);
    report.push({ original: file.name, webp: outputName, originalBytes: (await fs.stat(input)).size, webpBytes: info.size, width: info.width, height: info.height });
  }
  await fs.writeFile(path.join(destination, 'conversion.json'), JSON.stringify(report, null, 2));
  const original = report.reduce((sum, row) => sum + row.originalBytes, 0);
  const optimized = report.reduce((sum, row) => sum + row.webpBytes, 0);
  console.log(JSON.stringify({ photos: report.length, originalBytes: original, webpBytes: optimized, savingsPercent: ((1 - optimized / original) * 100).toFixed(1), destination }, null, 2));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
