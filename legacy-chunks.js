"use strict";

function legacyChunkBoundaries(source, chunkSize) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError("chunkSize must be a positive safe integer");
  }

  const text = String(source ?? "");
  const parts = Math.max(1, Math.ceil(text.length / chunkSize));
  const boundaries = [0];

  for (let part = 1; part < parts; part++) {
    let boundary = part * chunkSize;
    if (boundary > 0 && boundary < text.length) {
      const before = text.charCodeAt(boundary - 1);
      const after = text.charCodeAt(boundary);
      const splitsSurrogatePair = before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF;
      if (splitsSurrogatePair) boundary--;
    }
    boundaries.push(boundary);
  }

  boundaries.push(text.length);
  return boundaries;
}

module.exports = { legacyChunkBoundaries };
