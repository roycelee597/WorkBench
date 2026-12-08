use super::{EngineError, cs2::local_canonical};
use crate::module_runtime::{linked, ordinary_dir};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
};
use uuid::Uuid;

const IMPORTS: &str = "demo-imports";

pub(super) struct Directory(PathBuf);

impl Directory {
    pub(super) fn create(cache: &Path) -> Result<Arc<Self>, EngineError> {
        let failure = || EngineError::new("ARCHIVE_WRITE_FAILED", "无法创建录像解压缓存。");
        let cache = checked_cache(cache).ok_or_else(failure)?;
        let root = cache.join(IMPORTS);
        if let Err(error) = fs::create_dir(&root)
            && error.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(failure());
        }
        checked_root(&root).ok_or_else(failure)?;
        let path = root.join(Uuid::new_v4().simple().to_string());
        fs::create_dir(&path).map_err(|_| failure())?;
        Ok(Arc::new(Self(path)))
    }

    pub(super) fn path(&self) -> &Path {
        &self.0
    }

    pub(super) fn demo(&self) -> Option<PathBuf> {
        checked_import(&self.0)?;
        let demo = self.0.join("demo.dem");
        let metadata = fs::symlink_metadata(&demo).ok()?;
        if !metadata.is_file() || linked(&metadata) {
            return None;
        }
        (local_canonical(&demo)? == demo).then_some(demo)
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        remove(&self.0);
    }
}

pub(super) struct Import {
    pub archive_handle: String,
    pub archive_name: String,
    pub directory: Arc<Directory>,
}

fn checked_cache(cache: &Path) -> Option<PathBuf> {
    ordinary_dir(cache.parent()?.parent()?).ok()?;
    ordinary_dir(cache.parent()?).ok()?;
    ordinary_dir(cache).ok()?;
    local_canonical(cache)
}

fn checked_root(root: &Path) -> Option<()> {
    let cache = root.parent()?;
    if root.file_name()?.to_str()? != IMPORTS || checked_cache(cache)?.as_path() != cache {
        return None;
    }
    ordinary_dir(root).ok()?;
    (local_canonical(root)?.as_path() == root).then_some(())
}

fn checked_import(path: &Path) -> Option<()> {
    let name = path.file_name()?.to_str()?;
    if name.len() != 32
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        || Uuid::parse_str(name).ok()?.get_version_num() != 4
    {
        return None;
    }
    checked_root(path.parent()?)?;
    ordinary_dir(path).ok()?;
    (local_canonical(path)?.as_path() == path).then_some(())
}

fn remove(path: &Path) {
    if checked_import(path).is_some() {
        // 只递归删除宿主创建的 UUID 目录，remove_dir_all 不跟随目录内的链接。
        let _ = fs::remove_dir_all(path);
    }
}

pub(super) fn clean_stale(cache: &Path) {
    let Some(cache) = checked_cache(cache) else {
        return;
    };
    let root = cache.join(IMPORTS);
    if checked_root(&root).is_none() {
        return;
    }
    if let Ok(entries) = fs::read_dir(&root) {
        for entry in entries.flatten() {
            remove(&entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_removes_old_imports_and_preserves_other_cache_files() {
        let fixture = tempfile::tempdir().unwrap();
        let cache = fixture.path().join("modules/fixture/cache");
        fs::create_dir_all(&cache).unwrap();
        let stale = Directory::create(&cache).unwrap();
        let stale_path = stale.path().to_owned();
        fs::write(stale_path.join("demo.dem"), b"synthetic").unwrap();
        let foreign = stale_path.parent().unwrap().join("other");
        fs::create_dir(&foreign).unwrap();
        fs::write(cache.join("cache.txt"), b"synthetic").unwrap();
        clean_stale(&cache);
        assert!(!stale_path.exists());
        assert!(foreign.is_dir());
        assert!(cache.join("cache.txt").is_file());
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_refuses_a_linked_import_root() {
        let fixture = tempfile::tempdir().unwrap();
        let cache = fixture.path().join("modules/fixture/cache");
        fs::create_dir_all(&cache).unwrap();
        let outside = fixture.path().join("outside");
        let child = outside.join(Uuid::new_v4().simple().to_string());
        fs::create_dir_all(&child).unwrap();
        std::os::unix::fs::symlink(&outside, cache.join(IMPORTS)).unwrap();
        clean_stale(&cache);
        assert!(child.is_dir());
        assert!(Directory::create(&cache).is_err());
    }
}
