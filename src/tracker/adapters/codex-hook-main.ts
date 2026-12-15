import { runCodexHookMain } from "./codex-hook.js";

// The standalone entry of the Codex hook (ahood#2146): what the stable shim under the tracker home imports, from the
// copy under <tracker home>/runtime. It imports only the hook's own modules -- never ../../index.js, which would drag
// in every command and the third-party packages the copy does not carry.
await runCodexHookMain();
