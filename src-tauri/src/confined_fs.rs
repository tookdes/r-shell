use std::path::{Path, PathBuf};

/// Validates a POSIX-style remote relative path (used to construct a remote
/// path under `remote_root`).
///
/// Only enforces remote path-structure safety (no empty string, no leading `/`,
/// no NUL bytes, no empty segments, and no `.` or `..` traversal segments) so
/// valid POSIX remote filenames (including names with `:` or Windows device
/// names) remain addressable on the remote side while local naming rules are
/// enforced at save time on `destination_relative_path`.
pub(crate) fn validate_remote_relative_path(remote_relative_path: &str) -> Result<(), String> {
    if remote_relative_path.is_empty()
        || remote_relative_path.starts_with('/')
        || remote_relative_path.contains('\0')
    {
        return Err(format!(
            "Unsafe remote relative path: {}",
            remote_relative_path
        ));
    }

    for segment in remote_relative_path.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(format!(
                "Unsafe remote relative path: {}",
                remote_relative_path
            ));
        }
    }

    Ok(())
}

/// Returns `true` if `segment` matches a Windows reserved DOS device name
/// (e.g. `CON`, `PRN`, `AUX`, `NUL`, `COM1`..`COM9`, `LPT1`..`LPT9`, including
/// superscript digits and any extension or trailing spaces/dots before `.`).
fn is_windows_reserved_device_name(segment: &str) -> bool {
    let trimmed = segment.trim_end_matches([' ', '.']);
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "COM¹"
            | "COM²"
            | "COM³"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "LPT¹"
            | "LPT²"
            | "LPT³"
    )
}

/// Validates a single local path segment at save time against cross-platform
/// local naming rules (POSIX + Windows).
pub(crate) fn validate_local_path_segment(segment: &str) -> Result<(), String> {
    if segment.is_empty() || segment == "." || segment == ".." {
        return Err(format!("Unsafe local path segment: {:?}", segment));
    }

    if segment.contains('/') || segment.contains('\\') || segment.contains('\0') {
        return Err(format!("Unsafe local path segment: {:?}", segment));
    }

    // Reject colons (covers Windows drive prefixes like `C:foo` and NTFS
    // Alternate Data Streams like `file.txt:stream` / `:$DATA`), Windows
    // reserved characters, and ASCII control characters.
    if segment.bytes().any(|b| b < 0x20)
        || segment
            .chars()
            .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return Err(format!("Unsafe local path segment: {:?}", segment));
    }

    // Windows silently strips trailing dots and spaces, which can collide with
    // reserved device names or alter the intended destination name.
    if segment.ends_with('.') || segment.ends_with(' ') {
        return Err(format!("Unsafe local path segment: {:?}", segment));
    }

    if is_windows_reserved_device_name(segment) {
        return Err(format!(
            "Unsafe local path segment (reserved device name): {:?}",
            segment
        ));
    }

    Ok(())
}

/// Validates a portable (`/`-separated) local relative destination path at save
/// time and returns its validated segments.
pub(crate) fn validate_local_relative_path(relative_path: &str) -> Result<Vec<String>, String> {
    if relative_path.is_empty()
        || relative_path.starts_with('/')
        || relative_path.starts_with('\\')
        || relative_path.contains('\\')
        || relative_path.contains('\0')
    {
        return Err(format!("Unsafe local relative path: {}", relative_path));
    }

    let mut segments = Vec::new();
    for segment in relative_path.split('/') {
        validate_local_path_segment(segment).map_err(|_| {
            format!(
                "Unsafe local relative path '{}': invalid segment {:?}",
                relative_path, segment
            )
        })?;
        segments.push(segment.to_string());
    }

    if segments.is_empty() {
        return Err(format!("Unsafe local relative path: {}", relative_path));
    }

    Ok(segments)
}

/// An opened local destination root directory handle.
///
/// Opening fails closed if the destination root is not absolute, does not
/// exist, cannot be canonicalized, or is not a directory. All subsequent
/// directory and file creations are executed relative to this opened directory
/// handle, preventing path-traversal and TOCTOU symlink-escape attacks.
pub struct ConfinedDir {
    #[cfg(unix)]
    fd: std::os::fd::OwnedFd,
    #[cfg(windows)]
    handle: std::fs::File,
}

impl ConfinedDir {
    /// Opens `destination_root` as a confined root directory handle.
    /// Fails closed on any invalid, relative, non-existent, or non-directory root.
    pub fn open(destination_root: &Path) -> Result<Self, String> {
        if !destination_root.is_absolute() {
            return Err("Destination root must be absolute".to_string());
        }

        let canonical_root = std::fs::canonicalize(destination_root).map_err(|e| {
            format!(
                "Failed to resolve destination root '{}': {}",
                destination_root.display(),
                e
            )
        })?;

        Self::open_canonical(&canonical_root)
    }

    #[cfg(unix)]
    fn open_canonical(canonical_root: &Path) -> Result<Self, String> {
        use std::ffi::CString;
        use std::os::fd::FromRawFd;
        use std::os::unix::ffi::OsStrExt;

        let c_path = CString::new(canonical_root.as_os_str().as_bytes()).map_err(|_| {
            format!(
                "Destination root contains interior NUL byte: {}",
                canonical_root.display()
            )
        })?;

        let fd = unsafe {
            libc::open(
                c_path.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(format!(
                "Failed to open destination root directory '{}': {}",
                canonical_root.display(),
                std::io::Error::last_os_error()
            ));
        }

        let owned = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
        Ok(Self { fd: owned })
    }

    #[cfg(windows)]
    fn open_canonical(canonical_root: &Path) -> Result<Self, String> {
        use std::os::windows::fs::OpenOptionsExt;

        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

        let handle = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(canonical_root)
            .map_err(|e| {
                format!(
                    "Failed to open destination root directory '{}': {}",
                    canonical_root.display(),
                    e
                )
            })?;

        let meta = handle.metadata().map_err(|e| {
            format!(
                "Failed to inspect destination root directory '{}': {}",
                canonical_root.display(),
                e
            )
        })?;
        if !meta.is_dir() {
            return Err(format!(
                "Destination root is not a directory: {}",
                canonical_root.display()
            ));
        }

        Ok(Self { handle })
    }

    /// Creates all directories in `relative_path` relative to this opened
    /// destination root directory handle, rejecting any symlink or unsafe name.
    pub fn create_dir_all(&self, relative_path: &str) -> Result<(), String> {
        let segments = validate_local_relative_path(relative_path)?;
        self.ensure_dir_segments(&segments).map(|_| ())
    }

    #[cfg(unix)]
    fn open_sub_dir_nofollow(
        parent_fd: std::os::fd::RawFd,
        segment: &str,
    ) -> Result<std::os::fd::OwnedFd, std::io::Error> {
        use std::ffi::CString;
        use std::os::fd::FromRawFd;

        let c_seg = CString::new(segment)
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "NUL in segment"))?;
        let fd = unsafe {
            libc::openat(
                parent_fd,
                c_seg.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) })
        }
    }

    #[cfg(unix)]
    fn ensure_sub_dir_nofollow(
        parent_fd: std::os::fd::RawFd,
        segment: &str,
    ) -> Result<std::os::fd::OwnedFd, String> {
        use std::ffi::CString;

        match Self::open_sub_dir_nofollow(parent_fd, segment) {
            Ok(fd) => Ok(fd),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let c_seg = CString::new(segment).map_err(|_| {
                    format!(
                        "Unsafe local directory segment (interior NUL): {:?}",
                        segment
                    )
                })?;
                let rc = unsafe { libc::mkdirat(parent_fd, c_seg.as_ptr(), 0o777) };
                if rc < 0 {
                    let mkdir_err = std::io::Error::last_os_error();
                    if mkdir_err.kind() != std::io::ErrorKind::AlreadyExists {
                        return Err(format!(
                            "Failed to create confined directory '{}': {}",
                            segment, mkdir_err
                        ));
                    }
                }
                Self::open_sub_dir_nofollow(parent_fd, segment).map_err(|err| {
                    format!("Failed to open confined directory '{}': {}", segment, err)
                })
            }
            Err(e) => Err(format!(
                "Failed to open confined directory '{}': {}",
                segment, e
            )),
        }
    }

    #[cfg(unix)]
    fn ensure_dir_segments(
        &self,
        segments: &[String],
    ) -> Result<Option<std::os::fd::OwnedFd>, String> {
        use std::os::fd::AsRawFd;

        let mut current: Option<std::os::fd::OwnedFd> = None;
        for segment in segments {
            let parent_fd = current
                .as_ref()
                .map(|fd| fd.as_raw_fd())
                .unwrap_or_else(|| self.fd.as_raw_fd());
            let next = Self::ensure_sub_dir_nofollow(parent_fd, segment)?;
            current = Some(next);
        }
        Ok(current)
    }

    #[cfg(unix)]
    fn create_file_segments(&self, segments: &[String]) -> Result<std::fs::File, String> {
        use std::ffi::CString;
        use std::os::fd::{AsRawFd, FromRawFd};

        let (file_name, parent_segments) = segments
            .split_last()
            .ok_or_else(|| "Empty local destination path".to_string())?;

        let parent_guard = self.ensure_dir_segments(parent_segments)?;
        let parent_fd = parent_guard
            .as_ref()
            .map(|fd| fd.as_raw_fd())
            .unwrap_or_else(|| self.fd.as_raw_fd());

        let c_name = CString::new(file_name.as_str())
            .map_err(|_| format!("Unsafe local filename (interior NUL): {:?}", file_name))?;
        let fd = unsafe {
            libc::openat(
                parent_fd,
                c_name.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o666 as libc::c_uint,
            )
        };
        if fd < 0 {
            return Err(format!(
                "Failed to create confined file '{}': {}",
                file_name,
                std::io::Error::last_os_error()
            ));
        }

        let owned = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
        Ok(std::fs::File::from(owned))
    }

    #[cfg(windows)]
    fn get_final_path_by_handle(file: &std::fs::File) -> Result<PathBuf, String> {
        use std::ffi::OsString;
        use std::os::windows::ffi::OsStringExt;
        use std::os::windows::io::AsRawHandle;

        extern "system" {
            fn GetFinalPathNameByHandleW(
                hFile: *mut std::ffi::c_void,
                lpszFilePath: *mut u16,
                cchFilePath: u32,
                dwFlags: u32,
            ) -> u32;
        }

        let handle = file.as_raw_handle();
        let mut buf = vec![0u16; 512];
        loop {
            let len =
                unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, 0) };
            if len == 0 {
                return Err(format!(
                    "Failed to resolve handle final path: {}",
                    std::io::Error::last_os_error()
                ));
            }
            if (len as usize) < buf.len() {
                buf.truncate(len as usize);
                return Ok(PathBuf::from(OsString::from_wide(&buf)));
            }
            buf.resize(len as usize + 1, 0);
        }
    }

    #[cfg(windows)]
    fn ensure_sub_dir_nofollow(
        parent: &std::fs::File,
        segment: &str,
    ) -> Result<std::fs::File, String> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

        let parent_path = Self::get_final_path_by_handle(parent)?;
        let child_path = parent_path.join(segment);

        if let Err(e) = std::fs::create_dir(&child_path) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(format!(
                    "Failed to create confined directory '{}': {}",
                    segment, e
                ));
            }
        }

        let child = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&child_path)
            .map_err(|e| format!("Failed to open confined directory '{}': {}", segment, e))?;

        let meta = child
            .metadata()
            .map_err(|e| format!("Failed to inspect confined directory '{}': {}", segment, e))?;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!(
                "Confined directory segment '{}' is a symlink or reparse point",
                segment
            ));
        }
        if !meta.is_dir() {
            return Err(format!(
                "Confined directory segment '{}' is not a directory",
                segment
            ));
        }

        let child_final = Self::get_final_path_by_handle(&child)?;
        if !child_final.starts_with(&parent_path) || child_final == parent_path {
            return Err(format!(
                "Confined directory segment '{}' escaped parent directory",
                segment
            ));
        }

        Ok(child)
    }

    #[cfg(windows)]
    fn ensure_dir_segments(&self, segments: &[String]) -> Result<Option<std::fs::File>, String> {
        let mut current: Option<std::fs::File> = None;
        for segment in segments {
            let parent = current.as_ref().unwrap_or(&self.handle);
            let next = Self::ensure_sub_dir_nofollow(parent, segment)?;
            current = Some(next);
        }
        Ok(current)
    }

    #[cfg(windows)]
    fn create_file_segments(&self, segments: &[String]) -> Result<std::fs::File, String> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};

        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

        let (file_name, parent_segments) = segments
            .split_last()
            .ok_or_else(|| "Empty local destination path".to_string())?;

        let parent_guard = self.ensure_dir_segments(parent_segments)?;
        let parent = parent_guard.as_ref().unwrap_or(&self.handle);
        let parent_path = Self::get_final_path_by_handle(parent)?;
        let root_path = Self::get_final_path_by_handle(&self.handle)?;
        let file_path = parent_path.join(file_name);

        // Open without truncating first so we never truncate a symlink/reparse
        // point or any target outside the opened root directory.
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&file_path)
            .map_err(|e| format!("Failed to create confined file '{}': {}", file_name, e))?;

        let meta = file
            .metadata()
            .map_err(|e| format!("Failed to inspect confined file '{}': {}", file_name, e))?;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!(
                "Confined destination '{}' is a symlink or reparse point",
                file_name
            ));
        }
        if meta.is_dir() {
            return Err(format!(
                "Confined destination '{}' is a directory",
                file_name
            ));
        }

        let file_final = Self::get_final_path_by_handle(&file)?;
        if !file_final.starts_with(&root_path) || file_final == root_path {
            return Err(format!(
                "Confined destination '{}' escaped destination root",
                file_name
            ));
        }

        file.set_len(0)
            .map_err(|e| format!("Failed to truncate confined file '{}': {}", file_name, e))?;
        Ok(file)
    }
}

/// A validated, handle-anchored destination for a confined file download.
///
/// Holds the opened destination root directory handle and validated local
/// relative path segments so that opening/creating the output file at write
/// time (after async remote open) stays strictly confined to the opened
/// destination directory.
pub struct ConfinedDestination {
    root: ConfinedDir,
    segments: Vec<String>,
}

impl ConfinedDestination {
    /// Opens `destination_root` (failing closed if invalid) and validates
    /// `destination_relative_path` against local naming rules.
    pub fn open(destination_root: &Path, destination_relative_path: &str) -> Result<Self, String> {
        let segments = validate_local_relative_path(destination_relative_path)?;
        let root = ConfinedDir::open(destination_root)?;
        Ok(Self { root, segments })
    }

    /// Creates/truncates the destination file relative to the opened root
    /// directory handle, rejecting any symlink or reparse point along the path.
    pub async fn create_file(self) -> anyhow::Result<tokio::fs::File> {
        let std_file =
            tokio::task::spawn_blocking(move || self.root.create_file_segments(&self.segments))
                .await
                .map_err(|e| anyhow::anyhow!("Confined file creation task failed: {}", e))?
                .map_err(anyhow::Error::msg)?;
        Ok(tokio::fs::File::from_std(std_file))
    }
}

/// Target for local file writes during remote downloads.
pub enum LocalDownloadTarget {
    /// Explicit user-selected OS save-dialog path (unconfined).
    DirectPath(PathBuf),
    /// Confined destination anchored to an opened root directory handle.
    Confined(ConfinedDestination),
}

impl LocalDownloadTarget {
    /// Opens/creates the local output file for writing.
    pub async fn create_file(self) -> anyhow::Result<tokio::fs::File> {
        match self {
            Self::DirectPath(path) => tokio::fs::File::create(&path).await.map_err(|e| {
                anyhow::anyhow!("Failed to create local file '{}': {}", path.display(), e)
            }),
            Self::Confined(dest) => dest.create_file().await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn remote_relative_path_allows_valid_posix_names_and_rejects_traversal() {
        for safe in [
            "report.txt",
            "nested/子目录/report 1.txt",
            "C:notes.txt",
            "CON.txt",
            "foo:bar",
            "archive.tar.gz",
            "..hidden",
            "report..txt",
        ] {
            assert!(
                validate_remote_relative_path(safe).is_ok(),
                "valid POSIX remote path should be allowed: {safe:?}"
            );
        }

        for unsafe_path in [
            "",
            ".",
            "..",
            "/etc/passwd",
            "../escape.txt",
            "nested/../../escape.txt",
            "nested//file.txt",
            "nested/./file.txt",
            "bad\0name.txt",
        ] {
            assert!(
                validate_remote_relative_path(unsafe_path).is_err(),
                "unsafe remote path should be rejected: {unsafe_path:?}"
            );
        }
    }

    #[test]
    fn local_relative_path_rejects_traversal_windows_devices_streams_and_invalid_chars() {
        let unsafe_paths = [
            "",
            ".",
            "..",
            "../escape.txt",
            "nested/../../escape.txt",
            "/absolute.txt",
            "\\absolute.txt",
            "nested//file.txt",
            "nested/./file.txt",
            "C:/escape.txt",
            "C:\\escape.txt",
            "C:evil.txt",
            "\\\\server\\share\\escape.txt",
            "nested\\..\\escape.txt",
            "bad\0name.txt",
            // NTFS Alternate Data Streams / colons
            "file.txt:stream",
            "file.txt:$DATA",
            ":hidden",
            "nested/foo:bar.txt",
            // Windows reserved device names (bare, with extension, case-insensitive, trailing spaces)
            "CON",
            "con",
            "PRN",
            "AUX",
            "NUL",
            "COM1",
            "com9",
            "LPT1",
            "lpt9",
            "con.txt",
            "NUL.tar.gz",
            "aux .txt",
            "nested/CON.log",
            "nested/COM3/file.txt",
            // Trailing dots / spaces
            "trailing.",
            "trailing ",
            "nested/dir./file.txt",
            // Windows reserved characters and control characters
            "bad<name.txt",
            "bad>name.txt",
            "bad\"name.txt",
            "bad|name.txt",
            "bad?name.txt",
            "bad*name.txt",
            "bad\x01name.txt",
        ];

        for path in unsafe_paths {
            assert!(
                validate_local_relative_path(path).is_err(),
                "unsafe local relative path should be rejected: {path:?}"
            );
        }

        let valid_paths = [
            "report.txt",
            "report..txt",
            "..hidden",
            "nested/v1..2.txt",
            "子目录/report 1.txt",
            "archive.tar.gz",
            "console.txt",
            "my-com10.log",
            "my report (final).pdf",
        ];

        for path in valid_paths {
            assert!(
                validate_local_relative_path(path).is_ok(),
                "valid local relative path should be accepted: {path:?}"
            );
        }
    }

    #[test]
    fn confined_dir_fails_closed_on_invalid_roots() {
        let dir = TempDir::new().unwrap();

        // Relative root
        assert!(ConfinedDir::open(Path::new("relative-root")).is_err());

        // Non-existent root
        let missing = dir.path().join("does-not-exist");
        assert!(ConfinedDir::open(&missing).is_err());
        assert!(ConfinedDestination::open(&missing, "file.txt").is_err());

        // File instead of directory
        let file_root = dir.path().join("not-a-dir.txt");
        fs::write(&file_root, "hello").unwrap();
        assert!(ConfinedDir::open(&file_root).is_err());
        assert!(ConfinedDestination::open(&file_root, "file.txt").is_err());

        // Dangling symlink as root
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let dangling = dir.path().join("dangling-root");
            symlink(dir.path().join("missing-target"), &dangling).unwrap();
            assert!(ConfinedDir::open(&dangling).is_err());
        }
    }

    #[tokio::test]
    async fn confined_destination_writes_inside_root() {
        let dir = TempDir::new().unwrap();
        let dest = ConfinedDestination::open(dir.path(), "子目录/report 1.txt").unwrap();
        let mut file = dest.create_file().await.unwrap();
        file.write_all(b"confined payload").await.unwrap();
        file.flush().await.unwrap();

        let written = fs::read_to_string(dir.path().join("子目录").join("report 1.txt")).unwrap();
        assert_eq!(written, "confined payload");
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn confined_destination_blocks_symlinks_and_toctou_swaps() {
        use std::os::unix::fs::symlink;

        let outer = TempDir::new().unwrap();
        let dest_root = outer.path().join("downloads");
        let outside_dir = outer.path().join("outside");
        fs::create_dir_all(&dest_root).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();
        let outside_file = outside_dir.join("secret.txt");
        fs::write(&outside_file, "ORIGINAL_SECRET").unwrap();

        // 1. Existing directory symlink pointing outside
        symlink(&outside_dir, dest_root.join("escape_dir")).unwrap();
        let dest = ConfinedDestination::open(&dest_root, "escape_dir/pwn.txt").unwrap();
        assert!(dest.create_file().await.is_err());
        assert!(!outside_dir.join("pwn.txt").exists());

        // 2. Existing file symlink pointing outside
        symlink(&outside_file, dest_root.join("escape_file.txt")).unwrap();
        let dest = ConfinedDestination::open(&dest_root, "escape_file.txt").unwrap();
        assert!(dest.create_file().await.is_err());
        assert_eq!(
            fs::read_to_string(&outside_file).unwrap(),
            "ORIGINAL_SECRET"
        );

        // 3. Existing dangling symlink pointing outside
        symlink(
            outside_dir.join("dangling_new.txt"),
            dest_root.join("dangling_escape.txt"),
        )
        .unwrap();
        let dest = ConfinedDestination::open(&dest_root, "dangling_escape.txt").unwrap();
        assert!(dest.create_file().await.is_err());
        assert!(!outside_dir.join("dangling_new.txt").exists());

        // 4. TOCTOU race: destination is opened cleanly before async work, then
        //    an attacker swaps the subdirectory for a symlink before write time.
        let sub_dir = dest_root.join("race_sub");
        fs::create_dir_all(&sub_dir).unwrap();
        let dest = ConfinedDestination::open(&dest_root, "race_sub/secret.txt").unwrap();
        fs::remove_dir(&sub_dir).unwrap();
        symlink(&outside_dir, &sub_dir).unwrap();
        assert!(dest.create_file().await.is_err());
        assert_eq!(
            fs::read_to_string(&outside_file).unwrap(),
            "ORIGINAL_SECRET"
        );

        // 5. TOCTOU race on final file component
        let dest = ConfinedDestination::open(&dest_root, "race_file.txt").unwrap();
        symlink(&outside_file, dest_root.join("race_file.txt")).unwrap();
        assert!(dest.create_file().await.is_err());
        assert_eq!(
            fs::read_to_string(&outside_file).unwrap(),
            "ORIGINAL_SECRET"
        );

        // 6. Directory creation also rejects symlinks
        let confined_dir = ConfinedDir::open(&dest_root).unwrap();
        assert!(confined_dir.create_dir_all("escape_dir/nested").is_err());
        assert!(!outside_dir.join("nested").exists());
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn confined_destination_stays_anchored_if_root_is_renamed() {
        let outer = TempDir::new().unwrap();
        let original_root = outer.path().join("downloads");
        let renamed_root = outer.path().join("downloads_moved");
        let decoy_root = outer.path().join("downloads");
        fs::create_dir_all(&original_root).unwrap();

        let dest = ConfinedDestination::open(&original_root, "anchored.txt").unwrap();

        // Move the original directory and place a decoy directory at the old pathname.
        fs::rename(&original_root, &renamed_root).unwrap();
        fs::create_dir_all(&decoy_root).unwrap();

        let mut file = dest.create_file().await.unwrap();
        file.write_all(b"anchored").await.unwrap();
        file.flush().await.unwrap();

        // Write landed inside the originally opened directory, NOT the decoy!
        assert_eq!(
            fs::read_to_string(renamed_root.join("anchored.txt")).unwrap(),
            "anchored"
        );
        assert!(!decoy_root.join("anchored.txt").exists());
    }
}
