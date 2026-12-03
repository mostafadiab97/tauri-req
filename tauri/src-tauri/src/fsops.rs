//! Files for the core: the operations reqochet's core uses from Node's `fs`, with Node's error codes
//! (ENOENT, EEXIST, EPERM, …) so the unchanged core code can react to them as before.
//! Every command checks that it was called by the hidden core web view, never by the screens.
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Debug, Serialize)]
pub struct FsErr {
    pub code: String,
    pub message: String,
}

pub type R<T> = Result<T, FsErr>;

pub fn denied() -> FsErr {
    FsErr { code: "EACCES".into(), message: "only the core may call this".into() }
}

/// Node's error code for an I/O error (the names the core checks: ENOENT, EEXIST, ENOTEMPTY, EPERM, EBUSY…).
pub fn node_code(e: &std::io::Error) -> &'static str {
    #[cfg(windows)]
    if let Some(raw) = e.raw_os_error() {
        return match raw {
            2 | 3 | 15 | 161 => "ENOENT",
            5 => "EPERM",
            32 | 33 => "EBUSY",
            80 | 183 => "EEXIST",
            145 => "ENOTEMPTY",
            267 => "ENOTDIR",
            17 => "EXDEV",
            112 => "ENOSPC",
            123 => "EINVAL",
            206 => "ENAMETOOLONG",
            _ => "EIO",
        };
    }
    #[cfg(unix)]
    if let Some(raw) = e.raw_os_error() {
        return match raw {
            1 => "EPERM",
            2 => "ENOENT",
            13 => "EACCES",
            16 => "EBUSY",
            17 => "EEXIST",
            18 => "EXDEV",
            20 => "ENOTDIR",
            21 => "EISDIR",
            22 => "EINVAL",
            28 => "ENOSPC",
            36 => "ENAMETOOLONG",
            39 => "ENOTEMPTY",
            _ => "EIO",
        };
    }
    match e.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        std::io::ErrorKind::AlreadyExists => "EEXIST",
        std::io::ErrorKind::PermissionDenied => "EPERM",
        _ => "EIO",
    }
}

pub fn err(e: std::io::Error, syscall: &str, path: &str) -> FsErr {
    let code = node_code(&e);
    FsErr { code: code.into(), message: format!("{code}: {e}, {syscall} '{path}'") }
}

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub kind: &'static str,
}

#[derive(Serialize)]
pub struct Stat {
    pub size: u64,
    #[serde(rename = "mtimeMs")]
    pub mtime_ms: f64,
    pub kind: &'static str,
}

fn kind_of(t: fs::FileType) -> &'static str {
    if t.is_symlink() {
        "symlink"
    } else if t.is_dir() {
        "dir"
    } else if t.is_file() {
        "file"
    } else {
        "other"
    }
}

pub fn read(path: &str) -> R<Vec<u8>> {
    fs::read(path).map_err(|e| err(e, "open", path))
}

/// Writes a file; `exclusive` = Node's flag 'wx' (fails when the file exists). The data is flushed to disk.
pub fn write(path: &str, data: &[u8], append: bool, exclusive: bool) -> R<()> {
    let mut o = fs::OpenOptions::new();
    if append {
        o.append(true).create(true);
    } else if exclusive {
        o.write(true).create_new(true);
    } else {
        o.write(true).create(true).truncate(true);
    }
    let mut f = o.open(path).map_err(|e| err(e, "open", path))?;
    // like Node's writeFile: written, not forced to disk (reqochet's atomic write = temp file + rename)
    f.write_all(data).map_err(|e| err(e, "write", path))

}

pub fn mkdir(path: &str, recursive: bool) -> R<Option<String>> {
    if recursive {
        // Node returns the first folder created (undefined when it existed)
        let mut first: Option<PathBuf> = None;
        let mut p = PathBuf::from(path);
        while !p.exists() {
            first = Some(p.clone());
            if !p.pop() {
                break;
            }
        }
        fs::create_dir_all(path).map_err(|e| err(e, "mkdir", path))?;
        Ok(first.map(|p| p.to_string_lossy().into_owned()))
    } else {
        fs::create_dir(path).map_err(|e| err(e, "mkdir", path))?;
        Ok(None)
    }
}

pub fn readdir(path: &str) -> R<Vec<Entry>> {
    let mut out = Vec::new();
    for d in fs::read_dir(path).map_err(|e| err(e, "scandir", path))? {
        let d = d.map_err(|e| err(e, "scandir", path))?;
        let kind = d.file_type().map(kind_of).unwrap_or("other");
        out.push(Entry { name: d.file_name().to_string_lossy().into_owned(), kind });
    }
    Ok(out)
}

/// A folder's entries with size, change time and kind in one call (re-sync: one call per folder instead of one status
/// check per file). The entry's own metadata does not follow links (lstat); on Windows it comes with the listing itself.
#[derive(Serialize)]
pub struct EntryStat {
    pub name: String,
    pub kind: &'static str,
    pub size: u64,
    #[serde(rename = "mtimeMs")]
    pub mtime_ms: f64,
}

pub fn readdir_stat(path: &str) -> R<Vec<EntryStat>> {
    let mut out = Vec::new();
    for d in fs::read_dir(path).map_err(|e| err(e, "scandir", path))? {
        let d = d.map_err(|e| err(e, "scandir", path))?;
        let Ok(m) = d.metadata() else { continue };
        let mtime_ms = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0);
        out.push(EntryStat { name: d.file_name().to_string_lossy().into_owned(), kind: kind_of(m.file_type()), size: m.len(), mtime_ms });
    }
    Ok(out)
}

pub fn stat(path: &str, link: bool) -> R<Stat> {
    let m = if link { fs::symlink_metadata(path) } else { fs::metadata(path) }.map_err(|e| err(e, if link { "lstat" } else { "stat" }, path))?;
    let mtime_ms = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    Ok(Stat { size: m.len(), mtime_ms, kind: kind_of(m.file_type()) })
}

pub fn rename(from: &str, to: &str) -> R<()> {
    fs::rename(from, to).map_err(|e| err(e, "rename", from))
}

pub fn rm(path: &str, recursive: bool, force: bool) -> R<()> {
    let m = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if force && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(err(e, "rm", path)),
    };
    let r = if m.is_dir() {
        if !recursive {
            return Err(FsErr { code: "ERR_FS_EISDIR".into(), message: format!("Path is a directory: rm returned EISDIR (is a directory) {path}") });
        }
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    r.map_err(|e| err(e, "rm", path))
}

pub fn rmdir(path: &str) -> R<()> {
    fs::remove_dir(path).map_err(|e| err(e, "rmdir", path))
}

pub fn copy(from: &str, to: &str, exclusive: bool) -> R<()> {
    if exclusive && Path::new(to).exists() {
        return Err(FsErr { code: "EEXIST".into(), message: format!("EEXIST: file already exists, copyfile '{from}' -> '{to}'") });
    }
    fs::copy(from, to).map(|_| ()).map_err(|e| err(e, "copyfile", from))
}

/// Recursive copy (Node's `cp` with force: false — existing files are kept).
pub fn cp(from: &str, to: &str, force: bool) -> R<()> {
    let m = fs::metadata(from).map_err(|e| err(e, "cp", from))?;
    if m.is_dir() {
        fs::create_dir_all(to).map_err(|e| err(e, "mkdir", to))?;
        for d in fs::read_dir(from).map_err(|e| err(e, "scandir", from))? {
            let d = d.map_err(|e| err(e, "scandir", from))?;
            let name = d.file_name();
            cp(&Path::new(from).join(&name).to_string_lossy(), &Path::new(to).join(&name).to_string_lossy(), force)?;
        }
        Ok(())
    } else if !force && Path::new(to).exists() {
        Ok(())
    } else {
        fs::copy(from, to).map(|_| ()).map_err(|e| err(e, "cp", from))
    }
}

pub fn mkdtemp(prefix: &str) -> R<String> {
    use rand::Rng;
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    for _ in 0..20 {
        let mut rng = rand::rng();
        let suffix: String = (0..6).map(|_| CHARS[rng.random_range(0..CHARS.len())] as char).collect();
        let p = format!("{prefix}{suffix}");
        match fs::create_dir(&p) {
            Ok(()) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(err(e, "mkdtemp", prefix)),
        }
    }
    Err(FsErr { code: "EEXIST".into(), message: format!("mkdtemp failed for {prefix}") })
}

/// reqochet's writeFileAtomic (src/modules/safe-files) in one call, same rules: write `<file>.<random>.tmp` in the same
/// folder (removed again if writing fails), then rename it over the target, retried with the given waits while the
/// error looks like a temporary Windows lock (EPERM, EBUSY, EACCES, EAGAIN, ENOTEMPTY). If the final rename fails the
/// temporary file is KEPT and the error names it, so nothing typed is lost.
pub fn atomic_write(path: &str, data: &[u8], mkdir_parent: bool, waits: &[u64]) -> R<()> {
    if mkdir_parent {
        if let Some(parent) = Path::new(path).parent() {
            fs::create_dir_all(parent).map_err(|e| err(e, "mkdir", &parent.to_string_lossy()))?;
        }
    }
    use rand::Rng;
    let suffix: String = (0..4).map(|_| format!("{:02x}", rand::rng().random::<u8>())).collect();
    let tmp = format!("{path}.{suffix}.tmp");
    if let Err(e) = write(&tmp, data, false, true) {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    let mut attempt = 0;
    loop {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let code = node_code(&e);
                let transient = matches!(code, "EPERM" | "EBUSY" | "EACCES" | "EAGAIN" | "ENOTEMPTY");
                match waits.get(attempt) {
                    Some(ms) if transient => {
                        std::thread::sleep(std::time::Duration::from_millis(*ms));
                        attempt += 1;
                    }
                    _ => {
                        let base = err(e, "rename", &tmp);
                        return Err(FsErr { code: base.code, message: format!("{} — the new content was kept in {tmp}", base.message) });
                    }
                }
            }
        }
    }
}

/// One request of the synchronous channel (the few `…Sync` calls of the core: existsSync, mkdirSync, the log file).
#[derive(Deserialize)]
pub struct SyncReq {
    pub op: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub to: String,
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub b64: bool,
    #[serde(default)]
    pub flag: bool,
}

pub fn sync_op(r: SyncReq) -> serde_json::Value {
    use serde_json::json;
    let b64 = base64::engine::general_purpose::STANDARD;
    let res: R<serde_json::Value> = (|| {
        Ok(match r.op.as_str() {
            "exists" => json!(Path::new(&r.path).exists()),
            "read" => {
                let bytes = read(&r.path)?;
                if r.b64 { json!(b64.encode(bytes)) } else { json!(String::from_utf8_lossy(&bytes)) }
            }
            "write" | "append" => {
                let bytes = if r.b64 { b64.decode(&r.data).unwrap_or_default() } else { r.data.clone().into_bytes() };
                write(&r.path, &bytes, r.op == "append", false)?;
                json!(null)
            }
            "mkdir" => json!(mkdir(&r.path, r.flag)?),
            "readdir" => json!(readdir(&r.path)?),
            "stat" => json!(stat(&r.path, r.flag)?),
            "rename" => {
                rename(&r.path, &r.to)?;
                json!(null)
            }
            "rm" => {
                rm(&r.path, r.flag, true)?;
                json!(null)
            }
            "mkdtemp" => json!(mkdtemp(&r.path)?),
            _ => return Err(FsErr { code: "EINVAL".into(), message: format!("unknown op {}", r.op) }),
        })
    })();
    match res {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "err": e }),
    }
}

/// One file call of a batch (the core's concurrent file calls, sent together — see app/shims/batch.ts).
#[derive(Deserialize)]
pub struct BatchOp {
    pub op: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub to: String,
    /// write: content, base64
    #[serde(default)]
    pub data: String,
    #[serde(default)]
    pub flag: String,
    #[serde(default)]
    pub recursive: bool,
    #[serde(default)]
    pub force: bool,
    /// atomic_write: create the parent folder first
    #[serde(default)]
    pub mkdir: bool,
    /// atomic_write: waits (ms) between rename attempts while Windows holds a lock
    #[serde(default)]
    pub waits: Vec<u64>,
}

fn one(o: &BatchOp) -> serde_json::Value {
    use serde_json::json;
    let b64 = base64::engine::general_purpose::STANDARD;
    let r: R<serde_json::Value> = (|| {
        Ok(match o.op.as_str() {
            "read" => json!(b64.encode(read(&o.path)?)),
            "write" => {
                let bytes = b64.decode(&o.data).unwrap_or_default();
                write(&o.path, &bytes, o.flag == "a", o.flag == "wx")?;
                json!(null)
            }
            "stat" => json!(stat(&o.path, false)?),
            "lstat" => json!(stat(&o.path, true)?),
            "readdir" => json!(readdir(&o.path)?),
            "readdir_stat" => json!(readdir_stat(&o.path)?),
            "atomic_write" => {
                atomic_write(&o.path, &b64.decode(&o.data).unwrap_or_default(), o.mkdir, &o.waits)?;
                json!(null)
            }
            "rename" => {
                rename(&o.path, &o.to)?;
                json!(null)
            }
            "rm" => {
                rm(&o.path, o.recursive, o.force)?;
                json!(null)
            }
            "mkdir" => json!(mkdir(&o.path, o.recursive)?),
            _ => return Err(FsErr { code: "EINVAL".into(), message: format!("unknown op {}", o.op) }),
        })
    })();
    match r {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "err": e }),
    }
}

/// Runs a batch on up to 8 threads (independent calls, as Node's thread pool would run them); results in order.
pub fn batch(ops: Vec<BatchOp>) -> Vec<serde_json::Value> {
    if ops.len() < 8 {
        return ops.iter().map(one).collect();
    }
    let chunk = ops.len().div_ceil(8);
    std::thread::scope(|s| {
        let parts: Vec<_> = ops.chunks(chunk).map(|c| s.spawn(move || c.iter().map(one).collect::<Vec<_>>())).collect();
        parts.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("rq-fsops-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn atomic_write_replaces_the_file_and_leaves_no_temporary_file() {
        let d = temp("aw");
        let f = d.join("sub").join("REQ-1.md");
        let p = f.to_string_lossy().to_string();
        atomic_write(&p, b"first", true, &[]).unwrap();
        atomic_write(&p, b"second", false, &[]).unwrap();
        assert_eq!(fs::read(&f).unwrap(), b"second");
        let left: Vec<_> = fs::read_dir(f.parent().unwrap()).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left.len(), 1, "only the file itself, no .tmp left: {left:?}");
    }

    #[test]
    fn atomic_write_without_the_folder_fails_and_leaves_nothing() {
        let d = temp("aw-missing");
        let p = d.join("missing").join("REQ-2.md").to_string_lossy().to_string();
        let e = atomic_write(&p, b"x", false, &[]).unwrap_err();
        assert_eq!(e.code, "ENOENT");
        assert!(!d.join("missing").exists());
    }

    #[test]
    fn a_failed_rename_keeps_the_content_and_names_the_temporary_file() {
        let d = temp("aw-keep");
        // the target is a non-empty folder: the rename cannot replace it
        let target = d.join("REQ-3.md");
        fs::create_dir_all(target.join("inside")).unwrap();
        let p = target.to_string_lossy().to_string();
        let e = atomic_write(&p, b"typed text", false, &[]).unwrap_err();
        assert!(e.message.contains("the new content was kept in"), "{}", e.message);
        let tmp = e.message.rsplit("kept in ").next().unwrap().to_string();
        assert_eq!(fs::read(&tmp).unwrap(), b"typed text");
    }
}
