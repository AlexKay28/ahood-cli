import { runWorkerMain } from "./worker.js";

// The standalone process entry of the tracker worker (ahood#2143). It is what the stable copy under the
// tracker home runs, so it imports only the worker's own modules -- never ../index.js, which would drag in
// every command and the third-party packages the copy does not carry.
await runWorkerMain();
