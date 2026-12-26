use std::{
    fs,
    path::{Component, Path, PathBuf, Prefix},
    ptr::null_mut,
};
use windows_sys::Win32::System::Registry::{
    HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6432KEY,
    RRF_SUBKEY_WOW6464KEY, RegGetValueW,
};

const UNINSTALL_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Argus";
const VIEWS: [u32; 3] = [RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY, 0];

fn local_drive(path: &Path) -> bool {
    path.is_absolute()
        && matches!(path.components().next(), Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
}

fn privileged(path: &Path) -> bool {
    path.components().any(|part| {
        part.as_os_str()
            .to_string_lossy()
            .trim_end_matches([' ', '.'])
            .eq_ignore_ascii_case("Argus Privileged")
    })
}

fn parse(location: &str, binary: &str) -> Option<PathBuf> {
    let location = location.trim();
    let location = match (location.starts_with('"'), location.ends_with('"')) {
        (true, true) if location.len() > 2 => &location[1..location.len() - 1],
        (false, false) => location,
        _ => return None,
    };
    let binary = binary.trim();
    // 只接受机器级安装目录中的单个可执行文件名。
    if location.chars().any(char::is_control)
        || location.contains(['"', '<', '>', '|', '*', '?'])
        || location[location.get(..2).map_or(0, str::len)..].contains(':')
        || location
            .split(['/', '\\'])
            .any(|part| part.trim_end_matches(' ') == "..")
        || binary.chars().any(char::is_control)
        || binary.contains(['/', '\\', '"', '<', '>', '|', '*', '?', ':'])
        || binary.len() <= 4
        || !binary.to_ascii_lowercase().ends_with(".exe")
    {
        return None;
    }
    let root = Path::new(location);
    (local_drive(root) && !privileged(root)).then(|| root.join(binary))
}

fn read(key: &str, name: &str, view: u32) -> Option<String> {
    let key: Vec<_> = key.encode_utf16().chain([0]).collect();
    let name: Vec<_> = name.encode_utf16().chain([0]).collect();
    let mut text = vec![0u16; 32_768];
    let mut bytes = (text.len() * size_of::<u16>()) as u32;
    // 只从 HKLM 读取字符串，缓冲区上限与 Win32 长路径一致。
    let result = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | view,
            null_mut(),
            text.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    if result != 0 {
        return None;
    }
    String::from_utf16(text.split(|&unit| unit == 0).next()?).ok()
}

pub(super) fn locate() -> Option<PathBuf> {
    VIEWS.into_iter().find_map(|view| {
        let location = read(UNINSTALL_KEY, "InstallLocation", view)?;
        let binary = read(UNINSTALL_KEY, "MainBinaryName", view)?;
        let path = fs::canonicalize(parse(&location, &binary)?).ok()?;
        (local_drive(&path) && !privileged(&path) && path.is_file()).then_some(path)
    })
}

#[cfg(test)]
mod tests {
    use super::parse;
    use std::path::PathBuf;

    #[test]
    fn accepts_quoted_location_and_trims_registry_values() {
        assert_eq!(
            parse(r#" "C:\Program Files\Argus" "#, " Argus.exe "),
            Some(PathBuf::from(r"C:\Program Files\Argus\Argus.exe"))
        );
    }

    #[test]
    fn rejects_privileged_remote_unc_and_path_components_in_binary() {
        for (location, name) in [
            (r"C:\Argus Privileged", "argus.exe"),
            (r"C:\Argus Privileged. ", "argus.exe"),
            (r"\\server\Apps\Argus", "argus.exe"),
            (r"D:Apps\Argus", "argus.exe"),
            (r"C:\Apps\..\Argus", "argus.exe"),
            (r"C:\Apps\Argus", r"..\argus.exe"),
            (r#""C:\Apps\Argus"#, "argus.exe"),
        ] {
            assert!(parse(location, name).is_none(), "{location}");
        }
    }
}
