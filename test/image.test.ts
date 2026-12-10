import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { deflateSync } from "node:zlib"
import { compare, decodePng, encodePng, readImage, type Image } from "../src/god/image.ts"

const cli = resolve(import.meta.dirname, "..", "src", "cli.ts")

function gradient(w: number, h: number, seed = 0): Image {
  const data = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) data.set([(i * 7 + seed) & 255, (i * 13) & 255, (i * 29 + 3 * seed) & 255, 255 - (i & 63)], i * 4)
  return { width: w, height: h, data }
}

/** An RGB PNG whose rows cycle through all five filters, written by hand. */
function filteredRgbPng(img: Image): Buffer {
  const bpp = 3, stride = img.width * bpp
  const px = new Uint8Array(stride * img.height)
  for (let i = 0; i < img.width * img.height; i++) px.set(img.data.subarray(i * 4, i * 4 + 3), i * 3)
  const raw: number[] = []
  for (let y = 0; y < img.height; y++) {
    const f = y % 5
    raw.push(f)
    for (let x = 0; x < stride; x++) {
      const at = (yy: number, xx: number) => (yy < 0 || xx < 0 ? 0 : px[yy * stride + xx]!)
      const a = at(y, x - bpp), b = at(y - 1, x), c = at(y - 1, x - bpp)
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]!
      raw.push((px[y * stride + x]! - pred) & 255)
    }
  }
  const rgba = encodePng(img)
  // Reuse the writer's chunks, swapping in an RGB header and the filtered data (CRCs are not checked on read).
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4); ihdr.set([8, 2, 0, 0, 0], 8)
  const chunk = (kind: string, body: Buffer) => { const h = Buffer.alloc(8); h.writeUInt32BE(body.length, 0); h.write(kind, 4, "latin1"); return Buffer.concat([h, body, Buffer.alloc(4)]) }
  return Buffer.concat([rgba.subarray(0, 8), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(Buffer.from(raw))), chunk("IEND", Buffer.alloc(0))])
}

test("PNG round trip, and every row filter decodes", () => {
  const img = gradient(17, 11)
  assert.deepEqual(decodePng(encodePng(img)), img)
  const rgb = decodePng(filteredRgbPng(img))
  assert.equal(compare(img, rgb).psnr, Infinity, "RGB matches; alpha is opaque")
  assert.equal(rgb.data[3], 255)
})

test("compare reports PSNR, the largest difference and how many pixels differ", () => {
  const a = gradient(8, 8), b = { ...a, data: a.data.slice() }
  b.data[0] = (b.data[0]! + 10) & 255
  b.data[4 * 9 + 1] = (b.data[4 * 9 + 1]! + 2) & 255
  const c = compare(a, b)
  assert.equal(c.maxDiff, 10)
  assert.equal(c.differing, 2)
  assert.ok(Math.abs(c.psnr - 10 * Math.log10((255 * 255) / ((100 + 4) / (64 * 3)))) < 1e-9)
  assert.throws(() => compare(a, gradient(8, 7)), /sizes differ/)
})

test("binary PPM reads, comments included", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-img-"))
  const p = join(dir, "a.ppm")
  writeFileSync(p, Buffer.concat([Buffer.from("P6\n# made by a test\n2 1\n255\n"), Buffer.from([255, 0, 0, 0, 0, 255])]))
  assert.deepEqual([...readImage(p).data], [255, 0, 0, 255, 0, 0, 255, 255])
})

test("image-check exits 1 when a limit is missed, for use as a check", () => {
  const dir = mkdtempSync(join(tmpdir(), "gm-img-"))
  const a = gradient(32, 32), b = { ...a, data: a.data.map((v, i) => (i % 4 === 3 ? v : Math.min(255, v + 3))) }
  writeFileSync(join(dir, "ref.png"), encodePng(a))
  writeFileSync(join(dir, "out.png"), encodePng(b))
  const run = (...args: string[]) => { try { return { code: 0, out: execFileSync(process.execPath, [cli, "image-check", ...args]).toString() } } catch (e: any) { return { code: e.status as number, out: String(e.stdout) } } }
  const ok = run(join(dir, "ref.png"), join(dir, "out.png"), "--min-psnr", "35", "--max-diff", "3")
  assert.equal(ok.code, 0, ok.out)
  const miss = run(join(dir, "ref.png"), join(dir, "out.png"), "--min-psnr", "45")
  assert.equal(miss.code, 1)
  assert.match(miss.out, /PSNR \d+\.\d+ dB is under 45/)
})
