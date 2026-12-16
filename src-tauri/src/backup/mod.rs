pub mod gdrive;
pub mod limits;
pub mod local;
pub mod manifest;
pub mod restore;

use manifest::{Manifest, ManifestFile, ManifestMissing, ManifestProject};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::CompressionMethod;
use zip::ZipWriter;

const LARGE_FILE_THRESHOLD: u64 = 4 * 1024 * 1024 * 1024; // 4 GiB
const AUDIO_EXTENSIONS: [&str; 7] = ["wav", "aif", "aiff", "mp3", "flac", "m4a", "ogg"];

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupResult {
    pub provider: String,
    pub destination: String,
    pub size_bytes: u64,
    pub checksum: String,
    pub status: String,
    pub missing_count: u32,
    pub manifest_json: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GDriveTokens {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: i64,
}

/// A project_files row selected for inclusion in a stage backup.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageFileInput {
    pub file_path: String,
    pub file_name: String,
    pub kind: String,
    pub export_type: Option<String>,
    pub version_label: String,
    pub is_final: bool,
}

/// Whether and how to include the samples a project references. `None` where
/// it's taken means "don't include samples".
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SampleOptions {
    /// Stop adding samples once their total would pass this many bytes; the
    /// rest are listed in `manifest.missing` as skipped. `None` = no limit.
    pub max_total_bytes: Option<u64>,
}

/// The manifest `stage` value for sample entries (and missing samples).
pub const SAMPLE_STAGE: &str = "sample";

/// Wraps a `Read` and feeds every chunk through a running SHA-256 digest, so a
/// file can be hashed while it streams into the zip (or out of it, during
/// restore) without a second read pass.
pub(crate) struct HashingReader<R: Read> {
    inner: R,
    hasher: Sha256,
}

impl<R: Read> HashingReader<R> {
    pub(crate) fn new(inner: R) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
        }
    }

    pub(crate) fn finish(self) -> String {
        hex::encode(self.hasher.finalize())
    }
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.hasher.update(&buf[..n]);
        Ok(n)
    }
}

fn sanitize(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// `Stored` for audio (already compressed or doesn't compress well); `Deflated`
/// for everything else (`.als`, sidecar XML/text, lyrics/tabs/todos).
fn compression_for(path: &Path) -> CompressionMethod {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if AUDIO_EXTENSIONS.contains(&ext.as_str()) {
        CompressionMethod::Stored
    } else {
        CompressionMethod::Deflated
    }
}

fn file_options(path: &Path, size_bytes: u64) -> SimpleFileOptions {
    let opts = SimpleFileOptions::default().compression_method(compression_for(path));
    if size_bytes >= LARGE_FILE_THRESHOLD {
        opts.large_file(true)
    } else {
        opts
    }
}

/// Returns a name unique within its directory, appending `_2`, `_3`, ... before
/// the extension on repeats. `dir_key` scopes the counter (e.g. one per `stages/<kind>/`).
fn dedup_name(used: &mut HashMap<String, u32>, dir_key: &str, name: &str) -> String {
    let key = format!("{dir_key}/{name}");
    let count = used.entry(key).or_insert(0);
    *count += 1;
    if *count == 1 {
        return name.to_string();
    }
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    match path.extension().and_then(|e| e.to_str()) {
        Some(ext) => format!("{stem}_{count}.{ext}"),
        None => format!("{stem}_{count}"),
    }
}

fn mtime_secs(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// The manifest fields that only apply to `project_files` stage entries —
/// grouped so `add_hashed_entry` stays under clippy's argument-count lint.
#[derive(Default)]
struct EntryMeta {
    stage: Option<String>,
    export_type: Option<String>,
    version_label: Option<String>,
    is_final: bool,
}

/// Streams `src` into the zip at `archive_path`, hashing it on the way, and
/// returns a manifest entry for it.
fn add_hashed_entry(
    zip: &mut ZipWriter<File>,
    archive_path: &str,
    original_path: &str,
    size_bytes: u64,
    meta: EntryMeta,
) -> Result<ManifestFile, String> {
    let opts = file_options(Path::new(archive_path), size_bytes);
    zip.start_file(archive_path, opts)
        .map_err(|e| e.to_string())?;
    let src = File::open(original_path).map_err(|e| format!("open {original_path}: {e}"))?;
    let mut hashing = HashingReader::new(src);
    std::io::copy(&mut hashing, zip).map_err(|e| e.to_string())?;
    let sha256 = hashing.finish();
    Ok(ManifestFile {
        archive_path: archive_path.to_string(),
        original_path: original_path.to_string(),
        stage: meta.stage,
        export_type: meta.export_type,
        version_label: meta.version_label,
        is_final: meta.is_final,
        size_bytes,
        sha256,
        mtime: mtime_secs(Path::new(original_path)),
    })
}

/// `zip_project_with_samples` without samples: the shorter form the tests use.
#[cfg(test)]
pub fn zip_project(
    als_path: &Path,
    title: &str,
    project_id: &str,
    lyrics: Option<&str>,
    tabs: Option<&str>,
    todos: Option<&str>,
    stage_files: &[StageFileInput],
) -> Result<(PathBuf, Manifest), String> {
    zip_project_with_samples(
        als_path,
        title,
        project_id,
        lyrics,
        tabs,
        todos,
        stage_files,
        None,
    )
}

/// Creates a manifest-based backup archive: the `.als` file, its `.dawmgr`
/// sidecar (if present), optional lyrics/tabs/todos text, the selected stage
/// files (each hashed while it streams in), and a `manifest.json` covering all
/// of the above. Files that are missing or unreadable are recorded in
/// `manifest.missing` instead of failing the whole backup.
///
/// When `samples` is `Some`, the audio files the project references are added
/// too: samples inside the project folder keep their relative path under
/// `project/`, so the restored folder opens in Live as-is; samples elsewhere go
/// to `samples/external/`. See `add_samples` for what is skipped.
///
/// The zip is placed in the system temp dir; the caller is responsible for cleanup.
#[allow(clippy::too_many_arguments)]
pub fn zip_project_with_samples(
    als_path: &Path,
    title: &str,
    project_id: &str,
    lyrics: Option<&str>,
    tabs: Option<&str>,
    todos: Option<&str>,
    stage_files: &[StageFileInput],
    samples: Option<&SampleOptions>,
) -> Result<(PathBuf, Manifest), String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let ts = now.as_secs();
    // Nanosecond precision (rather than seconds) avoids two backups started in
    // the same second colliding on the same temp file name.
    let zip_name = format!("{}_{}.zip", sanitize(title), now.as_nanos());
    let zip_path = std::env::temp_dir().join(&zip_name);

    let file = File::create(&zip_path).map_err(|e| format!("zip create: {e}"))?;
    let mut zip = ZipWriter::new(file);

    let mut files = Vec::new();
    let mut missing = Vec::new();

    // The project file itself
    let als_name = als_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("invalid project path")?;
    let als_archive_path = format!("project/{als_name}");
    let als_size = std::fs::metadata(als_path)
        .map_err(|e| format!("stat project: {e}"))?
        .len();
    files.push(add_hashed_entry(
        &mut zip,
        &als_archive_path,
        &als_path.to_string_lossy(),
        als_size,
        EntryMeta::default(),
    )?);

    // .dawmgr sidecar folder, if present
    let stem = als_path
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("invalid stem")?;
    let sidecar = als_path.with_file_name(format!("{stem}.dawmgr"));
    if sidecar.exists() {
        let base = als_path.parent().unwrap_or(Path::new("/"));
        for entry in WalkDir::new(&sidecar).into_iter().filter_map(|e| e.ok()) {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            let rel = p
                .strip_prefix(base)
                .unwrap_or(p)
                .to_string_lossy()
                .replace('\\', "/");
            let archive_path = format!("project/{rel}");
            let size = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
            files.push(add_hashed_entry(
                &mut zip,
                &archive_path,
                &p.to_string_lossy(),
                size,
                EntryMeta::default(),
            )?);
        }
    }

    // Lyrics/tabs/todos text, written directly from memory (not a path on disk,
    // so hashed by hand rather than through add_hashed_entry).
    for (name, content) in [
        ("lyrics.txt", lyrics),
        ("tabs.txt", tabs),
        ("todos.txt", todos),
    ] {
        if let Some(s) = content {
            if !s.trim().is_empty() {
                let archive_path = format!("text/{name}");
                let bytes = s.as_bytes();
                zip.start_file(&archive_path, SimpleFileOptions::default())
                    .map_err(|e| e.to_string())?;
                zip.write_all(bytes).map_err(|e| e.to_string())?;
                let sha256 = hex::encode(Sha256::digest(bytes));
                files.push(ManifestFile {
                    archive_path,
                    original_path: format!("db:{name}"),
                    stage: None,
                    export_type: None,
                    version_label: None,
                    is_final: false,
                    size_bytes: bytes.len() as u64,
                    sha256,
                    mtime: ts as i64,
                });
            }
        }
    }

    // Selected stage files from project_files
    let mut used_names: HashMap<String, u32> = HashMap::new();
    for sf in stage_files {
        let dir_key = format!("stages/{}", sf.kind);
        let unique_name = dedup_name(&mut used_names, &dir_key, &sf.file_name);
        let archive_path = format!("{dir_key}/{unique_name}");

        let size = match std::fs::metadata(&sf.file_path) {
            Ok(m) => m.len(),
            Err(e) => {
                missing.push(ManifestMissing {
                    original_path: sf.file_path.clone(),
                    stage: Some(sf.kind.clone()),
                    reason: e.to_string(),
                });
                continue;
            }
        };

        let meta = EntryMeta {
            stage: Some(sf.kind.clone()),
            export_type: sf.export_type.clone(),
            version_label: Some(sf.version_label.clone()),
            is_final: sf.is_final,
        };
        match add_hashed_entry(&mut zip, &archive_path, &sf.file_path, size, meta) {
            Ok(entry) => files.push(entry),
            Err(e) => missing.push(ManifestMissing {
                original_path: sf.file_path.clone(),
                stage: Some(sf.kind.clone()),
                reason: e,
            }),
        }
    }

    if let Some(opts) = samples {
        add_samples(
            &mut zip,
            als_path,
            opts,
            &mut files,
            &mut missing,
            &mut used_names,
        );
    }

    let manifest = Manifest {
        schema: 1,
        project: ManifestProject {
            id: project_id.to_string(),
            title: title.to_string(),
            als_path: als_path.to_string_lossy().into_owned(),
        },
        created_at: ts as i64,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        files,
        missing,
    };

    let manifest_json = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
    zip.start_file("manifest.json", SimpleFileOptions::default())
        .map_err(|e| e.to_string())?;
    zip.write_all(manifest_json.as_bytes())
        .map_err(|e| e.to_string())?;

    zip.finish().map_err(|e| e.to_string())?;
    Ok((zip_path, manifest))
}

fn is_audio_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn missing_sample(missing: &mut Vec<ManifestMissing>, original_path: &str, reason: &str) {
    missing.push(ManifestMissing {
        original_path: original_path.to_string(),
        stage: Some(SAMPLE_STAGE.to_string()),
        reason: reason.to_string(),
    });
}

/// Adds the samples an Ableton Set references. Only Ableton is supported (no
/// other DAW's sample list is parsed yet), so other projects get nothing.
/// Each sample that is referenced but not added goes into `missing`, which
/// makes the backup `partial`:
/// - network (UNC) paths: never probed, as in `inspect_media`
/// - samples not found on disk
/// - files that aren't audio (an `.als` from elsewhere can point anywhere, so
///   only audio extensions are ever copied into a backup)
/// - samples past `max_total_bytes`
fn add_samples(
    zip: &mut ZipWriter<File>,
    als_path: &Path,
    opts: &SampleOptions,
    files: &mut Vec<ManifestFile>,
    missing: &mut Vec<ManifestMissing>,
    used_names: &mut HashMap<String, u32>,
) {
    let is_als = als_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("als"));
    if !is_als {
        return;
    }
    let Some(refs) = crate::parser::ableton::collect_samples(als_path) else {
        missing_sample(
            missing,
            &als_path.to_string_lossy(),
            "could not read the project's sample list",
        );
        return;
    };

    let project_dir = als_path.parent().unwrap_or(Path::new("/"));
    let project_root = project_dir
        .canonicalize()
        .unwrap_or_else(|_| project_dir.to_path_buf());
    let sidecar_prefix = als_path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|stem| format!("{stem}.dawmgr/"));

    let mut added: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    let mut total: u64 = 0;

    for r in refs {
        if r.network {
            missing_sample(missing, &r.original, "network path; not backed up");
            continue;
        }
        let Some(found) = r.resolved else {
            missing_sample(missing, &r.original, "not found on disk");
            continue;
        };
        if !found.is_file() || !is_audio_file(&found) {
            missing_sample(missing, &r.original, "not an audio file; skipped");
            continue;
        }
        if !added.insert(found.clone()) {
            continue;
        }

        let rel = if r.external {
            None
        } else {
            found
                .strip_prefix(&project_root)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
        };
        // Already in the archive as part of the sidecar folder.
        if let (Some(rel), Some(prefix)) = (&rel, &sidecar_prefix) {
            if rel.starts_with(prefix.as_str()) {
                continue;
            }
        }

        let size = match std::fs::metadata(&found) {
            Ok(m) => m.len(),
            Err(e) => {
                missing_sample(missing, &r.original, &e.to_string());
                continue;
            }
        };
        if let Some(max) = opts.max_total_bytes {
            if total.saturating_add(size) > max {
                missing_sample(missing, &r.original, "skipped: over the sample size limit");
                continue;
            }
        }

        let archive_path = match rel {
            Some(rel) => format!("project/{rel}"),
            None => {
                let name = found
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("sample");
                let dir_key = "samples/external";
                format!("{dir_key}/{}", dedup_name(used_names, dir_key, name))
            }
        };
        let meta = EntryMeta {
            stage: Some(SAMPLE_STAGE.to_string()),
            ..EntryMeta::default()
        };
        match add_hashed_entry(zip, &archive_path, &found.to_string_lossy(), size, meta) {
            Ok(entry) => {
                total += size;
                files.push(entry);
            }
            Err(e) => missing_sample(missing, &r.original, &e),
        }
    }
}

pub fn checksum_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn write_file(dir: &Path, name: &str, contents: &[u8]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, contents).unwrap();
        path
    }

    #[test]
    fn hashing_reader_matches_direct_digest() {
        let data = b"the quick brown fox jumps over the lazy dog".repeat(100);
        let expected = hex::encode(Sha256::digest(&data));

        let mut reader = HashingReader::new(Cursor::new(data.clone()));
        let mut sink = Vec::new();
        std::io::copy(&mut reader, &mut sink).unwrap();

        assert_eq!(sink, data);
        assert_eq!(reader.finish(), expected);
    }

    #[test]
    fn compression_is_stored_for_audio_and_deflated_otherwise() {
        assert_eq!(
            compression_for(Path::new("x.wav")),
            CompressionMethod::Stored
        );
        assert_eq!(
            compression_for(Path::new("x.WAV")),
            CompressionMethod::Stored
        );
        assert_eq!(
            compression_for(Path::new("x.flac")),
            CompressionMethod::Stored
        );
        assert_eq!(
            compression_for(Path::new("x.als")),
            CompressionMethod::Deflated
        );
        assert_eq!(
            compression_for(Path::new("x.txt")),
            CompressionMethod::Deflated
        );
    }

    #[test]
    fn dedup_name_appends_suffix_on_repeat() {
        let mut used = HashMap::new();
        assert_eq!(dedup_name(&mut used, "stages/export", "mix.wav"), "mix.wav");
        assert_eq!(
            dedup_name(&mut used, "stages/export", "mix.wav"),
            "mix_2.wav"
        );
        assert_eq!(
            dedup_name(&mut used, "stages/export", "mix.wav"),
            "mix_3.wav"
        );
        // A different directory key does not share the counter.
        assert_eq!(
            dedup_name(&mut used, "stages/master_project", "mix.wav"),
            "mix.wav"
        );
    }

    #[test]
    fn zip_project_includes_stage_files_in_manifest() {
        let dir = tempfile::tempdir().unwrap();
        let als = write_file(dir.path(), "song.als", b"fake-als-bytes");
        let export = write_file(dir.path(), "song_final.wav", b"fake-wav-bytes");

        let stage_files = vec![StageFileInput {
            file_path: export.to_string_lossy().into_owned(),
            file_name: "song_final.wav".into(),
            kind: "export".into(),
            export_type: Some("mix".into()),
            version_label: "v3".into(),
            is_final: true,
        }];

        let (zip_path, manifest) =
            zip_project(&als, "Song", "proj-1", None, None, None, &stage_files).unwrap();

        assert!(zip_path.exists());
        assert!(!manifest.is_partial());
        assert_eq!(manifest.missing.len(), 0);

        let stage_entry = manifest
            .files
            .iter()
            .find(|f| f.archive_path == "stages/export/song_final.wav")
            .expect("stage file entry present");
        assert_eq!(stage_entry.stage, Some("export".into()));
        assert_eq!(stage_entry.export_type, Some("mix".into()));
        assert_eq!(stage_entry.version_label, Some("v3".into()));
        assert!(stage_entry.is_final);
        assert_eq!(
            stage_entry.sha256,
            hex::encode(Sha256::digest(b"fake-wav-bytes"))
        );

        assert!(manifest
            .files
            .iter()
            .any(|f| f.archive_path == "project/song.als"));

        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn zip_project_reports_missing_stage_file_as_partial() {
        let dir = tempfile::tempdir().unwrap();
        let als = write_file(dir.path(), "song.als", b"fake-als-bytes");
        let missing_path = dir.path().join("gone.wav");

        let stage_files = vec![StageFileInput {
            file_path: missing_path.to_string_lossy().into_owned(),
            file_name: "gone.wav".into(),
            kind: "export".into(),
            export_type: Some("stems".into()),
            version_label: "v1".into(),
            is_final: false,
        }];

        let (zip_path, manifest) =
            zip_project(&als, "Song", "proj-1", None, None, None, &stage_files).unwrap();

        assert!(manifest.is_partial());
        assert_eq!(manifest.missing.len(), 1);
        assert_eq!(
            manifest.missing[0].original_path,
            missing_path.to_string_lossy()
        );
        assert_eq!(manifest.missing[0].stage, Some("export".into()));
        assert!(!manifest
            .files
            .iter()
            .any(|f| f.archive_path.contains("gone.wav")));

        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn zip_project_dedupes_colliding_stage_file_names() {
        let dir = tempfile::tempdir().unwrap();
        let als = write_file(dir.path(), "song.als", b"fake-als-bytes");
        let sub_a = dir.path().join("a");
        let sub_b = dir.path().join("b");
        std::fs::create_dir_all(&sub_a).unwrap();
        std::fs::create_dir_all(&sub_b).unwrap();
        let export_a = write_file(&sub_a, "mix.wav", b"content-a");
        let export_b = write_file(&sub_b, "mix.wav", b"content-b-longer");

        let stage_files = vec![
            StageFileInput {
                file_path: export_a.to_string_lossy().into_owned(),
                file_name: "mix.wav".into(),
                kind: "export".into(),
                export_type: Some("mix".into()),
                version_label: "v1".into(),
                is_final: false,
            },
            StageFileInput {
                file_path: export_b.to_string_lossy().into_owned(),
                file_name: "mix.wav".into(),
                kind: "export".into(),
                export_type: Some("mix".into()),
                version_label: "v2".into(),
                is_final: true,
            },
        ];

        let (zip_path, manifest) =
            zip_project(&als, "Song", "proj-1", None, None, None, &stage_files).unwrap();

        let archive_paths: Vec<&str> = manifest
            .files
            .iter()
            .map(|f| f.archive_path.as_str())
            .collect();
        assert!(archive_paths.contains(&"stages/export/mix.wav"));
        assert!(archive_paths.contains(&"stages/export/mix_2.wav"));

        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn zip_project_never_includes_the_ai_trace_store() {
        // ai-traces.db (tracing T2, #90) lives in the Tauri app config dir, a
        // path that is never passed to zip_project — it only ever reads the
        // single .als path, its .dawmgr sidecar, and caller-supplied
        // StageFileInput rows. Simulate a real app config dir containing the
        // trace store sitting right next to (but not inside) the project
        // directory, and confirm it never ends up in the archive.
        let project_dir = tempfile::tempdir().unwrap();
        let als = write_file(project_dir.path(), "song.als", b"fake-als-bytes");

        let app_config_dir = tempfile::tempdir().unwrap();
        write_file(app_config_dir.path(), "ai-traces.db", b"fake-sqlite-bytes");

        // Even the .dawmgr sidecar (which IS walked recursively) must not
        // carry the trace store — no caller ever writes it there.
        let sidecar = project_dir.path().join("song.dawmgr");
        std::fs::create_dir_all(&sidecar).unwrap();
        write_file(&sidecar, "notes.txt", b"ordinary sidecar content");

        let stage_files = vec![]; // no caller ever passes trace-store rows
        let (zip_path, manifest) =
            zip_project(&als, "Song", "proj-1", None, None, None, &stage_files).unwrap();

        assert!(!manifest
            .files
            .iter()
            .any(|f| f.archive_path.contains("ai-traces")));

        let file = File::open(&zip_path).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        for i in 0..zip.len() {
            let entry = zip.by_index(i).unwrap();
            assert!(!entry.name().contains("ai-traces"));
        }

        let _ = std::fs::remove_file(&zip_path);
    }

    fn write_als(dir: &Path, name: &str, sample_refs: &[(&str, &str)]) -> PathBuf {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        let clips: String = sample_refs
            .iter()
            .map(|(abs, rel)| {
                format!(
                    r#"<AudioClip><SampleRef><FileRef><RelativePath Value="{rel}" /><Path Value="{abs}" /></FileRef></SampleRef></AudioClip>"#
                )
            })
            .collect();
        let xml = format!(
            r#"<?xml version="1.0"?><Ableton MajorVersion="11"><LiveSet>{clips}</LiveSet></Ableton>"#
        );
        let path = dir.join(name);
        let mut enc = GzEncoder::new(File::create(&path).unwrap(), Compression::default());
        enc.write_all(xml.as_bytes()).unwrap();
        enc.finish().unwrap();
        path
    }

    fn sample_entries(manifest: &Manifest) -> Vec<&ManifestFile> {
        manifest
            .files
            .iter()
            .filter(|f| f.stage.as_deref() == Some(SAMPLE_STAGE))
            .collect()
    }

    #[test]
    fn samples_are_left_out_unless_asked_for() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("Samples/Imported")).unwrap();
        write_file(&project.path().join("Samples/Imported"), "in.wav", b"in");
        let als = write_als(
            project.path(),
            "song.als",
            &[("", "Samples/Imported/in.wav")],
        );

        let (zip_path, manifest) =
            zip_project(&als, "Song", "proj-1", None, None, None, &[]).unwrap();
        assert!(sample_entries(&manifest).is_empty());
        assert!(!manifest.is_partial());
        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn samples_inside_outside_missing_and_non_audio() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("Samples/Imported")).unwrap();
        write_file(
            &project.path().join("Samples/Imported"),
            "in.wav",
            b"inside",
        );
        let elsewhere = tempfile::tempdir().unwrap();
        let outside = write_file(elsewhere.path(), "kick.aif", b"outside");
        let not_audio = write_file(elsewhere.path(), "secret.txt", b"nope");
        let als = write_als(
            project.path(),
            "song.als",
            &[
                ("/gone/elsewhere.wav", "Samples/Imported/in.wav"),
                (outside.to_str().unwrap(), ""),
                ("/definitely/missing.wav", ""),
                (not_audio.to_str().unwrap(), ""),
                (r"\\host\share\net.wav", ""),
            ],
        );

        let opts = SampleOptions::default();
        let (zip_path, manifest) =
            zip_project_with_samples(&als, "Song", "proj-1", None, None, None, &[], Some(&opts))
                .unwrap();

        let samples = sample_entries(&manifest);
        let paths: Vec<&str> = samples.iter().map(|f| f.archive_path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "project/Samples/Imported/in.wav",
                "samples/external/kick.aif"
            ]
        );
        assert_eq!(samples[0].sha256, hex::encode(Sha256::digest(b"inside")));

        assert!(manifest.is_partial());
        let reasons: Vec<(&str, &str)> = manifest
            .missing
            .iter()
            .map(|m| (m.original_path.as_str(), m.reason.as_str()))
            .collect();
        assert_eq!(
            reasons,
            vec![
                ("/definitely/missing.wav", "not found on disk"),
                (not_audio.to_str().unwrap(), "not an audio file; skipped"),
                (r"\\host\share\net.wav", "network path; not backed up"),
            ]
        );
        assert!(manifest
            .missing
            .iter()
            .all(|m| m.stage.as_deref() == Some(SAMPLE_STAGE)));

        // The zip really holds the bytes, and never the non-audio file.
        let mut zip = zip::ZipArchive::new(File::open(&zip_path).unwrap()).unwrap();
        let mut buf = String::new();
        zip.by_name("samples/external/kick.aif")
            .unwrap()
            .read_to_string(&mut buf)
            .unwrap();
        assert_eq!(buf, "outside");
        assert!(zip.by_name("samples/external/secret.txt").is_err());
        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn sample_size_limit_skips_what_does_not_fit() {
        let project = tempfile::tempdir().unwrap();
        let big = write_file(project.path(), "big.wav", &[0u8; 100]);
        let small = write_file(project.path(), "small.wav", &[0u8; 10]);
        let als = write_als(
            project.path(),
            "song.als",
            &[(big.to_str().unwrap(), ""), (small.to_str().unwrap(), "")],
        );

        let opts = SampleOptions {
            max_total_bytes: Some(50),
        };
        let (zip_path, manifest) =
            zip_project_with_samples(&als, "Song", "proj-1", None, None, None, &[], Some(&opts))
                .unwrap();

        let paths: Vec<&str> = sample_entries(&manifest)
            .iter()
            .map(|f| f.archive_path.as_str())
            .collect();
        assert_eq!(paths, vec!["project/small.wav"]);
        assert_eq!(manifest.missing.len(), 1);
        assert_eq!(
            manifest.missing[0].reason,
            "skipped: over the sample size limit"
        );
        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn unreadable_set_is_reported_and_non_ableton_projects_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let opts = SampleOptions::default();

        let broken = write_file(dir.path(), "broken.als", b"not gzip");
        let (zip_path, manifest) = zip_project_with_samples(
            &broken,
            "Song",
            "proj-1",
            None,
            None,
            None,
            &[],
            Some(&opts),
        )
        .unwrap();
        assert_eq!(manifest.missing.len(), 1);
        assert_eq!(
            manifest.missing[0].reason,
            "could not read the project's sample list"
        );
        let _ = std::fs::remove_file(&zip_path);

        let logic = write_file(dir.path(), "song.logicx", b"logic");
        let (zip_path, manifest) =
            zip_project_with_samples(&logic, "Song", "proj-1", None, None, None, &[], Some(&opts))
                .unwrap();
        assert!(manifest.missing.is_empty());
        assert!(sample_entries(&manifest).is_empty());
        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn restored_backup_puts_project_samples_back_beside_the_set() {
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(project.path().join("Samples/Recorded")).unwrap();
        write_file(&project.path().join("Samples/Recorded"), "vox.wav", b"vox");
        let als = write_als(
            project.path(),
            "song.als",
            &[("", "Samples/Recorded/vox.wav")],
        );

        let opts = SampleOptions::default();
        let (zip_path, _m) =
            zip_project_with_samples(&als, "Song", "proj-1", None, None, None, &[], Some(&opts))
                .unwrap();

        let dest = tempfile::tempdir().unwrap();
        let outcome = restore::restore_archive(&zip_path, dest.path(), |_, _, _| {}).unwrap();
        assert_eq!(outcome.mismatch_count + outcome.error_count, 0);
        assert!(dest.path().join("project/song.als").exists());
        assert_eq!(
            std::fs::read(dest.path().join("project/Samples/Recorded/vox.wav")).unwrap(),
            b"vox"
        );
        let _ = std::fs::remove_file(&zip_path);
    }

    #[test]
    fn checksum_file_matches_known_digest() {
        let dir = tempfile::tempdir().unwrap();
        let path = write_file(dir.path(), "data.bin", b"hello world");
        let expected = hex::encode(Sha256::digest(b"hello world"));
        assert_eq!(checksum_file(&path).unwrap(), expected);
    }
}
