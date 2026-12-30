#[cfg(windows)]
use super::manifest::ARGUS_ID;
use super::{
    archive::{
        StagedPackage, bundled_version, linked, module_file, ordinary_dir, stage_official_package,
        verify_engine,
    },
    manifest::{CORE_ID, Credential, FINANCE_ID, Manifest, OFFICIAL_IDS, valid_id},
    official::{
        LegacyFinancePaths, OfficialModuleDescriptor, delete_legacy_finance_token, descriptor,
    },
};
use semver::Version;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const MAX_STORAGE: u64 = 10 * 1024 * 1024;
const MAX_RECORD: u64 = 256 * 1024;
const PREVIEW_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const RECORD: &str = ".installed.json";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Installed {
    manifest: Manifest,
    grants: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    official_migration: Option<u8>,
}

#[derive(Clone)]
pub struct ActiveModule {
    pub manifest: Manifest,
    pub grants: Vec<String>,
    pub install_dir: PathBuf,
    pub data_dir: PathBuf,
    pub cache_dir: PathBuf,
    token: String,
    official_migration: Option<u8>,
}

#[derive(Debug, Serialize)]
pub struct ModuleRecord {
    manifest: Manifest,
    grants: Vec<String>,
    url: String,
}

impl ModuleRecord {
    pub(super) fn id(&self) -> &str {
        &self.manifest.id
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleList {
    modules: Vec<ModuleRecord>,
    pending: Vec<String>,
    official_errors: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub struct Preview {
    ticket: String,
    manifest: Manifest,
}

struct PendingPackage {
    ticket: String,
    expires_at: Instant,
    staged: StagedPackage,
    official_migration: Option<u8>,
}

#[derive(Default)]
pub struct ModuleState(Mutex<Option<ModuleStore>>);

pub struct ModuleStore {
    root: PathBuf,
    identifier: String,
    host_version: String,
    active: BTreeMap<String, ActiveModule>,
    pending: BTreeMap<String, Manifest>,
    preview: Option<PendingPackage>,
    legacy_finance: Option<LegacyFinancePaths>,
    official_errors: BTreeMap<String, String>,
}

impl ActiveModule {
    fn new(root: &Path, record: Installed) -> Result<Self, String> {
        let directory = root.join(&record.manifest.id);
        ordinary_dir(&directory)?;
        let install_dir = directory.join(&record.manifest.version);
        ordinary_dir(&install_dir)?;
        Ok(Self {
            manifest: record.manifest,
            grants: record.grants,
            install_dir,
            data_dir: directory.join("data"),
            cache_dir: directory.join("cache"),
            token: Uuid::new_v4().simple().to_string(),
            official_migration: record.official_migration,
        })
    }

    pub fn origin_path(&self) -> String {
        if cfg!(any(windows, target_os = "android")) {
            format!(
                "http://wbpkg.localhost/{}/{}/",
                self.manifest.id, self.token
            )
        } else {
            format!("wbpkg://{}/{}/", self.manifest.id, self.token)
        }
    }

    fn record(&self) -> ModuleRecord {
        ModuleRecord {
            manifest: self.manifest.clone(),
            grants: self.grants.clone(),
            url: format!("{}{}", self.origin_path(), self.manifest.entry),
        }
    }

    pub fn asset(&self, token: &str, relative: &str) -> Result<PathBuf, String> {
        if self.token != token
            || self
                .manifest
                .engine
                .as_ref()
                .is_some_and(|e| e.path.eq_ignore_ascii_case(relative))
        {
            return Err("模块资源不可用".into());
        }
        ordinary_dir(self.install_dir.parent().ok_or("模块目录无效")?)?;
        module_file(&self.install_dir, relative)
    }

    pub fn ensure_runtime_dirs(&self) -> Result<(), String> {
        ordinary_dir(self.install_dir.parent().ok_or("模块目录无效")?)?;
        ensure_dir(&self.data_dir)?;
        ensure_dir(&self.cache_dir)
    }

    #[cfg(windows)]
    pub(crate) fn supports_monitor_history(&self) -> bool {
        self.manifest.id == ARGUS_ID
            && self.official_migration.is_some()
            && Version::parse(&self.manifest.version)
                .is_ok_and(|version| version >= Version::new(0, 2, 0))
    }

    pub(crate) fn supports_monitor_session(&self) -> bool {
        self.manifest.id == ARGUS_ID
            && self.official_migration.is_some()
            && Version::parse(&self.manifest.version)
                .is_ok_and(|version| version >= Version::new(0, 4, 0))
    }

    pub(crate) fn supports_monitor_lists(&self) -> bool {
        self.manifest.id == ARGUS_ID
            && self.official_migration.is_some()
            && Version::parse(&self.manifest.version)
                .is_ok_and(|version| version >= Version::new(0, 5, 0))
    }

    pub(crate) fn supports_disk_service(&self) -> bool {
        self.supports_monitor_lists()
            && Version::parse(&self.manifest.version)
                .is_ok_and(|version| version >= Version::new(0, 7, 0))
    }

    #[cfg(any(windows, test))]
    pub(crate) fn monitor_history_path(&self) -> Result<PathBuf, String> {
        // 校验从模块数据目录到当前实例的本机数据目录，拒绝重解析点。
        for directory in self.data_dir.ancestors().take(4) {
            ordinary_dir(directory)?;
        }
        for name in [
            "history.sqlite",
            "history.sqlite-wal",
            "history.sqlite-shm",
            "history.sqlite-journal",
        ] {
            match fs::symlink_metadata(self.data_dir.join(name)) {
                Ok(metadata) if metadata.is_file() && !linked(&metadata) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                _ => return Err("系统监控历史库必须使用模块内的普通文件".into()),
            }
        }
        Ok(self.data_dir.join("history.sqlite"))
    }
}

fn ensure_dir(path: &Path) -> Result<(), String> {
    match fs::create_dir(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => ordinary_dir(path),
        Err(_) => Err("无法建立模块目录".into()),
    }
}

pub(crate) fn read_json<T: DeserializeOwned>(path: &Path, limit: u64) -> Result<Option<T>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && !linked(&metadata) && metadata.len() <= limit => {}
        Ok(_) => return Err("模块状态文件不是普通文件或大小超限".into()),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取模块状态文件".into()),
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|_| "无法打开模块状态文件")?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取模块状态文件")?;
    if bytes.len() as u64 > limit {
        return Err("模块状态文件大小超限".into());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "模块状态不是有效 JSON".into())
}

pub(crate) fn write_json(path: &Path, value: &impl Serialize, limit: u64) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "无法编码模块状态")?;
    if bytes.len() as u64 > limit {
        return Err(if limit == MAX_STORAGE {
            "模块 storage 超过 10 MiB"
        } else {
            "模块状态文件大小超限"
        }
        .into());
    }
    let parent = path.parent().ok_or("模块状态目录无效")?;
    ordinary_dir(parent)?;
    let mut file = NamedTempFile::new_in(parent).map_err(|_| "无法创建模块状态临时文件")?;
    file.write_all(&bytes)
        .and_then(|()| file.as_file().sync_all())
        .map_err(|_| "无法写入模块状态")?;
    file.persist(path).map_err(|_| "无法提交模块状态")?;
    Ok(())
}

fn remove_file(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err("无法清理模块状态文件".into()),
    }
}

fn remove_dir(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Ok(metadata) if metadata.is_dir() && !linked(&metadata) => {
            fs::remove_dir_all(path).map_err(|_| "无法清理模块目录，可能仍有文件在使用".into())
        }
        _ => Err("拒绝清理异常模块目录".into()),
    }
}

fn delete_credential(identifier: &str, id: &str, credential: &Credential) -> Result<(), String> {
    let target = format!(
        "{identifier}:module:{id}:{}:{}",
        credential.service, credential.account
    );
    let entry = keyring::Entry::new_with_target(&target, &credential.service, &credential.account)
        .map_err(|_| "无法定位模块凭据")?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("无法删除模块凭据".into()),
    }
}

impl ModuleState {
    pub(super) fn initialize(
        &self,
        root: PathBuf,
        identifier: String,
        host_version: String,
        legacy_finance: Option<LegacyFinancePaths>,
    ) -> Result<(), String> {
        let mut store = ModuleStore::new(root, identifier, host_version)?;
        store.legacy_finance = legacy_finance;
        store.resume_native();
        *self.0.lock().map_err(|_| "模块运行时不可用")? = Some(store);
        Ok(())
    }

    pub fn lock(&self) -> Result<MutexGuard<'_, Option<ModuleStore>>, String> {
        self.0.lock().map_err(|_| "模块运行时不可用".into())
    }

    pub fn with_store<T>(
        &self,
        action: impl FnOnce(&mut ModuleStore) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self.lock()?;
        action(guard.as_mut().ok_or("模块运行时未初始化")?)
    }

    pub fn with_active<T>(
        &self,
        id: &str,
        permission: &str,
        action: impl FnOnce(&ActiveModule) -> Result<T, String>,
    ) -> Result<T, String> {
        self.with_store(|store| {
            let module = store.active(id)?;
            if !module.grants.iter().any(|grant| grant == permission) {
                return Err("模块权限未授予或已撤销".into());
            }
            action(module)
        })
    }
}

impl ModuleStore {
    fn new(root: PathBuf, identifier: String, host_version: String) -> Result<Self, String> {
        ensure_dir(&root)?;
        let mut store = Self {
            root,
            identifier,
            host_version,
            active: BTreeMap::new(),
            pending: BTreeMap::new(),
            preview: None,
            legacy_finance: None,
            official_errors: BTreeMap::new(),
        };
        ensure_dir(&store.journal_dir())?;
        // 上次应用退出时遗留的未确认包没有生效，可以直接丢弃。
        remove_dir(&store.staging_dir())?;
        ensure_dir(&store.staging_dir())?;
        for item in fs::read_dir(store.journal_dir()).map_err(|_| "无法读取模块卸载日志")?
        {
            let entry = item.map_err(|_| "无法读取模块卸载日志")?;
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                continue;
            }
            if let Some(mut manifest) = read_json::<Manifest>(&path, MAX_RECORD)? {
                manifest.discard_legacy_icon_path();
                manifest.validate(&store.host_version)?;
                if path.file_stem().and_then(|stem| stem.to_str()) != Some(&manifest.id) {
                    return Err("模块卸载日志 ID 不匹配".into());
                }
                store.pending.insert(manifest.id.clone(), manifest);
            }
        }
        for item in fs::read_dir(&store.root).map_err(|_| "无法读取模块目录")? {
            let path = item.map_err(|_| "无法读取模块目录")?.path();
            let Some(id) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if !valid_id(id) || id == CORE_ID || store.pending.contains_key(id) {
                continue;
            }
            match store.load_active(&path, id) {
                Ok(Some(module)) => {
                    store.active.insert(id.to_owned(), module);
                }
                Ok(None) => {}
                Err(error) => eprintln!("模块 {id} 未加载：{error}"),
            }
        }
        Ok(store)
    }

    fn load_active(&self, directory: &Path, id: &str) -> Result<Option<ActiveModule>, String> {
        ordinary_dir(directory)?;
        let Some(mut record) = read_json::<Installed>(&directory.join(RECORD), MAX_RECORD)? else {
            return Ok(None);
        };
        record.manifest.discard_legacy_icon_path();
        record.manifest.validate(&self.host_version)?;
        if record.manifest.id != id
            || record.official_migration != descriptor(id).map(|official| official.migration)
            || (OFFICIAL_IDS.contains(&id) && record.official_migration.is_none())
            || record
                .grants
                .iter()
                .any(|p| !record.manifest.permissions.contains(p))
        {
            return Err("已安装模块清单或授权不一致".into());
        }
        ActiveModule::new(&self.root, record).map(Some)
    }

    pub fn staging_dir(&self) -> PathBuf {
        self.root.join(".staging")
    }
    pub fn host_version(&self) -> &str {
        &self.host_version
    }
    fn journal_dir(&self) -> PathBuf {
        self.root.join(".removing")
    }
    fn journal(&self, id: &str) -> PathBuf {
        self.journal_dir().join(format!("{id}.json"))
    }

    fn uninstall_choice(&self, id: &str) -> PathBuf {
        self.root.join(format!(".uninstalled-{id}.json"))
    }

    pub(super) fn ensure_official(
        &mut self,
        official: &OfficialModuleDescriptor,
        startup: bool,
        package_path: impl FnOnce() -> Result<PathBuf, String>,
    ) -> Result<Option<ModuleRecord>, String> {
        let previous = self.active.get(official.id).cloned();
        if let Some(active) = &previous
            && (!startup || !official.upgrades)
        {
            return Ok(Some(active.record()));
        }
        if self.pending.contains_key(official.id) {
            return if startup {
                Ok(None)
            } else {
                Err("请先完成官方模块卸载".into())
            };
        }
        if startup
            && previous.is_none()
            && read_json::<bool>(&self.uninstall_choice(official.id), MAX_RECORD)?.unwrap_or(false)
        {
            return Ok(None);
        }
        let result = (|| {
            let path = package_path()?;
            if let Some(active) = &previous {
                let installed =
                    Version::parse(&active.manifest.version).map_err(|_| "已安装的模块版本无效")?;
                let offered = bundled_version(&path, &self.host_version, official.id)?;
                if !offered.cmp_precedence(&installed).is_gt() {
                    return Ok(active.record());
                }
                let staged = self.verified_official_package(official, &path)?;
                if Version::parse(&staged.manifest.version)
                    .is_ok_and(|version| version.cmp_precedence(&installed).is_gt())
                {
                    return self.publish_upgrade(staged, active);
                }
                return Err("附带的模块包在更新时发生变化".into());
            }
            let staged = self.verified_official_package(official, &path)?;
            self.publish(staged, Some(official.migration))
        })();
        match result {
            Ok(record) => {
                self.finish_official_install(official.id);
                Ok(Some(record))
            }
            Err(error) => {
                self.official_errors
                    .insert(official.id.into(), error.clone());
                Err(error)
            }
        }
    }

    fn verified_official_package(
        &self,
        official: &OfficialModuleDescriptor,
        path: &Path,
    ) -> Result<StagedPackage, String> {
        let staged =
            stage_official_package(path, &self.staging_dir(), &self.host_version, official.id)?;
        if staged
            .manifest
            .engine
            .as_ref()
            .is_none_or(|engine| engine.concurrency != 1)
            || official
                .required_permissions
                .iter()
                .any(|permission| !staged.manifest.permissions.iter().any(|p| p == permission))
        {
            return Err("附带的官方模块缺少引擎声明或权限".into());
        }
        Ok(staged)
    }

    fn finish_official_install(&mut self, id: &str) {
        self.official_errors.remove(id);
        // 发布已经完成。若删除标记失败，重启仍以已安装记录为准。
        if let Err(error) = remove_file(&self.uninstall_choice(id)) {
            eprintln!("模块 {id} 已安装，无法清理旧卸载标记：{error}");
        }
    }

    fn publish_upgrade(
        &mut self,
        staged: StagedPackage,
        previous: &ActiveModule,
    ) -> Result<ModuleRecord, String> {
        let manifest = staged.manifest;
        let directory = self.root.join(&manifest.id);
        ordinary_dir(&directory)?;
        let destination = directory.join(&manifest.version);
        // 只清理上次未提交的新版本目录。数据、缓存和旧版本入口仍可用。
        remove_dir(&destination)?;
        fs::rename(staged.dir.path().join(&manifest.version), &destination)
            .map_err(|_| "无法发布模块新版本")?;
        let record = Installed {
            grants: previous
                .grants
                .iter()
                .filter(|grant| manifest.permissions.contains(grant))
                .cloned()
                .collect(),
            manifest,
            official_migration: previous.official_migration,
        };
        let module = ActiveModule::new(&self.root, record.clone())?;
        // 记录原子替换后，重启使用新版本。私有数据目录继续原样使用。
        write_json(&directory.join(RECORD), &record, MAX_RECORD)?;
        let result = module.record();
        let id = module.manifest.id.clone();
        self.active.insert(id.clone(), module);
        if let Err(error) = remove_dir(&previous.install_dir) {
            eprintln!("模块 {id} 已更新，旧版本目录将在卸载时清理：{error}");
        }
        Ok(result)
    }

    pub fn active(&self, id: &str) -> Result<&ActiveModule, String> {
        ordinary_dir(&self.root)?;
        self.active
            .get(id)
            .ok_or_else(|| "模块未安装或正在清理".into())
    }

    pub fn list(&mut self) -> ModuleList {
        if self
            .preview
            .as_ref()
            .is_some_and(|preview| preview.expires_at <= Instant::now())
        {
            self.preview = None;
        }
        ModuleList {
            modules: self.active.values().map(ActiveModule::record).collect(),
            pending: self.pending.keys().cloned().collect(),
            official_errors: self.official_errors.clone(),
        }
    }

    pub fn preview(&mut self, staged: StagedPackage) -> Result<Preview, String> {
        self.store_preview(staged, None)
    }

    pub(super) fn preview_official(
        &mut self,
        official: &OfficialModuleDescriptor,
        path: &Path,
    ) -> Result<Preview, String> {
        let staged = self.verified_official_package(official, path)?;
        self.store_preview(staged, Some(official.migration))
    }

    fn store_preview(
        &mut self,
        staged: StagedPackage,
        official_migration: Option<u8>,
    ) -> Result<Preview, String> {
        let id = &staged.manifest.id;
        if self.active.contains_key(id)
            || self.pending.contains_key(id)
            || self.root.join(id).exists()
        {
            return Err("同 ID 模块已安装或正在清理，请先完成卸载".into());
        }
        let ticket = Uuid::new_v4().simple().to_string();
        let manifest = staged.manifest.clone();
        self.preview = Some(PendingPackage {
            ticket: ticket.clone(),
            expires_at: Instant::now() + PREVIEW_TIMEOUT,
            staged,
            official_migration,
        });
        Ok(Preview { ticket, manifest })
    }

    pub fn discard(&mut self, ticket: &str) {
        if self
            .preview
            .as_ref()
            .is_some_and(|preview| preview.ticket == ticket)
        {
            self.preview = None;
        }
    }

    pub fn install(&mut self, ticket: &str) -> Result<ModuleRecord, String> {
        if self
            .preview
            .as_ref()
            .is_none_or(|current| current.ticket != ticket || current.expires_at <= Instant::now())
        {
            return Err("模块安装确认已失效，请重新选择包".into());
        }
        let current = self.preview.take().ok_or("模块安装确认不存在")?;
        let record = self.publish(current.staged, current.official_migration)?;
        if current.official_migration.is_some() {
            self.finish_official_install(&record.manifest.id);
        }
        Ok(record)
    }

    fn publish(
        &mut self,
        staged: StagedPackage,
        official_migration: Option<u8>,
    ) -> Result<ModuleRecord, String> {
        let manifest = staged.manifest;
        if OFFICIAL_IDS.contains(&manifest.id.as_str()) && official_migration.is_none() {
            return Err("官方模块只能从安装包附带资源安装".into());
        }
        let destination = self.root.join(&manifest.id);
        if self.active.contains_key(&manifest.id)
            || self.pending.contains_key(&manifest.id)
            || destination.exists()
        {
            return Err("模块 ID 已占用或正在清理".into());
        }
        ordinary_dir(&self.root)?;
        ordinary_dir(&self.staging_dir())?;
        let install_dir = staged.dir.path().join(&manifest.version);
        module_file(&install_dir, &manifest.entry)?;
        if let Some(engine) = &manifest.engine {
            verify_engine(&install_dir, engine)?;
        }
        let record = Installed {
            grants: manifest.permissions.clone(),
            manifest,
            official_migration,
        };
        write_json(&staged.dir.path().join(RECORD), &record, MAX_RECORD)?;
        fs::rename(staged.dir.path(), &destination).map_err(|_| "无法原子发布模块目录")?;
        let module = ActiveModule::new(&self.root, record)?;
        let result = module.record();
        self.active.insert(module.manifest.id.clone(), module);
        Ok(result)
    }

    pub fn mark_uninstall(&mut self, id: &str) -> Result<bool, String> {
        if id == CORE_ID {
            return Err("综合工作台属于核心，只能隐藏".into());
        }
        if !valid_id(id) {
            return Err("模块 ID 无效".into());
        }
        if self.pending.contains_key(id) {
            return Ok(true);
        }
        let Some(active) = self.active.get(id) else {
            return Ok(false);
        };
        let manifest = active.manifest.clone();
        ordinary_dir(&self.root)?;
        write_json(&self.journal(id), &manifest, MAX_RECORD)?;
        self.pending.insert(id.to_owned(), manifest);
        self.active.remove(id);
        Ok(true)
    }

    pub fn cleanup_native(&self, id: &str) -> Result<(), String> {
        self.cleanup_with(id, delete_credential, delete_legacy_finance_token)
    }

    fn cleanup_with(
        &self,
        id: &str,
        delete: impl Fn(&str, &str, &Credential) -> Result<(), String>,
        delete_finance: impl Fn(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        if let Some(manifest) = self.pending.get(id) {
            ordinary_dir(&self.root)?;
            for credential in &manifest.uninstall.credentials {
                delete(&self.identifier, id, credential)?;
            }
            if id == FINANCE_ID {
                delete_finance(&self.identifier)?;
                self.legacy_finance
                    .as_ref()
                    .ok_or("无法定位旧金融数据")?
                    .cleanup()?;
            }
            // 版本文件、引擎、缓存、私有数据库、storage 和设置都以模块目录为边界。
            remove_dir(&self.root.join(id))?;
        }
        Ok(())
    }

    fn resume_native(&self) {
        for id in self.pending.keys() {
            if let Err(error) = self.cleanup_native(id) {
                eprintln!("模块 {id} 清理将重试：{error}");
            }
        }
    }

    pub fn finish_uninstall(&mut self, id: &str) -> Result<(), String> {
        if !self.pending.contains_key(id) {
            return Ok(());
        }
        ordinary_dir(&self.root)?;
        ordinary_dir(&self.journal_dir())?;
        if !matches!(fs::symlink_metadata(self.root.join(id)), Err(error) if error.kind() == ErrorKind::NotFound)
        {
            return Err("模块原生清理尚未完成".into());
        }
        if descriptor(id).is_some() {
            write_json(&self.uninstall_choice(id), &true, MAX_RECORD)?;
        }
        remove_file(&self.journal(id))?;
        self.pending.remove(id);
        Ok(())
    }

    pub fn revoke(&mut self, id: &str, permission: &str) -> Result<ModuleRecord, String> {
        let module = self.active(id)?;
        if !module
            .manifest
            .permissions
            .iter()
            .any(|item| item == permission)
        {
            return Err("模块没有声明此权限".into());
        }
        let grants = module
            .grants
            .iter()
            .filter(|item| *item != permission)
            .cloned()
            .collect::<Vec<_>>();
        let directory = self.root.join(id);
        let record = Installed {
            manifest: module.manifest.clone(),
            grants,
            official_migration: module.official_migration,
        };
        write_json(&directory.join(RECORD), &record, MAX_RECORD)?;
        let module = self.active.get_mut(id).ok_or("模块未安装")?;
        module.grants = record.grants;
        Ok(module.record())
    }
}

pub fn storage_read(module: &ActiveModule) -> Result<BTreeMap<String, Value>, String> {
    if !module.data_dir.exists() {
        return Ok(BTreeMap::new());
    }
    ordinary_dir(module.data_dir.parent().ok_or("模块数据目录无效")?)?;
    ordinary_dir(&module.data_dir)?;
    Ok(read_json(&module.data_dir.join("storage.json"), MAX_STORAGE)?.unwrap_or_default())
}

pub fn storage_write(
    module: &ActiveModule,
    key: String,
    value: Option<Value>,
    remove: bool,
) -> Result<(), String> {
    if key.is_empty() || key.encode_utf16().count() > 128 || key.chars().any(char::is_control) {
        return Err("模块 storage 键无效".into());
    }
    module.ensure_runtime_dirs()?;
    let mut storage = storage_read(module)?;
    if remove {
        storage.remove(&key);
    } else {
        storage.insert(key, value.unwrap_or(Value::Null));
    }
    write_json(&module.data_dir.join("storage.json"), &storage, MAX_STORAGE)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::{cell::RefCell, io::Write};
    use tempfile::TempDir;
    use zip::{ZipWriter, write::SimpleFileOptions};

    const MODULE: &str = "com.example.pomodoro";

    fn fixture() -> (TempDir, ModuleStore) {
        let dir = tempfile::tempdir().unwrap();
        let store = ModuleStore::new(
            dir.path().join("modules"),
            "com.example.isolated".into(),
            "0.1.0".into(),
        )
        .unwrap();
        (dir, store)
    }

    fn install(store: &mut ModuleStore, permissions: &[&str]) -> Result<ModuleRecord, String> {
        let manifest: Manifest = serde_json::from_value(json!({
            "id": MODULE,
            "name": "合成测试模块",
            "version": "1.0.0",
            "minHostVersion": "0.1.0",
            "entry": "index.html",
            "permissions": permissions,
            "uninstall": {
                "credentials": [{"service":"fixture","account":"test"}],
                "tables": ["pomodoro_history"],
                "settingsPrefixes": ["prefs."]
            }
        }))
        .unwrap();
        manifest.validate(store.host_version())?;
        let dir = TempDir::new_in(store.staging_dir()).unwrap();
        fs::create_dir(dir.path().join("1.0.0")).unwrap();
        fs::write(dir.path().join("1.0.0/index.html"), "<p>fixture</p>").unwrap();
        let preview = store.preview(StagedPackage { manifest, dir })?;
        store.install(&preview.ticket)
    }

    fn finance_bundle(folder: &Path, version: &str, valid_hash: bool) -> PathBuf {
        let path = folder.join(format!("finance-{version}.wbpkg"));
        let engine = b"offline synthetic engine";
        let sha256 = if valid_hash {
            format!("{:x}", Sha256::digest(engine))
        } else {
            "0".repeat(64)
        };
        let mut manifest = json!({
            "id": FINANCE_ID,
            "name": "合成金融测试模块",
            "version": version,
            "minHostVersion": "0.1.0",
            "entry": "index.html",
            "permissions": ["engine", "finance"],
            "engine": {"path":"finance-engine.exe", "sha256":sha256, "concurrency":1}
        });
        if version == "0.1.1" {
            manifest["icon"] = json!("line-chart");
            manifest["accent"] = json!("green");
        }
        let manifest = serde_json::to_vec(&manifest).unwrap();
        let mut writer = ZipWriter::new(File::create(&path).unwrap());
        for (name, data) in [
            ("manifest.json", manifest.as_slice()),
            ("index.html", b"<p>fixture</p>"),
            ("finance-engine.exe", engine),
        ] {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
        path
    }

    fn finance_paths(folder: &Path) -> LegacyFinancePaths {
        LegacyFinancePaths {
            local: folder.to_owned(),
            cache: folder.join("caches"),
            logs: folder.join("logs"),
        }
    }

    fn cs2_bundle(folder: &Path, version: &str, valid_hash: bool) -> PathBuf {
        use super::super::official::CS2;
        let path = folder.join(format!("cs2-{version}.wbpkg"));
        let engine = b"offline synthetic engine";
        let sha256 = if valid_hash {
            format!("{:x}", Sha256::digest(engine))
        } else {
            "0".repeat(64)
        };
        let manifest = serde_json::to_vec(&json!({
            "id": CS2.id,
            "name": "合成 CS2 测试模块",
            "version": version,
            "minHostVersion": "0.1.0",
            "entry": "ui/index.html",
            "permissions": CS2.required_permissions,
            "engine": {"path":"engine/cs2-engine.exe", "sha256":sha256, "concurrency":1}
        }))
        .unwrap();
        let mut writer = ZipWriter::new(File::create(&path).unwrap());
        for (name, data) in [
            ("manifest.json", manifest.as_slice()),
            ("ui/index.html", b"<p>fixture</p>"),
            ("engine/cs2-engine.exe", engine),
        ] {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
        path
    }

    fn argus_bundle(folder: &Path, version: &str, valid_hash: bool) -> PathBuf {
        use super::super::official::ARGUS;
        let path = folder.join(format!("argus-{version}.wbpkg"));
        let engine = b"synthetic Argus engine";
        let sha256 = if valid_hash {
            format!("{:x}", Sha256::digest(engine))
        } else {
            "0".repeat(64)
        };
        let manifest = serde_json::to_vec(&json!({
            "id": ARGUS.id,
            "name": "系统监控",
            "version": version,
            "minHostVersion": "0.1.0",
            "entry": "ui/index.html",
            "permissions": ["storage", "engine"],
            "icon": "bar-chart",
            "accent": "teal",
            "license": "MIT",
            "engine": {"path":"engine/argus-engine.exe", "sha256":sha256, "concurrency":1}
        }))
        .unwrap();
        let mut writer = ZipWriter::new(File::create(&path).unwrap());
        for (name, data) in [
            ("manifest.json", manifest.as_slice()),
            ("ui/index.html", b"<p>fixture</p>"),
            ("engine/argus-engine.exe", engine),
        ] {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
        path
    }

    fn reopen(dir: &TempDir, identifier: &str) -> ModuleStore {
        let mut store = ModuleStore::new(
            dir.path().join("modules"),
            identifier.into(),
            "0.1.0".into(),
        )
        .unwrap();
        store.legacy_finance = Some(finance_paths(dir.path()));
        store
    }

    #[test]
    fn argus_installs_only_from_bundled_resources_with_expected_appearance_and_permissions() {
        use super::super::official::ARGUS;
        let (dir, mut store) = fixture();
        let package = argus_bundle(dir.path(), "0.1.0", true);
        assert!(
            super::super::archive::stage_package(
                &package,
                &store.staging_dir(),
                store.host_version()
            )
            .is_err()
        );
        let record = store
            .ensure_official(&ARGUS, true, || Ok(package))
            .unwrap()
            .unwrap();
        assert_eq!(record.manifest.name, "系统监控");
        assert_eq!(record.manifest.version, "0.1.0");
        assert_eq!(record.manifest.icon.as_deref(), Some("bar-chart"));
        assert_eq!(record.manifest.accent.as_deref(), Some("teal"));
        assert_eq!(record.grants, ["storage", "engine"]);
        let installed = store.active(ARGUS.id).unwrap();
        assert!(installed.asset(&installed.token, "ui/index.html").is_ok());
        let engine = installed.manifest.engine.as_ref().unwrap();
        assert_eq!(engine.path, "engine/argus-engine.exe");
        assert!(verify_engine(&installed.install_dir, engine).is_ok());
    }

    #[test]
    fn realtime_monitor_requires_the_new_official_version_and_active_engine_grant() {
        use super::super::official::ARGUS;
        let (dir, mut store) = fixture();
        let legacy = argus_bundle(dir.path(), "0.3.0", true);
        store.ensure_official(&ARGUS, true, || Ok(legacy)).unwrap();
        assert!(!store.active(ARGUS.id).unwrap().supports_monitor_session());
        let update = argus_bundle(dir.path(), "0.4.0", true);
        store.ensure_official(&ARGUS, true, || Ok(update)).unwrap();
        assert!(!store.active(ARGUS.id).unwrap().supports_monitor_lists());
        let lists = argus_bundle(dir.path(), "0.5.0", true);
        store.ensure_official(&ARGUS, true, || Ok(lists)).unwrap();
        let state = ModuleState(Mutex::new(Some(store)));
        assert!(
            state
                .with_active(ARGUS.id, "engine", |module| Ok(
                    module.supports_monitor_session()
                ))
                .unwrap()
        );
        assert!(
            state
                .with_active(ARGUS.id, "engine", |module| Ok(
                    module.supports_monitor_lists()
                ))
                .unwrap()
        );
        state
            .with_store(|store| store.revoke(ARGUS.id, "engine"))
            .unwrap();
        assert!(state.with_active(ARGUS.id, "engine", |_| Ok(())).is_err());
        assert!(
            state
                .with_store(|store| store.mark_uninstall(ARGUS.id))
                .unwrap()
        );
        assert!(state.with_active(ARGUS.id, "engine", |_| Ok(())).is_err());
    }

    #[test]
    fn argus_upgrades_in_place_and_keeps_private_storage_and_revoked_permissions() {
        use super::super::official::ARGUS;
        let (dir, mut store) = fixture();
        let first = argus_bundle(dir.path(), "0.1.0", true);
        store
            .ensure_official(&ARGUS, true, || Ok(first.clone()))
            .unwrap();
        let before = store.active(ARGUS.id).unwrap();
        let old_install = before.install_dir.clone();
        storage_write(
            before,
            "selected-page".into(),
            Some(json!("history")),
            false,
        )
        .unwrap();
        store.revoke(ARGUS.id, "engine").unwrap();

        let update = argus_bundle(dir.path(), "0.1.1", false);
        assert!(
            store
                .ensure_official(&ARGUS, true, || Ok(update))
                .unwrap_err()
                .contains("SHA-256")
        );
        assert_eq!(store.active(ARGUS.id).unwrap().manifest.version, "0.1.0");
        assert!(old_install.exists());

        let update = argus_bundle(dir.path(), "0.1.1", true);
        store.ensure_official(&ARGUS, true, || Ok(update)).unwrap();
        assert!(!old_install.exists());
        drop(store);

        let mut store = reopen(&dir, "com.example.argus-upgrade");
        store.ensure_official(&ARGUS, true, || Ok(first)).unwrap();
        let after = store.active(ARGUS.id).unwrap();
        assert_eq!(after.manifest.version, "0.1.1");
        assert_eq!(after.grants, ["storage"]);
        assert_eq!(
            storage_read(after).unwrap().get("selected-page"),
            Some(&json!("history"))
        );
    }

    #[test]
    fn argus_uninstall_removes_history_and_preserves_neighbor_modules_and_external_argus_data() {
        use super::super::official::{ARGUS, CS2, FINANCE};
        let (dir, mut store) = fixture();
        let package = argus_bundle(dir.path(), "0.2.0", true);
        let finance = finance_bundle(dir.path(), "0.1.6", true);
        let cs2 = cs2_bundle(dir.path(), "0.1.12", true);
        store
            .ensure_official(&FINANCE, true, || Ok(finance))
            .unwrap();
        store.ensure_official(&CS2, true, || Ok(cs2)).unwrap();
        store
            .ensure_official(&ARGUS, true, || Ok(package.clone()))
            .unwrap();
        for module in [&ARGUS, &FINANCE, &CS2] {
            storage_write(
                store.active(module.id).unwrap(),
                "fixture".into(),
                Some(json!(module.id)),
                false,
            )
            .unwrap();
        }
        let module = store.active(ARGUS.id).unwrap();
        let history = module.monitor_history_path().unwrap();
        assert_eq!(
            history,
            store.root.join(ARGUS.id).join("data/history.sqlite")
        );
        let files = [
            history,
            module.data_dir.join("history.sqlite-wal"),
            module.data_dir.join("history.sqlite-shm"),
        ];
        for path in &files {
            fs::write(path, "synthetic history").unwrap();
        }
        let external = dir.path().join("ExternalArgus");
        fs::create_dir(&external).unwrap();
        for (name, content) in [
            ("argus.exe", "external binary"),
            ("history.db", "external data"),
        ] {
            fs::write(external.join(name), content).unwrap();
        }

        assert!(store.mark_uninstall(ARGUS.id).unwrap());
        assert!(store.active(ARGUS.id).is_err());
        store.cleanup_native(ARGUS.id).unwrap();
        store.finish_uninstall(ARGUS.id).unwrap();
        assert!(files.iter().all(|path| !path.exists()));
        assert!(!store.root.join(ARGUS.id).exists());
        assert_eq!(
            fs::read_to_string(external.join("argus.exe")).unwrap(),
            "external binary"
        );
        assert_eq!(
            fs::read_to_string(external.join("history.db")).unwrap(),
            "external data"
        );
        for (module, version) in [(&FINANCE, "0.1.6"), (&CS2, "0.1.12")] {
            let active = store.active(module.id).unwrap();
            assert_eq!(active.manifest.version, version);
            assert_eq!(
                storage_read(active).unwrap().get("fixture"),
                Some(&json!(module.id))
            );
            assert!(
                verify_engine(
                    &active.install_dir,
                    active.manifest.engine.as_ref().unwrap()
                )
                .is_ok()
            );
        }
        drop(store);

        let mut store = reopen(&dir, "com.example.argus-lifecycle");
        assert!(
            store
                .ensure_official(&ARGUS, true, || panic!("尊重用户卸载选择"))
                .unwrap()
                .is_none()
        );
        let preview = store.preview_official(&ARGUS, &package).unwrap();
        assert!(store.install("invalid-ticket").is_err());
        store.install(&preview.ticket).unwrap();
        assert!(!store.uninstall_choice(ARGUS.id).exists());
        let reinstalled = store.active(ARGUS.id).unwrap();
        assert!(storage_read(reinstalled).unwrap().is_empty());
        reinstalled.ensure_runtime_dirs().unwrap();
        assert_eq!(reinstalled.monitor_history_path().unwrap(), files[0]);
        assert!(files.iter().all(|path| !path.exists()));
    }

    #[test]
    fn argus_history_path_rejects_non_file_sqlite_sidecars() {
        use super::super::official::ARGUS;
        let (dir, mut store) = fixture();
        let package = argus_bundle(dir.path(), "0.2.0", true);
        store.ensure_official(&ARGUS, true, || Ok(package)).unwrap();
        let module = store.active(ARGUS.id).unwrap();
        module.ensure_runtime_dirs().unwrap();
        fs::create_dir(module.data_dir.join("history.sqlite-wal")).unwrap();
        assert!(module.monitor_history_path().is_err());
    }

    #[test]
    fn finance_upgrade_validates_and_publishes_once_with_legacy_files_intact() {
        use super::super::official::FINANCE;
        let (dir, mut store) = fixture();
        let db = dir.path().join("finance.db");
        let wal = dir.path().join("finance.db-wal");
        let business = dir.path().join("workbench.db");
        for (file, fixture) in [
            (&db, b"fixture cache" as &[u8]),
            (&wal, b"fixture wal"),
            (&business, b"fixture threshold and prefs"),
        ] {
            fs::write(file, fixture).unwrap();
        }
        let wrong = finance_bundle(dir.path(), "0.1.0", false);
        assert!(
            store
                .ensure_official(&FINANCE, true, || Ok(wrong))
                .unwrap_err()
                .contains("SHA-256")
        );
        assert!(!store.root.join(FINANCE_ID).exists());
        assert!(store.list().official_errors.contains_key(FINANCE_ID));
        drop(store);

        let mut store = reopen(&dir, "com.example.upgrade");
        let correct = finance_bundle(dir.path(), "0.1.0", true);
        assert!(
            super::super::archive::stage_package(
                &correct,
                &store.staging_dir(),
                store.host_version()
            )
            .is_err()
        );
        // 发布目录被占用时应保留旧数据；清除冲突后重启即可继续。
        fs::write(store.root.join(FINANCE_ID), "模拟发布失败").unwrap();
        assert!(
            store
                .ensure_official(&FINANCE, true, || Ok(correct.clone()))
                .is_err()
        );
        fs::remove_file(store.root.join(FINANCE_ID)).unwrap();
        let mut store = reopen(&dir, "com.example.upgrade");
        store
            .ensure_official(&FINANCE, true, || Ok(correct.clone()))
            .unwrap()
            .unwrap();
        let stamp = fs::read(store.root.join(FINANCE_ID).join(RECORD)).unwrap();
        drop(store);

        let mut store = reopen(&dir, "com.example.upgrade");
        store
            .ensure_official(&FINANCE, true, || Ok(correct))
            .unwrap();
        assert_eq!(
            fs::read(store.root.join(FINANCE_ID).join(RECORD)).unwrap(),
            stamp
        );
        assert_eq!(fs::read(db).unwrap(), b"fixture cache");
        assert_eq!(fs::read(wal).unwrap(), b"fixture wal");
        assert_eq!(fs::read(business).unwrap(), b"fixture threshold and prefs");
    }

    #[test]
    fn finance_updates_installed_version_without_restoring_revoked_permissions() {
        use super::super::official::FINANCE;
        let identifier = "com.example.finance-presentation";
        let (dir, mut store) = fixture();
        let previous = finance_bundle(dir.path(), "0.1.0", true);
        store
            .ensure_official(&FINANCE, true, || Ok(previous.clone()))
            .unwrap();
        store.revoke(FINANCE_ID, "finance").unwrap();
        let installed = store.active(FINANCE_ID).unwrap();
        installed.ensure_runtime_dirs().unwrap();
        let local_data = installed.data_dir.join("fixture-data");
        let legacy_db = dir.path().join("finance.db");
        fs::write(&local_data, b"fixture data").unwrap();
        fs::write(&legacy_db, b"fixture legacy cache").unwrap();
        let old_install = installed.install_dir.clone();
        drop(store);

        let mut store = reopen(&dir, identifier);
        let invalid = finance_bundle(dir.path(), "0.1.1", false);
        assert!(
            store
                .ensure_official(&FINANCE, true, || Ok(invalid))
                .unwrap_err()
                .contains("SHA-256")
        );
        assert_eq!(store.active(FINANCE_ID).unwrap().manifest.version, "0.1.0");
        assert!(old_install.join("index.html").is_file());

        let update = finance_bundle(dir.path(), "0.1.1", true);
        store
            .ensure_official(&FINANCE, true, || Ok(update))
            .unwrap();
        assert!(!old_install.exists());
        drop(store);

        let mut store = reopen(&dir, identifier);
        let record = store
            .ensure_official(&FINANCE, true, || Ok(previous))
            .unwrap()
            .unwrap();
        assert_eq!(record.manifest.version, "0.1.1");
        assert_eq!(record.manifest.icon.as_deref(), Some("line-chart"));
        assert_eq!(record.manifest.accent.as_deref(), Some("green"));
        assert_eq!(record.grants, ["engine"]);
        assert!(record.url.ends_with("/index.html"));
        let installed = store.active(FINANCE_ID).unwrap();
        assert!(installed.asset(&installed.token, "index.html").is_ok());
        assert_eq!(fs::read(local_data).unwrap(), b"fixture data");
        assert_eq!(fs::read(legacy_db).unwrap(), b"fixture legacy cache");
    }

    #[test]
    fn finance_uninstall_can_resume_and_only_user_can_reinstall() {
        use super::super::official::FINANCE;
        let dir = tempfile::tempdir().unwrap();
        let identifier = "com.example.finance-lifecycle";
        let mut store = reopen(&dir, identifier);
        let bundle = finance_bundle(dir.path(), "0.1.0", true);
        store
            .ensure_official(&FINANCE, true, || Ok(bundle.clone()))
            .unwrap();
        let paths = finance_paths(dir.path());
        fs::create_dir_all(paths.cache.join("finance-runs/stale")).unwrap();
        fs::create_dir_all(&paths.logs).unwrap();
        for (folder, name) in [
            (&paths.local, "finance.db"),
            (&paths.local, "finance.db-wal"),
            (&paths.logs, "finance-engine.log.1"),
        ] {
            fs::write(folder.join(name), b"test").unwrap();
        }
        fs::write(
            paths.local.join("workbench.db"),
            b"unrelated shared records",
        )
        .unwrap();
        assert!(store.mark_uninstall(FINANCE_ID).unwrap());
        assert!(
            store
                .cleanup_with(
                    FINANCE_ID,
                    |_, _, _| unreachable!(),
                    |_| Err("模拟凭据管理器失败".into())
                )
                .is_err()
        );
        assert!(store.finish_uninstall(FINANCE_ID).is_err());
        drop(store);

        let mut store = reopen(&dir, identifier);
        assert!(store.active(FINANCE_ID).is_err());
        assert!(
            store
                .ensure_official(&FINANCE, true, || panic!("卸载恢复期间不得自动安装"))
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .ensure_official(&FINANCE, false, || Ok(bundle.clone()))
                .is_err()
        );
        store
            .cleanup_with(
                FINANCE_ID,
                |_, _, _| unreachable!(),
                |user| {
                    assert_eq!(user, identifier);
                    Ok(())
                },
            )
            .unwrap();
        store.finish_uninstall(FINANCE_ID).unwrap();
        assert!(!paths.local.join("finance.db").exists());
        assert!(!paths.local.join("finance.db-wal").exists());
        assert!(!paths.logs.join("finance-engine.log.1").exists());
        assert!(!paths.cache.join("finance-runs").exists());
        assert_eq!(
            fs::read(paths.local.join("workbench.db")).unwrap(),
            b"unrelated shared records"
        );
        drop(store);

        let mut store = reopen(&dir, identifier);
        assert!(
            store
                .ensure_official(&FINANCE, true, || panic!("尊重用户卸载选择"))
                .unwrap()
                .is_none()
        );
        store
            .ensure_official(&FINANCE, false, || Ok(bundle))
            .unwrap()
            .unwrap();
        assert!(!store.uninstall_choice(FINANCE_ID).exists());
        let module = store.active(FINANCE_ID).unwrap();
        assert!(storage_read(module).unwrap().is_empty());
        assert!(
            verify_engine(
                &module.install_dir,
                module.manifest.engine.as_ref().unwrap()
            )
            .is_ok()
        );
    }

    #[test]
    fn cs2_replaces_only_a_verified_newer_version_and_keeps_state() {
        use super::super::official::CS2;
        let (dir, mut store) = fixture();
        let first = cs2_bundle(dir.path(), "0.1.9", true);
        assert!(
            super::super::archive::stage_package(
                &first,
                &store.staging_dir(),
                store.host_version()
            )
            .is_err()
        );
        store
            .ensure_official(&CS2, true, || Ok(first.clone()))
            .unwrap();
        let before = store.active(CS2.id).unwrap();
        let settings = json!({"aspect": "4:3-stretched", "output": "synthetic-output"});
        storage_write(before, "options".into(), Some(settings.clone()), false).unwrap();
        let confirmed = before.data_dir.join("confirmed-paths.json");
        let old_install = before.install_dir.clone();
        fs::write(&confirmed, b"synthetic authorized paths").unwrap();
        store.revoke(CS2.id, "engine.exec_paths").unwrap();

        let changed = cs2_bundle(dir.path(), "0.1.10", false);
        assert!(
            store
                .ensure_official(&CS2, true, || Ok(changed))
                .unwrap_err()
                .contains("SHA-256")
        );
        assert_eq!(store.active(CS2.id).unwrap().manifest.version, "0.1.9");
        assert!(old_install.is_dir());

        let update = cs2_bundle(dir.path(), "0.1.10", true);
        store.ensure_official(&CS2, true, || Ok(update)).unwrap();
        assert!(!old_install.exists());
        drop(store);

        let mut store = reopen(&dir, "com.example.cs2-lifecycle");
        store.ensure_official(&CS2, true, || Ok(first)).unwrap();
        let after = store.active(CS2.id).unwrap();
        assert_eq!(after.manifest.version, "0.1.10");
        assert_eq!(storage_read(after).unwrap().get("options"), Some(&settings));
        assert_eq!(fs::read(confirmed).unwrap(), b"synthetic authorized paths");
        assert!(
            !after
                .grants
                .iter()
                .any(|grant| grant == "engine.exec_paths")
        );
    }

    #[test]
    fn cs2_manual_reinstall_requires_a_ticket_and_keeps_external_files() {
        use super::super::official::CS2;
        let (dir, mut store) = fixture();
        let package = cs2_bundle(dir.path(), "0.1.0", true);
        store
            .ensure_official(&CS2, true, || Ok(package.clone()))
            .unwrap();
        let active = store.active(CS2.id).unwrap();
        storage_write(active, "options".into(), Some(json!(true)), false).unwrap();
        let cache = active.cache_dir.join("fixture.log");
        fs::write(&cache, b"synthetic log").unwrap();
        let external = [
            dir.path().join("demos/fixture.dem"),
            dir.path().join("videos/fixture.mp4"),
            dir.path().join("recording-data/fixture.mp4"),
        ];
        for file in &external {
            fs::create_dir(file.parent().unwrap()).unwrap();
            fs::write(file, b"synthetic user file").unwrap();
        }

        assert!(store.mark_uninstall(CS2.id).unwrap());
        store.cleanup_native(CS2.id).unwrap();
        store.finish_uninstall(CS2.id).unwrap();
        assert!(!store.root.join(CS2.id).exists());
        assert!(!cache.exists());
        for file in &external {
            assert_eq!(fs::read(file).unwrap(), b"synthetic user file");
        }
        assert!(
            store
                .ensure_official(&CS2, true, || panic!("尊重用户卸载选择"))
                .unwrap()
                .is_none()
        );
        let preview = store.preview_official(&CS2, &package).unwrap();
        assert!(store.active(CS2.id).is_err());
        assert!(store.install("invalid-ticket").is_err());
        store.install(&preview.ticket).unwrap();
        assert!(!store.uninstall_choice(CS2.id).exists());
        assert!(
            storage_read(store.active(CS2.id).unwrap())
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn bundled_cs2_entry_blocks_network_ipc_and_keeps_an_opaque_origin() {
        use super::super::{official::CS2, read_asset};
        let dir = tempfile::tempdir().unwrap();
        let state = ModuleState::default();
        state
            .initialize(
                dir.path().join("modules"),
                "com.example.cs2-csp".into(),
                "0.1.0".into(),
                None,
            )
            .unwrap();
        let package = cs2_bundle(dir.path(), "0.1.0", true);
        let (uri, scope) = state
            .with_store(|store| {
                store.ensure_official(&CS2, true, || Ok(package))?;
                let module = store.active(CS2.id)?;
                let authority = if cfg!(any(windows, target_os = "android")) {
                    format!("localhost/{}", CS2.id)
                } else {
                    CS2.id.into()
                };
                let uri = format!("wbpkg://{authority}/{}/ui/index.html", module.token)
                    .parse()
                    .unwrap();
                Ok((uri, module.origin_path()))
            })
            .unwrap();
        let (_, mime, csp) = read_asset(&state, &uri).unwrap();
        assert_eq!(mime, "text/html; charset=utf-8");
        let directives = csp.split(';').map(str::trim).collect::<Vec<_>>();
        assert!(directives.contains(&"connect-src 'none'"));
        assert!(directives.contains(&"sandbox allow-scripts allow-forms"));
        assert!(directives.contains(&format!("script-src {scope}").as_str()));
        assert!(!csp.contains("ipc.localhost"));
    }

    #[cfg(windows)]
    #[test]
    fn finance_upgrade_keeps_legacy_windows_credential_and_uninstall_removes_it() {
        use super::super::official::FINANCE;
        struct Cleanup(keyring::Entry);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = self.0.delete_credential();
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let identifier = format!("com.example.finance-upgrade.{}", Uuid::new_v4().simple());
        let token =
            Cleanup(keyring::Entry::new(&format!("{identifier}.finance"), "tushare").unwrap());
        let neighbor =
            Cleanup(keyring::Entry::new(&format!("{identifier}.ai"), "deepseek").unwrap());
        token.0.set_password("synthetic test data").unwrap();
        neighbor.0.set_password("unrelated synthetic data").unwrap();
        let mut store = reopen(&dir, &identifier);
        let corrupt = finance_bundle(dir.path(), "0.1.0", false);
        assert!(
            store
                .ensure_official(&FINANCE, true, || Ok(corrupt))
                .is_err()
        );
        let bundle = finance_bundle(dir.path(), "0.1.0", true);
        store
            .ensure_official(&FINANCE, true, || Ok(bundle.clone()))
            .unwrap();
        assert_eq!(token.0.get_password().unwrap(), "synthetic test data");
        assert!(store.mark_uninstall(FINANCE_ID).unwrap());
        store.cleanup_native(FINANCE_ID).unwrap();
        store.finish_uninstall(FINANCE_ID).unwrap();
        store
            .ensure_official(&FINANCE, false, || Ok(bundle))
            .unwrap();
        assert!(matches!(
            token.0.get_password(),
            Err(keyring::Error::NoEntry)
        ));
        assert_eq!(
            neighbor.0.get_password().unwrap(),
            "unrelated synthetic data"
        );
    }

    #[test]
    fn uninstall_resumes_after_failed_credentials_and_releases_all_private_state() {
        let (dir, mut store) = fixture();
        install(&mut store, &["storage", "notifications"]).unwrap();
        let active = store.active(MODULE).unwrap();
        storage_write(active, "count".into(), Some(json!(3)), false).unwrap();
        fs::write(
            active.data_dir.join("private.db"),
            b"fixture private module database",
        )
        .unwrap();
        fs::write(
            active.data_dir.join("settings.json"),
            b"fixture module settings",
        )
        .unwrap();
        fs::write(active.cache_dir.join("cache.txt"), b"fixture cache").unwrap();
        assert!(store.mark_uninstall(MODULE).unwrap());
        assert!(store.active(MODULE).is_err());
        assert!(
            store
                .cleanup_with(
                    MODULE,
                    |_, _, _| Err("模拟凭据删除失败".into()),
                    |_| unreachable!()
                )
                .is_err()
        );
        assert!(store.finish_uninstall(MODULE).is_err());
        drop(store);

        let mut reboot = ModuleStore::new(
            dir.path().join("modules"),
            "com.example.isolated".into(),
            "0.1.0".into(),
        )
        .unwrap();
        assert_eq!(reboot.list().pending, vec![MODULE]);
        assert!(reboot.active(MODULE).is_err());
        assert!(install(&mut reboot, &["storage"]).is_err());
        let credentials = RefCell::new(vec![("fixture".to_string(), "test".to_string())]);
        for _ in 0..2 {
            reboot
                .cleanup_with(
                    MODULE,
                    |identifier, id, item| {
                        assert_eq!(identifier, "com.example.isolated");
                        assert_eq!(id, MODULE);
                        credentials.borrow_mut().retain(|(service, account)| {
                            service != &item.service || account != &item.account
                        });
                        Ok(())
                    },
                    |_| unreachable!(),
                )
                .unwrap();
        }
        assert!(credentials.into_inner().is_empty());
        assert!(!reboot.root.join(MODULE).exists());
        reboot.finish_uninstall(MODULE).unwrap();
        assert!(reboot.list().pending.is_empty());
        assert!(!reboot.journal(MODULE).exists());
        let reinstalled = install(&mut reboot, &["storage"]).unwrap();
        assert_eq!(reinstalled.manifest.id, MODULE);
        assert!(
            storage_read(reboot.active(MODULE).unwrap())
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn revoke_survives_reload_and_core_uninstall_is_rejected() {
        let (dir, mut store) = fixture();
        install(&mut store, &["storage", "notifications"]).unwrap();
        assert_eq!(
            store.revoke(MODULE, "storage").unwrap().grants,
            vec!["notifications"]
        );
        assert!(
            store
                .mark_uninstall(CORE_ID)
                .unwrap_err()
                .contains("只能隐藏")
        );
        let runtime = ModuleState::default();
        runtime
            .initialize(
                dir.path().join("modules"),
                "com.example.isolated".into(),
                "0.1.0".into(),
                None,
            )
            .unwrap();
        assert!(
            runtime
                .with_active(MODULE, "storage", storage_read)
                .unwrap_err()
                .contains("已撤销")
        );
        assert!(
            runtime
                .with_active(MODULE, "notifications", |_| Ok(()))
                .is_ok()
        );
    }

    #[test]
    fn storage_rejects_utf8_overage_without_losing_existing_values() {
        let (_dir, mut store) = fixture();
        install(&mut store, &["storage"]).unwrap();
        let module = store.active(MODULE).unwrap();
        storage_write(module, "count".into(), Some(json!(3)), false).unwrap();
        let multi_byte = "钟".repeat((MAX_STORAGE / 3) as usize);
        assert!(
            storage_write(module, "large".into(), Some(json!(multi_byte)), false)
                .unwrap_err()
                .contains("10 MiB")
        );
        assert_eq!(
            storage_read(module).unwrap(),
            BTreeMap::from([("count".into(), json!(3))])
        );
    }

    #[test]
    fn installs_and_reloads_legacy_icon_paths_without_icon_files() {
        use super::super::archive::stage_package;

        for icon in ["icon.png", "images/x.svg"] {
            let (dir, mut store) = fixture();
            let path = dir.path().join("legacy-appearance.wbpkg");
            let manifest = serde_json::to_vec(&json!({
                "id": MODULE,
                "name": "合成测试模块",
                "version": "1.0.0",
                "minHostVersion": "0.1.0",
                "entry": "index.html",
                "icon": icon,
                "permissions": ["storage"]
            }))
            .unwrap();
            let mut writer = ZipWriter::new(File::create(&path).unwrap());
            for (name, data) in [
                ("manifest.json", manifest.as_slice()),
                ("index.html", b"<p>fixture</p>"),
            ] {
                writer
                    .start_file(name, SimpleFileOptions::default())
                    .unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();

            let package = stage_package(&path, &store.staging_dir(), store.host_version()).unwrap();
            let preview = store.preview(package).unwrap();
            assert!(preview.manifest.icon.is_none());
            let installed = store.install(&preview.ticket).unwrap();
            assert!(installed.manifest.icon.is_none());
            let record: Value = read_json(&store.root.join(MODULE).join(RECORD), MAX_RECORD)
                .unwrap()
                .unwrap();
            assert!(record["manifest"].get("icon").is_none());
            let identifier = store.identifier.clone();
            drop(store);

            let restored = reopen(&dir, &identifier);
            let active = restored.active(MODULE).unwrap();
            assert!(active.manifest.icon.is_none());
            assert_eq!(active.grants, ["storage"]);
        }
    }

    #[test]
    fn old_icon_paths_do_not_interrupt_loading_or_uninstall_recovery() {
        let (_dir, mut store) = fixture();
        install(&mut store, &["storage"]).unwrap();
        let record_path = store.root.join(MODULE).join(RECORD);
        let mut record: Value = read_json(&record_path, MAX_RECORD).unwrap().unwrap();
        record["manifest"]["icon"] = json!("images/old.svg");
        write_json(&record_path, &record, MAX_RECORD).unwrap();

        let mut reboot = ModuleStore::new(
            store.root.clone(),
            store.identifier.clone(),
            store.host_version.clone(),
        )
        .unwrap();
        let listed = serde_json::to_value(reboot.list()).unwrap();
        assert_eq!(listed["modules"][0]["manifest"]["id"], MODULE);
        assert!(listed["modules"][0]["manifest"].get("icon").is_none());
        assert!(reboot.mark_uninstall(MODULE).unwrap());

        let journal = reboot.journal(MODULE);
        let mut pending: Value = read_json(&journal, MAX_RECORD).unwrap().unwrap();
        pending["icon"] = json!("images/old.svg");
        write_json(&journal, &pending, MAX_RECORD).unwrap();
        let mut reboot =
            ModuleStore::new(store.root, store.identifier, store.host_version).unwrap();
        assert_eq!(reboot.list().pending, vec![MODULE]);
        reboot
            .cleanup_with(MODULE, |_, _, _| Ok(()), |_| Ok(()))
            .unwrap();
        reboot.finish_uninstall(MODULE).unwrap();
        assert!(reboot.list().pending.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn deletes_only_the_exact_windows_credential() {
        struct Fixture(keyring::Entry);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = self.0.delete_credential();
            }
        }
        let identifier = format!(
            "com.example.module-runtime-test.{}",
            Uuid::new_v4().simple()
        );
        let credential = Credential {
            service: "fixture".into(),
            account: "test".into(),
        };
        let fixture = |id: &str| {
            let target = format!("{identifier}:module:{id}:fixture:test");
            let entry =
                Fixture(keyring::Entry::new_with_target(&target, "fixture", "test").unwrap());
            entry.0.set_password("synthetic test data").unwrap();
            entry
        };
        let removed = fixture(MODULE);
        let neighbor = fixture("com.example.other");
        delete_credential(&identifier, MODULE, &credential).unwrap();
        delete_credential(&identifier, MODULE, &credential).unwrap();
        assert!(matches!(
            removed.0.get_password(),
            Err(keyring::Error::NoEntry)
        ));
        assert_eq!(neighbor.0.get_password().unwrap(), "synthetic test data");
    }
}
