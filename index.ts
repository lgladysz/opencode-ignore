import type {Plugin} from "@opencode-ai/plugin"
import ignore from "ignore"
import {isPathValid} from "ignore"
import {join, isAbsolute, relative, dirname, parse} from "path"

/**
 * Load ignore patterns from project root
 * Uses .ignore file
 * @param projectRoot - Absolute path to project root
 * @returns Ignore instance or null if no ignore file exists
 */
async function loadIgnore(projectRoot: string): Promise<ReturnType<typeof ignore> | null> {
  const ignorePath = join(projectRoot, ".ignore")
  const file = Bun.file(ignorePath)
  if (await file.exists()) {
    const ignoreLib = ignore()
    ignoreLib.add(await file.text())
    return ignoreLib
  }
  
  return null
}

/**
 * Resolve the directory whose .ignore file governs this session
 *
 * OpenCode passes worktree="/" (truthy but meaningless) for non-git directories
 * assigned to the synthetic "global" project. Naive `worktree || directory`
 * then resolves the project root to "/" and misses the .ignore sitting in the
 * actual working directory. We therefore only trust a worktree that actually
 * contains a .ignore, falling back to the directory, then to cwd.
 *
 * @param directory - Current working directory from plugin context
 * @param worktree - Git worktree root from plugin context (may be "/" or undefined)
 * @returns Directory to load .ignore from
 */
export async function resolveIgnoreRoot(directory?: string, worktree?: string): Promise<string> {
  const candidates = [worktree, directory].filter((root): root is string => !!root && root !== "/")

  for (const candidate of candidates) {
    if (await Bun.file(join(candidate, ".ignore")).exists()) {
      return candidate
    }
  }

  return directory ?? candidates[0] ?? "."
}

/**
 * Normalize path to format required by ignore library
 *
 * The ignore library requires specific path format:
 * - Must be relative to project root (no absolute paths)
 * - No "./" prefix (must be clean like "src/file.ts")
 * - Use forward slashes (Win32 backslashes converted)
 * - Directories need trailing "/" for proper matching
 *
 * @param targetPath - Path to normalize (absolute or relative)
 * @param projectRoot - Absolute path to project root
 * @param isDirectory - Whether the path represents a directory
 * @returns Normalized relative path ready for ignore library
 * @throws Error if resulting path format is invalid
 */
function normalizePath(targetPath: string, projectRoot: string, isDirectory: boolean): string {
  // Step 1: Convert to absolute if needed (handles relative paths)
  const absolutePath = isAbsolute(targetPath) ? targetPath : join(projectRoot, targetPath)
  
  // Step 2: Make relative to project root
  const relativePath = relative(projectRoot, absolutePath)
  
  // Step 3: Handle empty path (project root itself)
  const resolvedPath = relativePath === "" ? "." : relativePath
  
  // Step 4: Normalize separators (Win32 backslashes → forward slashes)
  const normalizedPath = resolvedPath.replace(/\\/g, "/")
  
  // Step 5: Remove "./" prefix (critical - ignore library requirement)
  const withoutPrefixPath = normalizedPath.startsWith("./") ? normalizedPath.slice(2) : normalizedPath
  
  // Step 6: Add trailing "/" for directories (except project root)
  // This ensures directory patterns match correctly (e.g., "src/" vs "src")
  const withSlashPath = isDirectory && withoutPrefixPath !== "." && !withoutPrefixPath.endsWith("/")
    ? withoutPrefixPath + "/"
    : withoutPrefixPath
  
  // Step 7: Validate path format using ignore library validator
  if (!isPathValid(withSlashPath)) {
    throw new Error(`Invalid path format: ${withSlashPath}`)
  }
  
  return withSlashPath
}

/**
 * Check if a normalized relative path escapes the project root
 *
 * @param normalizedPath - Path relative to project root (forward slashes)
 * @returns true if path points outside the project root
 */
function isPathOutsideRoot(normalizedPath: string): boolean {
  return normalizedPath === ".." || normalizedPath.startsWith("../")
}

/**
 * Cache of .ignore instances loaded for directories outside the project root
 *
 * External .ignore files are loaded once per session (unlike the project root
 * .ignore, which is re-read on every tool call) to keep ancestor walk-ups cheap.
 */
const externalIgnoreCache = new Map<string, ReturnType<typeof ignore> | null>()

/**
 * Load (and cache) the .ignore file for a directory outside the project root
 *
 * @param dir - Absolute directory path
 * @returns Ignore instance or null if the directory has no .ignore
 */
async function loadExternalIgnore(dir: string): Promise<ReturnType<typeof ignore> | null> {
  const cached = externalIgnoreCache.get(dir)
  if (cached !== undefined) return cached

  let ignoreLib: ReturnType<typeof ignore> | null = null
  const file = Bun.file(join(dir, ".ignore"))
  if (await file.exists()) {
    ignoreLib = ignore()
    ignoreLib.add(await file.text())
  }

  externalIgnoreCache.set(dir, ignoreLib)
  return ignoreLib
}

/**
 * Check an out-of-root path against the .ignore files that govern it
 *
 * Mirrors gitignore semantics across repositories: walk up from the target's
 * directory to the filesystem root and test against each .ignore found,
 * deepest first. The deepest decisive match wins - a child negation overrides
 * a parent ignore, and vice versa. Ungoverned paths are allowed.
 *
 * @param targetPath - Absolute or relative target path outside the project root
 * @param projectRoot - Project root used to resolve relative targets
 * @param isDirectory - Whether the path represents a directory
 * @returns true if any governing .ignore blocks the path
 */
async function checkExternalPath(targetPath: string, projectRoot: string, isDirectory: boolean): Promise<boolean> {
  const absolutePath = isAbsolute(targetPath) ? targetPath : join(projectRoot, targetPath)
  const filesystemRoot = parse(absolutePath).root

  let dir = dirname(absolutePath)
  const maxDepth = 32

  for (let depth = 0; depth < maxDepth; depth++) {
    const ignoreLib = await loadExternalIgnore(dir)

    if (ignoreLib) {
      const relPath = relative(dir, absolutePath).replace(/\\/g, "/")
      const withSlash = isDirectory && !relPath.endsWith("/") ? relPath + "/" : relPath

      if (isPathValid(withSlash)) {
        const verdict = ignoreLib.test(withSlash)
        if (verdict.ignored) return true
        if (verdict.unignored) return false
      }
    }

    const parent = dirname(dir)
    if (dir === filesystemRoot || parent === dir) break
    dir = parent
  }

  return false
}

/**
 * Check if a path should be blocked by ignore patterns
 *
 * In-root paths are checked against the project root .ignore. Paths escaping
 * the project root are checked against the governing .ignore chain of their
 * own location (deepest decisive match wins).
 *
 * @param targetPath - Path to check (absolute or relative)
 * @param projectRoot - Absolute path to project root
 * @param isDirectory - Whether the path represents a directory
 * @returns true if path matches ignore patterns (should be blocked), false otherwise
 */
async function isPathBlocked(targetPath: string, projectRoot: string, isDirectory: boolean): Promise<boolean> {
  let normalizedPath: string
  try {
    normalizedPath = normalizePath(targetPath, projectRoot, isDirectory)
  } catch {
    // Path cannot be expressed relative to the project root - treat as external
    return checkExternalPath(targetPath, projectRoot, isDirectory)
  }

  if (!isPathOutsideRoot(normalizedPath)) {
    // Load .ignore file (returns null if missing - graceful degradation)
    const ignoreLib = await loadIgnore(projectRoot)
    if (!ignoreLib) return false // No .ignore file = allow all access

    // Check if path matches any ignore pattern
    return ignoreLib.ignores(normalizedPath)
  }

  return checkExternalPath(targetPath, projectRoot, isDirectory)
}

/**
 * Filter glob tool results to remove blocked files
 * 
 * @param result - Original glob result object
 * @param ignoreLib - Ignore instance with loaded patterns
 * @param projectRoot - Absolute path to project root
 * @returns Filtered result with blocked files removed
 */
function filterGlobResults(
  result: any,
  ignoreLib: ReturnType<typeof ignore>,
  projectRoot: string
): any {
  if (!result?.files || !Array.isArray(result.files)) return result
  
  const filteredFiles = result.files.filter((filePath: string) => {
    try {
      const normalized = normalizePath(filePath, projectRoot, false)
      return !ignoreLib.ignores(normalized)
    } catch {
      // If normalization fails, filter out the file (safer approach)
      return false
    }
  })
  
  return { ...result, files: filteredFiles }
}

/**
 * Filter grep tool results to remove matches from blocked files
 * 
 * @param result - Original grep result object
 * @param ignoreLib - Ignore instance with loaded patterns
 * @param projectRoot - Absolute path to project root
 * @returns Filtered result with matches from blocked files removed
 */
function filterGrepResults(
  result: any,
  ignoreLib: ReturnType<typeof ignore>,
  projectRoot: string
): any {
  if (!result?.matches || !Array.isArray(result.matches)) return result
  
  const filteredMatches = result.matches.filter((match: any) => {
    if (!match?.file) return true  // Keep matches without file info
    
    try {
      const normalized = normalizePath(match.file, projectRoot, false)
      return !ignoreLib.ignores(normalized)
    } catch {
      // If normalization fails, filter out the match (safer approach)
      return false
    }
  })
  
  return { ...result, matches: filteredMatches }
}

/**
 * Filter tool results to remove paths blocked by .ignore patterns
 * Used in post-execution hook to prevent glob/grep from exposing sensitive files
 *
 * @param tool - Tool name (glob or grep)
 * @param result - Original tool result
 * @param projectRoot - Absolute path to project root
 * @returns Filtered result with blocked paths removed
 */
async function filterResults(
  tool: string,
  result: any,
  projectRoot: string
): Promise<any> {
  // Only filter glob and grep tools
  if (tool !== "glob" && tool !== "grep") return result
  
  // Load ignore patterns
  const ignoreLib = await loadIgnore(projectRoot)
  if (!ignoreLib) return result  // No filtering if no .ignore
  
  // Filter based on tool type
  if (tool === "glob") {
    return filterGlobResults(result, ignoreLib, projectRoot)
  }
  
  if (tool === "grep") {
    return filterGrepResults(result, ignoreLib, projectRoot)
  }
  
  return result
}

interface PathInfo {
  path: string
  isDirectory: boolean
}

/**
 * Build the standard access-denied error for a blocked path
 *
 * Message format is load-bearing: tests and downstream consumers match on
 * "Access denied", the path, and "blocked by ignore file".
 *
 * @param targetPath - Path that was blocked
 * @param reason - Optional extra context appended before the fixed suffix
 * @returns Error with the canonical deny message
 */
function accessDeniedError(targetPath: string, reason?: string): Error {
  const detail = reason ? ` (${reason})` : ""
  return new Error(
    `Access denied: ${targetPath} blocked by ignore file.${detail} Do NOT try to read this. Access restricted.`
  )
}

/**
 * Normalize any thrown error into an access-denied error
 *
 * Our own deny errors pass through untouched. Anything else (e.g. path
 * normalization failures) fails closed: the tool call is rejected with the
 * canonical message plus the underlying cause, instead of leaking a raw
 * internal error such as "Invalid path format".
 *
 * @param error - Original thrown value
 * @param targetPath - Path being checked when the error occurred
 * @returns The original error if already a deny, otherwise a wrapped deny
 */
function toAccessDenied(error: unknown, targetPath: string): Error {
  if (error instanceof Error && error.message.startsWith("Access denied:")) {
    return error
  }

  const reason = error instanceof Error ? error.message : String(error)
  return accessDeniedError(targetPath, `verification failed: ${reason}`)
}

/**
 * Extract path and type from tool arguments
 *
 * Maps OpenCode native tools to their path arguments and determines
 * if they operate on files or directories. This is critical for
 * proper ignore pattern matching (directories need trailing slash).
 *
 * Supported tools:
 * - File operations: read, write, edit (args.filePath)
 * - Search operations: glob, grep (args.path, defaults to ".")
 * - List operations: list (args.path, defaults to ".")
 *
 * @param tool - Tool name
 * @param args - Tool arguments object
 * @returns PathInfo with path and directory flag, or null if tool unsupported
 */
function extractPathFromTool(tool: string, args: Record<string, unknown>): PathInfo | null {
  // File operations - operate on individual files
  if (tool === "read") return args.filePath ? {path: args.filePath as string, isDirectory: false} : null
  if (tool === "write") return args.filePath ? {path: args.filePath as string, isDirectory: false} : null
  if (tool === "edit") return args.filePath ? {path: args.filePath as string, isDirectory: false} : null
  
  // Directory operations - search/list within directories
  // Default to "." (project root) if path not specified
  if (tool === "glob") return {path: (args.path as string) || ".", isDirectory: true}
  if (tool === "grep") return {path: (args.path as string) || ".", isDirectory: true}
  if (tool === "list") return {path: (args.path as string) || ".", isDirectory: true}
  
  // Unknown tool - no path checking needed
  return null
}

/**
 * OpenCode plugin to restrict AI access using .ignore patterns
 *
 * Intercepts native OpenCode tools (read, write, edit, glob, grep, list)
 * and blocks access to paths matching patterns in .ignore file.
 *
 * Features:
 * - Gitignore-style patterns via ignore library
 * - Graceful degradation if .ignore missing
 * - Project root (.) always accessible
 *
 * @example
 * // .ignore file
 * /secrets/**
 * *.key
 * !config.local.json
 *
 * @param context - OpenCode plugin context
 * @param context.directory - Project directory path
 * @param context.worktree - Git worktree path (preferred over directory)
 * @returns Plugin hooks object
 */
export const OpenCodeIgnore: Plugin = async ({project, client, $, directory, worktree}) => {
  // Resolve the root whose .ignore governs this session; never trust the
  // meaningless worktree="/" that opencode passes for non-git directories
  const projectRoot = await resolveIgnoreRoot(directory, worktree)

  return {
    /**
     * Hook that runs before any tool execution
     * Checks if tool's target path is blocked by ignore patterns
     * Fails closed: unexpected check errors reject the call as denied
     */
    "tool.execute.before": async ({tool}, {args}) => {
      const pathInfo = extractPathFromTool(tool, args)

      // Skip tools that don't operate on paths
      if (!pathInfo) return

      // Always allow project root to prevent blocking entire project
      if (pathInfo.path === ".") return

      try {
        // Check if path matches any ignore pattern
        if (await isPathBlocked(pathInfo.path, projectRoot, pathInfo.isDirectory)) {
          throw accessDeniedError(pathInfo.path)
        }
      } catch (error) {
        throw toAccessDenied(error, pathInfo.path)
      }
    },
    
    /**
     * Hook that runs after tool execution
     * Filters glob/grep results to remove blocked files
     */
    "tool.execute.after": async ({tool}, context) => {
      // Only process glob and grep tools
      if (tool !== "glob" && tool !== "grep") return context.output
      
      // Filter results to remove blocked files
      return await filterResults(tool, context.output, projectRoot)
    }
  }
}
