// main.ts — news-image-20261204
// "The World in One Day" — Friday 4 December 2026.
// Draws the whole 1024x1024 front page in code: a real TTF parser + rasterizer
// (supersampled anti-aliasing, no bitmap/pixel fonts for text), vector scenes,
// a world map with pins, 34 dated stories across 10 regions.
// Node 22 stdlib only. Deterministic: two runs write byte-identical entry.png.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

// ---------------------------------------------------------------------------
// TTF parsing
// ---------------------------------------------------------------------------

class Reader {
  buf: Buffer;
  off: number;
  constructor(buf: Buffer, off = 0) { this.buf = buf; this.off = off; }
  u8(): number { return this.buf[this.off++]; }
  u16(): number { const v = this.buf.readUInt16BE(this.off); this.off += 2; return v; }
  i16(): number { const v = this.buf.readInt16BE(this.off); this.off += 2; return v; }
  u32(): number { const v = this.buf.readUInt32BE(this.off); this.off += 4; return v; }
  i32(): number { const v = this.buf.readInt32BE(this.off); this.off += 4; return v; }
}

type Pt = { x: number; y: number; on: boolean };
type Contour = Pt[];

class Font {
  buf: Buffer;
  unitsPerEm = 1000;
  numGlyphs = 0;
  indexToLocFormat = 0;
  numberOfHMetrics = 0;
  ascender = 0;
  descender = 0;
  lineGap = 0;
  cmap = new Map<number, number>();
  loca: number[] = [];
  glyfOff = 0;
  hmtxOff = 0;
  lastAdvance = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
    const r = new Reader(buf, 0);
    r.u32(); // sfnt version
    const numTables = r.u16();
    r.u16(); r.u16(); r.u16(); // searchRange, entrySelector, rangeShift
    const tables = new Map<string, number>();
    for (let i = 0; i < numTables; i++) {
      const tag = buf.toString('latin1', r.off, r.off + 4); r.off += 4;
      r.u32(); // checksum
      const off = r.u32();
      r.u32(); // length
      tables.set(tag, off);
    }
    const need = ['head', 'maxp', 'hhea', 'hmtx', 'cmap', 'loca', 'glyf'];
    for (const t of need) if (!tables.has(t)) throw new Error('missing table ' + t);
    // head
    {
      const h = new Reader(buf, tables.get('head')!);
      h.u32(); h.u32(); h.u32(); // version, fontRevision, checkSumAdjustment
      h.u32(); // magicNumber
      h.u16(); // flags
      this.unitsPerEm = h.u16();
      h.off += 16; // created, modified
      h.off += 8; // xMin..yMax
      h.u16(); // macStyle
      h.u16(); // lowestRecPPEM
      h.i16(); // fontDirectionHint
      this.indexToLocFormat = h.i16();
      h.i16(); // glyphDataFormat
    }
    // maxp
    { this.numGlyphs = new Reader(buf, tables.get('maxp')! + 4).u16(); }
    // hhea
    {
      const h = new Reader(buf, tables.get('hhea')!);
      h.u32(); // version
      this.ascender = h.i16(); this.descender = h.i16(); this.lineGap = h.i16();
      h.off += 24; // advanceWidthMax etc.
      this.numberOfHMetrics = h.u16();
    }
    this.hmtxOff = tables.get('hmtx')!;
    // loca
    {
      const lo = tables.get('loca')!;
      this.loca = [];
      if (this.indexToLocFormat === 0) {
        for (let i = 0; i <= this.numGlyphs; i++) this.loca.push(buf.readUInt16BE(lo + i * 2) * 2);
      } else {
        for (let i = 0; i <= this.numGlyphs; i++) this.loca.push(buf.readUInt32BE(lo + i * 4));
      }
    }
    this.glyfOff = tables.get('glyf')!;
    this.parseCmap(tables.get('cmap')!);
  }

  parseCmap(off: number): void {
    const r = new Reader(this.buf, off);
    r.u16(); // version
    const numTables = r.u16();
    const subs: { platform: number; encoding: number; off: number }[] = [];
    for (let i = 0; i < numTables; i++) {
      const platform = r.u16(); const encoding = r.u16(); const o = r.u32();
      subs.push({ platform, encoding, off: off + o });
    }
    // Prefer format 12 (Unicode full), then format 4 (BMP).
    const pick = (pred: (s: { platform: number; encoding: number }) => boolean) => {
      for (const s of subs) {
        if (!pred(s)) continue;
        const fmt = this.buf.readUInt16BE(s.off);
        if (fmt === 12 || fmt === 4) return s;
      }
      return null;
    };
    let sub = pick(s => s.platform === 3 && s.encoding === 10)
      || pick(s => s.platform === 0)
      || pick(s => s.platform === 3 && s.encoding === 1)
      || pick(() => true);
    if (!sub) return;
    const fmt = this.buf.readUInt16BE(sub.off);
    if (fmt === 12) this.parseCmap12(sub.off);
    else if (fmt === 4) this.parseCmap4(sub.off);
  }

  parseCmap12(off: number): void {
    const r = new Reader(this.buf, off);
    r.u16(); r.u16(); // format, reserved
    r.u32(); // length
    r.u32(); // language
    const nGroups = r.u32();
    for (let i = 0; i < nGroups; i++) {
      const start = r.u32(); const end = r.u32(); const gid0 = r.u32();
      for (let c = start; c <= end; c++) this.cmap.set(c, gid0 + (c - start));
    }
  }

  parseCmap4(off: number): void {
    const r = new Reader(this.buf, off);
    r.u16(); // format
    r.u16(); // length
    r.u16(); // language
    const segCount = r.u16() >> 1;
    r.u16(); r.u16(); r.u16(); // searchRange, entrySelector, rangeShift
    const endCodes: number[] = [];
    for (let i = 0; i < segCount; i++) endCodes.push(r.u16());
    r.u16(); // reservedPad
    const startCodes: number[] = [];
    for (let i = 0; i < segCount; i++) startCodes.push(r.u16());
    const idDeltas: number[] = [];
    for (let i = 0; i < segCount; i++) idDeltas.push(r.i16());
    const idRangeOffPos = r.off;
    const idRangeOffsets: number[] = [];
    for (let i = 0; i < segCount; i++) idRangeOffsets.push(r.u16());
    for (let s = 0; s < segCount; s++) {
      const start = startCodes[s]; const end = endCodes[s];
      const delta = idDeltas[s]; const ro = idRangeOffsets[s];
      for (let c = start; c <= end; c++) {
        let gid: number;
        if (ro === 0) {
          gid = (c + delta) & 0xffff;
        } else {
          const idxOff = idRangeOffPos + s * 2 + ro + (c - start) * 2;
          const raw = this.buf.readUInt16BE(idxOff);
          gid = raw === 0 ? 0 : (raw + delta) & 0xffff;
        }
        if (gid) this.cmap.set(c, gid);
      }
    }
  }

  glyphIndex(cp: number): number {
    return this.cmap.get(cp) ?? 0;
  }

  advance(gid: number): number {
    if (gid < this.numberOfHMetrics) {
      return this.buf.readUInt16BE(this.hmtxOff + gid * 4);
    }
    const last = this.numberOfHMetrics - 1;
    return this.buf.readUInt16BE(this.hmtxOff + last * 4);
  }

  outline(gid: number): Contour[] {
    if (gid <= 0 || gid >= this.numGlyphs) return [];
    const gOff = this.glyfOff + this.loca[gid];
    const gEnd = this.glyfOff + this.loca[gid + 1];
    if (gOff >= gEnd) return [];
    const r = new Reader(this.buf, gOff);
    const nContours = r.i16();
    r.i16(); r.i16(); r.i16(); r.i16(); // xMin yMin xMax yMax
    if (nContours < 0) return this.outlineComposite(r.off);
    if (nContours === 0) return [];
    const endPts: number[] = [];
    for (let i = 0; i < nContours; i++) endPts.push(r.u16());
    const instrLen = r.u16();
    r.off += instrLen;
    const nPts = endPts.length ? endPts[endPts.length - 1] + 1 : 0;
    const flags: number[] = [];
    while (flags.length < nPts) {
      const f = r.u8(); flags.push(f);
      if (f & 0x08) { const rep = r.u8(); for (let i = 0; i < rep; i++) flags.push(f); }
    }
    const xs: number[] = []; let x = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 0x02) { const v = r.u8(); x += (f & 0x10) ? v : -v; }
      else if (!(f & 0x10)) { x += r.i16(); }
      xs.push(x);
    }
    const ys: number[] = []; let y = 0;
    for (let i = 0; i < nPts; i++) {
      const f = flags[i];
      if (f & 0x04) { const v = r.u8(); y += (f & 0x20) ? v : -v; }
      else if (!(f & 0x20)) { y += r.i16(); }
      ys.push(y);
    }
    const contours: Contour[] = [];
    let start = 0;
    for (const end of endPts) {
      const pts: Pt[] = [];
      for (let i = start; i <= end; i++) pts.push({ x: xs[i], y: ys[i], on: !!(flags[i] & 1) });
      contours.push(pts);
      start = end + 1;
    }
    return contours;
  }

  outlineComposite(off0: number): Contour[] {
    const contours: Contour[] = [];
    let off = off0;
    for (;;) {
      const flags = this.buf.readUInt16BE(off);
      const compGid = this.buf.readUInt16BE(off + 2);
      off += 4;
      let dx = 0; let dy = 0;
      let sx = 1; let sy = 1; let s01 = 0; let s10 = 0;
      const argWords = !!(flags & 0x0001);
      const argsAreXY = !!(flags & 0x0002);
      if (argsAreXY) {
        if (argWords) { dx = this.buf.readInt16BE(off); dy = this.buf.readInt16BE(off + 2); off += 4; }
        else { dx = this.buf.readInt8(off); dy = this.buf.readInt8(off + 1); off += 2; }
      } else {
        off += argWords ? 4 : 2; // point indices: ignore, components already aligned
      }
      if (flags & 0x0008) { sx = sy = this.buf.readInt16BE(off) / 16384; off += 2; }
      else if (flags & 0x0040) { sx = this.buf.readInt16BE(off) / 16384; sy = this.buf.readInt16BE(off + 2) / 16384; off += 4; }
      else if (flags & 0x0080) {
        sx = this.buf.readInt16BE(off) / 16384; s01 = this.buf.readInt16BE(off + 2) / 16384;
        s10 = this.buf.readInt16BE(off + 4) / 16384; sy = this.buf.readInt16BE(off + 6) / 16384; off += 8;
      }
      const sub = this.outline(compGid);
      for (const c of sub) {
        contours.push(c.map(p => ({
          x: dx + p.x * sx + p.y * s10,
          y: dy + p.x * s01 + p.y * sy,
          on: p.on,
        })));
      }
      if (!(flags & 0x0020)) break; // MORE_COMPONENTS
    }
    return contours;
  }
}

// ---------------------------------------------------------------------------
// Outline flattening + supersampled rasterizer
// ---------------------------------------------------------------------------

// Turn one TTF contour (on/off-curve points, quadratic curves) into a closed
// polygon in font units. Off-curve runs get implied on-curve midpoints.
function contourToPolygon(pts: Pt[]): [number, number][] {
  const n = pts.length;
  if (n < 2) return [];
  const si = pts.findIndex(p => p.on);
  const nodes: [number, number][] = [];
  const ctrls: ([number, number] | null)[] = [];
  if (si >= 0) {
    nodes.push([pts[si].x, pts[si].y]);
    let i = si;
    for (let guard = 0; guard < n; guard++) {
      const p = pts[(i + 1) % n];
      if (p.on) {
        ctrls.push(null);
        if ((i + 1) % n === si) break;
        nodes.push([p.x, p.y]);
        i = (i + 1) % n;
      } else {
        const q = pts[(i + 2) % n];
        if (q.on) {
          ctrls.push([p.x, p.y]);
          if ((i + 2) % n === si) break;
          nodes.push([q.x, q.y]);
          i = (i + 2) % n;
        } else {
          const m: [number, number] = [(p.x + q.x) / 2, (p.y + q.y) / 2];
          ctrls.push([p.x, p.y]);
          if ((i + 1) % n === si) break;
          nodes.push(m);
          i = (i + 1) % n;
        }
      }
    }
  } else {
    // All points off-curve: implied midpoints everywhere.
    nodes.push([(pts[n - 1].x + pts[0].x) / 2, (pts[n - 1].y + pts[0].y) / 2]);
    for (let k = 0; k < n; k++) {
      const p = pts[k]; const q = pts[(k + 1) % n];
      ctrls.push([p.x, p.y]);
      if (k === n - 1) break;
      nodes.push([(p.x + q.x) / 2, (p.y + q.y) / 2]);
    }
  }
  const poly: [number, number][] = [[nodes[0][0], nodes[0][1]]];
  const m = nodes.length;
  for (let k = 0; k < m; k++) {
    const a = nodes[k]; const b = nodes[(k + 1) % m]; const c = ctrls[k];
    if (c) {
      const steps = 12;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps; const u = 1 - t;
        poly.push([
          u * u * a[0] + 2 * u * t * c[0] + t * t * b[0],
          u * u * a[1] + 2 * u * t * c[1] + t * t * b[1],
        ]);
      }
    } else {
      poly.push([b[0], b[1]]);
    }
  }
  return poly;
}

type GlyphBitmap = { w: number; h: number; x0: number; y0: number; data: Uint8Array; adv: number };

const SS = 3; // 3x3 supersampling per pixel

function rasterizeGlyph(font: Font, gid: number, size: number): GlyphBitmap {
  const scale = size / font.unitsPerEm;
  const adv = font.advance(gid) * scale;
  const contours = font.outline(gid);
  if (!contours.length) return { w: 0, h: 0, x0: 0, y0: 0, data: new Uint8Array(0), adv };
  const polys = contours.map(contourToPolygon).filter(p => p.length >= 3);
  if (!polys.length) return { w: 0, h: 0, x0: 0, y0: 0, data: new Uint8Array(0), adv };
  let xMin = Infinity; let yMin = Infinity; let xMax = -Infinity; let yMax = -Infinity;
  for (const poly of polys) for (const [x, y] of poly) {
    if (x < xMin) xMin = x; if (x > xMax) xMax = x;
    if (y < yMin) yMin = y; if (y > yMax) yMax = y;
  }
  const px0 = Math.floor(xMin * scale);
  const px1 = Math.ceil(xMax * scale);
  const py0 = Math.floor(-yMax * scale);
  const py1 = Math.ceil(-yMin * scale);
  const w = Math.max(0, px1 - px0);
  const h = Math.max(0, py1 - py0);
  const data = new Uint8Array(w * h);
  if (w === 0 || h === 0) return { w, h, x0: px0, y0: py0, data, adv };
  // Segments in bitmap-local canvas coords (y down).
  const segs: [number, number, number, number][] = [];
  for (const poly of polys) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]; const b = poly[(i + 1) % poly.length];
      segs.push([a[0] * scale - px0, -a[1] * scale - py0, b[0] * scale - px0, -b[1] * scale - py0]);
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let inside = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          let wn = 0;
          for (let s = 0; s < segs.length; s++) {
            const sg = segs[s];
            if ((sg[1] > py) !== (sg[3] > py)) {
              const xi = sg[0] + (py - sg[1]) * (sg[2] - sg[0]) / (sg[3] - sg[1]);
              if (xi > px) wn += (sg[3] > sg[1]) ? 1 : -1;
            }
          }
          if (wn !== 0) inside++;
        }
      }
      data[y * w + x] = Math.round((inside * 255) / (SS * SS));
    }
  }
  return { w, h, x0: px0, y0: py0, data, adv };
}

// Glyph cache: one bitmap per (font, char, size).
class TextEngine {
  cache = new Map<string, GlyphBitmap>();
  get(font: Font, key: string, ch: string, size: number): GlyphBitmap {
    const ck = key + '|' + ch + '|' + size;
    let g = this.cache.get(ck);
    if (!g) {
      const cp = ch.codePointAt(0)!;
      const gid = font.glyphIndex(cp);
      g = rasterizeGlyph(font, gid, size);
      this.cache.set(ck, g);
    }
    return g;
  }
  measure(font: Font, key: string, str: string, size: number): number {
    let w = 0;
    for (const ch of str) w += this.get(font, key, ch, size).adv;
    return w;
  }
  // Largest size <= start that fits maxWidth (steps of 0.5, down to minSize).
  fitSize(font: Font, key: string, str: string, start: number, maxWidth: number, minSize: number): number {
    let s = start;
    while (s > minSize && this.measure(font, key, str, s) > maxWidth) s -= 0.5;
    return s;
  }
  // Greedy word wrap. Returns lines; sets overflow=true when lines exceed maxLines.
  wrap(font: Font, key: string, str: string, size: number, maxWidth: number, maxLines: number): { lines: string[]; overflow: boolean } {
    const words = str.split(/\s+/).filter(Boolean);
    const lines: string[] = [];
    let cur = '';
    for (const word of words) {
      const trial = cur ? cur + ' ' + word : word;
      if (this.measure(font, key, trial, size) <= maxWidth || !cur) {
        cur = trial;
      } else {
        lines.push(cur);
        cur = word;
      }
    }
    if (cur) lines.push(cur);
    return { lines, overflow: lines.length > maxLines };
  }
}

// ---------------------------------------------------------------------------
// Canvas (1024x1024 RGBA buffer) + PNG encoder
// ---------------------------------------------------------------------------

type RGB = [number, number, number];

const PAPER: RGB = [253, 252, 247];
const INK: RGB = [26, 26, 26];
const RED: RGB = [169, 22, 33];
const RULE: RGB = [200, 192, 172];
const CARD_BG: RGB = [255, 255, 255];
const CARD_BORDER: RGB = [216, 210, 196];
const SEA: RGB = [226, 236, 242];
const LAND: RGB = [205, 224, 192];

class Canvas {
  w: number;
  h: number;
  buf: Uint8ClampedArray;
  te = new TextEngine();
  constructor(w: number, h: number, bg: RGB) {
    this.w = w; this.h = h;
    this.buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      this.buf[i * 4] = bg[0]; this.buf[i * 4 + 1] = bg[1]; this.buf[i * 4 + 2] = bg[2]; this.buf[i * 4 + 3] = 255;
    }
  }
  // Alpha-blend one pixel (a = 0..255 coverage).
  px(x: number, y: number, c: RGB, a: number): void {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h || a <= 0) return;
    const i = (y * this.w + x) * 4;
    if (a >= 255) {
      this.buf[i] = c[0]; this.buf[i + 1] = c[1]; this.buf[i + 2] = c[2];
      return;
    }
    const ia = 255 - a;
    this.buf[i] = (c[0] * a + this.buf[i] * ia) / 255;
    this.buf[i + 1] = (c[1] * a + this.buf[i + 1] * ia) / 255;
    this.buf[i + 2] = (c[2] * a + this.buf[i + 2] * ia) / 255;
  }
  rect(x: number, y: number, w: number, h: number, c: RGB): void {
    const x0 = Math.max(0, Math.round(x)); const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.w, Math.round(x + w)); const y1 = Math.min(this.h, Math.round(y + h));
    for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) this.px(xx, yy, c, 255);
  }
  // Filled circle.
  circle(cx: number, cy: number, r: number, c: RGB): void {
    const x0 = Math.floor(cx - r); const x1 = Math.ceil(cx + r);
    const y0 = Math.floor(cy - r); const y1 = Math.ceil(cy + r);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx; const dy = y + 0.5 - cy;
        if (dx * dx + dy * dy <= r * r) this.px(x, y, c, 255);
      }
    }
  }
  // Filled polygon, even-odd scanline fill.
  polygon(pts: [number, number][], c: RGB): void {
    if (pts.length < 3) return;
    let yMin = Infinity; let yMax = -Infinity;
    for (const [, y] of pts) { if (y < yMin) yMin = y; if (y > yMax) yMax = y; }
    for (let y = Math.max(0, Math.floor(yMin)); y <= Math.min(this.h - 1, Math.ceil(yMax)); y++) {
      const xs: number[] = [];
      const yc = y + 0.5;
      for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i]; const [x2, y2] = pts[(i + 1) % pts.length];
        if ((y1 > yc) !== (y2 > yc)) {
          xs.push(x1 + (yc - y1) * (x2 - x1) / (y2 - y1));
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.ceil(xs[k])); const xb = Math.min(this.w - 1, Math.floor(xs[k + 1]));
        for (let x = xa; x <= xb; x++) this.px(x, y, c, 255);
      }
    }
  }
  // Thick line as a rotated rectangle.
  line(x1: number, y1: number, x2: number, y2: number, width: number, c: RGB): void {
    const dx = x2 - x1; const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 0.001) { this.circle(x1, y1, width / 2, c); return; }
    const nx = (-dy / len) * (width / 2); const ny = (dx / len) * (width / 2);
    this.polygon([[x1 + nx, y1 + ny], [x2 + nx, y2 + ny], [x2 - nx, y2 - ny], [x1 - nx, y1 - ny]], c);
    this.circle(x1, y1, width / 2, c);
    this.circle(x2, y2, width / 2, c);
  }
  // 1px horizontal rule.
  hline(x: number, y: number, w: number, c: RGB): void { this.rect(x, y, w, 1, c); }
  // Text: draw string with its baseline at (x, y). align left/center/right.
  text(font: Font, key: string, str: string, x: number, y: number, size: number, c: RGB, align: 'left' | 'center' | 'right' = 'left'): void {
    let sx = x;
    if (align !== 'left') {
      const w = this.te.measure(font, key, str, size);
      sx = align === 'center' ? x - w / 2 : x - w;
    }
    let pen = sx;
    for (const ch of str) {
      const g = this.te.get(font, key, ch, size);
      if (g.w > 0) {
        const bx = Math.round(pen) + g.x0;
        const by = Math.round(y) + g.y0;
        for (let yy = 0; yy < g.h; yy++) {
          for (let xx = 0; xx < g.w; xx++) {
            const a = g.data[yy * g.w + xx];
            if (a) this.px(bx + xx, by + yy, c, a);
          }
        }
      }
      pen += g.adv;
    }
  }
  // Draw wrapped lines; returns the number of lines drawn.
  textBlock(font: Font, key: string, str: string, x: number, yTop: number, size: number, lh: number, maxWidth: number, maxLines: number, c: RGB): number {
    const { lines, overflow } = this.te.wrap(font, key, str, size, maxWidth, maxLines);
    if (overflow) console.error('OVERFLOW: "' + str.slice(0, 40) + '" needs ' + lines.length + ' lines, max ' + maxLines);
    const n = Math.min(lines.length, maxLines);
    for (let i = 0; i < n; i++) this.text(font, key, lines[i], x, yTop + (i + 1) * lh - (lh - size) / 2 - size * 0.22, size, c);
    return n;
  }
  measure(font: Font, key: string, str: string, size: number): number {
    return this.te.measure(font, key, str, size);
  }
  // Bilinear blit of another (opaque) canvas, scaled to dw x dh.
  blitScaled(src: Canvas, dx: number, dy: number, dw: number, dh: number): void {
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const sx = (x + 0.5) * (src.w / dw) - 0.5;
        const sy = (y + 0.5) * (src.h / dh) - 0.5;
        const x0 = Math.max(0, Math.floor(sx)); const y0 = Math.max(0, Math.floor(sy));
        const x1 = Math.min(src.w - 1, x0 + 1); const y1 = Math.min(src.h - 1, y0 + 1);
        const fx = Math.min(1, Math.max(0, sx - x0)); const fy = Math.min(1, Math.max(0, sy - y0));
        const i00 = (y0 * src.w + x0) * 4; const i10 = (y0 * src.w + x1) * 4;
        const i01 = (y1 * src.w + x0) * 4; const i11 = (y1 * src.w + x1) * 4;
        const rgb: RGB = [0, 1, 2].map(ch => {
          const top = src.buf[i00 + ch] * (1 - fx) + src.buf[i10 + ch] * fx;
          const bot = src.buf[i01 + ch] * (1 - fx) + src.buf[i11 + ch] * fx;
          return Math.round(top * (1 - fy) + bot * fy);
        }) as RGB;
        this.px(dx + x, dy + y, rgb, 255);
      }
    }
  }
}

// --- PNG encoding (RGB, filter 0, zlib level 9; fully deterministic) ---
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function encodePNG(c: Canvas): Buffer {
  const w = c.w; const h = c.h;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const si = (y * w + x) * 4; const di = y * (w * 3 + 1) + 1 + x * 3;
      raw[di] = c.buf[si]; raw[di + 1] = c.buf[si + 1]; raw[di + 2] = c.buf[si + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Data — Friday 4 December 2026 (34 stories, 10 regions)
// ---------------------------------------------------------------------------

type RGB2 = [number, number, number];
const REGION_COLOR: Record<string, RGB2> = {
  'EUROPE': [29, 78, 216],
  'MIDDLE EAST': [180, 83, 9],
  'EAST ASIA': [220, 38, 38],
  'SE ASIA': [13, 148, 136],
  'SOUTH ASIA': [124, 58, 237],
  'AFRICA': [21, 128, 61],
  'N. AMERICA': [8, 145, 178],
  'LATIN AM.': [219, 39, 119],
  'OCEANIA': [234, 88, 12],
  'GLOBAL': [71, 85, 105],
};
const CHIPS: [string, number][] = [
  ['EUROPE', 6], ['EAST ASIA', 5], ['MIDDLE EAST', 4], ['AFRICA', 4],
  ['N. AMERICA', 4], ['SOUTH ASIA', 3], ['SE ASIA', 3], ['LATIN AM.', 2],
  ['OCEANIA', 2], ['GLOBAL', 1],
];
const TAG_COLOR: Record<string, RGB2> = {
  'CONFIRMED': [21, 128, 61],
  'OFFICIAL': [29, 78, 216],
  'REPORTED': [180, 83, 9],
  'CLAIM': [220, 38, 38],
  'CONFIRMED/REPORTED': [21, 128, 61],
};

type Lead = {
  n: number; city: string; region: string; topic: string;
  pin: [number, number]; // lon, lat
  headline: string; body: string; why: string; source: string; tier: string; scene: string;
};

const LEADS: Lead[] = [
  { n: 1, city: 'KYIV', region: 'EUROPE', topic: 'WAR', pin: [30.5, 50.4], scene: 'kyiv',
    headline: 'Kyiv mourns 13 killed as Russia hits capital again',
    body: 'Kyiv mourned 13 killed in two days of Russian attacks. New Friday strikes killed 2 more and wounded 12.',
    why: "Russia's winter campaign on Kyiv's civilians is escalating — and Ukraine hit back deep inside Russia.",
    source: 'Kyiv Independent / Mayor Klitschko', tier: 'CONFIRMED' },
  { n: 2, city: 'STRAIT OF HORMUZ', region: 'MIDDLE EAST', topic: 'ENERGY', pin: [57, 27.5], scene: 'hormuz',
    headline: 'Three tankers hit mines in Strait of Hormuz, Iran says',
    body: 'IRGC Navy: three tankers hit mines in the Strait since Thursday night; fires aboard, two turned back.',
    why: 'The busiest oil chokepoint is now a minefield on paper — shipping and energy markets face a new war risk.',
    source: 'IRGC Navy via Reuters / AP', tier: 'CLAIM' },
  { n: 3, city: 'TIANJIN–PYONGYANG', region: 'EAST ASIA', topic: 'DIPLOMACY', pin: [117, 39], scene: 'train',
    headline: 'Kim ends first China state visit in 44 years',
    body: "Kim crossed home at dawn Friday by private train; KCNA hailed ties at a 'new higher stage'.",
    why: 'The first North Korean state visit to China since 1982 cements the Beijing–Pyongyang axis.',
    source: 'KCNA / Reuters', tier: 'CONFIRMED' },
  { n: 4, city: 'MUMBAI', region: 'SOUTH ASIA', topic: 'ECONOMY', pin: [72.8, 19], scene: 'bank',
    headline: 'RBI surprises with 50-point rate hike to 6%',
    body: 'RBI raised the repo rate 50bps to 6.00%, its biggest hike since Sep 2022; inflation tops the 6% ceiling.',
    why: 'Asia’s third-largest economy tightens into an inflation fight — yet the rupee still slid to 93.',
    source: 'RBI / FXStreet / Reuters', tier: 'OFFICIAL' },
  { n: 5, city: 'MANILA', region: 'SE ASIA', topic: 'TRIAL', pin: [121, 14.6], scene: 'court',
    headline: 'Duterte takes the stand as her defence rests its case',
    body: "Duterte testified for the first time, calling the trial 'politicised'. She was the final defence witness.",
    why: 'The trial heads to closing arguments (16 Dec) and a vote (17 Dec) — 14 Senate votes would convict.',
    source: 'Senate proceedings / Philippine media', tier: 'CONFIRMED' },
  { n: 6, city: 'RIYADH', region: 'MIDDLE EAST', topic: 'WAR', pin: [45, 22.5], scene: 'intercept',
    headline: 'Saudi Arabia shoots down Houthi missile at Riyadh',
    body: "The coalition shot down a Houthi cruise missile aimed at Riyadh early Friday. Thursday's debris injured 4.",
    why: 'The Houthi missile campaign on Saudi Arabia is now daily — and Riyadh’s defences are tested in public.',
    source: 'Coalition spokesman Maj. Gen. Turki al-Maliki', tier: 'OFFICIAL' },
  { n: 7, city: 'ROME', region: 'EUROPE', topic: 'STRIKE', pin: [12.5, 41.9], scene: 'strike',
    headline: 'Italy stops for 24 hours as grassroots unions strike',
    body: 'A 24-hour general strike halted trains and disrupted flights; ~70,000 air passengers may be affected.',
    why: 'Europe’s cost-of-living revolt shut a G7 economy for a day — led by the grassroots left.',
    source: 'Italian unions / transport authorities', tier: 'CONFIRMED' },
  { n: 8, city: 'SYDNEY', region: 'OCEANIA', topic: 'HEAT', pin: [151.2, -33.9], scene: 'heat',
    headline: 'Sydney hits 41.7°C, hottest December day since 2005',
    body: 'Sydney Airport hit 41.7°C, the hottest December day since 2005; the power grid set a demand record of 41.38 GW.',
    why: 'Australia’s summer opens with records on thermometer and grid — a warning for the months ahead.',
    source: 'Bureau of Meteorology', tier: 'CONFIRMED' },
  { n: 9, city: 'WASHINGTON', region: 'N. AMERICA', topic: 'JOBS', pin: [-77, 38.9], scene: 'jobs',
    headline: 'US payrolls fall 6,000 as jobless rate dips to 4.0%',
    body: 'US payrolls fell 6,000 in November, vs ~85,000 expected; jobless rate dipped to 4.0%, lowest since Jan 2025.',
    why: 'The Fed votes 9 Dec with a labour market neither growing nor collapsing — the cut-or-hold call just got harder.',
    source: 'BLS (released Fri 4 Dec 8:30 ET)', tier: 'OFFICIAL' },
  { n: 10, city: 'GLOBAL', region: 'GLOBAL', topic: 'MARKETS', pin: [-0.1, 51.5], scene: 'crash',
    headline: 'AI stocks crash as Nvidia falls 7.8%, Bitcoin <$50k',
    body: 'Nvidia fell 7.81% to $138.81 on a possible 10-Q delay; ~$330bn wiped. Bitcoin fell below $50,000.',
    why: 'The AI trade, engine of the 2026 rally, cracked in a day on a filing deadline and an OpenAI revenue warning.',
    source: 'WSJ / Semafor / market data', tier: 'CONFIRMED' },
  { n: 11, city: 'KAMPALA', region: 'AFRICA', topic: 'FAREWELL', pin: [32.6, 0.3], scene: 'stage',
    headline: 'Uganda says goodbye to Jose Chameleone',
    body: 'A requiem Mass at Rubaga and a free tribute concert at Lugogo opened the farewell for Jose Chameleone, 47.',
    why: 'East Africa’s biggest pop star is mourned as a national figure — his concert became his funeral tribute.',
    source: 'Ugandan media / presidency', tier: 'CONFIRMED/REPORTED' },
];

type ListItem = { n: number; region: string; text: string; tier: string };
const LIST: ListItem[] = [
  { n: 12, region: 'EUROPE', text: 'MOSCOW — Russia summons UK, French envoys over ‘fake’ call', tier: 'CONFIRMED/REPORTED' },
  { n: 13, region: 'EUROPE', text: 'BERLIN — Germany orders emergency IRIS-T deliveries to Ukraine', tier: 'CONFIRMED' },
  { n: 14, region: 'EUROPE', text: 'BRUSSELS — EU pays Ukraine €1.79bn, 9th tranche of €90bn loan', tier: 'OFFICIAL' },
  { n: 15, region: 'EUROPE', text: 'BRUSSELS — EU ministers agreed tighter checks on Russian visas', tier: 'REPORTED' },
  { n: 16, region: 'MIDDLE EAST', text: 'GAZA — Guterres urges Israel to clear aid obstacles amid Gaza storms', tier: 'CONFIRMED' },
  { n: 17, region: 'MIDDLE EAST', text: 'ABU DHABI — Verstappen fastest in FP1, Norris in FP2 at F1 finale', tier: 'CONFIRMED' },
  { n: 18, region: 'EAST ASIA', text: 'SEOUL — Kospi plunges 5.01%, ending six-session winning streak', tier: 'CONFIRMED' },
  { n: 19, region: 'EAST ASIA', text: 'ASIA — Taiex −2.61%, Nikkei −2.7% as AI sell-off spreads across Asia', tier: 'CONFIRMED' },
  { n: 20, region: 'EAST ASIA', text: 'TOKYO — Japan stays alert after China’s 2 Dec patrols', tier: 'CONFIRMED' },
  { n: 21, region: 'EAST ASIA', text: 'BEIJING — CSI 300 stays in bear territory; Shenzhen halts ETF feeds', tier: 'REPORTED' },
  { n: 22, region: 'SE ASIA', text: 'SE ASIA — Four ASEAN nations join Japan-backed oil stockpiling plan', tier: 'REPORTED' },
  { n: 23, region: 'SE ASIA', text: 'MANILA — US–Philippines sign $126m aid deal, widening alliance', tier: 'CONFIRMED' },
  { n: 24, region: 'SOUTH ASIA', text: 'COLOMBO — IMF approves $340m for Sri Lanka, 8th tranche of its bailout', tier: 'OFFICIAL' },
  { n: 25, region: 'SOUTH ASIA', text: 'MUMBAI — Rupee settles at 93.00 per dollar despite surprise 50bps hike', tier: 'CONFIRMED' },
  { n: 26, region: 'AFRICA', text: 'BERBERA — UAE shipped arms to Sudan’s RSF via port, report says', tier: 'REPORTED' },
  { n: 27, region: 'AFRICA', text: 'UVIRA — Fighting nears Uvira as rebels threaten South Kivu capital', tier: 'REPORTED' },
  { n: 28, region: 'AFRICA', text: 'ABUJA — Obasanjo urges Tinubu and Atiku to quit the 2027 race', tier: 'CONFIRMED/REPORTED' },
  { n: 29, region: 'N. AMERICA', text: 'OTTAWA — Canada adds 24,000 jobs in November, ending three-month slide', tier: 'OFFICIAL' },
  { n: 30, region: 'N. AMERICA', text: 'OTTAWA — Hackers breach Canada immigration data; ~18,000 exposed', tier: 'CONFIRMED' },
  { n: 31, region: 'N. AMERICA', text: 'OTTAWA — Modi to visit Canada 11–12 Dec; $70bn trade target by 2030', tier: 'CONFIRMED' },
  { n: 32, region: 'LATIN AM.', text: 'MONTEVIDEO — Mercosur leaders meet; Brazil issues pre-summit ultimatum', tier: 'CONFIRMED' },
  { n: 33, region: 'LATIN AM.', text: 'CARACAS — Venezuela’s interim president announces political pardons', tier: 'CONFIRMED' },
  { n: 34, region: 'OCEANIA', text: 'AUCKLAND — NZ police seize $59m cocaine in ‘Operation Modal’', tier: 'OFFICIAL' },
];

const BIG: { v: string; label: string; claim?: boolean }[] = [
  { v: '13', label: 'Kyiv dead, 2–3 Dec, mourned 4 Dec' },
  { v: '−6,000', label: 'US payrolls, November' },
  { v: '41.7°C', label: 'Sydney, hottest Dec day since 2005' },
  { v: '−7.81%', label: 'Nvidia, Friday' },
  { v: '6%', label: 'RBI repo rate after 50bps hike' },
  { v: '3', label: 'tankers hit mines in Hormuz', claim: true },
];

const UTC_EVENTS: [string, string][] = [
  ['01:04', 'Houthi missile intercepted'],
  ['04:30', 'RBI +50bps to 6%'],
  ['05:43', 'Kospi sidecar triggered'],
  ['11:00', 'Chameleone requiem, Rubaga'],
  ['13:30', 'US payrolls −6,000'],
  ['14:00', 'Tribute concert, Lugogo'],
  ['21:00', 'US close: NVDA −7.81%'],
];

const DATECHECK: [string, string][] = [
  ['Thailand mall shooting', '3 Dec'],
  ['Denmark–France nuclear pact', '3 Dec'],
  ['González returns to Caracas', '3 Dec'],
  ['Hasina return postponed', '3 Dec'],
  ['Pakistan–Bangladesh trade deal', '30 Nov'],
  ['Nepal flood toll 5,366', '3 Dec'],
  ['Canada Bill C-39 passed House', '3 Dec'],
  ['UK ransomware-payment ban', '3 Dec'],
  ['China patrols, East China Sea', '2 Dec'],
  ['Poland shoot-down plan', '3 Dec'],
  ['Houthi intercept ‘early Sat’', '5 Dec'],
  ['Gaza 22,500 tents flooded', '3 Dec'],
  ['Kim’s Tianjin tour ends', '3 Dec'],
];

// World map: rough continent outlines in [lon, lat]. Drawn from scratch.
const CONTINENTS: [number, number][][] = [
  // North America
  [[-168, 66], [-158, 58], [-152, 60], [-140, 60], [-135, 58], [-130, 54], [-125, 49], [-124, 42], [-120, 34], [-114, 29], [-110, 24], [-105, 20], [-100, 18], [-95, 16], [-90, 14], [-86, 12], [-83, 9], [-79, 9], [-77, 7], [-80, 10], [-83, 15], [-87, 21], [-90, 21], [-91, 19], [-94, 18], [-97, 16], [-97, 22], [-93, 30], [-89, 30], [-84, 30], [-81, 26], [-80, 32], [-76, 35], [-74, 40], [-70, 42], [-68, 44], [-65, 44], [-60, 46], [-55, 47], [-60, 52], [-64, 58], [-68, 55], [-72, 58], [-78, 62], [-85, 66], [-90, 68], [-95, 69], [-100, 68], [-110, 68], [-120, 69], [-130, 70], [-140, 70], [-150, 71], [-160, 70], [-168, 66]],
  // South America
  [[-79, 9], [-77, 4], [-75, 0], [-80, -4], [-81, -6], [-77, -12], [-72, -18], [-70, -23], [-70, -30], [-72, -37], [-73, -44], [-74, -50], [-70, -54], [-66, -55], [-68, -50], [-65, -45], [-62, -40], [-58, -34], [-52, -32], [-48, -28], [-41, -23], [-39, -17], [-35, -9], [-35, -6], [-40, -3], [-44, -2], [-50, 0], [-54, 2], [-58, 5], [-62, 9], [-68, 11], [-72, 12], [-76, 10]],
  // Africa
  [[-17, 15], [-16, 20], [-15, 27], [-11, 31], [-6, 34], [-1, 35], [3, 37], [10, 37], [11, 34], [15, 32], [20, 32], [25, 32], [30, 31], [32, 31], [34, 28], [35, 24], [37, 20], [39, 16], [43, 12], [48, 11], [51, 10], [48, 5], [44, 0], [40, -3], [40, -8], [38, -12], [36, -18], [33, -22], [30, -26], [28, -30], [26, -34], [22, -35], [19, -35], [16, -32], [14, -28], [12, -22], [12, -18], [13, -12], [12, -6], [9, -1], [9, 4], [4, 6], [-2, 5], [-8, 4], [-13, 8], [-16, 12]],
  // Eurasia (Europe + Asia, coarse outline)
  [[-10, 36], [-9, 43], [-4, 48], [0, 50], [5, 53], [8, 57], [12, 58], [18, 56], [21, 55], [24, 59], [28, 61], [25, 65], [23, 69], [30, 70], [40, 68], [50, 68], [60, 69], [70, 72], [80, 73], [90, 75], [100, 76], [110, 76], [120, 73], [130, 71], [140, 72], [150, 70], [160, 69], [170, 66], [178, 65], [178, 60], [170, 60], [160, 60], [150, 58], [142, 54], [138, 44], [132, 42], [127, 39], [122, 37], [118, 31], [112, 27], [108, 21], [103, 17], [99, 13], [96, 10], [93, 13], [90, 17], [87, 21], [84, 18], [81, 14], [79, 9], [76, 10], [73, 16], [70, 21], [67, 24], [64, 25], [61, 25], [58, 26], [55, 26], [52, 28], [49, 29], [46, 29], [43, 30], [40, 33], [37, 36], [34, 36], [30, 36], [26, 36], [22, 37], [19, 39], [16, 40], [13, 42], [10, 44], [7, 44], [3, 42], [0, 39], [-3, 36], [-8, 37]],
  // Australia
  [[113, -22], [114, -30], [115, -35], [118, -35], [122, -34], [126, -32], [129, -32], [132, -32], [135, -35], [138, -35], [140, -38], [144, -38], [147, -39], [150, -37], [153, -32], [153, -27], [150, -23], [146, -19], [143, -15], [142, -11], [140, -14], [137, -12], [135, -12], [132, -12], [130, -13], [127, -14], [124, -15], [121, -17], [118, -20], [115, -21]],
  // United Kingdom
  [[-5, 50], [-3, 53], [-5, 56], [-3, 58], [-1, 57], [0, 53], [1, 51], [-2, 50]],
  // Japan
  [[130, 31], [132, 33], [134, 34], [136, 35], [138, 35], [140, 36], [141, 38], [141, 41], [142, 43], [140, 44], [138, 40], [136, 37], [134, 35], [132, 33]],
  // Borneo
  [[109, 0], [111, 2], [113, 4], [116, 2], [118, 0], [117, -3], [114, -4], [111, -3], [109, -1]],
  // Sumatra
  [[95, 5], [98, 3], [100, 0], [102, -2], [104, -4], [106, -6], [104, -5], [101, -2], [99, 1], [96, 4]],
  // New Guinea
  [[131, -1], [134, -2], [137, -3], [140, -4], [143, -5], [146, -6], [148, -8], [146, -8], [143, -7], [140, -6], [137, -4], [134, -2], [131, -1]],
  // Java
  [[105, -6], [108, -7], [111, -7], [114, -8], [112, -8], [109, -7], [106, -7]],
  // Philippines
  [[120, 18], [122, 17], [122, 14], [121, 11], [120, 13], [119, 16]],
  // New Zealand
  [[167, -45], [170, -42], [173, -40], [176, -38], [178, -37], [175, -40], [172, -43], [169, -46]],
];

// ---------------------------------------------------------------------------
// Vector scenes (drawn in code, one per lead card)
// ---------------------------------------------------------------------------

function tint(c: RGB2, t: number): RGB {
  return [
    Math.round(c[0] + (255 - c[0]) * t),
    Math.round(c[1] + (255 - c[1]) * t),
    Math.round(c[2] + (255 - c[2]) * t),
  ];
}

function drawScene(c: Canvas, kind: string, x: number, y: number, w: number, h: number, region: string): void {
  const bg = tint(REGION_COLOR[region], 0.86);
  c.rect(x, y, w, h, bg);
  const DARK: RGB = [38, 38, 44];
  const WHITE: RGB = [255, 255, 255];
  switch (kind) {
    case 'kyiv': {
      c.rect(x, y + 34, w, h - 34, [52, 58, 72]);
      c.rect(x + 8, y + 18, 16, 30, DARK);
      c.rect(x + 30, y + 10, 18, 38, DARK);
      c.rect(x + 50, y + 24, 10, 24, DARK);
      for (const [wx, wy] of [[11, 22], [17, 22], [33, 15], [39, 15], [33, 24], [52, 28]] as [number, number][]) {
        c.rect(x + wx, y + wy, 3, 4, [255, 214, 90]);
      }
      // flame
      c.polygon([[x + 40, y + 8], [x + 48, y + 20], [x + 32, y + 20]], [234, 88, 12]);
      c.polygon([[x + 40, y + 12], [x + 44, y + 20], [x + 36, y + 20]], [255, 214, 90]);
      break;
    }
    case 'hormuz': {
      c.rect(x, y, w, 40, [186, 214, 232]);
      c.rect(x, y + 40, w, h - 40, [44, 110, 160]);
      c.rect(x + 8, y + 30, 40, 10, DARK);
      c.rect(x + 14, y + 22, 14, 8, [120, 30, 30]);
      c.rect(x + 32, y + 24, 10, 6, [120, 30, 30]);
      // mine
      c.circle(x + 54, y + 18, 5, DARK);
      for (let a = 0; a < 8; a++) {
        const an = (a * Math.PI) / 4;
        c.line(x + 54 + Math.cos(an) * 5, y + 18 + Math.sin(an) * 5, x + 54 + Math.cos(an) * 8, y + 18 + Math.sin(an) * 8, 1.5, DARK);
      }
      // fire on tanker
      c.circle(x + 20, y + 20, 4, [234, 88, 12]);
      c.circle(x + 20, y + 20, 2, [255, 214, 90]);
      break;
    }
    case 'train': {
      c.rect(x, y + 44, w, 4, DARK);
      c.rect(x, y + 52, w, 3, DARK);
      c.rect(x + 6, y + 14, 52, 26, [169, 22, 33]);
      c.rect(x + 6, y + 14, 52, 5, [120, 16, 24]);
      for (let i = 0; i < 4; i++) c.rect(x + 11 + i * 12, y + 22, 8, 8, [255, 240, 180]);
      c.circle(x + 16, y + 44, 4, DARK);
      c.circle(x + 48, y + 44, 4, DARK);
      c.circle(x + 54, y + 8, 3, [150, 150, 150]);
      c.circle(x + 58, y + 4, 2, [170, 170, 170]);
      break;
    }
    case 'bank': {
      c.polygon([[x + 32, y + 6], [x + 58, y + 20], [x + 6, y + 20]], [120, 110, 90]);
      c.rect(x + 10, y + 22, 6, 26, [245, 245, 245]);
      c.rect(x + 29, y + 22, 6, 26, [245, 245, 245]);
      c.rect(x + 48, y + 22, 6, 26, [245, 245, 245]);
      c.rect(x + 6, y + 48, 52, 6, [90, 85, 75]);
      // red up arrow (rate hike)
      c.polygon([[x + 50, y + 30], [x + 56, y + 38], [x + 53, y + 38], [x + 53, y + 46], [x + 47, y + 46], [x + 47, y + 38], [x + 44, y + 38]], [220, 38, 38]);
      break;
    }
    case 'court': {
      c.polygon([[x + 32, y + 8], [x + 58, y + 20], [x + 6, y + 20]], [90, 90, 90]);
      c.rect(x + 10, y + 22, 6, 24, [245, 245, 245]);
      c.rect(x + 29, y + 22, 6, 24, [245, 245, 245]);
      c.rect(x + 48, y + 22, 6, 24, [245, 245, 245]);
      c.rect(x + 6, y + 46, 52, 5, [90, 90, 90]);
      // gavel
      c.rect(x + 8, y + 54, 22, 3, [120, 72, 30]);
      c.rect(x + 24, y + 51, 10, 6, [120, 72, 30]);
      break;
    }
    case 'intercept': {
      c.rect(x, y, w, h, [30, 42, 68]);
      c.rect(x + 6, y + 44, 10, 20, [20, 28, 48]);
      c.rect(x + 20, y + 38, 12, 26, [20, 28, 48]);
      c.rect(x + 36, y + 46, 10, 18, [20, 28, 48]);
      c.rect(x + 48, y + 40, 10, 24, [20, 28, 48]);
      // missile trail + burst
      c.line(x + 8, y + 52, x + 44, y + 16, 2, WHITE);
      c.circle(x + 46, y + 14, 7, [255, 214, 90]);
      c.circle(x + 46, y + 14, 3, [255, 255, 255]);
      for (let a = 0; a < 8; a++) {
        const an = (a * Math.PI) / 4;
        c.line(x + 46 + Math.cos(an) * 7, y + 14 + Math.sin(an) * 7, x + 46 + Math.cos(an) * 11, y + 14 + Math.sin(an) * 11, 1.5, [255, 214, 90]);
      }
      break;
    }
    case 'strike': {
      c.rect(x + 12, y + 12, 40, 30, DARK);
      c.rect(x + 17, y + 17, 12, 10, [186, 214, 232]);
      c.rect(x + 35, y + 17, 12, 10, [186, 214, 232]);
      c.circle(x + 20, y + 34, 3, [255, 214, 90]);
      c.circle(x + 44, y + 34, 3, [255, 214, 90]);
      // red X over the train
      c.line(x + 10, y + 10, x + 54, y + 44, 3, [220, 38, 38]);
      c.line(x + 54, y + 10, x + 10, y + 44, 3, [220, 38, 38]);
      // picket sign
      c.line(x + 52, y + 46, x + 52, y + 60, 2, DARK);
      c.rect(x + 44, y + 46, 16, 8, WHITE);
      break;
    }
    case 'heat': {
      c.circle(x + 32, y + 26, 14, [234, 140, 20]);
      c.circle(x + 32, y + 26, 9, [255, 190, 60]);
      for (let a = 0; a < 8; a++) {
        const an = (a * Math.PI) / 4;
        c.line(x + 32 + Math.cos(an) * 16, y + 26 + Math.sin(an) * 16, x + 32 + Math.cos(an) * 21, y + 26 + Math.sin(an) * 21, 2, [234, 140, 20]);
      }
      // thermometer
      c.rect(x + 8, y + 40, 6, 18, WHITE);
      c.rect(x + 10, y + 46, 2, 12, [220, 38, 38]);
      c.circle(x + 11, y + 58, 4, [220, 38, 38]);
      break;
    }
    case 'jobs': {
      c.rect(x + 10, y + 30, 10, 24, [120, 130, 150]);
      c.rect(x + 24, y + 22, 10, 32, [90, 110, 140]);
      c.rect(x + 38, y + 34, 10, 20, [70, 90, 120]);
      // red down arrow
      c.line(x + 52, y + 12, x + 52, y + 40, 3, [220, 38, 38]);
      c.polygon([[x + 52, y + 46], [x + 45, y + 36], [x + 59, y + 36]], [220, 38, 38]);
      break;
    }
    case 'crash': {
      c.rect(x + 8, y + 44, 8, 12, [150, 150, 150]);
      c.rect(x + 20, y + 38, 8, 18, [150, 150, 150]);
      c.rect(x + 32, y + 30, 8, 26, [150, 150, 150]);
      // falling zigzag
      c.line(x + 6, y + 12, x + 22, y + 22, 3, [220, 38, 38]);
      c.line(x + 22, y + 22, x + 34, y + 18, 3, [220, 38, 38]);
      c.line(x + 34, y + 18, x + 50, y + 34, 3, [220, 38, 38]);
      c.polygon([[x + 50, y + 40], [x + 43, y + 30], [x + 57, y + 30]], [220, 38, 38]);
      break;
    }
    case 'stage': {
      c.rect(x, y, w, h, [90, 60, 140]);
      c.rect(x, y + 46, w, 18, [60, 40, 100]);
      // microphone
      c.circle(x + 32, y + 24, 8, [220, 220, 220]);
      c.rect(x + 29, y + 30, 6, 18, [180, 180, 180]);
      // music notes
      c.circle(x + 12, y + 50, 4, WHITE);
      c.line(x + 16, y + 50, x + 16, y + 34, 2, WHITE);
      c.circle(x + 50, y + 54, 4, WHITE);
      c.line(x + 54, y + 54, x + 54, y + 38, 2, WHITE);
      c.line(x + 16, y + 34, x + 54, y + 38, 2, WHITE);
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Page layout
// ---------------------------------------------------------------------------

function lonLat(lon: number, lat: number, bx: number, by: number, bw: number, bh: number): [number, number] {
  return [bx + ((lon + 180) / 360) * bw, by + ((75 - lat) / 130) * bh];
}

type Fonts = { sans: Font; sansBold: Font; serifBold: Font; serifItalic: Font };

function drawCard(c: Canvas, f: Fonts, lead: Lead, x: number, y: number, w: number, h: number): void {
  const rc = REGION_COLOR[lead.region];
  c.rect(x, y, w, h, CARD_BORDER);
  c.rect(x + 1, y + 1, w - 2, h - 2, CARD_BG);
  c.rect(x + 1, y + 1, w - 2, 3, rc);
  // Scene: drawn at 64x64 in a temp canvas, bilinear-downscaled to 48x48 so
  // the body text below it never overlaps the artwork.
  const sc = new Canvas(64, 64, tint(rc, 0.86));
  drawScene(sc, lead.scene, 0, 0, 64, 64, lead.region);
  c.blitScaled(sc, x + 8, y + 8, 48, 48);
  // number badge
  c.circle(x + 19, y + 19, 11, RED);
  c.text(f.sansBold, 'sansBold', String(lead.n), x + 19, y + 23, 12, [255, 255, 255], 'center');
  // kicker
  c.text(f.sansBold, 'sansBold', lead.city + ' · ' + lead.topic, x + 64, y + 19, 10, rc);
  // headline (2 lines)
  const hl = c.te.wrap(f.sansBold, 'sansBold', lead.headline, 14.5, 257, 2);
  if (hl.overflow) console.error('OVERFLOW headline #' + lead.n);
  hl.lines.slice(0, 2).forEach((ln, i) => c.text(f.sansBold, 'sansBold', ln, x + 64, y + 36 + i * 16, 14.5, INK));
  // body (2 lines)
  const bd = c.te.wrap(f.sans, 'sans', lead.body, 10, 313, 2);
  if (bd.overflow) console.error('OVERFLOW body #' + lead.n);
  bd.lines.slice(0, 2).forEach((ln, i) => c.text(f.sans, 'sans', ln, x + 8, y + 67 + i * 12, 10, INK));
  // WHY IT MATTERS (2 lines, bold "Why:" prefix)
  const whyFull = 'Why: ' + lead.why;
  const wh = c.te.wrap(f.sans, 'sans', whyFull, 10, 313, 2);
  if (wh.overflow) console.error('OVERFLOW why #' + lead.n);
  if (wh.lines.length >= 1) {
    const l0 = wh.lines[0];
    c.text(f.sansBold, 'sansBold', 'Why:', x + 8, y + 93, 10, INK);
    const rest0 = l0.slice('Why:'.length);
    const px = c.measure(f.sansBold, 'sansBold', 'Why:', 10);
    c.text(f.sans, 'sans', rest0, x + 8 + px, y + 93, 10, INK);
  }
  if (wh.lines.length >= 2) c.text(f.sans, 'sans', wh.lines[1], x + 8, y + 105, 10, INK);
  // source + trust tag
  c.text(f.sans, 'sans', lead.source, x + 8, y + 113, 8.5, [110, 106, 96]);
  const tagW = c.measure(f.sansBold, 'sansBold', lead.tier, 8.5);
  c.text(f.sansBold, 'sansBold', lead.tier, x + w - 8 - tagW, y + 113, 8.5, TAG_COLOR[lead.tier] ?? INK);
}

function drawPage(c: Canvas, f: Fonts): void {
  const W = 1024;
  // ---- masthead ----
  c.hline(10, 8, W - 20, RULE);
  c.text(f.sansBold, 'sansBold', 'THE WORLD IN ONE DAY', W / 2, 44, 40, INK, 'center');
  // counts line: serif date (red) + sans rest
  const dateStr = 'FRIDAY 4 DECEMBER 2026';
  const restStr = ' · 34 STORIES · ONE PAGE · COMPILED AFTER THE UTC DAY ENDED';
  const wDate = c.measure(f.serifBold, 'serifBold', dateStr, 15);
  const wRest = c.measure(f.sansBold, 'sansBold', restStr, 11.5);
  const cx0 = (W - wDate - wRest) / 2;
  c.text(f.serifBold, 'serifBold', dateStr, cx0, 64, 15, RED);
  c.text(f.sansBold, 'sansBold', restStr, cx0 + wDate, 64, 11.5, INK);
  c.text(f.serifItalic, 'serifItalic', 'Kyiv mourns 13 killed · Three tankers hit mines in Hormuz · Nvidia crashes 7.8%', W / 2, 84, 14.5, RED, 'center');
  c.hline(10, 90, W - 20, RULE);
  // ---- big numbers strip ----
  const cellW = (W - 20) / 6;
  BIG.forEach((b, i) => {
    const ccx = 10 + i * cellW + cellW / 2;
    if (i > 0) c.rect(10 + i * cellW, 96, 1, 56, RULE);
    c.text(f.sansBold, 'sansBold', b.v, ccx, 122, 28, b.claim ? RED : INK, 'center');
    const lab = c.te.wrap(f.sans, 'sans', b.label + (b.claim ? ' — CLAIM' : ''), 10.5, cellW - 16, 2);
    lab.lines.forEach((ln, li) => c.text(f.sans, 'sans', ln, ccx, 138 + li * 13, 10.5, b.claim ? RED : [90, 90, 90], 'center'));
  });
  c.hline(10, 156, W - 20, RULE);
  // ---- DAY IN UTC strip (two lines, full labels) ----
  const utcLine2 = UTC_EVENTS.slice(4).map(([t, e]) => t + ' ' + e).join('  ·  ');
  const utcW1 = c.measure(f.sansBold, 'sansBold', 'DAY IN UTC   ', 10.5) + c.measure(f.sans, 'sans', UTC_EVENTS.slice(0, 4).map(([t, e]) => t + ' ' + e).join('  ·  '), 10);
  const utcW2 = c.measure(f.sans, 'sans', utcLine2, 10);
  // line 1: bold label + regular events
  const ux1 = (W - utcW1) / 2;
  c.text(f.sansBold, 'sansBold', 'DAY IN UTC   ', ux1, 172, 10.5, INK);
  c.text(f.sans, 'sans', UTC_EVENTS.slice(0, 4).map(([t, e]) => t + ' ' + e).join('  ·  '), ux1 + c.measure(f.sansBold, 'sansBold', 'DAY IN UTC   ', 10.5), 172, 10, INK);
  c.text(f.sans, 'sans', utcLine2, (W - utcW2) / 2, 186, 10, INK);
  // ---- region chips ----
  let chipW = 0;
  const chipParts = CHIPS.map(([name, count]) => {
    const t = name + ' ' + count;
    const w = 10 + c.measure(f.sansBold, 'sansBold', t, 10.5);
    chipW += w;
    return { name, count, t, w };
  });
  chipW += (CHIPS.length - 1) * c.measure(f.sans, 'sans', ' · ', 10.5);
  let pen = (W - chipW) / 2;
  chipParts.forEach((p, i) => {
    if (i > 0) {
      c.text(f.sans, 'sans', '·', pen + c.measure(f.sans, 'sans', ' ', 10.5) / 2, 204, 10.5, [150, 146, 136], 'center');
      pen += c.measure(f.sans, 'sans', ' · ', 10.5);
    }
    c.circle(pen + 4, 201, 4, REGION_COLOR[p.name]);
    c.text(f.sansBold, 'sansBold', p.t, pen + 10, 204, 10.5, INK);
    pen += p.w;
  });
  // ---- lead cards (3 cols x 4 rows) ----
  const cardW = 329; const cardH = 116;
  const cols = [10, 347, 684];
  const rows = [212, 328, 444, 560];
  LEADS.forEach((lead, i) => {
    drawCard(c, f, lead, cols[i % 3], rows[Math.floor(i / 3)], cardW, cardH);
  });
  // HOW SURE legend in the empty 4th-row slot
  const bx = 684; const by = 560;
  c.rect(bx, by, cardW, cardH, CARD_BORDER);
  c.rect(bx + 1, by + 1, cardW - 2, cardH - 2, CARD_BG);
  c.text(f.sansBold, 'sansBold', 'HOW SURE', bx + 12, by + 24, 12, INK);
  const legendRows: [string, string][] = [
    ['CONFIRMED', '2+ outlets'],
    ['OFFICIAL', 'on record'],
    ['REPORTED', 'one wire'],
    ['CLAIM', "one party's claim"],
  ];
  legendRows.forEach(([tag, desc], i) => {
    const yy = by + 42 + i * 18;
    c.rect(bx + 12, yy - 11, 100, 14, TAG_COLOR[tag]);
    c.text(f.sansBold, 'sansBold', tag, bx + 62, yy, 8.5, [255, 255, 255], 'center');
    c.text(f.sans, 'sans', '= ' + desc, bx + 120, yy, 10.5, INK);
  });
  // ---- MORE NEWS list 12-34 ----
  c.text(f.sansBold, 'sansBold', 'MORE NEWS 12–34', 10, 690, 12, INK);
  c.hline(10, 696, 502, RULE);
  LIST.forEach((item, i) => {
    const baseline = 712 + i * 13.5;
    const numStr = item.n + '. ';
    const numW = c.measure(f.sansBold, 'sansBold', numStr, 10.5);
    c.text(f.sansBold, 'sansBold', numStr, 10, baseline, 10.5, REGION_COLOR[item.region]);
    c.text(f.sans, 'sans', item.text, 10 + numW, baseline, 10.5, INK);
    const tagW = c.measure(f.sansBold, 'sansBold', item.tier, 9);
    c.text(f.sansBold, 'sansBold', item.tier, 512 - tagW, baseline, 9, TAG_COLOR[item.tier] ?? INK);
  });
  // ---- map ----
  c.text(f.sansBold, 'sansBold', 'WHERE IT HAPPENED — PICTURES DRAWN IN CODE, NOT PHOTOS', 522, 690, 11, INK);
  c.hline(522, 696, 492, RULE);
  const mx = 522; const my = 702; const mw = 492; const mh = 184;
  c.rect(mx, my, mw, mh, SEA);
  for (const poly of CONTINENTS) {
    c.polygon(poly.map(([lon, lat]) => lonLat(lon, lat, mx, my, mw, mh)), LAND);
  }
  for (const lead of LEADS) {
    let [lon, lat] = lead.pin;
    if (lead.n === 2) { lon = 59; lat = 29; } // nudge apart from Riyadh
    const [px, py] = lonLat(lon, lat, mx, my, mw, mh);
    c.circle(px, py, 8, RED);
    c.text(f.sansBold, 'sansBold', String(lead.n), px, py + 3.5, 9, [255, 255, 255], 'center');
  }
  // ---- DATE CHECK ----
  c.text(f.sansBold, 'sansBold', 'DATE CHECK — NOT 4 DECEMBER', 522, 902, 11, RED);
  const dcCols: [number, number][] = [[522, 0], [772, 7]];
  for (const [cx, start] of dcCols) {
    for (let i = 0; i < 7 && start + i < DATECHECK.length; i++) {
      const [name, date] = DATECHECK[start + i];
      const byy = 918 + i * 13;
      const pre = '• ' + name + ' — ';
      c.text(f.sans, 'sans', pre, cx, byy, 9.5, INK);
      c.text(f.sansBold, 'sansBold', date, cx + c.measure(f.sans, 'sans', pre, 9.5), byy, 9.5, RED);
    }
  }
  // ---- footer ----
  c.text(f.sans, 'sans', 'Compiled after 4 December ended in UTC · Pictures drawn in code, not photos', W / 2, 1018, 9.5, [110, 106, 96], 'center');
}

function main(): void {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const f: Fonts = {
    sans: new Font(fs.readFileSync(path.join(here, 'DejaVuSans.ttf'))),
    sansBold: new Font(fs.readFileSync(path.join(here, 'DejaVuSans-Bold.ttf'))),
    serifBold: new Font(fs.readFileSync(path.join(here, 'DejaVuSerif-Bold.ttf'))),
    serifItalic: new Font(fs.readFileSync(path.join(here, 'DejaVuSerif-BoldItalic.ttf'))),
  };
  const c = new Canvas(1024, 1024, PAPER);
  drawPage(c, f);
  const png = encodePNG(c);
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || (fs.existsSync('/output') ? '/output' : 'out');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'entry.png'), png);
  console.log('wrote ' + path.join(outDir, 'entry.png') + ' ' + png.length + ' bytes');
}

main();
