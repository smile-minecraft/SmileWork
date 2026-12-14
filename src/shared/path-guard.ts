import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { ERROR_CODES, SmileworkError } from "./errors.ts";
import { claudeSkillsDir, globalSkillsDir, projectSkillsDir, smileworkHome } from "./paths.ts";

export interface GuardRoots {
  readonly smileworkHome: string;
  readonly globalSkills: string;
  readonly projectSkills: string | null;
  readonly linkRoot: string | null;
  readonly all: readonly string[];
}

export interface GuardRootsOptions {
  home?: string;
  smileworkHome?: string;
  projectPath?: string;
  includeLinkRoot?: boolean;
  env?: NodeJS.ProcessEnv;
}

/** 建立這次操作允許的根目錄：資料庫家目錄、兩層技能與選配的 link 根。 */
export function guardRoots(options: GuardRootsOptions = {}): GuardRoots {
  const home = resolve(options.home ?? homedir());
  const homeRoot = resolve(options.smileworkHome ?? smileworkHome(options.env ?? process.env));
  const globalSkills = globalSkillsDir(home);
  const projectSkills = options.projectPath ? projectSkillsDir(resolve(options.projectPath)) : null;
  const linkRoot = options.includeLinkRoot ? claudeSkillsDir(home) : null;

  const all = [
    homeRoot,
    globalSkills,
    ...(projectSkills ? [projectSkills] : []),
    ...(linkRoot ? [linkRoot] : []),
  ];
  return { smileworkHome: homeRoot, globalSkills, projectSkills, linkRoot, all };
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function nearestExistingRealPath(path: string): string | null {
  let current = resolve(path);
  for (;;) {
    let exists = false;
    try {
      lstatSync(current);
      exists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }

    if (exists) {
      try {
        return realpathSync(current);
      } catch {
        // 路徑存在但無法解析（包含 dangling symlink）→ fail closed。
        return null;
      }
    }

    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function pathError(message: string, data: Record<string, unknown> = {}): SmileworkError {
  return new SmileworkError(
    ERROR_CODES.pathNotAllowed,
    message,
    "改用 ~/.smilework、~/.agents/skills 或專案 .agents/skills 內的路徑，並確認路徑中沒有指向範圍外的 symlink。",
    data,
  );
}

function rootList(roots: GuardRoots | readonly string[]): readonly string[] {
  return Array.isArray(roots) ? (roots as readonly string[]) : (roots as GuardRoots).all;
}

/**
 * 目標必須同時通過兩層檢查：
 * 1. lexical 路徑落在某個允許根內，擋掉 .. 與任意絕對路徑。
 * 2. realpath（含 symlink 跟隨）落在某個允許根的 realpath 內，擋掉指向範圍外的 symlink。
 */
export function assertPathAllowed(
  targetPath: string,
  roots: GuardRoots | readonly string[],
  options: { label?: string } = {},
): string {
  if (!isAbsolute(targetPath)) {
    throw pathError(`${options.label ?? "路徑"}必須是絕對路徑：${targetPath}`, { path: targetPath });
  }

  const target = resolve(targetPath);
  const allowedRoots = rootList(roots).map((root) => resolve(root));
  if (!allowedRoots.some((root) => isInside(root, target))) {
    throw pathError(`${options.label ?? "路徑"}不在允許的根目錄內：${target}`, { path: target });
  }

  const canonicalTarget = nearestExistingRealPath(target);
  if (!canonicalTarget) {
    throw pathError(`無法解析路徑的 realpath：${target}`, { path: target });
  }
  const canonicalAllowed = allowedRoots.some((root) => {
    const canonicalRoot = nearestExistingRealPath(root);
    return canonicalRoot !== null && isInside(canonicalRoot, canonicalTarget);
  });
  if (!canonicalAllowed) {
    throw pathError(`${options.label ?? "路徑"}的 symlink 指向允許範圍外：${target}`, { path: target });
  }

  return target;
}

export function isPathAllowed(targetPath: string, roots: GuardRoots | readonly string[]): boolean {
  try {
    assertPathAllowed(targetPath, roots);
    return true;
  } catch {
    return false;
  }
}

/** 把專案或知識項目的相對路徑接到根目錄，先做 lexical 檢查。 */
export function resolveWithinRoot(root: string, relativePath: string): string {
  if (isAbsolute(relativePath)) {
    throw pathError(`不接受絕對路徑：${relativePath}`, { path: relativePath });
  }
  const base = resolve(root);
  const target = resolve(base, relativePath);
  if (!isInside(base, target)) {
    throw pathError(`相對路徑逃逸根目錄：${relativePath}`, { path: relativePath });
  }
  return target;
}

function assertSingleRoot(path: string, root: string, label: string): string {
  const base = resolve(root);
  const target = resolve(path);
  if (!isInside(base, target)) {
    throw pathError(`${label}不在 ${base} 內：${target}`, { path: target });
  }
  const canonicalTarget = nearestExistingRealPath(target);
  const canonicalRoot = nearestExistingRealPath(base);
  if (!canonicalTarget || !canonicalRoot || !isInside(canonicalRoot, canonicalTarget)) {
    throw pathError(`${label}的 symlink 指向 ${base} 之外：${target}`, { path: target });
  }
  return target;
}

function assertCanonicalInsideRoot(path: string, root: string, label: string): void {
  const base = resolve(root);
  const canonicalTarget = nearestExistingRealPath(path);
  const canonicalRoot = nearestExistingRealPath(base);
  if (!canonicalTarget || !canonicalRoot || !isInside(canonicalRoot, canonicalTarget)) {
    throw pathError(`${label}的 realpath 不在 ${base} 內：${path}`, { path });
  }
}

/** 敏感檔名（不分大小寫，比對路徑的每一段）：私鑰、憑證、token 設定檔。 */
const SENSITIVE_FILENAMES = new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials.json",
  "service-account.json",
  ".npmrc",
  ".netrc",
  ".git-credentials",
]);

/** 檔名層級的敏感路徑判斷；.env.example 是唯一豁免。 */
export function isSensitivePath(relativePath: string): boolean {
  const parts = relativePath.split("\\").join("/").split("/").filter(Boolean);
  return parts.some((part) => {
    const lower = part.toLowerCase();
    if (lower === ".env.example") return false;
    if (lower === ".env" || lower.startsWith(".env.")) return true;
    if (SENSITIVE_FILENAMES.has(lower)) return true;
    return /\.(?:pem|key|p12|pfx)$/i.test(lower);
  });
}

/**
 * link 專用檢查：link 位置只能在 link 根，目標只能是全域技能根內的實體。
 * 既有的正確 symlink 允許重跑；既有實體檔案或資料夾留給 link 指令回報衝突。
 */
export function assertLinkTarget(linkPath: string, targetPath: string, roots: GuardRoots): void {
  if (!roots.linkRoot) {
    throw pathError("這個操作沒有啟用 link 根目錄。", { linkPath });
  }

  const link = resolve(linkPath);
  const linkRoot = resolve(roots.linkRoot);
  if (!isInside(linkRoot, link)) {
    throw pathError(`link 位置不在 ${linkRoot} 內：${link}`, { linkPath: link });
  }

  const existing = (() => {
    try {
      return lstatSync(link);
    } catch {
      return null;
    }
  })();

  if (existing) {
    if (!existing.isSymbolicLink()) {
      throw pathError(`link 位置已有實體檔案或資料夾：${link}`, { linkPath: link });
    }
    assertCanonicalInsideRoot(link, roots.globalSkills, "link 目標");
    return;
  }

  const canonicalRoot = nearestExistingRealPath(linkRoot);
  const canonicalLink = nearestExistingRealPath(link);
  if (!canonicalRoot || !canonicalLink || !isInside(canonicalRoot, canonicalLink)) {
    throw pathError(`link 位置的父目錄不在 ${linkRoot} 內：${link}`, { linkPath: link });
  }

  assertSingleRoot(targetPath, roots.globalSkills, "link 目標");
}

/* ------------------------------------------------------------------ *
 * scopePaths 交集判定
 *
 * scopePaths 允許三種寫法：具體檔案、資料夾與 glob。判斷兩組 scopePaths 是否
 * 可能改到同一棵子樹時，單純的字串前綴會同時漏報（glob 對資料夾、glob 對 glob）
 * 與誤報（src/work*.ts 對 src/work）。這裡把 pattern 轉成 NFA，再用產品自動機
 * 判斷兩個語言是否有交集：pattern 本身與它底下的所有路徑都算在語言內。
 * ------------------------------------------------------------------ */

type CharRange = readonly [number, number];

const ANY_CHAR: readonly CharRange[] = [[0, 0x10ffff]];
/** 單一區段內的任意字元：排除路徑分隔字元 `/`。 */
const SEGMENT_CHAR: readonly CharRange[] = [
  [0, 0x2e],
  [0x30, 0x10ffff],
];
const SLASH_CHAR: readonly CharRange[] = [[0x2f, 0x2f]];
const SCOPE_GLOB_MAGIC = /[*?[\]{}]/;
const MAX_PRODUCT_STATES = 50_000;
const MAX_OVERLAP_CACHE = 2_048;

interface ScopeEdge {
  ranges: readonly CharRange[];
  to: number;
}

interface ScopeNfaNode {
  eps: number[];
  edges: ScopeEdge[];
}

interface ScopeNfa {
  nodes: ScopeNfaNode[];
  start: number;
  accept: number;
}

interface ScopeFragment {
  start: number;
  end: number;
}

interface ScopeGlobCursor {
  index: number;
}

/** scopePath glob 的 Thompson NFA 建構器；語法不合法時由 parser 回 null 退回保守比較。 */
class ScopeNfaBuilder {
  readonly nodes: ScopeNfaNode[] = [];

  state(): number {
    this.nodes.push({ eps: [], edges: [] });
    return this.nodes.length - 1;
  }

  epsilon(from: number, to: number): void {
    this.nodes[from]!.eps.push(to);
  }

  edge(from: number, to: number, ranges: readonly CharRange[]): void {
    this.nodes[from]!.edges.push({ ranges, to });
  }
}

function literalFragment(builder: ScopeNfaBuilder, char: string): ScopeFragment {
  const start = builder.state();
  const end = builder.state();
  const code = char.codePointAt(0) ?? 0;
  builder.edge(start, end, [[code, code]]);
  return { start, end };
}

function singleCharFragment(builder: ScopeNfaBuilder, ranges: readonly CharRange[]): ScopeFragment {
  const start = builder.state();
  const end = builder.state();
  builder.edge(start, end, ranges);
  return { start, end };
}

function starFragment(builder: ScopeNfaBuilder, ranges: readonly CharRange[]): ScopeFragment {
  const start = builder.state();
  const end = builder.state();
  const loop = builder.state();
  builder.epsilon(start, end);
  builder.edge(start, loop, ranges);
  builder.edge(loop, loop, ranges);
  builder.epsilon(loop, end);
  return { start, end };
}

/** 目錄前置通配（`**` 加斜線）：可為零層的目錄前綴。 */
function optionalSegmentsFragment(builder: ScopeNfaBuilder): ScopeFragment {
  const start = builder.state();
  const end = builder.state();
  const consumed = builder.state();
  builder.epsilon(start, end);
  builder.edge(start, consumed, ANY_CHAR);
  builder.edge(consumed, consumed, ANY_CHAR);
  builder.edge(consumed, end, SLASH_CHAR);
  return { start, end };
}

function mergeRanges(ranges: readonly CharRange[]): CharRange[] {
  const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: CharRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1] + 1) {
      merged[merged.length - 1] = [last[0], Math.max(last[1], range[1])];
      continue;
    }
    merged.push(range);
  }
  return merged;
}

function complementRanges(ranges: readonly CharRange[]): CharRange[] {
  const merged = mergeRanges(ranges);
  const complement: CharRange[] = [];
  let cursor = 0;
  for (const [lo, hi] of merged) {
    if (lo > cursor) complement.push([cursor, lo - 1]);
    cursor = Math.max(cursor, hi + 1);
  }
  if (cursor <= 0x10ffff) complement.push([cursor, 0x10ffff]);
  return complement;
}

function intersectRanges(left: readonly CharRange[], right: readonly CharRange[]): CharRange[] {
  const result: CharRange[] = [];
  for (const [alo, ahi] of left) {
    for (const [blo, bhi] of right) {
      const lo = Math.max(alo, blo);
      const hi = Math.min(ahi, bhi);
      if (lo <= hi) result.push([lo, hi]);
    }
  }
  return result;
}

/** 解析 `[...]` 字元類別；支援 `!`／`^` 反向、`a-z` 區間與反斜線跳脫。 */
function characterClassFragment(
  builder: ScopeNfaBuilder,
  glob: string,
  cursor: ScopeGlobCursor,
): ScopeFragment | null {
  let index = cursor.index + 1;
  let negated = false;
  if (glob.charAt(index) === "!" || glob.charAt(index) === "^") {
    negated = true;
    index += 1;
  }
  const ranges: CharRange[] = [];
  let closed = false;
  let first = true;
  while (index < glob.length) {
    const char = glob.charAt(index);
    if (char === "]" && !first) {
      index += 1;
      closed = true;
      break;
    }
    first = false;
    let literal = char;
    if (char === "\\") {
      const escaped = glob.charAt(index + 1);
      if (escaped === "") return null;
      literal = escaped;
      index += 2;
    } else {
      index += 1;
    }
    const next = glob.charAt(index);
    if (next === "-" && index + 1 < glob.length && glob.charAt(index + 1) !== "]") {
      let end = glob.charAt(index + 1);
      index += 2;
      if (end === "\\") {
        end = glob.charAt(index);
        if (end === "") return null;
        index += 1;
      }
      const from = literal.codePointAt(0) ?? 0;
      const to = end.codePointAt(0) ?? 0;
      ranges.push(from <= to ? [from, to] : [to, from]);
      continue;
    }
    const code = literal.codePointAt(0) ?? 0;
    ranges.push([code, code]);
  }
  if (!closed) return null;
  cursor.index = index;
  const wanted = negated ? intersectRanges(complementRanges(ranges), SEGMENT_CHAR) : ranges;
  return singleCharFragment(builder, wanted);
}

/** 解析 `{a,b}` 分組；巢狀分組由 parseScopeSequence 遞迴處理。 */
function groupFragment(
  builder: ScopeNfaBuilder,
  glob: string,
  cursor: ScopeGlobCursor,
): ScopeFragment | null {
  const start = builder.state();
  const end = builder.state();
  cursor.index += 1;
  for (;;) {
    const alternative = parseScopeSequence(builder, glob, cursor, ",}");
    if (alternative === null) return null;
    builder.epsilon(start, alternative.start);
    builder.epsilon(alternative.end, end);
    const char = glob.charAt(cursor.index);
    if (char === ",") {
      cursor.index += 1;
      continue;
    }
    if (char !== "}") return null;
    cursor.index += 1;
    return { start, end };
  }
}

function parseScopeAtom(
  builder: ScopeNfaBuilder,
  glob: string,
  cursor: ScopeGlobCursor,
): ScopeFragment | null {
  const char = glob.charAt(cursor.index);
  if (char === "*") {
    if (glob.charAt(cursor.index + 1) === "*") {
      cursor.index += 2;
      if (glob.charAt(cursor.index) === "/") {
        cursor.index += 1;
        return optionalSegmentsFragment(builder);
      }
      return starFragment(builder, ANY_CHAR);
    }
    cursor.index += 1;
    return starFragment(builder, SEGMENT_CHAR);
  }
  if (char === "?") {
    cursor.index += 1;
    return singleCharFragment(builder, SEGMENT_CHAR);
  }
  if (char === "[") return characterClassFragment(builder, glob, cursor);
  if (char === "{") return groupFragment(builder, glob, cursor);
  if (char === "\\") {
    const escaped = glob.charAt(cursor.index + 1);
    if (escaped === "") return null;
    cursor.index += 2;
    return literalFragment(builder, escaped);
  }
  cursor.index += 1;
  return literalFragment(builder, char);
}

function parseScopeSequence(
  builder: ScopeNfaBuilder,
  glob: string,
  cursor: ScopeGlobCursor,
  stopChars: string,
): ScopeFragment | null {
  const start = builder.state();
  let end = start;
  for (;;) {
    const char = glob.charAt(cursor.index);
    if (char === "" || stopChars.includes(char)) break;
    const atom = parseScopeAtom(builder, glob, cursor);
    if (atom === null) return null;
    builder.epsilon(end, atom.start);
    end = atom.end;
  }
  return { start, end };
}

/**
 * 把正規化後的 scopePath 轉成 NFA；語言是「pattern 命中的路徑」加上
 * 「這些路徑底下的所有路徑」，也就是這個 scopePath 涵蓋的整棵子樹。
 */
function buildScopePatternNfa(pattern: string): ScopeNfa | null {
  const builder = new ScopeNfaBuilder();
  const cursor: ScopeGlobCursor = { index: 0 };
  const body = parseScopeSequence(builder, pattern, cursor, "");
  if (body === null || cursor.index !== pattern.length) return null;

  const accept = builder.state();
  builder.epsilon(body.end, accept);
  const subtree = builder.state();
  builder.edge(body.end, subtree, SLASH_CHAR);
  builder.epsilon(subtree, accept);
  const rest = builder.state();
  builder.epsilon(subtree, rest);
  builder.edge(rest, rest, ANY_CHAR);
  builder.epsilon(rest, accept);
  return { nodes: builder.nodes, start: body.start, accept };
}

function epsilonClosure(nfa: ScopeNfa, state: number): number[] {
  const seen = new Set<number>([state]);
  const stack = [state];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const next of nfa.nodes[current]!.eps) {
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(next);
    }
  }
  return [...seen];
}

/** 兩個 NFA 的語言是否有交集：在產品自動機上搜尋同時被接受的狀態。 */
function scopeNfasIntersect(left: ScopeNfa, right: ScopeNfa): boolean {
  const leftClosures = new Map<number, number[]>();
  const rightClosures = new Map<number, number[]>();
  const closureOf = (nfa: ScopeNfa, cache: Map<number, number[]>, state: number): number[] => {
    const cached = cache.get(state);
    if (cached) return cached;
    const computed = epsilonClosure(nfa, state);
    cache.set(state, computed);
    return computed;
  };

  const visited = new Set<string>([`${left.start},${right.start}`]);
  const queue: Array<[number, number]> = [[left.start, right.start]];
  while (queue.length > 0) {
    const [leftState, rightState] = queue.pop()!;
    const leftStates = closureOf(left, leftClosures, leftState);
    const rightStates = closureOf(right, rightClosures, rightState);
    if (leftStates.includes(left.accept) && rightStates.includes(right.accept)) return true;
    if (visited.size > MAX_PRODUCT_STATES) return true;
    for (const currentLeft of leftStates) {
      for (const currentRight of rightStates) {
        for (const leftEdge of left.nodes[currentLeft]!.edges) {
          for (const rightEdge of right.nodes[currentRight]!.edges) {
            if (intersectRanges(leftEdge.ranges, rightEdge.ranges).length === 0) continue;
            const key = `${leftEdge.to},${rightEdge.to}`;
            if (visited.has(key)) continue;
            visited.add(key);
            queue.push([leftEdge.to, rightEdge.to]);
          }
        }
      }
    }
  }
  return false;
}

function normalizeScopePattern(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

function scopeStaticPrefix(pattern: string): string {
  return pattern.split(SCOPE_GLOB_MAGIC, 1)[0]!.replace(/\/+$/, "");
}

/** 無法解析的 glob 語法退回靜態前綴比較：寧可多報衝突，也不要漏報。 */
function staticPrefixesOverlap(left: string, right: string): boolean {
  const leftPrefix = scopeStaticPrefix(left);
  const rightPrefix = scopeStaticPrefix(right);
  if (leftPrefix === "" || rightPrefix === "") return true;
  return (
    leftPrefix === rightPrefix ||
    leftPrefix.startsWith(`${rightPrefix}/`) ||
    rightPrefix.startsWith(`${leftPrefix}/`)
  );
}

const scopeOverlapCache = new Map<string, boolean>();

/**
 * 兩個 scopePaths pattern 是否可能指向同一棵子樹。
 *
 * - 都沒有萬用字元時是路徑前綴比較：相同、或其中一方位於另一方底下。
 * - 任一方是 glob 時用 NFA 交集判斷：逐層的 glob 對 `src/work` 這種資料夾，
 *   以及 glob 對 glob，都會如實判定。
 * - 前綴相似但不同子樹（例如 `src/work*.ts` 對 `src/work`）不算衝突。
 */
export function scopePatternsOverlap(left: string, right: string): boolean {
  const a = normalizeScopePattern(left);
  const b = normalizeScopePattern(right);
  if (a === "" || b === "") return false;
  if (a === "." || b === ".") return true;

  if (!SCOPE_GLOB_MAGIC.test(a) && !SCOPE_GLOB_MAGIC.test(b)) {
    return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  }

  const key = a <= b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
  const cached = scopeOverlapCache.get(key);
  if (cached !== undefined) return cached;

  const leftNfa = buildScopePatternNfa(a);
  const rightNfa = buildScopePatternNfa(b);
  const overlap =
    leftNfa === null || rightNfa === null
      ? staticPrefixesOverlap(a, b)
      : scopeNfasIntersect(leftNfa, rightNfa);

  if (scopeOverlapCache.size >= MAX_OVERLAP_CACHE) scopeOverlapCache.clear();
  scopeOverlapCache.set(key, overlap);
  return overlap;
}

