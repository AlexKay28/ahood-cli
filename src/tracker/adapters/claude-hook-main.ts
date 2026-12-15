import { runClaudeHookMain } from "./claude-hook.js";

// The standalone entry of the Claude Code hook (ahood#2141): what the stable shim under the tracker home imports,
// from the copy under <tracker home>/runtime. It imports only the hook's own modules -- never ../../index.js, which
// would drag in every command and the third-party packages the copy does not carry.
await runClaudeHookMain();
