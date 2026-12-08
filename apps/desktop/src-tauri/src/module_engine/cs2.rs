use super::{
    EngineError, StartParams,
    cs2_archive::{Directory, Import},
};
use crate::module_runtime::{CS2_ID, local_path, pick_path, read_module_json, write_module_json};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::SystemTime,
};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_shell::ShellExt;
use uuid::Uuid;

const LIMIT: u64 = 32 * 1024;
const TOOLS: [Role; 3] = [Role::Cs2, Role::Hlae, Role::Ffmpeg];

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Role {
    Demo,
    Output,
    Work,
    Cs2,
    Hlae,
    Ffmpeg,
}

impl Role {
    pub(super) fn executable(self) -> Option<&'static str> {
        match self {
            Self::Cs2 => Some("cs2.exe"),
            Self::Hlae => Some("hlae.exe"),
            Self::Ffmpeg => Some("ffmpeg.exe"),
            _ => None,
        }
    }

    fn folder(self) -> bool {
        matches!(self, Self::Output | Self::Work)
    }
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Source {
    #[default]
    Pick,
    Detected,
    Default,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Picker {
    pub(super) role: Role,
    #[serde(default)]
    source: Source,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    path: PathBuf,
    #[serde(default)]
    derived: bool,
}

type Choices = BTreeMap<Role, Choice>;

#[derive(Default)]
pub(super) struct Authorizations {
    selected: BTreeMap<Role, (String, Choice)>,
    archive: Option<SelectedArchive>,
    imported: Option<ImportedDemo>,
}

struct SelectedArchive {
    handle: String,
    path: PathBuf,
    stamp: (u64, SystemTime),
}

struct ImportedDemo {
    handle: String,
    name: String,
    directory: Arc<Directory>,
}

pub(super) fn require(id: &str, grants: &[String], executable: bool) -> Result<(), EngineError> {
    if id != CS2_ID
        || !["engine", "dialog.open"]
            .iter()
            .all(|permission| grants.iter().any(|grant| grant == permission))
        || (executable && !grants.iter().any(|grant| grant == "engine.exec_paths"))
    {
        return Err(EngineError::new(
            "PERMISSION_DENIED",
            "CS2 模块未获此权限，或权限已撤销",
        ));
    }
    Ok(())
}

fn normal_path(path: PathBuf) -> Option<PathBuf> {
    let value = path.to_str()?;
    #[cfg(windows)]
    if let Some(regular) = value.strip_prefix(r"\\?\") {
        return Some(PathBuf::from(regular));
    }
    Some(PathBuf::from(value))
}

pub(super) fn local_canonical(path: &Path) -> Option<PathBuf> {
    if !local_path(path) {
        return None;
    }
    let path = normal_path(path.canonicalize().ok()?)?;
    local_path(&path).then_some(path)
}

fn confined_to_user_files(path: &Path) -> bool {
    let local_app_data = env::var_os("LOCALAPPDATA").map(PathBuf::from);
    outside_production(path, local_app_data.as_deref())
}

fn outside_production(path: &Path, local_app_data: Option<&Path>) -> bool {
    let Some(local_app_data) = local_app_data else {
        return true;
    };
    let live = local_app_data.join("com.royce.workbench");
    let live = local_canonical(&live).unwrap_or(live);
    !inside(path, &live)
}

fn outside_module(path: &Path, data: &Path) -> bool {
    data.parent()
        .and_then(local_canonical)
        .is_some_and(|root| !inside(path, &root))
}

fn inside(path: &Path, root: &Path) -> bool {
    #[cfg(windows)]
    {
        let mut descendants = path.components();
        return root.components().all(|part| {
            descendants.next().is_some_and(|other| {
                other.as_os_str().to_string_lossy().to_lowercase()
                    == part.as_os_str().to_string_lossy().to_lowercase()
            })
        });
    }
    #[cfg(not(windows))]
    path.starts_with(root)
}

fn check_batch_directory(input: &Value, output: &Path, data: &Path) -> Result<(), EngineError> {
    let platform = input["platform"].as_str();
    let match_time = input["matchTime"].as_str().map(str::as_bytes);
    if !matches!(platform, Some("官匹" | "完美" | "5E" | "FACEIT" | "其他"))
        || !match_time.is_some_and(|value| {
            value.len() == 15
                && value.iter().enumerate().all(|(index, digit)| match index {
                    4 | 7 => *digit == b'-',
                    10 => *digit == b'_',
                    _ => digit.is_ascii_digit(),
                })
        })
    {
        return Err(EngineError::new(
            "INVALID_REQUEST",
            "平台或比赛时间格式无效",
        ));
    }
    // 每次录制只在已授权目录下新建一级子目录，由引擎独占创建并追加重名序号。
    if check_path(Role::Output, output, false).as_deref() != Some(output)
        || !outside_module(output, data)
    {
        return Err(path_error());
    }
    Ok(())
}

fn check_path(role: Role, path: &Path, derived: bool) -> Option<PathBuf> {
    let canonical = if role == Role::Work
        && derived
        && !path.exists()
        && !path.is_symlink()
        && path.file_name()?.to_str()? == ".cs2-work"
    {
        local_canonical(path.parent()?)?.join(".cs2-work")
    } else {
        let path = local_canonical(path)?;
        let correct_kind = if role.folder() {
            path.is_dir()
        } else if let Some(expected) = role.executable() {
            path.is_file() && path.file_name()?.to_str()?.eq_ignore_ascii_case(expected)
        } else {
            path.is_file() && path.extension()?.to_str()?.eq_ignore_ascii_case("dem")
        };
        if !correct_kind {
            return None;
        }
        path
    };
    confined_to_user_files(&canonical).then_some(canonical)
}

fn path_label(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into()
}

fn view(role: Role, handle: &str, choice: &Choice) -> Value {
    let mut view = json!({ "handle": handle, "name": path_label(&choice.path) });
    if role != Role::Demo {
        view["path"] = json!(choice.path);
    }
    view
}

fn path_error() -> EngineError {
    EngineError::new("PERMISSION_DENIED", "路径授权无效或已失效，请重新选择")
}

fn supported_archive(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            let name = name.to_ascii_lowercase();
            name.ends_with(".zip") || name.ends_with(".dem.gz") || name.ends_with(".dem.bz2")
        })
}

fn check_archive_path(path: &Path) -> Option<PathBuf> {
    let path = local_canonical(path)?;
    (path.is_file() && supported_archive(&path) && confined_to_user_files(&path)).then_some(path)
}

fn archive_stamp(path: &Path) -> Result<(u64, SystemTime), EngineError> {
    let get = || {
        let metadata = fs::metadata(path)?;
        Ok::<_, std::io::Error>((metadata.len(), metadata.modified()?))
    };
    get().map_err(|_| EngineError::new("INVALID_REQUEST", "无法读取压缩包，请重新拖入。"))
}

impl Authorizations {
    fn select_archive(&mut self, choice: Choice) -> Result<Value, EngineError> {
        let stamp = archive_stamp(&choice.path)?;
        let handle = Uuid::new_v4().to_string();
        let selection = view(Role::Demo, &handle, &choice);
        self.archive = Some(SelectedArchive {
            handle,
            path: choice.path,
            stamp,
        });
        Ok(selection)
    }

    fn authorized_archive(&self, handle: &str) -> Result<&SelectedArchive, EngineError> {
        let archive = self
            .archive
            .as_ref()
            .filter(|entry| entry.handle == handle)
            .ok_or_else(path_error)?;
        if archive_stamp(&archive.path)? != archive.stamp {
            return Err(EngineError::new(
                "INVALID_REQUEST",
                "压缩包已变更，请重新拖入。",
            ));
        }
        Ok(archive)
    }

    pub(super) fn close_demo(&mut self, handle: &str) {
        if self
            .imported
            .as_ref()
            .is_some_and(|selected| selected.handle == handle)
        {
            self.imported = None;
        }
        if self
            .selected
            .get(&Role::Demo)
            .is_some_and(|selected| selected.0 == handle)
        {
            self.selected.remove(&Role::Demo);
        }
    }

    pub(super) fn imported_directory(&self, handle: &str) -> Option<Arc<Directory>> {
        self.imported
            .as_ref()
            .filter(|selected| selected.handle == handle)
            .map(|selected| selected.directory.clone())
    }

    pub(super) fn begin_import(&self, handle: &str, cache: &Path) -> Result<Import, EngineError> {
        let archive = self.authorized_archive(handle)?;
        Ok(Import {
            archive_handle: handle.into(),
            archive_name: path_label(&archive.path),
            directory: Directory::create(cache)?,
        })
    }

    pub(super) fn finish_import(
        &mut self,
        import: Import,
        result: &mut Value,
    ) -> Result<(), EngineError> {
        self.authorized_archive(&import.archive_handle)?;
        let invalid = || EngineError::new("ENGINE_PROTOCOL", "无法确认已解压的录像。");
        let extraction = result
            .get_mut("archiveExtract")
            .and_then(Value::as_object_mut)
            .ok_or_else(invalid)?;
        let entry = extraction
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| {
                !name.is_empty()
                    && name.len() <= 1024
                    && !name.contains(['/', '\\'])
                    && !name.chars().any(char::is_control)
                    && name.to_ascii_lowercase().ends_with(".dem")
            })
            .ok_or_else(invalid)?;
        if import.directory.demo().is_none() {
            return Err(invalid());
        }
        let handle = Uuid::new_v4().to_string();
        let name = format!("{} › {}", import.archive_name, entry);
        extraction.insert("demo".into(), json!({"handle": handle, "name": name}));
        self.archive = None;
        self.selected.remove(&Role::Demo);
        self.imported = Some(ImportedDemo {
            handle,
            name,
            directory: import.directory,
        });
        Ok(())
    }

    fn apply(&mut self, role: Role, choice: Choice) -> Value {
        let stored = self
            .selected
            .entry(role)
            .or_insert_with(|| (Uuid::new_v4().to_string(), choice.clone()));
        if stored.1 != choice {
            *stored = (Uuid::new_v4().to_string(), choice);
        }
        view(role, &stored.0, &stored.1)
    }

    pub(super) fn probe(&mut self, data: &Path) -> Result<Value, EngineError> {
        let saved = read_choices(data)?;
        let mut selected = BTreeMap::new();
        self.selected
            .retain(|role, _| *role == Role::Demo || saved.contains_key(role));
        for (role, choice) in saved {
            if outside_module(&choice.path, data)
                && check_path(role, &choice.path, choice.derived).as_ref() == Some(&choice.path)
            {
                selected.insert(role, self.apply(role, choice));
            } else {
                self.selected.remove(&role);
            }
        }
        if let Some((handle, choice)) = self.selected.get(&Role::Demo) {
            if outside_module(&choice.path, data)
                && check_path(Role::Demo, &choice.path, false).as_ref() == Some(&choice.path)
            {
                selected.insert(Role::Demo, view(Role::Demo, handle, choice));
            }
        }
        if let Some(imported) = &self.imported
            && imported.directory.demo().is_some()
        {
            selected.insert(
                Role::Demo,
                json!({ "handle": imported.handle, "name": imported.name }),
            );
        }
        Ok(json!({ "selected": selected, "candidates": candidates() }))
    }

    pub(super) fn paths(
        &self,
        params: &StartParams,
        data: &Path,
    ) -> Result<(Vec<PathBuf>, Vec<PathBuf>), EngineError> {
        let operation = params.input["operation"].as_str().unwrap_or_default();
        if matches!(operation, "archive_list" | "archive_extract") {
            let ([handle], []) = (params.paths.as_slice(), params.exec_paths.as_slice()) else {
                return Err(path_error());
            };
            let archive = self.authorized_archive(handle)?;
            let path = check_archive_path(&archive.path)
                .filter(|path| path == &archive.path && outside_module(path, data))
                .ok_or_else(path_error)?;
            return Ok((vec![path], vec![]));
        }
        let tool;
        let (data_roles, exec_roles): (&[Role], &[Role]) = match operation {
            "inspect" | "demo_metadata" => (&[Role::Demo], &[]),
            "preflight" | "record" => (&[Role::Demo, Role::Output, Role::Work], &TOOLS),
            "validate_tool" => {
                tool = [serde_json::from_value::<Role>(params.input["tool"].clone())
                    .ok()
                    .filter(|role| role.executable().is_some())
                    .ok_or("工具类型无效")?];
                (&tool, &[])
            }
            _ => return Err(EngineError::new("INVALID_REQUEST", "未知的 CS2 引擎操作")),
        };
        let resolve = |handles: &[String], roles: &[Role]| -> Result<Vec<PathBuf>, EngineError> {
            if handles.len() != roles.len() {
                return Err(path_error());
            }
            handles
                .iter()
                .zip(roles)
                .map(|(handle, role)| {
                    if *role == Role::Demo
                        && let Some(imported) = self
                            .imported
                            .as_ref()
                            .filter(|selected| selected.handle == *handle)
                    {
                        return imported.directory.demo().ok_or_else(path_error);
                    }
                    let (_, choice) = self
                        .selected
                        .get(role)
                        .filter(|(expected, _)| expected == handle)
                        .ok_or_else(path_error)?;
                    check_path(*role, &choice.path, choice.derived)
                        .filter(|path| path == &choice.path && outside_module(path, data))
                        .ok_or_else(path_error)
                })
                .collect()
        };
        let paths = resolve(&params.paths, data_roles)?;
        let executables = resolve(&params.exec_paths, exec_roles)?;
        if let [_, output, _] = paths.as_slice() {
            check_batch_directory(&params.input, output, data)?;
        }
        Ok((paths, executables))
    }
}

fn read_choices(data: &Path) -> Result<Choices, EngineError> {
    Ok(read_module_json(&data.join("cs2-paths.json"), LIMIT)?.unwrap_or_default())
}

pub(super) struct Picked {
    choice: Choice,
    derived_from: Option<PathBuf>,
}

pub(super) fn pick_demo(path: &Path, data: &Path) -> Result<Picked, EngineError> {
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase);
    if matches!(
        extension.as_deref(),
        Some(
            "bz2"
                | "zst"
                | "gz"
                | "7z"
                | "rar"
                | "xz"
                | "tar"
                | "bzip2"
                | "zstd"
                | "tgz"
                | "tbz"
                | "tbz2"
                | "txz"
                | "cab"
                | "lz4"
                | "lzma"
        )
    ) && !supported_archive(path)
    {
        return Err(EngineError::new(
            "INVALID_REQUEST",
            "暂不支持这种压缩格式，请先解压后再拖入 .dem",
        ));
    }
    let is_archive = supported_archive(path);
    if extension.as_deref() != Some("dem") && !is_archive {
        return Err(EngineError::new(
            "INVALID_REQUEST",
            "请选择本机的 .dem 文件",
        ));
    }
    let path = if is_archive {
        check_archive_path(path)
    } else {
        check_path(Role::Demo, path, false)
    }
    .ok_or_else(path_error)?;
    if !outside_module(&path, data) {
        return Err(path_error());
    }
    Ok(Picked {
        choice: Choice {
            path,
            derived: false,
        },
        derived_from: None,
    })
}

fn default_work(data: &Path) -> Result<PathBuf, EngineError> {
    let choices = read_choices(data)?;
    choices
        .get(&Role::Output)
        .and_then(|choice| check_path(Role::Output, &choice.path, false))
        .ok_or_else(|| EngineError::new("INVALID_REQUEST", "请先确认成品目录"))
}

pub(super) async fn choose(
    app: &AppHandle,
    data: &Path,
    option: &Picker,
) -> Result<Option<Picked>, EngineError> {
    let role = option.role;
    let (path, source_output) = match option.source {
        Source::Pick => {
            let Some(path) = pick_path(app, role.folder(), None).await? else {
                return Ok(None);
            };
            (path, None)
        }
        Source::Detected if role.executable().is_some() => {
            let path = discover(role).ok_or("探测结果已失效，请浏览选择工具")?;
            (path, None)
        }
        Source::Default if role == Role::Work => {
            let output = default_work(data)?;
            (output.join(".cs2-work"), Some(output))
        }
        _ => {
            return Err(EngineError::new(
                "INVALID_REQUEST",
                "该路径不支持所选确认方式",
            ));
        }
    };
    if role == Role::Demo {
        return pick_demo(&path, data).map(Some);
    }
    let derived = source_output.is_some();
    let path = check_path(role, &path, derived).ok_or_else(|| {
        EngineError::new(
            "INVALID_REQUEST",
            match role {
                Role::Output | Role::Work => "请选择本机可用的文件夹",
                _ => "请选择该工具的原始可执行文件",
            },
        )
    })?;
    if !outside_module(&path, data) {
        return Err(EngineError::new(
            "PERMISSION_DENIED",
            "请选择模块目录之外的录制文件或路径",
        ));
    }
    if let Some(executable) = role.executable() {
        let title = format!("确认 {executable} 的执行路径");
        if !confirm(app, &title, &path).await? {
            return Ok(None);
        }
    } else if derived && !confirm(app, "确认默认录制工作目录", &path).await? {
        return Ok(None);
    }
    Ok(Some(Picked {
        choice: Choice { path, derived },
        derived_from: source_output,
    }))
}

async fn confirm(app: &AppHandle, title: &str, path: &Path) -> Result<bool, EngineError> {
    let app = app.clone();
    let title = title.to_owned();
    let path = path.display().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .message(format!("{title}\n\n{path}"))
            .title(title)
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show()
    })
    .await
    .map_err(|_| "无法显示路径确认".into())
}

pub(super) fn save(
    data: &Path,
    choices: &mut Authorizations,
    role: Role,
    picked: Picked,
) -> Result<Value, EngineError> {
    if role == Role::Demo && supported_archive(&picked.choice.path) {
        if check_archive_path(&picked.choice.path).as_ref() != Some(&picked.choice.path)
            || !outside_module(&picked.choice.path, data)
        {
            return Err(path_error());
        }
        return choices.select_archive(picked.choice);
    }
    if !outside_module(&picked.choice.path, data)
        || check_path(role, &picked.choice.path, picked.choice.derived).as_ref()
            != Some(&picked.choice.path)
    {
        return Err(path_error());
    }
    if let Some(output) = picked.derived_from
        && default_work(data)? != output
    {
        return Err(EngineError::new(
            "INVALID_REQUEST",
            "成品目录已变更，请重新确认工作目录",
        ));
    }
    if role != Role::Demo {
        let mut saved = read_choices(data)?;
        let clear_work = role == Role::Output
            && saved.get(&Role::Output) != Some(&picked.choice)
            && saved.get(&Role::Work).is_some_and(|choice| choice.derived);
        if clear_work {
            saved.remove(&Role::Work);
        }
        saved.insert(role, picked.choice.clone());
        write_module_json(&data.join("cs2-paths.json"), &saved, LIMIT)?;
        if clear_work {
            choices.selected.remove(&Role::Work);
        }
    } else {
        choices.archive = None;
        choices.imported = None;
    }
    Ok(choices.apply(role, picked.choice))
}

fn candidates() -> BTreeMap<Role, Value> {
    TOOLS
        .into_iter()
        .filter_map(|role| {
            let path = discover(role)?;
            Some((role, json!({"name": path_label(&path), "path": path})))
        })
        .collect()
}

fn discover(role: Role) -> Option<PathBuf> {
    let file = role.executable()?;
    let mut paths = Vec::new();
    if role == Role::Cs2 {
        paths.extend(steam_executables());
    }
    if let Some(system_path) = env::var_os("PATH") {
        paths.extend(env::split_paths(&system_path).map(|path| path.join(file)));
    }
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Some(root) = env::var_os(key).map(PathBuf::from) {
            match role {
                Role::Hlae => paths.extend([
                    root.join("HLAE").join("HLAE.exe"),
                    root.join("AdvancedFX/HLAE/HLAE.exe"),
                ]),
                Role::Ffmpeg => paths.push(root.join("FFmpeg/bin/ffmpeg.exe")),
                _ => {}
            }
        }
    }
    paths
        .into_iter()
        .find_map(|path| check_path(role, &path, false))
}

fn steam_executables() -> Vec<PathBuf> {
    use std::io::Read;
    let mut locations: Vec<PathBuf> = env::var_os("ProgramFiles(x86)")
        .map(|path| PathBuf::from(path).join("Steam"))
        .into_iter()
        .collect();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Some(windows) = env::var_os("SystemRoot") {
            let query = std::process::Command::new(PathBuf::from(windows).join("System32/reg.exe"))
                .args(["query", r"HKCU\Software\Valve\Steam", "/v", "SteamPath"])
                .creation_flags(0x08000000)
                .output();
            if let Ok(output) = query {
                let output = String::from_utf8_lossy(&output.stdout);
                locations.extend(output.lines().filter_map(|line| {
                    let (_, value) = line.split_once("REG_SZ")?;
                    Some(PathBuf::from(value.trim()))
                }));
            }
        }
    }
    let mut libraries = locations.clone();
    for steam in locations {
        let manifest = steam.join("steamapps/libraryfolders.vdf");
        if local_path(&manifest)
            && let Ok(file) = std::fs::File::open(manifest)
        {
            let mut contents = String::new();
            if file.take(1024 * 1024).read_to_string(&mut contents).is_ok() {
                libraries.extend(steam_libraries(&contents));
            }
        }
    }
    libraries
        .into_iter()
        .map(|path| {
            path.join("steamapps/common/Counter-Strike Global Offensive/game/bin/win64/cs2.exe")
        })
        .collect()
}

fn steam_libraries(contents: &str) -> impl Iterator<Item = PathBuf> + '_ {
    contents.lines().filter_map(|line| {
        let path = line.trim().strip_prefix("\"path\"")?.trim();
        let path = path.strip_prefix('"')?.strip_suffix('"')?;
        Some(PathBuf::from(path.replace("\\\\", "\\")))
    })
}

pub(super) fn open_result(
    app: &AppHandle,
    approved: &Path,
    result: &Value,
    requested: Option<&str>,
) -> Result<Value, EngineError> {
    let path = output_to_open(approved, result, requested)?;
    #[allow(deprecated)]
    app.shell()
        .open(path.to_string_lossy().into_owned(), None)
        .map_err(|_| "系统无法打开此成品路径")?;
    Ok(Value::Null)
}

fn output_to_open(
    approved: &Path,
    result: &Value,
    requested: Option<&str>,
) -> Result<PathBuf, EngineError> {
    let batch = &result["batch"];
    let folder = batch["output_dir"]
        .as_str()
        .ok_or("任务没有已发布的成品目录")?;
    let folder = local_canonical(Path::new(folder))
        .filter(|path| path.is_dir())
        .ok_or_else(path_error)?;
    let approved = local_canonical(approved).ok_or_else(path_error)?;
    if folder.parent() != Some(approved.as_path()) {
        return Err(path_error());
    }
    if let Some(path) = requested {
        let listed = batch["segments"]
            .as_array()
            .into_iter()
            .flatten()
            .chain(
                batch["compilations"]
                    .as_object()
                    .into_iter()
                    .flat_map(|items| items.values()),
            )
            .any(|entry| entry["output"].as_str() == Some(path));
        if listed {
            return local_canonical(Path::new(path))
                .filter(|path| {
                    path.starts_with(&folder)
                        && path.is_file()
                        && path
                            .extension()
                            .and_then(|ext| ext.to_str())
                            .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4"))
                })
                .ok_or_else(path_error);
        }
        return Err(path_error());
    }
    Ok(folder)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synthetic_steam_libraries_are_read_from_the_path_keys() {
        let paths = steam_libraries("\"path\"\t\t\"D:\\\\Games\"\n\"label\" \"ignore\"\n")
            .collect::<Vec<_>>();
        assert_eq!(paths, [PathBuf::from(r"D:\Games")]);
    }

    #[test]
    fn guessed_or_role_swapped_paths_are_denied() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("test.dem");
        std::fs::write(&file, b"synthetic").unwrap();
        let module = folder.path().join("module");
        std::fs::create_dir(&module).unwrap();
        let data = module.join("data");
        let path = check_path(Role::Demo, &file, false).unwrap();
        let mut auth = Authorizations::default();
        let handle = auth.apply(
            Role::Demo,
            Choice {
                path: path.clone(),
                derived: false,
            },
        );
        let mut params = StartParams {
            input: json!({"operation": "inspect"}),
            paths: vec![path.to_string_lossy().into_owned()],
            exec_paths: vec![],
        };
        assert_eq!(
            auth.paths(&params, &data).unwrap_err().code,
            "PERMISSION_DENIED"
        );
        params.paths = vec![handle["handle"].as_str().unwrap().into()];
        assert_eq!(auth.paths(&params, &data).unwrap().0, [path]);
        params.input = json!({"operation": "validate_tool", "tool":"hlae"});
        assert_eq!(
            auth.paths(&params, &data).unwrap_err().code,
            "PERMISSION_DENIED"
        );
    }

    #[test]
    fn only_listed_mp4s_under_the_authorized_output_are_openable() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("output");
        let folder = root.join("batch");
        std::fs::create_dir_all(&folder).unwrap();
        let outside = temp.path().join("another.mp4");
        let clip = folder.join("clip.mp4");
        std::fs::write(&clip, b"synthetic").unwrap();
        std::fs::write(&outside, b"synthetic").unwrap();
        let result = json!({"batch": {"output_dir": folder, "segments": [{"output": clip}, {"output": outside}]}});
        assert!(output_to_open(&root, &result, Some(clip.to_str().unwrap())).is_ok());
        assert!(output_to_open(&root, &result, Some(outside.to_str().unwrap())).is_err());
        assert!(output_to_open(&root, &result, None).is_ok());
    }

    #[test]
    fn naming_fields_cannot_escape_the_authorized_output_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = local_canonical(temp.path()).unwrap();
        let module = root.join(CS2_ID);
        std::fs::create_dir(&module).unwrap();
        let data = module.join("data");
        let valid = json!({"platform": "完美", "matchTime": "2026-12-01_2130"});
        assert!(check_batch_directory(&valid, &root, &data).is_ok());
        assert_eq!(
            check_batch_directory(&valid, &module, &data)
                .unwrap_err()
                .code,
            "PERMISSION_DENIED"
        );
        for invalid in [
            json!({"platform": "..\\private", "matchTime": "2026-12-01_2130"}),
            json!({"platform": "官匹", "matchTime": "2026-12-01_21:30"}),
            json!({"platform": "FACEIT", "matchTime": "../../demo.dem"}),
        ] {
            assert_eq!(
                check_batch_directory(&invalid, &root, &data)
                    .unwrap_err()
                    .code,
                "INVALID_REQUEST"
            );
        }
    }

    #[test]
    fn dropped_and_picked_demos_share_validation_and_hide_paths() {
        let fixture = tempfile::tempdir().unwrap();
        let module = fixture.path().join("module");
        std::fs::create_dir(&module).unwrap();
        let data = module.join("data");
        for extension in ["rar", "zst", "7z", "tar.gz", "tar", "xz"] {
            let result = pick_demo(
                &fixture.path().join(format!("fixture.dem.{extension}")),
                &data,
            );
            assert_eq!(
                result.err().unwrap().message,
                "暂不支持这种压缩格式，请先解压后再拖入 .dem"
            );
        }
        let result = pick_demo(&fixture.path().join("fixture.txt"), &data);
        assert_eq!(result.err().unwrap().message, "请选择本机的 .dem 文件");
        let private_demo = module.join("fixture.dem");
        std::fs::write(&private_demo, b"synthetic").unwrap();
        let result = pick_demo(&private_demo, &data);
        assert_eq!(result.err().unwrap().code, "PERMISSION_DENIED");

        let demo = fixture.path().join("合成.DEM");
        std::fs::write(&demo, b"synthetic").unwrap();
        let picked = pick_demo(&demo, &data).unwrap();
        let mut auth = Authorizations::default();
        let view = save(&data, &mut auth, Role::Demo, picked).unwrap();
        assert_eq!(view["name"], "合成.DEM");
        assert!(view.get("path").is_none());
        assert!(Uuid::parse_str(view["handle"].as_str().unwrap()).is_ok());
        assert_eq!(auth.probe(&data).unwrap()["selected"]["demo"], view);
        let params = StartParams {
            input: json!({"operation": "demo_metadata"}),
            paths: vec![view["handle"].as_str().unwrap().into()],
            exec_paths: vec![],
        };
        assert_eq!(
            auth.paths(&params, &data).unwrap().0,
            [local_canonical(&demo).unwrap()]
        );
    }

    fn request(operation: &str, handle: &Value) -> StartParams {
        StartParams {
            input: json!({"operation": operation}),
            paths: vec![handle.as_str().unwrap().into()],
            exec_paths: vec![],
        }
    }

    #[test]
    fn archive_listing_keeps_the_current_demo_and_never_accepts_path_strings() {
        let fixture = tempfile::tempdir().unwrap();
        let module = fixture.path().join("module");
        std::fs::create_dir(&module).unwrap();
        let data = module.join("data");
        let demo = fixture.path().join("fixture.dem");
        std::fs::write(&demo, b"synthetic").unwrap();
        let mut auth = Authorizations::default();
        let current = save(
            &data,
            &mut auth,
            Role::Demo,
            pick_demo(&demo, &data).unwrap(),
        )
        .unwrap();
        for name in ["fixture.ZIP", "fixture.DEM.Gz", "fixture.dem.bz2"] {
            let archive = fixture.path().join(name);
            std::fs::write(&archive, b"synthetic").unwrap();
            let selected = save(
                &data,
                &mut auth,
                Role::Demo,
                pick_demo(&archive, &data).unwrap(),
            )
            .unwrap();
            assert_eq!(selected["name"], name);
            assert!(selected.get("path").is_none());
            assert_eq!(auth.probe(&data).unwrap()["selected"]["demo"], current);
            assert_eq!(
                auth.paths(&request("archive_list", &selected["handle"]), &data)
                    .unwrap()
                    .0,
                [local_canonical(&archive).unwrap()]
            );
            assert!(
                auth.paths(&request("inspect", &selected["handle"]), &data)
                    .is_err()
            );
            assert!(
                auth.paths(&request("archive_extract", &json!(archive)), &data)
                    .is_err()
            );
        }
    }

    #[test]
    fn edited_archive_must_be_selected_again_before_using_an_old_entry_id() {
        let fixture = tempfile::tempdir().unwrap();
        let module = fixture.path().join("module");
        std::fs::create_dir(&module).unwrap();
        let data = module.join("data");
        let archive = fixture.path().join("fixture.zip");
        std::fs::write(&archive, b"synthetic").unwrap();
        let mut auth = Authorizations::default();
        let choice = save(
            &data,
            &mut auth,
            Role::Demo,
            pick_demo(&archive, &data).unwrap(),
        )
        .unwrap();
        assert!(
            auth.paths(&request("archive_list", &choice["handle"]), &data)
                .is_ok()
        );

        std::fs::write(&archive, b"updated synthetic fixture").unwrap();
        let error = auth
            .paths(&request("archive_extract", &choice["handle"]), &data)
            .unwrap_err();
        assert_eq!(error.message, "压缩包已变更，请重新拖入。");
    }

    #[test]
    fn cached_import_is_released_on_close_or_replacement_after_its_last_lease() {
        let fixture = tempfile::tempdir().unwrap();
        let module = fixture.path().join("module");
        let cache = module.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let data = module.join("data");
        let archive = fixture.path().join("fixture.zip");
        let direct = fixture.path().join("direct.dem");
        std::fs::write(&archive, b"synthetic").unwrap();
        std::fs::write(&direct, b"synthetic").unwrap();
        let mut auth = Authorizations::default();

        for close in [true, false] {
            let choice = save(
                &data,
                &mut auth,
                Role::Demo,
                pick_demo(&archive, &data).unwrap(),
            )
            .unwrap();
            let pending = auth
                .begin_import(choice["handle"].as_str().unwrap(), &cache)
                .unwrap();
            let demo = pending.directory.path().join("demo.dem");
            std::fs::write(&demo, b"PBDEMS2\0synthetic").unwrap();
            let mut result = json!({"archiveExtract": {"name": "合成.dem"}});
            auth.finish_import(pending, &mut result).unwrap();
            let selected = &result["archiveExtract"]["demo"];
            assert_eq!(selected["name"], "fixture.zip › 合成.dem");
            assert!(selected.get("path").is_none());
            assert_eq!(auth.probe(&data).unwrap()["selected"]["demo"], *selected);
            assert_eq!(
                auth.paths(&request("inspect", &selected["handle"]), &data)
                    .unwrap()
                    .0,
                [demo.clone()]
            );
            let handle = selected["handle"].as_str().unwrap();
            let recording = auth.imported_directory(handle).unwrap();
            if close {
                auth.close_demo(handle);
                assert_eq!(auth.probe(&data).unwrap()["selected"]["demo"], Value::Null);
            } else {
                save(
                    &data,
                    &mut auth,
                    Role::Demo,
                    pick_demo(&direct, &data).unwrap(),
                )
                .unwrap();
                assert_eq!(
                    auth.probe(&data).unwrap()["selected"]["demo"]["name"],
                    "direct.dem"
                );
            }
            assert!(
                auth.paths(&request("inspect", &selected["handle"]), &data)
                    .is_err()
            );
            assert!(demo.is_file());
            drop(recording);
            assert!(!demo.parent().unwrap().exists());
        }
        assert!(archive.is_file());
    }

    #[cfg(windows)]
    #[test]
    fn cancelled_extraction_discards_partial_cache_and_does_not_replace_demo() {
        use super::super::{State, TaskStatus};

        let fixture = tempfile::tempdir().unwrap();
        let module = fixture.path().join("module");
        let cache = module.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let data = module.join("data");
        let direct = fixture.path().join("current.dem");
        let archive = fixture.path().join("fixture.zip");
        std::fs::write(&direct, b"synthetic").unwrap();
        std::fs::write(&archive, b"synthetic").unwrap();
        let mut auth = Authorizations::default();
        let current = save(
            &data,
            &mut auth,
            Role::Demo,
            pick_demo(&direct, &data).unwrap(),
        )
        .unwrap();
        let selected = save(
            &data,
            &mut auth,
            Role::Demo,
            pick_demo(&archive, &data).unwrap(),
        )
        .unwrap();
        let attempt = auth
            .begin_import(selected["handle"].as_str().unwrap(), &cache)
            .unwrap();
        let directory = attempt.directory.path().to_path_buf();
        std::fs::write(directory.join("demo.dem"), b"PBDEMS2\0synthetic").unwrap();
        let mut status = TaskStatus {
            state: State::Cancelled,
            result: Some(json!({"archiveExtract": {"name": "fixture.dem"}})),
            ..TaskStatus::default()
        };
        status.finish_archive(attempt, Some(&mut auth));
        assert!(status.result.is_none());
        assert!(!directory.exists());
        assert_eq!(auth.probe(&data).unwrap()["selected"]["demo"], current);
    }

    #[test]
    fn desktop_production_data_is_forbidden_using_a_synthetic_root() {
        let fixture = tempfile::tempdir().unwrap();
        let root = local_canonical(fixture.path()).unwrap();
        let official = root.join("com.royce.workbench");
        std::fs::create_dir(&official).unwrap();
        let protected = official.join("fixture.dem");
        std::fs::write(&protected, b"synthetic").unwrap();
        assert!(!outside_production(
            &local_canonical(&protected).unwrap(),
            Some(&root)
        ));
        assert!(outside_production(&root.join("external.dem"), Some(&root)));
    }
}
