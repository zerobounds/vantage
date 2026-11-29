/**
 * Pinned update keys at build time: the same checks as @zerobounds/zb/update-feed (canonical base64
 * of 32 bytes, a valid Ed25519 point of prime order, no repeats, release and timestamp keys
 * disjoint), for the release scripts and the desktop packaging, which run before that package is built.
 */

const P = 2n ** 255n - 19n
const L = 2n ** 252n + 27742317777372353535851937790883648493n
const mod = a => ((a % P) + P) % P
function power(base, exponent) {
  let result = 1n
  let b = mod(base)
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % P
    b = (b * b) % P
  }
  return result
}
const D = mod(-121665n * power(121666n, P - 2n))
const SQRT_M1 = power(2n, (P - 1n) / 4n)
function add([x1, y1, z1, t1], [x2, y2, z2, t2]) {
  const a = mod((y1 - x1) * (y2 - x2))
  const b = mod((y1 + x1) * (y2 + x2))
  const c = mod(t1 * 2n * D * t2)
  const d = mod(z1 * 2n * z2)
  const e = b - a
  const f = d - c
  const g = d + c
  const h = b + a
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)]
}
function multiply(point, scalar) {
  let result = [0n, 1n, 1n, 0n]
  let addend = point
  for (let s = scalar; s > 0n; s >>= 1n) {
    if (s & 1n) result = add(result, addend)
    addend = add(addend, addend)
  }
  return result
}
const isIdentity = ([x, y, z]) => mod(x) === 0n && mod(y - z) === 0n
function decodePoint(raw) {
  if (raw.length !== 32) return undefined
  const value = BigInt(`0x${Buffer.from(raw).reverse().toString('hex')}`)
  const sign = value >> 255n
  const y = value & ((1n << 255n) - 1n)
  if (y >= P) return undefined
  const u = mod(y * y - 1n)
  const v = mod(D * y * y + 1n)
  let x = mod(u * power(v, 3n) * power(u * power(v, 7n), (P - 5n) / 8n))
  if (mod(v * x * x) !== u) {
    if (mod(v * x * x) !== mod(-u)) return undefined
    x = mod(x * SQRT_M1)
  }
  if (x === 0n && sign === 1n) return undefined
  if ((x & 1n) !== sign) x = P - x
  return [x, y, 1n, mod(x * y)]
}

/**
 * @param {Buffer} raw - 32-byte public key.
 * @returns {boolean} true for a malformed, small-order or mixed-order key.
 */
export function isWeakPublicKey(raw) {
  const point = decodePoint(raw)
  return point === undefined || isIdentity(multiply(point, 8n)) || !isIdentity(multiply(point, L))
}

/**
 * @param {string | readonly string[] | undefined} value - comma/space-separated or listed base64 keys.
 * @param {string} what - name for errors (e.g. ZB_UPDATE_PUBLIC_KEYS).
 * @returns {string[]} validated canonical base64 keys.
 */
export function parseKeyList(value, what) {
  const keys = (Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/u)).map(key => String(key).trim()).filter(Boolean)
  for (const key of keys) {
    const raw = Buffer.from(key, 'base64')
    if (!/^[A-Za-z0-9+/]{43}=$/u.test(key) || raw.length !== 32 || raw.toString('base64') !== key) throw new Error(`${what} must be base64 Ed25519 public keys`)
    if (isWeakPublicKey(raw)) throw new Error(`${what}: ${key} is not a valid Ed25519 public key (malformed or small order)`)
  }
  if (new Set(keys).size !== keys.length) throw new Error(`${what} lists a key twice`)
  return keys
}

/**
 * @param {readonly string[]} release - release keys.
 * @param {readonly string[]} timestamp - timestamp keys.
 * @param {string | number | undefined} threshold - configured threshold, if any.
 * @returns {number} the key-rotation threshold (default 1 for one release key, else 2).
 */
export function checkKeyRoles(release, timestamp, threshold) {
  if (timestamp.some(key => release.includes(key))) throw new Error('a key is pinned both as a release key (ZB_UPDATE_PUBLIC_KEYS) and as a timestamp key (ZB_UPDATE_TIMESTAMP_KEYS)')
  if (release.length > 8 || timestamp.length > 8) throw new Error('at most 8 release keys and 8 timestamp keys can be pinned')
  const value = threshold === undefined || threshold === '' ? (release.length <= 1 ? 1 : 2) : Number(threshold)
  if (!Number.isSafeInteger(value) || value < 1 || value > Math.max(1, release.length)) throw new Error('ZB_UPDATE_KEY_THRESHOLD must be between 1 and the number of release keys')
  return value
}
