import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { MediaError } from '../src/domain/errors.js';
import { FileName } from '../src/domain/file-name.js';
import { ImageProcessor } from '../src/domain/image-processor.js';
import { TypeSniffer } from '../src/storage/type-sniffer.js';
import { tempDir, testImage } from './helpers.js';

const { dir, cleanup } = tempDir();
after(cleanup);
const proc = new ImageProcessor({ maxPixels: 1_000_000, quality: 80 });

test('inspect returns oriented dimensions and rejects junk and oversized images', async () => {
  const jpg = await testImage({ width: 400, height: 300 });
  assert.deepEqual(await proc.inspect(jpg), { width: 400, height: 300, format: 'jpeg', pages: 1 });
  const rotated = await sharp(jpg).withMetadata({ orientation: 6 }).toBuffer();
  const meta = await proc.inspect(rotated);
  assert.deepEqual([meta.width, meta.height], [300, 400], 'EXIF orientation 6 swaps dimensions');
  await assert.rejects(proc.inspect(Buffer.from('not an image')), (e) => e instanceof MediaError && e.code === 'INVALID_IMAGE');
  const huge = await testImage({ width: 2000, height: 2000, format: 'png' });
  await assert.rejects(proc.inspect(huge), (e) => e instanceof MediaError && /pixel/.test(e.message));
});

test('normalize strips EXIF, applies orientation and keeps the format', async () => {
  const src = await sharp(await testImage({ width: 400, height: 300, withExif: true })).withMetadata({ orientation: 6 }).toBuffer();
  assert.ok((await sharp(src).metadata()).exif, 'source carries EXIF');
  const p = join(dir, 'src.jpg');
  writeFileSync(p, src);
  const out = await proc.normalize(p, 'image/jpeg');
  assert.deepEqual([out.width, out.height], [300, 400]);
  const meta = await sharp(out.buffer).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.exif, undefined, 'EXIF gone');
  assert.equal(meta.orientation, undefined);

  for (const format of /** @type {const} */ (['png', 'webp', 'gif'])) {
    const f = join(dir, `src.${format}`);
    writeFileSync(f, await testImage({ width: 64, height: 32, format }));
    const n = await proc.normalize(f, `image/${format}`);
    assert.equal((await sharp(n.buffer).metadata()).format, format);
    assert.deepEqual([n.width, n.height], [64, 32]);
  }
  await assert.rejects(proc.normalize(p, 'application/pdf'), (e) => e instanceof MediaError && e.code === 'NOT_AN_IMAGE');
});

test('variant resizes to the preset without enlarging and outputs metadata-free WebP', async () => {
  const p = join(dir, 'v.jpg');
  writeFileSync(p, await testImage({ width: 800, height: 600 }));
  const cover = await sharp(await proc.variant(p, { name: 'thumb', width: 200, height: 200, fit: 'cover' })).metadata();
  assert.deepEqual([cover.format, cover.width, cover.height], ['webp', 200, 200]);
  const inside = await sharp(await proc.variant(p, { name: 'small', width: 400, height: null, fit: 'inside' })).metadata();
  assert.deepEqual([inside.width, inside.height], [400, 300]);
  const big = await sharp(await proc.variant(p, { name: 'large', width: 1600, height: null, fit: 'inside' })).metadata();
  assert.deepEqual([big.width, big.height], [800, 600], 'never enlarges');
  assert.equal(big.exif, undefined);
});

test('FileName sanitises names and fixes the extension to the sniffed type', () => {
  assert.equal(FileName.sanitize('../../etc/passwd', 'image/png'), 'passwd.png');
  assert.equal(FileName.sanitize('photo.exe', 'image/jpeg'), 'photo.jpg');
  assert.equal(FileName.sanitize('  "quoted"<x>.PNG ', 'image/png'), 'quotedx.png');
  assert.equal(FileName.sanitize('', 'application/pdf'), 'file.pdf');
  assert.equal(FileName.sanitize(null, 'image/webp'), 'file.webp');
  assert.equal(FileName.sanitize('.hidden', 'image/gif'), 'hidden.gif');
  assert.equal(FileName.sanitize('ç\u0000ay fotoğrafı.jpeg', 'image/jpeg'), 'çay fotoğrafı.jpg');
  assert.ok(FileName.sanitize('x'.repeat(500), 'image/png').length <= FileName.MAX_LENGTH);
  assert.equal(FileName.disposition('inline', 'çay.jpg'), `inline; filename="_ay.jpg"; filename*=UTF-8''%C3%A7ay.jpg`);
  assert.equal(FileName.disposition('attachment', 'a"b.pdf'), `attachment; filename="a_b.pdf"; filename*=UTF-8''a%22b.pdf`);
});

test('normalize keeps an animated WebP animated, also with an EXIF orientation, and a 16-bit PNG at 16 bits', async () => {
  const frames = await Promise.all(['red', 'lime', 'blue'].map((background) => sharp({ create: { width: 60, height: 40, channels: 4, background } }).png().toBuffer()));
  const animation = sharp(frames, { join: { animated: true } });
  for (const orientation of [1, 3, 6]) {
    const input = await animation.clone().withMetadata({ orientation }).webp({ delay: [100, 200, 300], loop: 2 }).toBuffer();
    const out = await proc.normalize(input, 'image/webp');
    const meta = await sharp(out.buffer, { animated: true }).metadata();
    assert.deepEqual([out.width, out.height, meta.pages, meta.pageHeight, meta.delay, meta.loop, meta.orientation], [60, 40, 3, 40, [100, 200, 300], 2, undefined]);
    const { data } = await sharp(out.buffer, { page: 0 }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.ok(data[0] > 200 && data[2] < 60, 'the first frame is still the red one');
  }
  for (const channels of /** @type {const} */ ([1, 3, 4])) {
    const raw = new Uint16Array(16 * channels).map((_, i) => i * 1000 + 7);
    const input = await sharp(raw, { raw: { width: 4, height: 4, channels } }).toColourspace(channels === 1 ? 'grey16' : 'rgb16').png().toBuffer();
    const { buffer } = await proc.normalize(input, 'image/png');
    const back = await sharp(buffer).toColourspace(channels === 1 ? 'grey16' : 'rgb16').raw({ depth: 'ushort' }).toBuffer();
    assert.deepEqual([...new Uint16Array(back.buffer, back.byteOffset, raw.length)], [...raw], `${channels} channels`);
  }
});

test('an SVG behind an XML declaration, a DOCTYPE and a comment is recognised', () => {
  const svg = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!-- Created with Inkscape (http://www.inkscape.org/) -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n\n<svg xmlns="http://www.w3.org/2000/svg"/>';
  assert.equal(TypeSniffer.sniff(Buffer.from(svg).subarray(0, TypeSniffer.HEAD_BYTES)), 'image/svg+xml');
});
