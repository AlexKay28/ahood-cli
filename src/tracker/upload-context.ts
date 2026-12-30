import { CLI_VERSION } from "../version.js";

// What goes with every upload beside the events (ahood#2162 C4). The uploader sends this object, and `track connect` and
// `track preview` print it, so what is shown is what is sent.

export type UploadContext = { adapter_version: string; consent_version: string; platform?: string };

/** The first version of the sync consent that names the operating system family. */
const PLATFORM_CONSENT_VERSION = 2;

/** The operating system family: never a release, an architecture or a name. WSL reports itself as linux. */
export function platformFamily(platform: string = process.platform): "darwin" | "linux" | "win32" | "other" {
  return platform === "darwin" || platform === "linux" || platform === "win32" ? platform : "other";
}

/** The context an upload carries under sync consent `consentVersion`; an older consent leaves the platform out. */
export function uploadContext(consentVersion: number): UploadContext {
  const context: UploadContext = { adapter_version: `cli-${CLI_VERSION}`, consent_version: `sync-${consentVersion}` };
  if (consentVersion >= PLATFORM_CONSENT_VERSION) context.platform = platformFamily();
  return context;
}

/** Everything an upload carries beside its events, for the field lists: the two ids are new random strings. */
export const uploadFields = (consentVersion: number): Record<string, string> => ({ batch_id: "random", connection_id: "random", ...uploadContext(consentVersion) });

/** `batch_id (random), adapter_version (cli-1.0.4), ...`. */
export const describeUploadFields = (fields: Record<string, string>): string =>
  Object.entries(fields)
    .map(([field, value]) => `${field} (${value})`)
    .join(", ");
