// T341: the bytes `git diff HEAD` prints for one modified tracked file, computed in-process so a live tick whose probe shows only
// tracked-file content changes needs no git spawn. A port of git's xdiff as `git diff` runs it by default (Myers with its heuristics,
// xprepare's record cleanup, the indent heuristic, 3 lines of context, the default hunk-header function line), plus a reader of the
// object store (loose objects and v2 pack indexes, deltas resolved) for the HEAD side and for the abbreviated ids of the index line.
// Every caller falls back to git whenever byte identity cannot be guaranteed; this file only answers undefined for what it cannot read.
import { createHash } from "node:crypto"
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import { inflateSync } from "node:zlib"

// ---- xdiff (xprepare.c, xdiffi.c, xemit.c) ----

const LINE_MAX = 0x7fffffff
const MAX_EQLIMIT = 1024
const SIMSCAN_WINDOW = 100
const KPDIS_RUN = 4
const MAX_COST_MIN = 256
const HEUR_MIN_COST = 256
const SNAKE_CNT = 20
const K_HEUR = 4
const MAX_INDENT = 200
const MAX_BLANKS = 20
const INDENT_HEURISTIC_MAX_SLIDING = 100
const CONTEXT = 3
const FUNC_LINE_MAX = 80

/** git's sane_ctype isspace: only space, tab, LF and CR. */
const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d
const isAlpha = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)

type XFile = {
  buf: Buffer
  /** Record i spans offsets[i] to offsets[i + 1], its newline included. */
  offsets: number[]
  nrec: number
  /** Equivalence class of each record. */
  ha: Int32Array
  /** rchg[i + 1]: record i changed; rchg[0] and rchg[nrec + 1] are the sentinels at -1 and nrec. */
  rchg: Uint8Array
  dstart: number
  dend: number
  rindex: number[]
  rha: number[]
}

function records(buf: Buffer, classes: Map<string, number>, counts: number[][], pass: 0 | 1): XFile {
  const offsets: number[] = []
  let at = 0
  while (at < buf.length) {
    offsets.push(at)
    const nl = buf.indexOf(10, at)
    at = nl === -1 ? buf.length : nl + 1
  }
  const nrec = offsets.length
  offsets.push(buf.length)
  const ha = new Int32Array(nrec)
  for (let i = 0; i < nrec; i++) {
    const key = buf.toString("latin1", offsets[i]!, offsets[i + 1]!)
    let id = classes.get(key)
    if (id === undefined) {
      id = classes.size
      classes.set(key, id)
      counts[0]!.push(0)
      counts[1]!.push(0)
    }
    counts[pass]![id]!++
    ha[i] = id
  }
  return { buf, offsets, nrec, ha, rchg: new Uint8Array(nrec + 2), dstart: 0, dend: -1, rindex: [], rha: [] }
}

function bogosqrt(n: number): number {
  let i = 1
  for (; n > 0; n = Math.floor(n / 4)) i *= 2
  return i
}

function cleanMmatch(dis: Uint8Array, i: number, s: number, e: number): boolean {
  if (i - s > SIMSCAN_WINDOW) s = i - SIMSCAN_WINDOW
  if (e - i > SIMSCAN_WINDOW) e = i + SIMSCAN_WINDOW
  let r: number
  let rdis0 = 0
  let rpdis0 = 1
  for (r = 1; i - r >= s; r++) {
    if (!dis[i - r]) rdis0++
    else if (dis[i - r] === 2) rpdis0++
    else break
  }
  if (rdis0 === 0) return false
  let rdis1 = 0
  let rpdis1 = 1
  for (r = 1; i + r <= e; r++) {
    if (!dis[i + r]) rdis1++
    else if (dis[i + r] === 2) rpdis1++
    else break
  }
  if (rdis1 === 0) return false
  rdis1 += rdis0
  rpdis1 += rpdis0
  return rpdis1 * KPDIS_RUN < rpdis1 + rdis1
}

function prepare(a: Buffer, b: Buffer, optimize = true): [XFile, XFile] {
  const classes = new Map<string, number>()
  const counts: number[][] = [[], []]
  const x1 = records(a, classes, counts, 0)
  const x2 = records(b, classes, counts, 1)
  // The histogram algorithm runs on the records as they are (xdl_prepare_env skips xdl_optimize_ctxs for it).
  if (!optimize) return [x1, x2]
  // xdl_trim_ends
  let i = 0
  let lim = Math.min(x1.nrec, x2.nrec)
  for (; i < lim; i++) if (x1.ha[i] !== x2.ha[i]) break
  x1.dstart = x2.dstart = i
  lim -= i
  for (i = 0; i < lim; i++) if (x1.ha[x1.nrec - 1 - i] !== x2.ha[x2.nrec - 1 - i]) break
  x1.dend = x1.nrec - i - 1
  x2.dend = x2.nrec - i - 1
  // xdl_cleanup_records
  for (const [x, other] of [[x1, 1], [x2, 0]] as const) {
    const dis = new Uint8Array(x.nrec + 1)
    const mlim = Math.min(bogosqrt(x.nrec), MAX_EQLIMIT)
    for (let j = x.dstart; j <= x.dend; j++) {
      const nm = counts[other]![x.ha[j]!]!
      dis[j] = nm === 0 ? 0 : nm >= mlim ? 2 : 1
    }
    for (let j = x.dstart; j <= x.dend; j++) {
      if (dis[j] === 1 || (dis[j] === 2 && !cleanMmatch(dis, j, x.dstart, x.dend))) {
        x.rindex.push(j)
        x.rha.push(x.ha[j]!)
      } else x.rchg[j + 1] = 1
    }
  }
  return [x1, x2]
}

type Split = { i1: number; i2: number; minLo: boolean; minHi: boolean }

function split(ha1: number[], off1: number, lim1: number, ha2: number[], off2: number, lim2: number, kvdf: Int32Array, kvdb: Int32Array, base: number, needMin: boolean, mxcost: number, spl: Split): void {
  const dmin = off1 - lim2
  const dmax = lim1 - off2
  const fmid = off1 - off2
  const bmid = lim1 - lim2
  const odd = (fmid - bmid) & 1
  let fmin = fmid
  let fmax = fmid
  let bmin = bmid
  let bmax = bmid
  kvdf[base + fmid] = off1
  kvdb[base + bmid] = lim1
  for (let ec = 1; ; ec++) {
    let gotSnake = false
    if (fmin > dmin) kvdf[base + --fmin - 1] = -1
    else ++fmin
    if (fmax < dmax) kvdf[base + ++fmax + 1] = -1
    else --fmax
    for (let d = fmax; d >= fmin; d -= 2) {
      let i1 = kvdf[base + d - 1]! >= kvdf[base + d + 1]! ? kvdf[base + d - 1]! + 1 : kvdf[base + d + 1]!
      const prev1 = i1
      let i2 = i1 - d
      for (; i1 < lim1 && i2 < lim2 && ha1[i1] === ha2[i2]; i1++, i2++);
      if (i1 - prev1 > SNAKE_CNT) gotSnake = true
      kvdf[base + d] = i1
      if (odd && bmin <= d && d <= bmax && kvdb[base + d]! <= i1) {
        spl.i1 = i1
        spl.i2 = i2
        spl.minLo = spl.minHi = true
        return
      }
    }
    if (bmin > dmin) kvdb[base + --bmin - 1] = LINE_MAX
    else ++bmin
    if (bmax < dmax) kvdb[base + ++bmax + 1] = LINE_MAX
    else --bmax
    for (let d = bmax; d >= bmin; d -= 2) {
      let i1 = kvdb[base + d - 1]! < kvdb[base + d + 1]! ? kvdb[base + d - 1]! : kvdb[base + d + 1]! - 1
      const prev1 = i1
      let i2 = i1 - d
      for (; i1 > off1 && i2 > off2 && ha1[i1 - 1] === ha2[i2 - 1]; i1--, i2--);
      if (prev1 - i1 > SNAKE_CNT) gotSnake = true
      kvdb[base + d] = i1
      if (!odd && fmin <= d && d <= fmax && i1 <= kvdf[base + d]!) {
        spl.i1 = i1
        spl.i2 = i2
        spl.minLo = spl.minHi = true
        return
      }
    }
    if (needMin) continue
    if (gotSnake && ec > HEUR_MIN_COST) {
      let best = 0
      for (let d = fmax; d >= fmin; d -= 2) {
        const dd = d > fmid ? d - fmid : fmid - d
        const i1 = kvdf[base + d]!
        const i2 = i1 - d
        const v = i1 - off1 + (i2 - off2) - dd
        if (v > K_HEUR * ec && v > best && off1 + SNAKE_CNT <= i1 && i1 < lim1 && off2 + SNAKE_CNT <= i2 && i2 < lim2) {
          for (let k = 1; ha1[i1 - k] === ha2[i2 - k]; k++)
            if (k === SNAKE_CNT) {
              best = v
              spl.i1 = i1
              spl.i2 = i2
              break
            }
        }
      }
      if (best > 0) {
        spl.minLo = true
        spl.minHi = false
        return
      }
      for (let d = bmax; d >= bmin; d -= 2) {
        const dd = d > bmid ? d - bmid : bmid - d
        const i1 = kvdb[base + d]!
        const i2 = i1 - d
        const v = lim1 - i1 + (lim2 - i2) - dd
        if (v > K_HEUR * ec && v > best && off1 < i1 && i1 <= lim1 - SNAKE_CNT && off2 < i2 && i2 <= lim2 - SNAKE_CNT) {
          for (let k = 0; ha1[i1 + k] === ha2[i2 + k]; k++)
            if (k === SNAKE_CNT - 1) {
              best = v
              spl.i1 = i1
              spl.i2 = i2
              break
            }
        }
      }
      if (best > 0) {
        spl.minLo = false
        spl.minHi = true
        return
      }
    }
    if (ec >= mxcost) {
      let fbest = -1
      let fbest1 = -1
      for (let d = fmax; d >= fmin; d -= 2) {
        let i1 = Math.min(kvdf[base + d]!, lim1)
        let i2 = i1 - d
        if (lim2 < i2) {
          i1 = lim2 + d
          i2 = lim2
        }
        if (fbest < i1 + i2) {
          fbest = i1 + i2
          fbest1 = i1
        }
      }
      let bbest = LINE_MAX
      let bbest1 = LINE_MAX
      for (let d = bmax; d >= bmin; d -= 2) {
        let i1 = Math.max(off1, kvdb[base + d]!)
        let i2 = i1 - d
        if (i2 < off2) {
          i1 = off2 + d
          i2 = off2
        }
        if (i1 + i2 < bbest) {
          bbest = i1 + i2
          bbest1 = i1
        }
      }
      if (lim1 + lim2 - bbest < fbest - (off1 + off2)) {
        spl.i1 = fbest1
        spl.i2 = fbest - fbest1
        spl.minLo = true
        spl.minHi = false
      } else {
        spl.i1 = bbest1
        spl.i2 = bbest - bbest1
        spl.minLo = false
        spl.minHi = true
      }
      return
    }
  }
}

function doDiff(x1: XFile, x2: XFile): void {
  const n1 = x1.rindex.length
  const n2 = x2.rindex.length
  const ndiags = n1 + n2 + 3
  const kvdf = new Int32Array(ndiags)
  const kvdb = new Int32Array(ndiags)
  const base = n2 + 1
  const mxcost = Math.max(bogosqrt(ndiags), MAX_COST_MIN)
  const ha1 = x1.rha
  const ha2 = x2.rha
  const spl: Split = { i1: 0, i2: 0, minLo: false, minHi: false }
  // xdl_recs_cmp, with an explicit stack: the halves are independent, so the order they are taken in does not matter.
  const stack: [number, number, number, number, boolean][] = [[0, n1, 0, n2, false]]
  while (stack.length) {
    let [off1, lim1, off2, lim2, needMin] = stack.pop()!
    for (; off1 < lim1 && off2 < lim2 && ha1[off1] === ha2[off2]; off1++, off2++);
    for (; off1 < lim1 && off2 < lim2 && ha1[lim1 - 1] === ha2[lim2 - 1]; lim1--, lim2--);
    if (off1 === lim1) for (; off2 < lim2; off2++) x2.rchg[x2.rindex[off2]! + 1] = 1
    else if (off2 === lim2) for (; off1 < lim1; off1++) x1.rchg[x1.rindex[off1]! + 1] = 1
    else {
      spl.i1 = spl.i2 = 0
      split(ha1, off1, lim1, ha2, off2, lim2, kvdf, kvdb, base, needMin, mxcost, spl)
      stack.push([spl.i1, lim1, spl.i2, lim2, spl.minHi], [off1, spl.i1, off2, spl.i2, spl.minLo])
    }
  }
}

// xhistogram.c: GR_PRIME hashing into 2^bits buckets as XDL_HASHLONG does on a 64-bit unsigned long.
const GR_PRIME = 0x9e370001n
const MASK64 = 0xffffffffffffffffn
const tableHash = (v: number, bits: number) => Number(((BigInt(v) * GR_PRIME) & MASK64) >> BigInt(64 - bits))
function hashbits(size: number): number {
  let val = 1
  let bits = 0
  for (; val < size && bits < 32; val *= 2, bits++);
  return bits || 1
}
type HRec = { ptr: number; cnt: number; next: HRec | undefined }
type Region = { begin1: number; end1: number; begin2: number; end2: number }
const MAX_CHAIN = 64

/** find_lcs on 1-based lines: -1 when a bucket overflows (git fails too: leave it to git), 1 to fall back to Myers, 0 with `lcs` set. */
function findLcs(h1: Int32Array, h2: Int32Array, line1: number, count1: number, line2: number, count2: number, lcs: Region): number {
  const bits = hashbits(count1)
  const buckets: (HRec | undefined)[] = new Array(2 ** bits)
  const lineMap: HRec[] = new Array(count1)
  const nextPtrs = new Int32Array(count1)
  const last1 = line1 + count1 - 1
  const last2 = line2 + count2 - 1
  for (let ptr = last1; line1 <= ptr; ptr--) {
    const t = tableHash(h1[ptr - 1]!, bits)
    let rec = buckets[t]
    let chain = 0
    while (rec && h1[rec.ptr - 1] !== h1[ptr - 1]) {
      rec = rec.next
      chain++
    }
    if (rec) {
      nextPtrs[ptr - line1] = rec.ptr
      rec.ptr = ptr
      rec.cnt = Math.min(0xffffffff, rec.cnt + 1)
      lineMap[ptr - line1] = rec
      continue
    }
    if (chain === MAX_CHAIN) return -1
    rec = { ptr, cnt: 1, next: buckets[t] }
    buckets[t] = rec
    lineMap[ptr - line1] = rec
  }
  let cnt = MAX_CHAIN + 1
  let hasCommon = false
  for (let bPtr = line2; bPtr <= last2; ) {
    // try_lcs
    let bNext = bPtr + 1
    for (let rec = buckets[tableHash(h2[bPtr - 1]!, bits)]; rec; rec = rec.next) {
      if (rec.cnt > cnt) {
        if (!hasCommon) hasCommon = h1[rec.ptr - 1] === h2[bPtr - 1]
        continue
      }
      let as = rec.ptr
      if (h1[as - 1] !== h2[bPtr - 1]) continue
      hasCommon = true
      for (;;) {
        let np = nextPtrs[as - line1]!
        let bs = bPtr
        let ae = as
        let be = bs
        let rc = rec.cnt
        while (line1 < as && line2 < bs && h1[as - 2] === h2[bs - 2]) {
          as--
          bs--
          if (1 < rc) rc = Math.min(rc, lineMap[as - line1]!.cnt)
        }
        while (ae < last1 && be < last2 && h1[ae] === h2[be]) {
          ae++
          be++
          if (1 < rc) rc = Math.min(rc, lineMap[ae - line1]!.cnt)
        }
        if (bNext <= be) bNext = be + 1
        if (lcs.end1 - lcs.begin1 < ae - as || rc < cnt) {
          lcs.begin1 = as
          lcs.begin2 = bs
          lcs.end1 = ae
          lcs.end2 = be
          cnt = rc
        }
        if (np === 0) break
        let stop = false
        while (np <= ae) {
          np = nextPtrs[np - line1]!
          if (np === 0) {
            stop = true
            break
          }
        }
        if (stop) break
        as = np
      }
    }
    bPtr = bNext
  }
  return hasCommon && MAX_CHAIN < cnt ? 1 : 0
}

/** xdl_fall_back_diff: Myers on the two line ranges as files of their own, its changes copied back. */
function fallBack(x1: XFile, x2: XFile, line1: number, count1: number, line2: number, count2: number): void {
  const [s1, s2] = prepare(x1.buf.subarray(x1.offsets[line1 - 1]!, x1.offsets[line1 + count1 - 1]!), x2.buf.subarray(x2.offsets[line2 - 1]!, x2.offsets[line2 + count2 - 1]!))
  doDiff(s1, s2)
  x1.rchg.set(s1.rchg.subarray(1, 1 + count1), line1)
  x2.rchg.set(s2.rchg.subarray(1, 1 + count2), line2)
}

/** histogram_diff over 1-based line ranges; false when git itself would fail (leave it to git). */
function histogram(x1: XFile, x2: XFile, line1: number, count1: number, line2: number, count2: number): boolean {
  const stack: [number, number, number, number][] = [[line1, count1, line2, count2]]
  while (stack.length) {
    let [l1, c1, l2, c2] = stack.pop()!
    for (;;) {
      if (c1 <= 0 && c2 <= 0) break
      if (!c1) {
        while (c2--) x2.rchg[l2++] = 1
        break
      }
      if (!c2) {
        while (c1--) x1.rchg[l1++] = 1
        break
      }
      const lcs: Region = { begin1: 0, end1: 0, begin2: 0, end2: 0 }
      const found = findLcs(x1.ha, x2.ha, l1, c1, l2, c2, lcs)
      if (found < 0) return false
      if (found) {
        fallBack(x1, x2, l1, c1, l2, c2)
        break
      }
      if (lcs.begin1 === 0 && lcs.begin2 === 0) {
        while (c1--) x1.rchg[l1++] = 1
        while (c2--) x2.rchg[l2++] = 1
        break
      }
      // The left part first, then the right (git recurses on the left and loops on the right; the parts are independent).
      stack.push([l1, lcs.begin1 - l1, l2, lcs.begin2 - l2])
      const e1 = l1 + c1 - 1
      const e2 = l2 + c2 - 1
      c1 = e1 - lcs.end1
      l1 = lcs.end1 + 1
      c2 = e2 - lcs.end2
      l2 = lcs.end2 + 1
    }
  }
  return true
}

function indentOf(x: XFile, i: number): number {
  let ret = 0
  for (let p = x.offsets[i]!, end = x.offsets[i + 1]!; p < end; p++) {
    const c = x.buf[p]!
    if (!isSpace(c)) return ret
    if (c === 0x20) ret += 1
    else if (c === 0x09) ret += 8 - (ret % 8)
    if (ret >= MAX_INDENT) return MAX_INDENT
  }
  return -1
}

type Score = { effectiveIndent: number; penalty: number }

function scoreSplit(x: XFile, split: number, s: Score): void {
  const endOfFile = split >= x.nrec
  const indent0 = endOfFile ? -1 : indentOf(x, split)
  let preBlank = 0
  let preIndent = -1
  for (let i = split - 1; i >= 0; i--) {
    preIndent = indentOf(x, i)
    if (preIndent !== -1) break
    preBlank += 1
    if (preBlank === MAX_BLANKS) {
      preIndent = 0
      break
    }
  }
  let postBlank0 = 0
  let postIndent = -1
  for (let i = split + 1; i < x.nrec; i++) {
    postIndent = indentOf(x, i)
    if (postIndent !== -1) break
    postBlank0 += 1
    if (postBlank0 === MAX_BLANKS) {
      postIndent = 0
      break
    }
  }
  if (preIndent === -1 && preBlank === 0) s.penalty += 1
  if (endOfFile) s.penalty += 21
  const postBlank = indent0 === -1 ? 1 + postBlank0 : 0
  const totalBlank = preBlank + postBlank
  s.penalty += -30 * totalBlank
  s.penalty += 6 * postBlank
  const indent = indent0 !== -1 ? indent0 : postIndent
  const anyBlanks = totalBlank !== 0
  s.effectiveIndent += indent
  if (indent === -1 || preIndent === -1) {
    // no adjustment
  } else if (indent > preIndent) s.penalty += anyBlanks ? 10 : -4
  else if (indent === preIndent) {
    // no adjustment
  } else if (postIndent !== -1 && postIndent > indent) s.penalty += anyBlanks ? 17 : 24
  else s.penalty += anyBlanks ? 17 : 23
}

const scoreCmp = (a: Score, b: Score) => 60 * (Number(a.effectiveIndent > b.effectiveIndent) - Number(a.effectiveIndent < b.effectiveIndent)) + (a.penalty - b.penalty)

type Group = { start: number; end: number }
const changed = (x: XFile, i: number) => x.rchg[i + 1] === 1

function groupInit(x: XFile): Group {
  const g = { start: 0, end: 0 }
  while (changed(x, g.end)) g.end++
  return g
}
function groupNext(x: XFile, g: Group): boolean {
  if (g.end === x.nrec) return false
  g.start = g.end + 1
  for (g.end = g.start; changed(x, g.end); g.end++);
  return true
}
function groupPrevious(x: XFile, g: Group): boolean {
  if (g.start === 0) return false
  g.end = g.start - 1
  for (g.start = g.end; changed(x, g.start - 1); g.start--);
  return true
}
function slideDown(x: XFile, g: Group): boolean {
  if (g.end < x.nrec && x.ha[g.start] === x.ha[g.end]) {
    x.rchg[g.start++ + 1] = 0
    x.rchg[g.end++ + 1] = 1
    while (changed(x, g.end)) g.end++
    return true
  }
  return false
}
function slideUp(x: XFile, g: Group): boolean {
  if (g.start > 0 && x.ha[g.start - 1] === x.ha[g.end - 1]) {
    x.rchg[--g.start + 1] = 1
    x.rchg[--g.end + 1] = 0
    while (changed(x, g.start - 1)) g.start--
    return true
  }
  return false
}
class Broken extends Error {}
const must = (ok: boolean) => {
  if (!ok) throw new Broken("group sync broken")
}

function changeCompact(x: XFile, o: XFile, histogram: boolean): void {
  const g = groupInit(x)
  const go = groupInit(o)
  for (;;) {
    if (g.end !== g.start) {
      const orig = { ...g }
      let groupsize: number
      let earliestEnd: number
      let endMatchingOther: number
      do {
        groupsize = g.end - g.start
        endMatchingOther = -1
        while (slideUp(x, g)) must(groupPrevious(o, go))
        earliestEnd = g.end
        if (go.end > go.start) endMatchingOther = g.end
        for (;;) {
          if (!slideDown(x, g)) break
          must(groupNext(o, go))
          if (go.end > go.start) endMatchingOther = g.end
        }
      } while (groupsize !== g.end - g.start)
      if (g.end === earliestEnd) {
        // no shifting was possible
      } else if (endMatchingOther !== -1) {
        while (go.end === go.start) {
          must(slideUp(x, g))
          must(groupPrevious(o, go))
        }
      } else {
        let shift = earliestEnd
        if (g.end - groupsize - 1 > shift) shift = g.end - groupsize - 1
        if (g.end - INDENT_HEURISTIC_MAX_SLIDING > shift) shift = g.end - INDENT_HEURISTIC_MAX_SLIDING
        let bestShift = -1
        let best: Score = { effectiveIndent: 0, penalty: 0 }
        for (; shift <= g.end; shift++) {
          const score = { effectiveIndent: 0, penalty: 0 }
          scoreSplit(x, shift, score)
          scoreSplit(x, shift - groupsize, score)
          if (bestShift === -1 || scoreCmp(score, best) <= 0) {
            best = score
            bestShift = shift
          }
        }
        while (g.end > bestShift) {
          must(slideUp(x, g))
          must(groupPrevious(o, go))
        }
      }
      // Histogram only: a group that merged others while sliding may now hold lines both sides share; Myers re-diffs it.
      if (histogram && go.end !== go.start && (g.start !== orig.start || g.end !== orig.end)) fallBack(x, o, g.start + 1, g.end - g.start, go.start + 1, go.end - go.start)
    }
    if (!groupNext(x, g)) break
    must(groupNext(o, go))
  }
}

type Change = { i1: number; i2: number; chg1: number; chg2: number }

function script(x1: XFile, x2: XFile): Change[] {
  const out: Change[] = []
  for (let i1 = x1.nrec, i2 = x2.nrec; i1 >= 0 || i2 >= 0; i1--, i2--) {
    if (changed(x1, i1 - 1) || changed(x2, i2 - 1)) {
      const l1 = i1
      const l2 = i2
      while (changed(x1, i1 - 1)) i1--
      while (changed(x2, i2 - 1)) i2--
      out.push({ i1, i2, chg1: l1 - i1, chg2: l2 - i2 })
    }
  }
  return out.reverse()
}

const NO_NEWLINE = Buffer.from("\n\\ No newline at end of file\n")

/** The hunks `git diff` prints between two texts (everything after the +++ line) with diff.algorithm myers (the default) or histogram,
 *  as bytes; undefined when git itself would fail or xdiff's own invariant breaks. */
export function unifiedHunks(a: Buffer, b: Buffer, algorithm: "myers" | "histogram" = "myers"): Buffer | undefined {
  const [x1, x2] = prepare(a, b, algorithm === "myers")
  if (algorithm === "myers") doDiff(x1, x2)
  else if (!histogram(x1, x2, 1, x1.nrec, 1, x2.nrec)) return undefined
  try {
    changeCompact(x1, x2, algorithm === "histogram")
    changeCompact(x2, x1, algorithm === "histogram")
  } catch (error) {
    if (error instanceof Broken) return undefined
    throw error
  }
  const changes = script(x1, x2)
  const out: Buffer[] = []
  const emit = (x: XFile, i: number, pre: string) => {
    const rec = x.buf.subarray(x.offsets[i]!, x.offsets[i + 1]!)
    out.push(Buffer.from(pre), rec)
    if (rec[rec.length - 1] !== 10) out.push(NO_NEWLINE)
  }
  let func: Buffer = Buffer.alloc(0)
  const funcAt = (start: number, limit: number) => {
    const step = start > limit ? -1 : 1
    for (let l = start; l !== limit && l >= 0 && l < x1.nrec; l += step) {
      const s = x1.offsets[l]!
      let len = x1.offsets[l + 1]! - s
      const c = x1.buf[s]!
      if (len > 0 && (isAlpha(c) || c === 0x5f || c === 0x24)) {
        if (len > FUNC_LINE_MAX) len = FUNC_LINE_MAX
        while (len > 0 && isSpace(x1.buf[s + len - 1]!)) len--
        func = x1.buf.subarray(s, s + len)
        return
      }
    }
  }
  let funclineprev = -1
  for (let h = 0; h < changes.length; ) {
    // xdl_get_hunk: changes at most 2 * context lines apart share a hunk.
    let e = h
    while (e + 1 < changes.length && changes[e + 1]!.i1 - (changes[e]!.i1 + changes[e]!.chg1) <= 2 * CONTEXT) e++
    const first = changes[h]!
    const last = changes[e]!
    let s1 = Math.max(first.i1 - CONTEXT, 0)
    let s2 = Math.max(first.i2 - CONTEXT, 0)
    const lctx = Math.min(CONTEXT, x1.nrec - (last.i1 + last.chg1), x2.nrec - (last.i2 + last.chg2))
    const e1 = last.i1 + last.chg1 + lctx
    const e2 = last.i2 + last.chg2 + lctx
    funcAt(s1 - 1, funclineprev)
    funclineprev = s1 - 1
    const c1 = e1 - s1
    const c2 = e2 - s2
    let header = `@@ -${c1 ? s1 + 1 : s1}${c1 !== 1 ? `,${c1}` : ""} +${c2 ? s2 + 1 : s2}${c2 !== 1 ? `,${c2}` : ""} @@`
    out.push(Buffer.from(header))
    if (func.length) {
      // xdl_emit_hunk_hdr's 128-byte buffer: the function line is cut to what fits before its newline.
      const room = 128 - (header.length + 1) - 1
      out.push(Buffer.from(" "), func.subarray(0, Math.min(func.length, room)))
    }
    out.push(Buffer.from("\n"))
    header = ""
    for (; s2 < first.i2; s2++) emit(x2, s2, " ")
    s1 = first.i1
    s2 = first.i2
    for (let k = h; ; k++) {
      const ch = changes[k]!
      for (; s1 < ch.i1 && s2 < ch.i2; s1++, s2++) emit(x2, s2, " ")
      for (s1 = ch.i1; s1 < ch.i1 + ch.chg1; s1++) emit(x1, s1, "-")
      for (s2 = ch.i2; s2 < ch.i2 + ch.chg2; s2++) emit(x2, s2, "+")
      if (k === e) break
      s1 = ch.i1 + ch.chg1
      s2 = ch.i2 + ch.chg2
    }
    for (s2 = last.i2 + last.chg2; s2 < e2; s2++) emit(x2, s2, " ")
    h = e + 1
  }
  return Buffer.concat(out)
}

// ---- the object store ----

/** The blob id git gives `content`: sha1 of "blob <len>\0" + content. */
export const blobId = (content: Buffer) => createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex")

const IDX_MAX_BYTES = 64 * 1024 * 1024
type PackIndex = { pack: string; buf: Buffer; n: number; size: number; mtimeMs: number }
const indexes = new Map<string, PackIndex>()
const TYPES = ["", "commit", "tree", "blob", "tag"] as const

/** One repository's object store, read-only: loose objects and v2 pack indexes; undefined from any method means "ask git". */
export class ObjectStore {
  private packs: PackIndex[] | undefined
  private trees = new Map<string, Map<string, { mode: string; oid: string }>>()

  constructor(readonly dir: string) {}

  /** Loads the pack indexes now; false when the store cannot be read in-process (alternates, a multi-pack index, an unknown index). */
  open(): boolean {
    if (existsSync(join(this.dir, "info", "alternates"))) return false
    let names: string[]
    try {
      names = readdirSync(join(this.dir, "pack"))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false
      names = []
    }
    if (names.includes("multi-pack-index")) return false
    const packs: PackIndex[] = []
    for (const name of names.sort()) {
      if (!name.endsWith(".idx")) continue
      const pack = join(this.dir, "pack", `${name.slice(0, -4)}.pack`)
      if (!names.includes(`${name.slice(0, -4)}.pack`)) continue
      const path = join(this.dir, "pack", name)
      const st = statSync(path)
      let idx = indexes.get(path)
      if (!idx || idx.size !== st.size || idx.mtimeMs !== st.mtimeMs) {
        if (st.size > IDX_MAX_BYTES) return false
        const buf = readFileSync(path)
        if (buf.readUInt32BE(0) !== 0xff744f63 || buf.readUInt32BE(4) !== 2) return false
        idx = { pack, buf, n: buf.readUInt32BE(8 + 255 * 4), size: st.size, mtimeMs: st.mtimeMs }
        indexes.set(path, idx)
      }
      packs.push(idx)
    }
    this.packs = packs
    return true
  }

  /** git's default abbreviation length (core.abbrev unset): from the packed object count, at least 7. */
  defaultAbbrev(): number {
    const count = this.packs!.reduce((sum, p) => sum + p.n, 0)
    const bits = count > 0 ? Math.floor(Math.log2(count)) + 1 : 1
    return Math.max(7, Math.ceil(bits / 2))
  }

  /** find_unique_abbrev: the shortest prefix of `oid`, at least `min`, that no other object in the store shares. */
  abbrev(oid: string, min = this.defaultAbbrev()): string | undefined {
    let len = min
    const raw = Buffer.from(oid, "hex")
    const extend = (other: string) => {
      let i = 0
      while (i < 40 && other[i] === oid[i]) i++
      if (i < 40 && i + 1 > len) len = i + 1
    }
    for (const p of this.packs!) {
      const [pos, match] = this.find(p, raw)
      for (const j of match ? [pos - 1, pos + 1] : [pos - 1, pos]) if (j >= 0 && j < p.n) extend(p.buf.toString("hex", 1032 + j * 20, 1052 + j * 20))
    }
    let loose: string[]
    try {
      loose = readdirSync(join(this.dir, oid.slice(0, 2)))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
      loose = []
    }
    for (const name of loose) if (/^[0-9a-f]{38}$/.test(name)) extend(oid.slice(0, 2) + name)
    return oid.slice(0, Math.min(len, 40))
  }

  private find(p: PackIndex, raw: Buffer): [number, boolean] {
    let lo = raw[0]! === 0 ? 0 : p.buf.readUInt32BE(8 + (raw[0]! - 1) * 4)
    let hi = p.buf.readUInt32BE(8 + raw[0]! * 4)
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const cmp = p.buf.compare(raw, 0, 20, 1032 + mid * 20, 1052 + mid * 20)
      if (cmp === 0) return [mid, true]
      if (cmp > 0) hi = mid
      else lo = mid + 1
    }
    return [lo, false]
  }

  /** An object's type and bytes, or undefined when it is not readable here. */
  read(oid: string, depth = 0): { type: string; data: Buffer } | undefined {
    if (depth > 64) return undefined
    try {
      const raw = inflateSync(readFileSync(join(this.dir, oid.slice(0, 2), oid.slice(2))))
      const nul = raw.indexOf(0)
      const [type, size] = raw.toString("latin1", 0, nul).split(" ")
      const data = raw.subarray(nul + 1)
      return Number(size) === data.length ? { type: type!, data } : undefined
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined
    }
    const raw = Buffer.from(oid, "hex")
    for (const p of this.packs!) {
      const [pos, match] = this.find(p, raw)
      if (!match) continue
      const o32 = p.buf.readUInt32BE(8 + 1024 + p.n * 24 + pos * 4)
      const offset = o32 & 0x80000000 ? Number(p.buf.readBigUInt64BE(8 + 1024 + p.n * 28 + (o32 & 0x7fffffff) * 8)) : o32
      const fd = openSync(p.pack, "r")
      try {
        return this.readPacked(fd, fstatSync(fd).size, offset, depth)
      } catch {
        return undefined
      } finally {
        closeSync(fd)
      }
    }
    return undefined
  }

  private readPacked(fd: number, end: number, offset: number, depth: number): { type: string; data: Buffer } | undefined {
    if (depth > 64) return undefined
    const head = Buffer.alloc(32)
    readSync(fd, head, 0, Math.min(32, end - offset), offset)
    let i = 0
    let c = head[i++]!
    const kind = (c >> 4) & 7
    let size = c & 15
    let shift = 4
    while (c & 0x80) {
      c = head[i++]!
      size += (c & 0x7f) * 2 ** shift
      shift += 7
    }
    let base: { type: string; data: Buffer } | undefined
    if (kind === 6) {
      c = head[i++]!
      let back = c & 127
      while (c & 128) {
        back += 1
        c = head[i++]!
        back = back * 128 + (c & 127)
      }
      base = this.readPacked(fd, end, offset - back, depth + 1)
    } else if (kind === 7) {
      base = this.read(head.toString("hex", i, i + 20), depth + 1)
      i += 20
    } else if (!TYPES[kind]) return undefined
    const start = offset + i
    const want = Math.min(end - start, size + (size >> 6) + 4096)
    const zipped = Buffer.alloc(want)
    readSync(fd, zipped, 0, want, start)
    const data = inflateSync(zipped)
    if (data.length !== size) return undefined
    if (kind < 6) return { type: TYPES[kind]!, data }
    if (!base) return undefined
    const out = applyDelta(base.data, data)
    return out ? { type: base.type, data: out } : undefined
  }

  /** The entry for a root-relative `path` in `commit`'s tree: its mode (as git prints it, six digits) and blob id. */
  entry(commit: string, path: string): { mode: string; oid: string } | undefined {
    const obj = this.read(commit)
    if (obj?.type !== "commit") return undefined
    const tree = /^tree ([0-9a-f]{40})\n/.exec(obj.data.toString("latin1", 0, 46))?.[1]
    if (!tree) return undefined
    let at: { mode: string; oid: string } | undefined = { mode: "040000", oid: tree }
    for (const name of path.split("/")) {
      if (at?.mode !== "040000") return undefined
      at = this.tree(at.oid)?.get(name)
    }
    return at
  }

  private tree(oid: string): Map<string, { mode: string; oid: string }> | undefined {
    const known = this.trees.get(oid)
    if (known) return known
    const obj = this.read(oid)
    if (obj?.type !== "tree") return undefined
    const entries = new Map<string, { mode: string; oid: string }>()
    for (let i = 0; i < obj.data.length; ) {
      const sp = obj.data.indexOf(0x20, i)
      const nul = obj.data.indexOf(0, sp)
      if (sp === -1 || nul === -1) return undefined
      entries.set(obj.data.toString("utf8", sp + 1, nul), { mode: obj.data.toString("latin1", i, sp).padStart(6, "0"), oid: obj.data.toString("hex", nul + 1, nul + 21) })
      i = nul + 21
    }
    if (this.trees.size >= 256) this.trees.clear()
    this.trees.set(oid, entries)
    return entries
  }
}

function applyDelta(base: Buffer, delta: Buffer): Buffer | undefined {
  let i = 0
  const varint = () => {
    let v = 0
    let s = 0
    let c: number
    do {
      c = delta[i++]!
      v += (c & 0x7f) * 2 ** s
      s += 7
    } while (c & 0x80)
    return v
  }
  if (varint() !== base.length) return undefined
  const size = varint()
  const out = Buffer.alloc(size)
  let o = 0
  while (i < delta.length) {
    const op = delta[i++]!
    if (op & 0x80) {
      let off = 0
      let len = 0
      if (op & 1) off += delta[i++]!
      if (op & 2) off += delta[i++]! * 0x100
      if (op & 4) off += delta[i++]! * 0x10000
      if (op & 8) off += delta[i++]! * 0x1000000
      if (op & 0x10) len += delta[i++]!
      if (op & 0x20) len += delta[i++]! * 0x100
      if (op & 0x40) len += delta[i++]! * 0x10000
      if (len === 0) len = 0x10000
      if (off + len > base.length || o + len > size) return undefined
      base.copy(out, o, off, off + len)
      o += len
    } else if (op) {
      if (o + op > size || i + op > delta.length) return undefined
      delta.copy(out, o, i, i + op)
      i += op
      o += op
    } else return undefined
  }
  return o === size ? out : undefined
}
