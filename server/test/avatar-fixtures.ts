// 头像测试用的合成图片：用 sharp 生成真实的 PNG/JPEG/WebP，
// 再手工拼几个畸形样本（动画、超大尺寸、带 EXIF 方向、SVG、GIF）。
import sharp from "sharp";

export interface SampleImages {
  png: Uint8Array;
  jpeg: Uint8Array;
  webp: Uint8Array;
}

/** 一张有渐变和透明角的图，三种格式各一份。 */
export async function sampleImages(width = 96, height = 64): Promise<SampleImages> {
  const pixels = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      pixels[at] = Math.round((x / Math.max(1, width - 1)) * 255);
      pixels[at + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
      pixels[at + 2] = 128;
      pixels[at + 3] = x < width / 4 && y < height / 4 ? 0 : 255;
    }
  }
  const raw = () => sharp(pixels, { raw: { width, height, channels: 4 } });
  return {
    png: new Uint8Array(await raw().png().toBuffer()),
    jpeg: new Uint8Array(await raw().jpeg({ quality: 85 }).toBuffer()),
    webp: new Uint8Array(await raw().webp().toBuffer()),
  };
}

/** 读一张图的尺寸（验证重编码结果用）。 */
export async function decode(bytes: Uint8Array): Promise<{ width: number; height: number }> {
  const meta = await sharp(Buffer.from(bytes)).metadata();
  return { width: meta.width ?? 0, height: meta.height ?? 0 };
}

const u32be = (value: number) => Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const head = new Uint8Array(8);
  head.set(u32be(data.byteLength), 0);
  head.set(new TextEncoder().encode(type), 4);
  // CRC 不参与我们的校验，测试样本里填 0
  return concat([head, data, new Uint8Array(4)]);
}

/** 只声明尺寸的 PNG：结构完整（IDAT + IEND 都在），像素数据是假的。 */
export function pngWithDeclaredSize(width: number, height: number): Uint8Array {
  const ihdr = new Uint8Array(13);
  ihdr.set(u32be(width), 0);
  ihdr.set(u32be(height), 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return concat([
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", new Uint8Array(8)),
    pngChunk("IEND", new Uint8Array(0)),
  ]);
}

/** 在 IHDR 后面插一个 acTL，变成 APNG（动画）。 */
export function animatedPng(png: Uint8Array): Uint8Array {
  const ihdrEnd = 8 + 8 + 13 + 4;
  const actl = pngChunk("acTL", Uint8Array.of(0, 0, 0, 2, 0, 0, 0, 0));
  return concat([png.subarray(0, ihdrEnd), actl, png.subarray(ihdrEnd)]);
}

/** 在 WebP 前面加一个带动画标记的 VP8X chunk。 */
export function animatedWebp(webp: Uint8Array, width: number, height: number): Uint8Array {
  const payload = webp.subarray(12);
  const flags = new Uint8Array(10);
  flags[0] = 0x02; // animation
  const w = width - 1;
  const h = height - 1;
  flags.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff], 4);
  flags.set([h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 7);
  const vp8x = concat([new TextEncoder().encode("VP8X"), Uint8Array.of(10, 0, 0, 0), flags]);
  const body = concat([new TextEncoder().encode("WEBP"), vp8x, payload]);
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, body.byteLength, true);
  return concat([new TextEncoder().encode("RIFF"), size, body]);
}

/** 给 JPEG 插一段 EXIF（只有方向这一个标签）。 */
export function jpegWithOrientation(jpeg: Uint8Array, orientation: number): Uint8Array {
  const tiff = new Uint8Array(26);
  tiff.set([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00], 0); // 小端 TIFF 头，IFD 在偏移 8
  tiff.set([0x01, 0x00], 8); // 一个条目
  tiff.set([0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00], 10); // 0x0112 方向，SHORT ×1
  tiff.set([orientation, 0x00, 0x00, 0x00], 18);
  tiff.set([0x00, 0x00, 0x00, 0x00], 22); // 没有下一个 IFD
  const payload = concat([new TextEncoder().encode("Exif\0\0"), tiff]);
  const length = payload.byteLength + 2;
  const app1 = concat([Uint8Array.of(0xff, 0xe1, (length >> 8) & 0xff, length & 0xff), payload]);
  return concat([jpeg.subarray(0, 2), app1, jpeg.subarray(2)]);
}

export const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>');
export const GIF = Uint8Array.of(...new TextEncoder().encode("GIF89a"), 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00, 0x3b);
/** 随机字节：连文件头都认不出来。 */
export const RANDOM_BYTES = Uint8Array.from({ length: 512 }, (_, index) => (index * 37 + 11) % 256);
