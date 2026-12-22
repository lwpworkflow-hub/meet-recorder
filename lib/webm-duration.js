/**
 * MediaRecorder writes WebM as a live stream, so it never fills in
 * Segment > Info > Duration. The resulting file reports Infinity for duration:
 * players show no timeline, seeking fails, and QuickTime and most editors
 * refuse the file outright. This writes the real duration in.
 *
 * Only the first 256 KB is read. A three-hour 1080p call is several gigabytes,
 * and blob.arrayBuffer() on that exhausts memory — but Info always sits in the
 * header, well before the first Cluster, so the rest of the file is passed
 * through by reference and never enters the heap.
 *
 * Clusters are never touched, and any failure returns the original blob, so a
 * bug here can cost you the metadata but cannot corrupt the media.
 */

const HEAD_BYTES = 1 << 18; // 256 KB

const ID_SEGMENT   = [0x18, 0x53, 0x80, 0x67];
const ID_INFO      = [0x15, 0x49, 0xa9, 0x66];
const ID_TIMESCALE = [0x2a, 0xd7, 0xb1];
const ID_DURATION  = [0x44, 0x89];

/** Length of a variable-size integer, from its first byte. */
function vintLength(byte) {
  for (let i = 0; i < 8; i++) if (byte & (0x80 >> i)) return i + 1;
  throw new Error('Invalid EBML vint');
}

function readSize(buf, pos) {
  const len = vintLength(buf[pos]);
  if (pos + len > buf.length) throw new Error('Truncated EBML size');
  const mask = 0xff >> len;
  let value = buf[pos] & mask;
  let unknown = value === mask;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) unknown = false;
  }
  return { value, len, unknown };
}

function readUint(buf, start, end) {
  let v = 0;
  for (let i = start; i < end; i++) v = v * 256 + buf[i];
  return v;
}

function idMatches(buf, pos, id) {
  if (vintLength(buf[pos]) !== id.length) return false;
  for (let i = 0; i < id.length; i++) if (buf[pos + i] !== id[i]) return false;
  return true;
}

/**
 * Find a direct child of a master element.
 * `contentEnd` is where the element really ends per its declared size, which
 * may lie past the end of our window — `truncated` says so, and callers must
 * refuse to edit anything truncated.
 */
function findChild(buf, start, end, id) {
  let pos = start;
  while (pos < end - 1) {
    const il = vintLength(buf[pos]);
    const size = readSize(buf, pos + il);
    const contentStart = pos + il + size.len;
    const contentEnd = size.unknown ? end : contentStart + size.value;
    if (idMatches(buf, pos, id)) {
      return {
        start: pos,
        sizeStart: pos + il,
        sizeLen: size.len,
        contentStart,
        contentEnd,
        unknown: size.unknown,
        truncated: contentEnd > end
      };
    }
    const step = Math.min(end, contentEnd);
    if (step <= pos) throw new Error('Malformed EBML element');
    pos = step;
  }
  return null;
}

/** Encode a size as an 8-byte vint, which always has room for a large value. */
function sizeVint8(value) {
  const out = new Uint8Array(8);
  out[0] = 0x01;
  let v = value;
  for (let i = 7; i >= 1; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  return out;
}

function durationElement(value) {
  const out = new Uint8Array(11);
  out.set(ID_DURATION, 0);
  out[2] = 0x88; // size vint: 8 bytes of payload
  new DataView(out.buffer).setFloat64(3, value, false);
  return out;
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/**
 * @param {Uint8Array} head   first HEAD_BYTES of the file
 * @param {number} durationMs
 * @param {number} totalSize  size of the whole file, for the Segment size field
 * @returns {Uint8Array|null} replacement header, or null to leave the file alone
 */
function patchHead(head, durationMs, totalSize) {
  const segment = findChild(head, 0, head.length, ID_SEGMENT);
  if (!segment) return null;

  // Scanning stops at the window edge; Info lives long before that.
  const segScanEnd = Math.min(head.length, segment.contentEnd);
  const info = findChild(head, segment.contentStart, segScanEnd, ID_INFO);
  if (!info || info.unknown || info.truncated) return null;

  const ts = findChild(head, info.contentStart, info.contentEnd, ID_TIMESCALE);
  const scaleNs = ts && !ts.truncated ? readUint(head, ts.contentStart, ts.contentEnd) : 1_000_000;
  if (!scaleNs) return null;
  const scaled = (durationMs * 1_000_000) / scaleNs;

  // Fast path: a Duration is already present. Overwrite it and every byte
  // offset in the file stays exactly where it was.
  const existing = findChild(head, info.contentStart, info.contentEnd, ID_DURATION);
  if (existing && !existing.truncated) {
    const width = existing.contentEnd - existing.contentStart;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (width === 8) { view.setFloat64(existing.contentStart, scaled, false); return head; }
    if (width === 4) { view.setFloat32(existing.contentStart, scaled, false); return head; }
    return null; // unexpected width — don't guess
  }

  // Slow path: append a Duration to Info and widen Info's size field.
  // Two things grow: the 11-byte Duration element, and Info's own size field
  // going to a fixed 8 bytes. Both sit inside Segment, so both count.
  const infoLen = info.contentEnd - info.contentStart;
  const inserted = 11 + (8 - info.sizeLen);
  let out = concat([
    head.subarray(0, info.sizeStart),
    sizeVint8(infoLen + 11),
    head.subarray(info.contentStart, info.contentEnd),
    durationElement(scaled),
    head.subarray(info.contentEnd)
  ]);

  // Chrome normally writes an unknown Segment size, which needs no adjustment.
  // If it declared a real one, it must account for the 11 inserted bytes — and
  // that value covers the whole file, not just our window.
  if (!segment.unknown) {
    const relocated = findChild(out, 0, out.length, ID_SEGMENT);
    if (!relocated) return null;
    out = concat([
      out.subarray(0, relocated.sizeStart),
      sizeVint8(totalSize - segment.contentStart + inserted),
      out.subarray(relocated.contentStart)
    ]);
  }

  return out;
}

/**
 * @param {Blob} blob   WebM or Matroska produced by MediaRecorder
 * @param {number} ms   true wall-clock duration in milliseconds
 * @returns {Promise<Blob>} patched blob, or the original if patching isn't safe
 */
export async function fixWebmDuration(blob, ms) {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return blob;
  if (!/webm|matroska/i.test(blob.type)) return blob;

  try {
    const headSize = Math.min(blob.size, HEAD_BYTES);
    const head = new Uint8Array(await blob.slice(0, headSize).arrayBuffer());
    const patched = patchHead(head, ms, blob.size);
    if (!patched) return blob;
    // The tail is a Blob slice — a reference into the same backing store — so
    // this concatenation copies only the header.
    return new Blob([patched, blob.slice(headSize)], { type: blob.type });
  } catch (err) {
    console.warn('[meet-recorder] duration not written:', err.message);
    return blob;
  }
}
