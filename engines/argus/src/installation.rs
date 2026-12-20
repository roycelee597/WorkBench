use std::path::PathBuf;

#[cfg(any(windows, test))]
fn installation_values<'a>(location: &'a str, filename: &'a str) -> Option<(&'a str, &'a str)> {
    let location = location.trim();
    let location = location
        .strip_prefix('"')
        .and_then(|text| text.strip_suffix('"'))
        .unwrap_or(location);
    let filename = filename.trim();
    let mut components = location.split(['/', '\\']);
    let drive = components.next()?.as_bytes();
    if drive.len() != 2
        || !drive[0].is_ascii_alphabetic()
        || drive[1] != b':'
        || location.len() < 3
        || components.any(|part| {
            part == ".."
                || part
                    .trim_end_matches([' ', '.'])
                    .eq_ignore_ascii_case("Argus Privileged")
                || part.contains(['"', ':', '<', '>', '|', '*', '?'])
                || part.chars().any(char::is_control)
        })
        || filename.contains(['/', '\\', '"', ':', '<', '>', '|', '*', '?'])
        || filename.chars().any(char::is_control)
        || !filename
            .get(filename.len().checked_sub(4)?..)?
            .eq_ignore_ascii_case(".exe")
        || filename.len() <= 4
    {
        return None;
    }
    Some((location, filename))
}

#[cfg(windows)]
pub fn discover() -> Option<PathBuf> {
    use std::{
        fs,
        path::{Component, Path, Prefix},
        ptr::null_mut,
    };
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{
            HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6432KEY,
            RRF_SUBKEY_WOW6464KEY, RegGetValueW,
        },
    };

    const CURRENT_VERSION: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion";
    const ARGUS_UNINSTALL: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Argus";

    fn read(key: &str, value: &str, view: u32) -> Option<String> {
        let wide = |text: &str| text.encode_utf16().chain([0]).collect::<Vec<_>>();
        let key = wide(key);
        let value = wide(value);
        let mut text = vec![0u16; 32_768];
        let mut bytes = (text.len() * size_of::<u16>()) as u32;
        // 只读查询系统注册表，缓冲区包含终止字符。
        let result = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | view,
                null_mut(),
                text.as_mut_ptr().cast(),
                &mut bytes,
            )
        };
        if result != ERROR_SUCCESS {
            return None;
        }
        let text = text.split(|&unit| unit == 0).next()?;
        String::from_utf16(text).ok()
    }

    fn is_local(path: &Path) -> bool {
        matches!(
            path.components().next(),
            Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        ) && path.is_absolute()
    }

    let views = [RRF_SUBKEY_WOW6464KEY, RRF_SUBKEY_WOW6432KEY, 0];
    let program_files: Vec<_> = views
        .iter()
        .flat_map(|&view| {
            ["ProgramFilesDir", "ProgramFilesDir (x86)"]
                .into_iter()
                .filter_map(move |name| read(CURRENT_VERSION, name, view))
        })
        .filter(|name| is_local(Path::new(name)))
        .filter_map(|name| fs::canonicalize(name).ok())
        .filter(|path| is_local(path))
        .collect();

    views.into_iter().find_map(|view| {
        let location = read(ARGUS_UNINSTALL, "InstallLocation", view)?;
        let filename = read(ARGUS_UNINSTALL, "MainBinaryName", view)?;
        let (location, filename) = installation_values(&location, &filename)?;
        let path = fs::canonicalize(Path::new(location).join(filename)).ok()?;
        let in_program_files = program_files.iter().any(|root| {
            path.strip_prefix(root).is_ok_and(|relative| {
                relative.components().all(|part| {
                    !part
                        .as_os_str()
                        .to_string_lossy()
                        .eq_ignore_ascii_case("Argus Privileged")
                })
            })
        });
        (is_local(&path) && in_program_files && path.is_file()).then_some(path)
    })
}

#[cfg(not(windows))]
pub fn discover() -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::installation_values;

    #[test]
    fn uninstaller_location_may_be_quoted_and_use_a_local_drive() {
        assert_eq!(
            installation_values(r#" "C:\Program Files\Argus" "#, "argus.exe"),
            Some((r"C:\Program Files\Argus", "argus.exe"))
        );
        assert_eq!(
            installation_values(r"D:\应用\Argus", "Argus.EXE"),
            Some((r"D:\应用\Argus", "Argus.EXE"))
        );
    }

    #[test]
    fn uninstaller_resolves_only_a_named_executable_in_a_local_directory() {
        for (location, filename) in [
            (r"C:\Program Files\Argus", r"..\argus.exe"),
            (r"C:\Program Files\ARGUS PRIVILEGED", "argus.exe"),
            (r"C:\Program Files\Argus Privileged. ", "argus.exe"),
            (r"C:\Program Files\Argus\..\Other", "argus.exe"),
            (r"\\remote\Program Files\Argus", "argus.exe"),
            (r"C:Program Files\Argus", "argus.exe"),
            (r"C:\Program Files\Argus", "argus.cmd"),
            (r#"C:\Program Files\Argus""#, "argus.exe"),
        ] {
            assert!(installation_values(location, filename).is_none());
        }
    }
}
