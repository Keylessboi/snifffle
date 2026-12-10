// Image comparison for checks: does a compressed or re-rendered image still match its reference? Texture and
// rendering work fails as wrong pixels, not failed tests, so a check needs a number for "close enough".
// PNG (8 or 16 bits per channel, any color type, not interlaced) and binary PPM/PGM (8 or 16 bits); no dependencies.
import { readFileSync } from "node:fs"
import { deflateSync, inflateSync } from "node:zlib"

export interface Image { width: number; height: number; /** RGBA, 8 bits per channel. */ data: Uint8Array }

export function readImage(path: string): Image {
  const buf = readFileSync(path)
  if (buf.subarray(0, 8).equals(PNG_SIGNATURE)) return decodePng(buf)
  if (buf[0] === 0x50 && (buf[1] === 0x35 || buf[1] === 0x36)) return decodePnm(buf)
  throw new Error(`${path}: not a PNG or binary PPM/PGM image`)
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function decodePng(buf: Buffer): Image {
  let pos = 8, width = 0, height = 0, depth = 0, type = 0, interlace = 0
  let palette: Buffer | null = null
  const idat: Buffer[] = []
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos), kind = buf.toString("latin1", pos + 4, pos + 8), body = buf.subarray(pos + 8, pos + 8 + len)
    if (kind === "IHDR") { width = body.readUInt32BE(0); height = body.readUInt32BE(4); depth = body[8]!; type = body[9]!; interlace = body[12]! }
    else if (kind === "PLTE") palette = Buffer.from(body)
    else if (kind === "IDAT") idat.push(body)
    else if (kind === "IEND") break
    pos += 12 + len
  }
  if (!width || !height) throw new Error("PNG has no image header")
  if (interlace) throw new Error("interlaced PNG is not supported; save it without interlacing")
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type]
  if (!channels || !(depth === 8 || depth === 16 || (type === 3 && depth === 8))) throw new Error(`PNG color type ${type} at ${depth} bits is not supported`)
  const bpp = channels * (depth / 8), stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const px = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!, src = y * (stride + 1) + 1, row = y * stride, prev = row - stride
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[row + x - bpp]! : 0, b = y ? px[prev + x]! : 0, c = y && x >= bpp ? px[prev + x - bpp]! : 0
      const v = raw[src + x]!
      let pred = 0
      if (filter === 1) pred = a
      else if (filter === 2) pred = b
      else if (filter === 3) pred = (a + b) >> 1
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      else if (filter !== 0) throw new Error(`PNG row filter ${filter} is invalid`)
      px[row + x] = (v + pred) & 255
    }
  }
  const out = new Uint8Array(width * height * 4)
  const step = depth / 8
  for (let i = 0; i < width * height; i++) {
    const at = (ch: number) => step === 1 ? px[i * bpp + ch]! : Math.round(((px[i * bpp + ch * 2]! << 8 | px[i * bpp + ch * 2 + 1]!) * 255) / 65535)
    let r: number, g: number, b: number, a = 255
    if (type === 3) { const k = at(0) * 3; if (!palette || k + 2 >= palette.length) throw new Error("PNG palette index out of range"); r = palette[k]!; g = palette[k + 1]!; b = palette[k + 2]! }
    else if (channels <= 2) { r = g = b = at(0); if (channels === 2) a = at(1) }
    else { r = at(0); g = at(1); b = at(2); if (channels === 4) a = at(3) }
    out.set([r, g, b, a], i * 4)
  }
  return { width, height, data: out }
}

function decodePnm(buf: Buffer): Image {
  const gray = buf[1] === 0x35
  const fields: number[] = []
  let pos = 2
  while (fields.length < 3) {
    while (pos < buf.length && /\s/.test(String.fromCharCode(buf[pos]!))) pos++
    if (buf[pos] === 0x23) { while (pos < buf.length && buf[pos] !== 0x0a) pos++; continue }
    let start = pos
    while (pos < buf.length && /\d/.test(String.fromCharCode(buf[pos]!))) pos++
    if (start === pos) throw new Error("PPM/PGM header is malformed")
    fields.push(Number(buf.toString("latin1", start, pos)))
  }
  pos++
  const [width, height, max] = fields as [number, number, number]
  if (!(max > 0 && max < 65536)) throw new Error("PPM/PGM maximum value is out of range")
  const ch = gray ? 1 : 3, bytes = max > 255 ? 2 : 1, out = new Uint8Array(width * height * 4)
  if (buf.length < pos + width * height * ch * bytes) throw new Error("PPM/PGM data is truncated")
  for (let i = 0; i < width * height; i++) {
    const s = (k: number) => { const at = pos + (i * ch + k) * bytes; return Math.round(((bytes === 2 ? buf.readUInt16BE(at) : buf[at]!) * 255) / max) }
    out.set(gray ? [s(0), s(0), s(0), 255] : [s(0), s(1), s(2), 255], i * 4)
  }
  return { width, height, data: out }
}

export interface Comparison { psnr: number; maxDiff: number; meanDiff: number; differing: number; pixels: number }

/** PSNR in dB over RGB (and alpha when `alpha`), the largest single-channel difference, and how many pixels differ. */
export function compare(a: Image, b: Image, alpha = false): Comparison {
  if (a.width !== b.width || a.height !== b.height) throw new Error(`sizes differ: ${a.width}x${a.height} vs ${b.width}x${b.height}`)
  const chans = alpha ? 4 : 3
  let se = 0, sum = 0, maxDiff = 0, differing = 0
  for (let i = 0; i < a.width * a.height; i++) {
    let any = false
    for (let c = 0; c < chans; c++) {
      const d = Math.abs(a.data[i * 4 + c]! - b.data[i * 4 + c]!)
      se += d * d; sum += d
      if (d > maxDiff) maxDiff = d
      if (d) any = true
    }
    if (any) differing++
  }
  const n = a.width * a.height * chans, mse = se / n
  return { psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse), maxDiff, meanDiff: sum / n, differing, pixels: a.width * a.height }
}

/** A minimal 8-bit RGBA PNG writer, for tests and for checks that save what they rendered. */
export function encodePng(img: Image): Buffer {
  const stride = img.width * 4, raw = Buffer.alloc((stride + 1) * img.height)
  for (let y = 0; y < img.height; y++) raw.set(img.data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  const chunk = (kind: string, body: Buffer) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(kind, 4, "latin1")
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0)
    return Buffer.concat([head, body, crc])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(img.width, 0); ihdr.writeUInt32BE(img.height, 4); ihdr.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([PNG_SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
}

function crc32(buf: Buffer): number {
  let c = ~0
  for (const byte of buf) { c ^= byte; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1 }
  return ~c >>> 0
}
