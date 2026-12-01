//! Size and count limits applied when reading backup archives, manifests,
//! and Drive downloads (#117 M2: "no zip-bomb or download limits"). These
//! are deliberately generous — DAW backups routinely include large
//! sample/audio files — but bound the worst case for a corrupt or hostile
//! archive instead of trusting an uncapped read.

/// Hard cap on `manifest.json` itself, enforced while reading it and before
/// it is ever handed to the JSON parser.
pub const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024; // 16 MiB

/// Hard cap on how many file entries a manifest may list.
pub const MAX_ARCHIVE_ENTRIES: usize = 50_000;

/// Hard cap on the sum of every entry's manifest `size_bytes`. Chosen to
/// comfortably cover large sample/stem libraries across many projects
/// backed up at once, while still rejecting a manifest that claims an
/// implausible (zip-bomb-shaped) amount of uncompressed data.
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 256 * 1024 * 1024 * 1024; // 256 GiB

/// Hard ceiling for a Drive download whose backup row has no recorded
/// `sizeBytes` (legacy row, or a null/zero value) — fail closed with a
/// fixed cap rather than downloading without any bound at all.
pub const FALLBACK_DOWNLOAD_CAP_BYTES: u64 = 8 * 1024 * 1024 * 1024; // 8 GiB

/// Extra bytes tolerated past a backup's recorded `sizeBytes` before a
/// Drive download is aborted — covers minor Drive metadata/encoding
/// overhead, not a meaningfully different file.
pub fn download_margin_bytes(expected: u64) -> u64 {
    (expected / 100).max(1024 * 1024) // max(1% of expected, 1 MiB)
}

/// Pure predicate the download loop checks after every chunk (and against
/// `Content-Length` up front): has more than the allowed amount been
/// written? `expected_size = None` means the backup row never recorded a
/// size, so fall back to `FALLBACK_DOWNLOAD_CAP_BYTES` instead of allowing
/// an unbounded download.
pub fn download_exceeds_cap(written: u64, expected_size: Option<u64>) -> bool {
    match expected_size {
        Some(expected) => written > expected.saturating_add(download_margin_bytes(expected)),
        None => written > FALLBACK_DOWNLOAD_CAP_BYTES,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_download_within_the_margin() {
        assert!(!download_exceeds_cap(1_000_000, Some(1_000_000)));
        assert!(!download_exceeds_cap(
            1_000_000 + download_margin_bytes(1_000_000),
            Some(1_000_000)
        ));
    }

    #[test]
    fn rejects_download_past_the_margin() {
        assert!(download_exceeds_cap(
            1_000_000 + download_margin_bytes(1_000_000) + 1,
            Some(1_000_000)
        ));
    }

    #[test]
    fn small_expected_sizes_still_get_the_1mib_floor() {
        // 1% of 1 KiB is tiny; the margin must still floor at 1 MiB.
        assert!(!download_exceeds_cap(1024 + 1024 * 1024, Some(1024)));
        assert!(download_exceeds_cap(1024 + 1024 * 1024 + 1, Some(1024)));
    }

    #[test]
    fn falls_back_to_the_hard_ceiling_when_size_is_unknown() {
        assert!(!download_exceeds_cap(FALLBACK_DOWNLOAD_CAP_BYTES, None));
        assert!(download_exceeds_cap(FALLBACK_DOWNLOAD_CAP_BYTES + 1, None));
    }
}
