import { createRegistryRepository } from "@openez-graph/db";

import { DEFAULT_MAX_CODE_FILE_BYTES, DEFAULT_MAX_FILE_BYTES } from "./source-lines";

/** Registry setting that overrides DEFAULT_MAX_FILE_BYTES; invalid values are ignored. */
export const MAX_FILE_BYTES_SETTING = "index.max_file_bytes";
/** Registry setting that overrides DEFAULT_MAX_CODE_FILE_BYTES; invalid values are ignored. */
export const MAX_CODE_FILE_BYTES_SETTING = "index.max_code_file_bytes";

type SettingReader = Pick<ReturnType<typeof createRegistryRepository>, "getSetting">;

async function readByteSetting(registry: SettingReader, key: string, fallback: number) {
  try {
    const raw = (await registry.getSetting(key))?.trim();
    if (raw && /^\d+$/.test(raw)) {
      const value = Number(raw);
      if (Number.isSafeInteger(value) && value > 0) return value;
    }
  } catch {
    // Fall back to the default when the registry cannot be read.
  }
  return fallback;
}

/**
 * The general file size limit. No indexed file is larger, so it is also the limit for reading
 * indexed source back at query time (the code limit is never above it).
 */
export async function resolveMaxFileBytes(
  registry: SettingReader = createRegistryRepository(),
): Promise<number> {
  return readByteSetting(registry, MAX_FILE_BYTES_SETTING, DEFAULT_MAX_FILE_BYTES);
}

export async function resolveMaxCodeFileBytes(
  registry: SettingReader = createRegistryRepository(),
): Promise<number> {
  return readByteSetting(registry, MAX_CODE_FILE_BYTES_SETTING, DEFAULT_MAX_CODE_FILE_BYTES);
}

export interface FileSizeLimits {
  maxFileBytes: number;
  maxCodeFileBytes: number;
}

export async function resolveFileSizeLimits(
  registry: SettingReader = createRegistryRepository(),
): Promise<FileSizeLimits> {
  return {
    maxFileBytes: await resolveMaxFileBytes(registry),
    maxCodeFileBytes: await resolveMaxCodeFileBytes(registry),
  };
}
