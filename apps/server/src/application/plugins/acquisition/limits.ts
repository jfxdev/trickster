const MIB = 1024 * 1024;

/** Compressed size of an archive, whatever its source. */
export const MAX_ARCHIVE_BYTES = 16 * MIB;
/** Everything the archive expands to, including what is not used. */
export const MAX_UNPACKED_BYTES = 64 * MIB;
export const MAX_ARCHIVE_ENTRIES = 1000;
/** Description of a package or release, as the source sends it. */
export const MAX_METADATA_BYTES = 2 * MIB;
/** From the first request until the package is handed to the plugin manager. */
export const ACQUISITION_TIMEOUT_MS = 120_000;
/** Archives are held in memory, so this bounds memory as well. */
export const MAX_CONCURRENT_ACQUISITIONS = 2;
