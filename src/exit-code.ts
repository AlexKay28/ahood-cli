import { ApiError, NetworkError } from "./http.js";
import { NotInstalledError } from "./not-installed-error.js";
import { UsageError } from "./usage-error.js";

// A hung/black-holed connection throws undici's generic TypeError("fetch
// failed") -- http.ts wraps that into NetworkError so it gets its own exit
// code here, distinct from a server-returned ApiError. Kept in its own
// module (rather than inline in index.ts) so it's importable in tests
// without triggering index.ts's unconditional top-level main() call.
export function exitCodeFor(error: unknown): number {
  // A local validation failure (missing/malformed argument, bad flag value)
  // is exactly the "bad arguments" half of exit code 2's documented meaning
  // -- same code the server-rejected branch below already uses, so a caller
  // branching on exit code sees one consistent "fix your input" signal
  // regardless of whether the check ran locally or round-tripped to the
  // server (ahood-cli#80).
  if (error instanceof UsageError) return 2;
  // "Not found" is the same answer whether the registry or this machine was
  // asked: a script that named something absent gets 5 either way, instead of
  // the 0/1/2 the local case used to scatter across update/remove/pin
  // (ahood-cli#255).
  if (error instanceof NotInstalledError) return 5;
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return 4;
    if (error.status === 404) return 5;
    // A 5xx is an upstream/server-side failure, not something wrong with the
    // request -- previously fell through to 2 ("usage/validation error"),
    // which told scripts/agents to fix their input when the actual problem
    // was on the server (ahood-cli#31). Treated like a network/transport
    // failure (6) since neither is something retrying with different input
    // would fix.
    if (error.status >= 500) return 6;
    // ahood-cli#256: 429 (rate limited) and 408 (request timeout) are the two
    // 4xx statuses that say "nothing is wrong with what you sent, come back
    // later". Falling through to 2 told a script to fix its input and never
    // retry -- the opposite of what both statuses mean.
    if (error.status === 429 || error.status === 408) return 6;
    return 2;
  }
  if (error instanceof NetworkError) return 6;
  return 1;
}
