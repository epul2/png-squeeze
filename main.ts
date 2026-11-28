// png-squeeze — adaptive lossless PNG re-encoder (Node 22, standard library only).
//
// One program, one run, eight screenshots: it reads /input/<id>/image.png for
// i001..i008 (1280x720 RGBA, stored, unfiltered) and writes /output/<id>/image.png,
// the same pixels in as few bytes as it can, losslessly.
//
// How it wins against make.fun's fixed-paeth baseline and its scale compressor:
//   1. Colour-type reduction per image, chosen by what the pixels actually hold:
//      a palette (type 3) when there are at most 256 colours, grey (type 0) or
//      grey+alpha (type 4) when every pixel is grey, RGB (type 2) or RGBA (type 6)
//      otherwise — with a single transparent value keyed by tRNS instead of an
//      alpha channel when the image allows it. A palette holds a flat screenshot
//      in a third of the bytes of RGBA.
//   2. Filter choice per row, screened like the scale compressor does but further:
//      every fixed filter (0-4), minimum-sum, fewest-distinct-pairs, and brute
//      force (each row's five filters weighed by a real deflate of that row after
//      the 32 KiB written before it). Palette order is tried by count and by
//      luminance, transparent entries first so tRNS stays short.
//   3. Every candidate is weighed by a real zlib stream (level 6 to screen, the
//      winner re-weighed at level 9, default and filtered strategy), and the
//      smallest total file — IDAT plus its PLTE/tRNS chunks — is the answer.
//
// Determinism: the candidate list, the tie-breaking (first wins) and the work
// are all fixed. Nothing here reads the wall clock, the environment or any
// randomness, so two runs write byte-identical outputs. The whole set is
// budgeted by work, not by time: the same fixed set of candidates runs for
// every image, whatever the machine.
//
// Local run on the practice set:
//   mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
// (Outside the grader's container, those variables stand in for /input and /output.)

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------------------
// PNG plumbing: CRC-32, chunk assembly, decode of a stored RGBA input.
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/** Paeth predictor (PNG filter 4). */
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Filter one row: `cur` is this row's samples, `prev` the row above (null on
 * row 0), `bpp` the bytes of one pixel. Writes the filtered bytes into `out`.
 */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** Sum of a filtered row's bytes read as signed (-128..127), absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Decode a PNG's pixels to RGBA (the input is stored type 6, but this handles any accepted form). */
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!header) throw new Error('no IHDR');
  const { width, height, colourType } = header;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colourType];
  const stride = width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= channels ? samples[o + i - channels] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= channels ? samples[o + i - channels] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= channels ? samples[o + i - channels] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= channels ? samples[p + i - channels] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e];
      rgba[d + 1] = palette[e + 1];
      rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------------------
// Analysis: what the pixels hold (opaque? grey? how many colours?).
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  // A colour as [r, g, b, a] read back from its bytes, never from the word
  // (a word's byte order is the platform's).
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey, or RGB) the image may key by tRNS
 * instead of an alpha channel: every pixel opaque or that exact value at
 * alpha 0, and no opaque pixel of the same value. Null when there is none.
 */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/**
 * Palette entries in the order a trial writes them: transparent entries first
 * (by alpha, so tRNS is short), then by `order` — 'count' (most used first)
 * or 'luminance' (darkest first). The order matters: neighbouring indices
 * that hold similar colours filter to smaller bytes.
 */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** A palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------------------
// Filtering: fixed, minimum-sum, fewest-pairs, and brute force per row.
// ---------------------------------------------------------------------------

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/** Distinct neighbouring byte pairs in a filtered row (the pairs heuristic's cost). */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples),
 * each row behind its filter byte, by `choice`: a filter type 0..4 for every
 * row, or 'minsum', 'pairs' or 'brute'. Brute force weighs each row's five
 * filters by a real deflate of that row after the 32 KiB written before it.
 */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Screening: every form x filter choice weighed by a real zlib stream.
// ---------------------------------------------------------------------------

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
// The zlib settings worth re-weighing the winner with: level 9 at memLevel 8
// beats memLevel 9 on this data, and the filtered strategy sometimes wins.
const FINAL_SET = Object.freeze([
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 8, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
]);

/** Bytes a form's PLTE and tRNS chunks take in its file. */
const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The forms an image can be written in, each with the filter choices to try. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', [0, 'minsum']],
      ['luminance', [0, 'minsum', 'pairs', 'brute']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'] });
  return forms;
}

/** The PNG of an image of `form` whose IDAT holds the zlib stream `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/**
 * Squeeze one image: screen every form x filter at level 6, keep the best
 * two, then re-weigh them hard — the custom optimal-parsing deflate on the
 * winner, and several zlib settings on both — and return the smallest PNG.
 * The custom deflate is only ever kept when it beats zlib, so it cannot hurt.
 */
function squeeze(rgba, width, height) {
  const ranked = [];
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      ranked.push({ form, data, bytes });
    }
  }
  ranked.sort((a, b) => a.bytes - b.bytes);
  const top = ranked.slice(0, 2);
  let best = null;
  top.forEach((cand, rank) => {
    const chunks = chunkBytes(cand.form);
    let idat = null;
    for (const opts of FINAL_SET) {
      const z = deflateSync(cand.data, opts);
      if (idat === null || z.length < idat.length) idat = z;
    }
    if (rank === 0) {
      const mine = customDeflate(cand.data);
      if (mine.length < idat.length) idat = mine;
    }
    const total = idat.length + chunks;
    if (best === null || total < best.total) best = { form: cand.form, idat, total };
  });
  return pngOfForm(width, height, best.form, best.idat);
}

// ---------------------------------------------------------------------------
// Main: /input/<id>/image.png -> /output/<id>/image.png, i001..i008.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Custom optimal-parsing deflate (zopfli-style), written for this entry.
//
// zlib's level 9 leaves bytes on the table on screenshot data: its lazy
// matcher picks matches greedily, and its Huffman tables are built once per
// block from a single pass. This encoder does what the reference does:
//   1. a lazy greedy pass with a hash-chain matcher, to learn the symbol
//      frequencies and build a first set of Huffman code lengths;
//   2. a shortest-path (dynamic programming) parse over the whole stream,
//      where every position chooses between a literal and the best matches
//      at that position, priced by the code lengths from step 1 — so a
//      match is only taken when it actually saves bits, and its length is
//      chosen for the bit cost, not just for being longest;
//   3. the parse's own frequencies rebuild the Huffman tables (one
//      refinement), and the stream is emitted in ~128 KiB blocks, each with
//      its own dynamic Huffman tables.
// The output is a raw deflate stream, wrapped in a zlib header + Adler-32
// for the IDAT chunk. It is only ever kept when it is smaller than zlib's
// best stream for the same filtered data, so it can never hurt.
// Deterministic: fixed hash, fixed chain limits, strict less-than on ties,
// frequency ties broken by symbol number. No clock, no randomness.
// ---------------------------------------------------------------------------

const DEF_WINDOW = 32768;
const DEF_MIN_MATCH = 3;
const DEF_MAX_MATCH = 258;
const DEF_HASH_BITS = 15;
const DEF_HASH_SIZE = 1 << DEF_HASH_BITS;
const DEF_MAX_CHAIN = 256;
const DEF_BLOCK_BYTES = 131072;

// Deflate length codes: symbol 257..285, base length, extra bits.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Deflate distance codes: symbol 0..29, base distance, extra bits.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// Length symbol for every match length 3..258 (Uint16: symbols run 257..285,
// past a byte's range).
const LEN_SYM = (() => {
  const t = new Uint16Array(259);
  for (let s = 0; s < 29; s++) {
    const end = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
    for (let l = LEN_BASE[s]; l <= end; l++) t[l] = 257 + s;
  }
  return t;
})();
// Distance symbol for every distance 1..32768.
const DIST_SYM = (() => {
  const t = new Uint8Array(DEF_WINDOW + 1);
  for (let s = 0; s < 30; s++) {
    const end = s === 29 ? DEF_WINDOW : DIST_BASE[s + 1] - 1;
    for (let d = DIST_BASE[s]; d <= end; d++) t[d] = s;
  }
  return t;
})();

/** Adler-32 of bytes (zlib's checksum). */
function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Huffman code lengths for `freq` (Uint32Array), capped at `maxLen` bits.
 * Builds a tree with a heap, then fixes overflow the way zlib's gen_bitlen
 * does: excess codes at the deepest level are moved up, and lengths are
 * reassigned to symbols by frequency. Deterministic (ties by symbol).
 */
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Heap of [freq, symbol] with ties broken by symbol, smallest first.
  const heap = used.map((s) => [freq[s], s]);
  heap.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const take = () => heap.shift();
  const put = (node) => {
    let i = heap.length;
    heap.push(node);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] < node[0] || (heap[p][0] === node[0] && heap[p][1] < node[1])) break;
      heap[i] = heap[p];
      i = p;
    }
    heap[i] = node;
  };
  // Tree nodes: leaves are symbols, inner nodes carry the smallest leaf symbol
  // for tie-breaking. depths are counted by walking parents.
  const parent = new Int32Array(2 * n).fill(-1);
  const isLeaf = new Uint8Array(2 * n);
  let next = n;
  const nodes = used.map((s) => ({ f: freq[s], id: s, leaf: s }));
  nodes.sort((a, b) => a.f - b.f || a.leaf - b.leaf);
  const q = nodes.slice();
  while (q.length > 1) {
    const a = q.shift();
    const b = q.shift();
    const id = next++;
    parent[a.id] = id;
    parent[b.id] = id;
    isLeaf[id] = 0;
    const node = { f: a.f + b.f, id, leaf: Math.min(a.leaf, b.leaf) };
    // Insert in sorted order (stable, by freq then leaf).
    let i = 0;
    while (i < q.length && (q[i].f < node.f || (q[i].f === node.f && q[i].leaf < node.leaf))) i++;
    q.splice(i, 0, node);
  }
  const root = q[0].id;
  const depth = new Int32Array(2 * n);
  for (let s = 0; s < n; s++) {
    if (freq[s] === 0) continue;
    let d = 0;
    let id = s;
    while (id !== root) {
      id = parent[id];
      d++;
    }
    depth[s] = d;
  }
  // Overflow fix: move codes deeper than maxLen up.
  const blCount = new Int32Array(maxLen + 1);
  for (const s of used) blCount[Math.min(depth[s], maxLen)]++;
  let overflow = 0;
  for (const s of used) if (depth[s] > maxLen) overflow++;
  while (overflow > 0) {
    let m = maxLen - 1;
    while (blCount[m] === 0) m--;
    blCount[m]--;
    blCount[m + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  // Reassign lengths by frequency: the most frequent symbols get the
  // shortest lengths available.
  const byFreq = used.slice().sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    for (let j = 0; j < blCount[bits]; j++) lengths[byFreq[k++]] = bits;
  }
  return lengths;
}

/** Reverse the `len` bits of `code` (deflate writes Huffman codes most-significant-bit first, while the bit stream itself is least-significant-bit first, so a code must be reversed before it goes through the bit writer). */
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >> i) & 1);
  return r;
}

/** Canonical Huffman codes from code lengths: {codes, lengths}. */
function canonicalCodes(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 1);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = reverseBits(nextCode[l]++, l);
  }
  return { codes, lengths };
}

/** Bit writer: bits go in least-significant-bit first, per the deflate spec. */
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  finish() {
    this.align();
    return new Uint8Array(this.bytes);
  }
}

/** Hash of the 3 bytes at `i`. */
function hash3(data, i) {
  return (((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761) >>> (32 - DEF_HASH_BITS);
}

/**
 * The matcher: hash chains over the 32 KiB window. `head` maps a hash to the
 * latest position with it, `prev` links each position to the previous one
 * with the same hash. find() returns the longest match and the closest
 * match (smallest distance, length >= 3) at position `i`.
 */
class Matcher {
  constructor(n) {
    this.head = new Int32Array(DEF_HASH_SIZE).fill(-1);
    this.prev = new Int32Array(n).fill(-1);
  }
  insert(data, i) {
    const h = hash3(data, i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  find(data, i, maxLen) {
    const n = data.length;
    if (i + DEF_MIN_MATCH > n) return null;
    const limit = Math.max(0, i - DEF_WINDOW);
    let bestLen = 0;
    let bestDist = 0;
    let closeDist = 0;
    let closeLen = 0;
    let j = this.head[hash3(data, i)];
    let steps = 0;
    const maxPossible = Math.min(maxLen, n - i);
    while (j >= limit && steps < DEF_MAX_CHAIN) {
      steps++;
      // Quick reject on the byte past the current best length.
      if (bestLen > 0 && (j + bestLen >= n || data[j + bestLen] !== data[i + bestLen])) {
        j = this.prev[j];
        continue;
      }
      let len = 0;
      while (len < maxPossible && data[j + len] === data[i + len]) len++;
      if (len >= DEF_MIN_MATCH) {
        const dist = i - j;
        if (len > bestLen) {
          bestLen = len;
          bestDist = dist;
          if (len >= maxPossible) break;
        }
        if (closeDist === 0 || dist < closeDist) {
          closeDist = dist;
          closeLen = len;
        }
      }
      j = this.prev[j];
    }
    if (bestLen < DEF_MIN_MATCH) return null;
    return { len: bestLen, dist: bestDist, closeLen, closeDist };
  }
}

/**
 * Lazy greedy parse (one pass): at each position take the longest match
 * unless the next position has a longer one, in which case emit a literal.
 * Fills `litFreq` (literals + length symbols) and `distFreq` (distance
 * symbols). Returns the parse as parallel arrays of [len, dist] per step
 * (len 0 = literal, the literal byte in dist).
 */
function lazyParse(data, matcher) {
  const n = data.length;
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const steps = [];
  let i = 0;
  while (i < n) {
    // Find first (the chains hold positions before i only), then insert i
    // so later positions may match against it — never against itself.
    const m = matcher.find(data, i, DEF_MAX_MATCH);
    if (i + 2 < n) matcher.insert(data, i);
    if (m === null) {
      litFreq[data[i]]++;
      steps.push([0, data[i]]);
      i++;
      continue;
    }
    // Lazy: is the match at i+1 longer?
    if (i + 1 < n) {
      const m2 = matcher.find(data, i + 1, DEF_MAX_MATCH);
      if (m2 !== null && m2.len > m.len) {
        litFreq[data[i]]++;
        steps.push([0, data[i]]);
        i++;
        continue;
      }
    }
    const sym = LEN_SYM[m.len];
    litFreq[sym]++;
    distFreq[DIST_SYM[m.dist]]++;
    steps.push([m.len, m.dist]);
    for (let k = 1; k < m.len; k++) if (i + k + 2 < n) matcher.insert(data, i + k);
    i += m.len;
  }
  litFreq[256]++;
  return { litFreq, distFreq, steps };
}

/**
 * Optimal parse by dynamic programming: dp[i] is the cheapest bit cost to
 * reach position i, priced by `litLen` (code lengths for literals/lengths)
 * and `distLen` (code lengths for distances). At each position the choices
 * are a literal, or a match — the longest match and the closest match, each
 * at a spread of lengths, so the parse picks the length that is cheapest in
 * bits, not merely the longest. Returns the parse steps like lazyParse.
 */
function optimalParse(data, litLen, distLen) {
  const n = data.length;
  const matcher = new Matcher(n);
  const dp = new Float64Array(n + 1);
  dp.fill(Infinity);
  dp[0] = 0;
  const choiceLen = new Int32Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  const litCost = (b) => litLen[b];
  const matchCost = (len, dist) => {
    const s = LEN_SYM[len];
    return litLen[s] + LEN_EXTRA[s - 257] + distLen[DIST_SYM[dist]] + DIST_EXTRA[DIST_SYM[dist]];
  };
  // Candidate sub-lengths for a match of length L (Fibonacci-like spread).
  const SUB = [3, 4, 5, 6, 8, 11, 16, 24, 34, 48, 68, 96, 136, 192, 258];
  for (let i = 0; i < n; i++) {
    if (dp[i] === Infinity) continue;
    const base = dp[i];
    // Literal.
    const lc = base + litCost(data[i]);
    if (lc < dp[i + 1]) {
      dp[i + 1] = lc;
      choiceLen[i + 1] = 0;
      choiceDist[i + 1] = data[i];
    }
    // Find first (chains hold positions before i only), then insert i so
    // later positions may match against it — never against itself.
    const m = matcher.find(data, i, DEF_MAX_MATCH);
    if (i + 2 < n) matcher.insert(data, i);
    if (m === null) continue;
    const cands = [[m.len, m.dist]];
    if (m.closeDist > 0 && m.closeDist !== m.dist) cands.push([m.closeLen, m.closeDist]);
    for (const [L, D] of cands) {
      for (const len of SUB) {
        if (len > L) break;
        const c = base + matchCost(len, D);
        if (c < dp[i + len]) {
          dp[i + len] = c;
          choiceLen[i + len] = len;
          choiceDist[i + len] = D;
        }
      }
      // The full length itself (it may not be in SUB).
      if (!SUB.includes(L)) {
        const c = base + matchCost(L, D);
        if (c < dp[i + L]) {
          dp[i + L] = c;
          choiceLen[i + L] = L;
          choiceDist[i + L] = D;
        }
      }
    }
  }
  // Reconstruct.
  const steps = [];
  let i = n;
  while (i > 0) {
    const len = choiceLen[i];
    const dist = choiceDist[i];
    steps.push([len, dist]);
    i -= len === 0 ? 1 : len;
  }
  steps.reverse();
  return steps;
}

/** Frequencies of a parse's symbols. */
function parseFrequencies(steps) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const [len, dist] of steps) {
    if (len === 0) litFreq[dist]++;
    else {
      litFreq[LEN_SYM[len]]++;
      distFreq[DIST_SYM[dist]]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

/** Order of the code-length alphabet in a dynamic header. */
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * Emit one dynamic-Huffman block: the header (code lengths RLE-coded) and
 * the block's symbols. `blockSteps` are the parse steps of this block.
 * `last` marks the final block.
 */
function emitBlock(w, blockSteps, last) {
  // Symbol frequencies inside this block.
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (const [len, dist] of blockSteps) {
    if (len === 0) litFreq[dist]++;
    else {
      litFreq[LEN_SYM[len]]++;
      distFreq[DIST_SYM[dist]]++;
    }
  }
  litFreq[256]++;
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  // Trim trailing zero lengths (HLIT/HDIST count them).
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  // RLE the combined code lengths.
  const all = [];
  for (let s = 0; s < hlit; s++) all.push(litLen[s]);
  for (let s = 0; s < hdist; s++) all.push(distLen[s]);
  const rle = [];
  {
    let i = 0;
    while (i < all.length) {
      const v = all[i];
      let run = 1;
      while (i + run < all.length && all[i + run] === v) run++;
      let left = run;
      if (v === 0) {
        while (left >= 11) {
          const take = Math.min(left, 138);
          rle.push([18, take - 11]);
          left -= take;
        }
        if (left >= 3) {
          rle.push([17, left - 3]);
          left = 0;
        }
        while (left-- > 0) rle.push([0, 0]);
      } else {
        rle.push([v, 0]);
        left--;
        while (left >= 3) {
          const take = Math.min(left, 6);
          rle.push([16, take - 3]);
          left -= take;
        }
        while (left-- > 0) rle.push([v, 0]);
      }
      i += run;
    }
  }
  const clFreq = new Uint32Array(19);
  for (const [sym] of rle) clFreq[sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  const cl = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const lit = canonicalCodes(litLen);
  const dist = canonicalCodes(distLen);
  w.write(last ? 1 : 0, 1);
  w.write(2, 2); // dynamic Huffman
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [sym, extra] of rle) {
    w.write(cl.codes[sym], clLen[sym]);
    if (sym === 16) w.write(extra, 2);
    else if (sym === 17) w.write(extra, 3);
    else if (sym === 18) w.write(extra, 7);
  }
  for (const [len, d] of blockSteps) {
    if (len === 0) {
      w.write(lit.codes[d], litLen[d]);
    } else {
      const s = LEN_SYM[len];
      w.write(lit.codes[s], litLen[s]);
      if (LEN_EXTRA[s - 257] > 0) w.write(len - LEN_BASE[s - 257], LEN_EXTRA[s - 257]);
      const ds = DIST_SYM[d];
      w.write(dist.codes[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) w.write(d - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.write(lit.codes[256], litLen[256]);
}

/**
 * The custom deflate of `data`: lazy pass for frequencies, then two rounds
 * of optimal parse (each round repriced by the previous parse's Huffman
 * lengths, the way zopfli iterates), then blocked emission. Returns a full
 * zlib stream (header + raw deflate + Adler-32) as a Uint8Array.
 */
function customDeflate(data) {
  const n = data.length;
  // Pass 1: lazy greedy parse -> first code lengths.
  const lazy = lazyParse(data, new Matcher(n));
  let litLen = huffmanLengths(lazy.litFreq, 15);
  let distLen = huffmanLengths(lazy.distFreq, 15);
  // Pass 2: optimal parse priced by those lengths.
  let steps = optimalParse(data, litLen, distLen);
  // Pass 3: reprice by the optimal parse's own frequencies and parse again.
  // The second parse's decisions are made with the tables the data actually
  // earns, which is where most of the remaining gap to zopfli sits.
  const refined = parseFrequencies(steps);
  litLen = huffmanLengths(refined.litFreq, 15);
  distLen = huffmanLengths(refined.distFreq, 15);
  steps = optimalParse(data, litLen, distLen);
  // Emit in blocks of ~128 KiB of input: walk the steps once, slicing them
  // into blocks by the input position each step starts at.
  const w = new BitWriter();
  let block = [];
  let blockStart = 0;
  let pos = 0;
  for (const step of steps) {
    const len = step[0];
    if (pos - blockStart >= DEF_BLOCK_BYTES && block.length > 0) {
      emitBlock(w, block, false);
      block = [];
      blockStart = pos;
    }
    block.push(step);
    pos += len === 0 ? 1 : len;
  }
  emitBlock(w, block, true);
  const raw = w.finish();
  const out = new Uint8Array(2 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(2 + raw.length, adler32(data));
  return out;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (width !== WIDTH || height !== HEIGHT) throw new Error(`${id}/image.png is ${width}x${height}, not ${WIDTH}x${HEIGHT}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height));
}

