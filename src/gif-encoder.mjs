/**
 * A small, dependency-free GIF89a encoder.
 *
 * - 256 colours per frame (local colour table), median-cut quantisation
 * - LZW compression and animated-frame delays
 * - infinite loop
 *
 * The encoder only accepts opaque RGBA frames.  It is deliberately kept in a
 * module so it can be unit tested with Node and reused by the offscreen page.
 */

class ByteBuffer {
  constructor(initialSize = 1 << 20) {
    this.buf = new Uint8Array(Math.max(64, initialSize));
    this.len = 0;
  }

  ensure(extra) {
    const needed = this.len + extra;
    if (needed <= this.buf.length) return;
    let size = this.buf.length;
    while (size < needed) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  writeByte(value) {
    this.ensure(1);
    this.buf[this.len++] = value & 0xff;
  }

  writeBytes(bytes) {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  writeShort(value) {
    this.writeByte(value & 0xff);
    this.writeByte((value >> 8) & 0xff);
  }

  writeAscii(text) {
    for (let i = 0; i < text.length; i++) this.writeByte(text.charCodeAt(i));
  }

  take() {
    return this.buf.slice(0, this.len);
  }
}

class BitWriter {
  constructor() {
    this.buf = new ByteBuffer(1 << 16);
    this.acc = 0;
    this.nbits = 0;
  }

  write(code, bits) {
    this.acc |= (code & ((1 << bits) - 1)) << this.nbits;
    this.nbits += bits;
    while (this.nbits >= 8) {
      this.buf.writeByte(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }

  flush() {
    if (this.nbits > 0) {
      this.buf.writeByte(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
    const out = this.buf.take();
    this.buf.len = 0;
    return out;
  }
}

const DICT_SIZE = 4096 * 256;
const HIST_BINS = 32 * 32 * 32;

/**
 * Median-cut palette builder over a 5-bit RGB histogram.
 *
 * Every occupied histogram bin is assigned to exactly one palette box, which
 * makes the final pixel-index mapping a straight lookup instead of a nearest
 * colour search for every pixel.
 */
class PaletteQuantizer {
  constructor() {
    this.hist = new Uint32Array(HIST_BINS);
    this.map = new Uint8Array(HIST_BINS);
    this.palette = new Uint8Array(256 * 3);
    this.boxes = [];
  }

  quantize(rgba) {
    this.hist.fill(0);
    this._accumulate(rgba);
    const boxes = this._buildBoxes();
    const count = this._paintPalette(boxes);
    const bits = this._bitsForCount(count);

    this.map.fill(0);
    for (let i = 0; i < boxes.length; i++) {
      for (const bin of boxes[i].bins) this.map[bin] = i;
    }

    return {
      palette: this.palette,
      map: this.map,
      bits,
      colorCount: count,
    };
  }

  /**
   * Build one palette for a set of representative frames.  A global palette
   * avoids the colour shimmer that independent per-frame palettes produce on
   * static backgrounds.
   */
  quantizeGlobal(samples) {
    this.hist.fill(0);
    for (const sample of samples) this._accumulate(sample);
    const boxes = this._buildBoxes();
    const count = this._paintPalette(boxes);
    const bits = this._bitsForCount(count);

    // Bins absent from the samples still need a sensible mapping.
    this._mapNearest(count);

    return {
      palette: this.palette,
      map: this.map,
      bits,
      colorCount: count,
    };
  }

  _accumulate(rgba) {
    const hist = this.hist;
    for (let i = 0; i < rgba.length; i += 4) {
      const bin = ((rgba[i] >> 3) << 10) | ((rgba[i + 1] >> 3) << 5) | (rgba[i + 2] >> 3);
      hist[bin]++;
    }
  }

  _buildBoxes() {
    const hist = this.hist;
    const bins = [];
    for (let bin = 0; bin < HIST_BINS; bin++) {
      if (hist[bin]) bins.push(bin);
    }

    if (bins.length === 0) {
      hist[0] = 1;
      bins.push(0);
    }

    if (bins.length <= 256) {
      return bins.map((bin) => this._makeBox([bin]));
    }

    const boxes = [this._makeBox(bins)];
    while (boxes.length < 256) {
      let pick = -1;
      let bestCount = -1;
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        if (box.bins.length > 1 && box.count > bestCount) {
          bestCount = box.count;
          pick = i;
        }
      }
      if (pick < 0) break;
      const split = this._splitBox(boxes[pick]);
      if (!split) break;
      boxes.splice(pick, 1, split[0], split[1]);
    }
    return boxes;
  }

  _paintPalette(boxes) {
    const hist = this.hist;
    this.palette.fill(0);
    for (let i = 0; i < boxes.length; i++) {
      const box = boxes[i];
      let r = 0;
      let g = 0;
      let b = 0;
      let weight = 0;
      for (const bin of box.bins) {
        const w = hist[bin];
        r += (((bin >> 10) & 31) * 8 + 4) * w;
        g += (((bin >> 5) & 31) * 8 + 4) * w;
        b += ((bin & 31) * 8 + 4) * w;
        weight += w;
      }
      if (weight === 0) weight = 1;
      this.palette[i * 3] = Math.min(255, Math.round(r / weight));
      this.palette[i * 3 + 1] = Math.min(255, Math.round(g / weight));
      this.palette[i * 3 + 2] = Math.min(255, Math.round(b / weight));
    }
    return boxes.length;
  }

  _bitsForCount(count) {
    let bits = 1;
    while ((1 << bits) < count) bits++;
    return Math.min(8, bits);
  }

  _mapNearest(count) {
    const map = this.map;
    const palette = this.palette;
    for (let bin = 0; bin < HIST_BINS; bin++) {
      const r = ((bin >> 10) & 31) * 8 + 4;
      const g = ((bin >> 5) & 31) * 8 + 4;
      const b = (bin & 31) * 8 + 4;
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < count; i++) {
        const dr = r - palette[i * 3];
        const dg = g - palette[i * 3 + 1];
        const db = b - palette[i * 3 + 2];
        const dist = dr * dr * 3 + dg * dg * 4 + db * db * 2;
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
      map[bin] = best;
    }
  }

  _makeBox(bins) {
    const hist = this.hist;
    let count = 0;
    let rMin = 31;
    let rMax = 0;
    let gMin = 31;
    let gMax = 0;
    let bMin = 31;
    let bMax = 0;
    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i];
      const r = (bin >> 10) & 31;
      const g = (bin >> 5) & 31;
      const b = bin & 31;
      if (r < rMin) rMin = r;
      if (r > rMax) rMax = r;
      if (g < gMin) gMin = g;
      if (g > gMax) gMax = g;
      if (b < bMin) bMin = b;
      if (b > bMax) bMax = b;
      count += hist[bin];
    }
    return { bins, count, rMin, rMax, gMin, gMax, bMin, bMax };
  }

  _splitBox(box) {
    const rRange = box.rMax - box.rMin;
    const gRange = box.gMax - box.gMin;
    const bRange = box.bMax - box.bMin;
    let shift = 10;
    if (gRange > rRange && gRange >= bRange) shift = 5;
    else if (bRange > rRange && bRange > gRange) shift = 0;

    const hist = this.hist;
    const weights = new Array(32).fill(0);
    for (const bin of box.bins) weights[(bin >> shift) & 31] += hist[bin];

    const half = box.count / 2;
    let acc = 0;
    let splitBucket = 31;
    for (let i = 0; i < 32; i++) {
      if (acc + weights[i] > half) {
        splitBucket = i;
        break;
      }
      acc += weights[i];
    }

    let need = half - acc;
    const left = [];
    const right = [];
    for (const bin of box.bins) {
      const bucket = (bin >> shift) & 31;
      if (bucket < splitBucket) {
        left.push(bin);
      } else if (bucket > splitBucket) {
        right.push(bin);
      } else if (need > 0) {
        left.push(bin);
        need -= hist[bin];
      } else {
        right.push(bin);
      }
    }

    // Degenerate splits are possible when one histogram bin dominates.  Keep
    // both boxes non-empty without losing or duplicating a bin.
    if (left.length === 0) left.push(right.pop());
    if (right.length === 0) right.push(left.pop());
    if (left.length === 0 || right.length === 0) return null;

    return [this._makeBox(left), this._makeBox(right)];
  }
}

class LzwEncoder {
  constructor() {
    this.keys = new Int32Array(DICT_SIZE);
    this.values = new Uint16Array(DICT_SIZE);
    this.stamps = new Uint32Array(DICT_SIZE);
    this.epoch = 0;
    this.writer = new BitWriter();
  }

  encode(indices, minCodeSize) {
    const clearCode = 1 << minCodeSize;
    const endCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let nextCode = endCode + 1;
    this.epoch++;
    if (this.epoch >= 0xffffffff) {
      this.stamps.fill(0);
      this.epoch = 1;
    }
    const epoch = this.epoch;
    const keys = this.keys;
    const values = this.values;
    const stamps = this.stamps;
    const writer = this.writer;

    writer.write(clearCode, codeSize);

    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const suffix = indices[i];
      const key = (prefix << 8) | suffix;
      if (stamps[key] === epoch) {
        prefix = values[key];
        continue;
      }

      writer.write(prefix, codeSize);
      if (nextCode < 4096) {
        stamps[key] = epoch;
        values[key] = nextCode;
        nextCode++;
        // The decoder is one dictionary entry behind the encoder.  Delaying the
        // width change by one code keeps both sides in lockstep at 512/1024/2048.
        if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
      } else {
        writer.write(clearCode, codeSize);
        codeSize = minCodeSize + 1;
        nextCode = endCode + 1;
        this.epoch++;
        if (this.epoch >= 0xffffffff) {
          stamps.fill(0);
          this.epoch = 1;
        }
        // A fresh dictionary is required after a clear code.  Use the new
        // epoch; the local `stamps`/`epoch` aliases are refreshed below.
        return this._finishAfterReset(indices, i + 1, suffix, minCodeSize, codeSize, nextCode, endCode, writer);
      }
      prefix = suffix;
    }

    writer.write(prefix, codeSize);
    writer.write(endCode, codeSize);
    return writer.flush();
  }

  _finishAfterReset(indices, start, prefix, minCodeSize, codeSize, nextCode, endCode, writer) {
    const epoch = this.epoch;
    const keys = this.keys;
    const values = this.values;
    const stamps = this.stamps;

    for (let i = start; i < indices.length; i++) {
      const suffix = indices[i];
      const key = (prefix << 8) | suffix;
      if (stamps[key] === epoch) {
        prefix = values[key];
        continue;
      }
      writer.write(prefix, codeSize);
      if (nextCode < 4096) {
        stamps[key] = epoch;
        values[key] = nextCode;
        nextCode++;
        // The decoder is one dictionary entry behind the encoder.  Delaying the
        // width change by one code keeps both sides in lockstep at 512/1024/2048.
        if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
      } else {
        writer.write(1 << minCodeSize, codeSize);
        codeSize = minCodeSize + 1;
        nextCode = endCode + 1;
        this.epoch++;
        if (this.epoch >= 0xffffffff) {
          stamps.fill(0);
          this.epoch = 1;
        }
        // Recursion is avoided; start a clean pass for the remainder.
        return this._finishFresh(indices, i + 1, suffix, minCodeSize, codeSize, nextCode, endCode, writer);
      }
      prefix = suffix;
    }
    writer.write(prefix, codeSize);
    writer.write(endCode, codeSize);
    return writer.flush();
  }

  _finishFresh(indices, start, prefix, minCodeSize, codeSize, nextCode, endCode, writer) {
    const epoch = this.epoch;
    const values = this.values;
    const stamps = this.stamps;
    for (let i = start; i < indices.length; i++) {
      const suffix = indices[i];
      const key = (prefix << 8) | suffix;
      if (stamps[key] === epoch) {
        prefix = values[key];
        continue;
      }
      writer.write(prefix, codeSize);
      if (nextCode < 4096) {
        stamps[key] = epoch;
        values[key] = nextCode;
        nextCode++;
        // The decoder is one dictionary entry behind the encoder.  Delaying the
        // width change by one code keeps both sides in lockstep at 512/1024/2048.
        if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
      } else {
        writer.write(1 << minCodeSize, codeSize);
        codeSize = minCodeSize + 1;
        nextCode = endCode + 1;
        this.epoch++;
        return this._finishFresh(indices, i + 1, suffix, minCodeSize, codeSize, nextCode, endCode, writer);
      }
      prefix = suffix;
    }
    writer.write(prefix, codeSize);
    writer.write(endCode, codeSize);
    return writer.flush();
  }
}

export class GifEncoder {
  constructor(width, height, options = {}) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new Error('Invalid GIF dimensions');
    }
    if (width > 65535 || height > 65535) throw new Error('GIF dimensions are too large');

    this.width = width;
    this.height = height;
    this.loop = options.loop === undefined ? 0 : Math.max(0, options.loop | 0);
    this.globalPalette = options.palette || null;
    if (this.globalPalette && (!this.globalPalette.palette || !this.globalPalette.map)) {
      throw new Error('Invalid global palette');
    }
    this.quantizer = new PaletteQuantizer();
    this.lzw = new LzwEncoder();
    this.indexed = new Uint8Array(width * height);
    this.out = new ByteBuffer(Math.max(1 << 16, width * height));
    this.frameCount = 0;

    this._writeHeader();
  }

  _writeHeader() {
    const out = this.out;
    const bits = this.globalPalette ? this.globalPalette.bits : 0;
    out.writeAscii('GIF89a');
    out.writeShort(this.width);
    out.writeShort(this.height);
    // Global colour table flag, 8-bit colour resolution, table size.
    out.writeByte(this.globalPalette ? 0x80 | 0x70 | (bits - 1) : 0x70);
    out.writeByte(0);
    out.writeByte(0);

    if (this.globalPalette) {
      const tableSize = 1 << bits;
      for (let i = 0; i < tableSize; i++) {
        out.writeByte(this.globalPalette.palette[i * 3]);
        out.writeByte(this.globalPalette.palette[i * 3 + 1]);
        out.writeByte(this.globalPalette.palette[i * 3 + 2]);
      }
    }

    // NETSCAPE2.0 looping extension
    out.writeByte(0x21);
    out.writeByte(0xff);
    out.writeByte(0x0b);
    out.writeAscii('NETSCAPE2.0');
    out.writeByte(0x03);
    out.writeByte(0x01);
    out.writeShort(this.loop);
    out.writeByte(0x00);
  }

  addFrame(rgba, delayCentiseconds = 10) {
    if (!rgba || rgba.length < this.width * this.height * 4) {
      throw new Error('Frame pixel buffer is too small');
    }

    const global = this.globalPalette;
    const quantized = global || this.quantizer.quantize(rgba);
    const { palette, map, bits } = quantized;
    const tableSize = 1 << bits;
    const minCodeSize = Math.max(2, bits);
    const delay = Math.max(1, Math.min(65535, Math.round(delayCentiseconds)));

    // Graphic control extension
    const out = this.out;
    out.writeByte(0x21);
    out.writeByte(0xf9);
    out.writeByte(0x04);
    out.writeByte(0x04); // disposal method 1 (do not dispose)
    out.writeShort(delay);
    out.writeByte(0x00);
    out.writeByte(0x00);

    // Image descriptor.  A global palette is stored once in the header; a
    // fallback per-frame palette is stored inline with the frame.
    out.writeByte(0x2c);
    out.writeShort(0);
    out.writeShort(0);
    out.writeShort(this.width);
    out.writeShort(this.height);
    out.writeByte(global ? 0x00 : 0x80 | (bits - 1));

    if (!global) {
      for (let i = 0; i < tableSize; i++) {
        out.writeByte(palette[i * 3]);
        out.writeByte(palette[i * 3 + 1]);
        out.writeByte(palette[i * 3 + 2]);
      }
    }

    for (let i = 0, p = 0; i < this.indexed.length; i++, p += 4) {
      const bin = ((rgba[p] >> 3) << 10) | ((rgba[p + 1] >> 3) << 5) | (rgba[p + 2] >> 3);
      this.indexed[i] = map[bin];
    }

    const compressed = this.lzw.encode(this.indexed, minCodeSize);
    out.writeByte(minCodeSize);
    let offset = 0;
    while (offset < compressed.length) {
      const n = Math.min(255, compressed.length - offset);
      out.writeByte(n);
      out.writeBytes(compressed.subarray(offset, offset + n));
      offset += n;
    }
    out.writeByte(0x00);

    this.frameCount++;
    return delay;
  }

  finish() {
    this.out.writeByte(0x3b);
    return this.out.take();
  }
}

export function buildGlobalPalette(samples) {
  if (!samples || samples.length === 0) throw new Error('No palette samples');
  const quantizer = new PaletteQuantizer();
  return quantizer.quantizeGlobal(samples);
}

export const GIF_PRESETS = Object.freeze({
  light: Object.freeze({ maxSide: 360, fps: 12, label: '轻量' }),
  standard: Object.freeze({ maxSide: 480, fps: 15, label: '标准' }),
  high: Object.freeze({ maxSide: 720, fps: 24, label: '高清' }),
});
