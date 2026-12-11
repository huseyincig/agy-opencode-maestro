/**
 * Returns a process environment copy with GIT_OPTIONAL_LOCKS=0 for read-only
 * git inspection commands so concurrent workers or host tools never contend
 * on `.git/index.lock`.
 */
export function readonlyGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, GIT_OPTIONAL_LOCKS: "0" };
}
