/**
 * ISO/IEC 7816-4 padding: `0x80`, then zeros to a whole number of blocks.
 * Hides the exact length of what was encrypted. See docs/encryption.md §4.4.
 */

export function pad(data: Uint8Array, block: number): Uint8Array<ArrayBuffer> {
  const len = Math.ceil((data.length + 1) / block) * block
  const out = new Uint8Array(len)
  out.set(data)
  out[data.length] = 0x80
  return out
}

/** Undefined if the padding is not exactly `0x80` followed by zeros. */
export function unpad(data: Uint8Array): Uint8Array | undefined {
  let i = data.length - 1
  while (i >= 0 && data[i] === 0) i--
  if (i < 0 || data[i] !== 0x80) return undefined
  return data.subarray(0, i)
}
