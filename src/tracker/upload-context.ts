import { CLI_VERSION } from "../version.js";

// What goes with every upload beside the events (ahood#2162 C4). The uploader sends this object, and `track connect` and
// `track preview` print it, so what is shown is what is sent.

export type UploadContext = { adapter_version: string; platform?: string };

/** The first version of the sync consent that names the operating system family. */
const PLATFORM_CONSENT_VERSION = 2;

/** The operating system family: never a release, an architecture or a name. WSL reports itself as linux. */
export function platformFamily(platform: string = process.platform): "darwin" | "linux" | "win32" | "other" {
  return platform === "darwin" || platform === "linux" || platform === "win32" ? platform : "other";
}

/** The context an upload carries under sync consent `consentVersion`; an older consent leaves the platform out. */
export function uploadContext(consentVersion: number): UploadContext {
  const context: UploadContext = { adapter_version: `cli-${CLI_VERSION}` };
  if (consentVersion >= PLATFORM_CONSENT_VERSION) context.platform = platformFamily();
  return context;
}

/** `adapter_version (cli-1.0.4), platform (linux)`, for the field lists. */
export const describeUploadContext = (context: UploadContext): string =>
  Object.entries(context)
    .map(([field, value]) => `${field} (${value})`)
    .join(", ");
