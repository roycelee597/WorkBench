use super::{inventory, processes};
use crate::commands::ProgramTarget;
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque, hash_map::DefaultHasher},
    ffi::{OsStr, c_void},
    fs::{self, File},
    hash::{Hash, Hasher},
    io::{Read, Seek, SeekFrom},
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::{Component, Path, Prefix},
    ptr::null_mut,
    slice,
};
use windows_sys::Win32::{
    Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS,
        DeleteDC, DeleteObject, GdiFlush, SelectObject,
    },
    Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, GetDriveTypeW, GetFileVersionInfoSizeW, GetFileVersionInfoW,
        VerQueryValueW,
    },
    System::Environment::ExpandEnvironmentStringsW,
    UI::{
        Shell::ExtractIconExW,
        WindowsAndMessaging::{DI_NORMAL, DestroyIcon, DrawIconEx, HICON},
    },
};

const CACHE_LIMIT: usize = 256;
const SIDE: usize = 32;
const IMAGE_BYTES: usize = SIDE * SIDE * 4;
const VERSION_LIMIT: u32 = 512 * 1024;
const LINK_LIMIT: u64 = 256 * 1024;
// 保证一次性查询最满一批仍有足够空间携带图标和版本资源。
const METADATA_PATH_LIMIT: usize = 1_024;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Metadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    program_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    publisher: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    architecture: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    png: Option<String>,
}

#[derive(Serialize)]
pub(super) struct ProgramResult {
    target: ProgramTarget,
    #[serde(flatten)]
    metadata: Metadata,
}

#[derive(Default)]
pub(super) struct ProgramCache {
    files: HashMap<String, Metadata>,
    identities: HashMap<ProgramTarget, Option<String>>,
    file_order: VecDeque<String>,
    identity_order: VecDeque<ProgramTarget>,
}

fn remember<Key: Clone + Eq + Hash, Value>(
    cache: &mut HashMap<Key, Value>,
    order: &mut VecDeque<Key>,
    key: Key,
    value: Value,
) {
    if let Some(previous) = cache.get_mut(&key) {
        *previous = value;
        return;
    }
    if cache.len() >= CACHE_LIMIT
        && let Some(oldest) = order.pop_front()
    {
        cache.remove(&oldest);
    }
    order.push_back(key.clone());
    cache.insert(key, value);
}

impl ProgramCache {
    pub(super) fn read(&mut self, targets: Vec<ProgramTarget>) -> Vec<ProgramResult> {
        let startups = targets
            .iter()
            .any(|target| {
                matches!(target, ProgramTarget::Startup { .. })
                    && !self.identities.contains_key(target)
            })
            .then(inventory::startup)
            .and_then(Result::ok);
        targets
            .into_iter()
            .map(|target| {
                let path = if let Some(path) = self.identities.get(&target) {
                    path.clone()
                } else {
                    let path = match &target {
                        ProgramTarget::Process { pid, started_at } => {
                            processes::verified_program_path(*pid, started_at)
                        }
                        ProgramTarget::Startup { id } => startups
                            .as_ref()
                            .and_then(|rows| {
                                rows.iter()
                                    .find(|row| row["id"].as_str() == Some(id.as_str()))
                            })
                            .and_then(|row| row["command"].as_str())
                            .and_then(command_program_path),
                    };
                    remember(
                        &mut self.identities,
                        &mut self.identity_order,
                        target.clone(),
                        path.clone(),
                    );
                    path
                };

                let metadata = path
                    .and_then(|path| {
                        let key = program_key(&path)?;
                        if let Some(cached) = self.files.get(&key) {
                            return Some(cached.clone());
                        }
                        let mut metadata = read_file(Path::new(&path));
                        metadata.program_key = Some(key.clone());
                        remember(&mut self.files, &mut self.file_order, key, metadata.clone());
                        Some(metadata)
                    })
                    .unwrap_or_default();
                ProgramResult { target, metadata }
            })
            .collect()
    }
}

pub(super) fn stable_key(prefix: &str, identity: impl Hash) -> String {
    let mut hash = DefaultHasher::new();
    identity.hash(&mut hash);
    format!("{prefix}-{:016x}", hash.finish())
}

fn drive_letter(path: &Path) -> Option<u8> {
    if !path.is_absolute()
        || path.components().any(|part| match part {
            Component::ParentDir => true,
            Component::Normal(segment) => segment.encode_wide().any(|unit| unit == b':' as u16),
            _ => false,
        })
    {
        return None;
    }
    match path.components().next()? {
        Component::Prefix(prefix) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => Some(letter),
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn program_key(path: &str) -> Option<String> {
    let normalized = path
        .trim_start_matches(r"\\?\")
        .replace('/', "\\")
        .to_lowercase();
    let file = Path::new(&normalized);
    drive_letter(file)?;
    file.extension()?
        .eq_ignore_ascii_case("exe")
        .then(|| stable_key("exe", normalized))
}

fn wide(value: impl AsRef<OsStr>) -> Vec<u16> {
    value.as_ref().encode_wide().chain([0]).collect()
}

fn local_file(path: &Path) -> bool {
    let Some(letter) = drive_letter(path) else {
        return false;
    };
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
    // 不读取映射网络盘或重解析点，避免资源读取跟随到网络位置。
    const DRIVE_FIXED: u32 = 3;
    if unsafe { GetDriveTypeW(root.as_ptr()) } != DRIVE_FIXED {
        return false;
    }
    let ancestors: Vec<_> = path.ancestors().collect();
    for part in ancestors.into_iter().rev() {
        if !part.is_absolute() {
            continue;
        }
        if !fs::symlink_metadata(part).is_ok_and(|metadata| {
            metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
                && (part != path || metadata.is_file())
        }) {
            return false;
        }
    }
    true
}

fn expand_command(command: &str) -> Option<String> {
    if !command.contains('%') {
        return Some(command.to_owned());
    }
    let mut buffer = vec![0; 32_768];
    let input = wide(command);
    let size = unsafe {
        ExpandEnvironmentStringsW(input.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32)
    } as usize;
    (size > 0 && size <= buffer.len()).then(|| String::from_utf16_lossy(&buffer[..size - 1]))
}

pub(super) fn command_program_path(command: &str) -> Option<String> {
    let command = expand_command(command.trim())?;
    let program = if let Some(quoted) = command.strip_prefix('"') {
        quoted.split_once('"')?.0
    } else {
        // 查找命令中紧跟空白的 exe 后缀，兼容注册表中未加引号的常见写法。
        let end = command
            .as_bytes()
            .windows(4)
            .enumerate()
            .find(|(index, bytes)| {
                bytes.eq_ignore_ascii_case(b".exe")
                    && (command.len() == index + 4
                        || command.as_bytes()[index + 4].is_ascii_whitespace())
            })?
            .0
            + 4;
        &command[..end]
    };
    program_key(program)?;
    Some(program.to_owned())
}

fn read_at_u16(bytes: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes(
        bytes.get(offset..offset.checked_add(2)?)?.try_into().ok()?,
    ))
}

fn read_at_u32(bytes: &[u8], offset: usize) -> Option<u32> {
    Some(u32::from_le_bytes(
        bytes.get(offset..offset.checked_add(4)?)?.try_into().ok()?,
    ))
}

fn link_text(
    info: &[u8],
    header_size: usize,
    wide_offset: usize,
    ansi_offset: usize,
) -> Option<String> {
    if header_size >= 36
        && let Some(offset) = read_at_u32(info, wide_offset).filter(|offset| *offset != 0)
    {
        let offset = offset as usize;
        if offset < header_size {
            return None;
        }
        let text = info
            .get(offset..)?
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(u16::from_le_bytes);
        let mut units = Vec::new();
        for unit in text {
            if unit == 0 {
                return String::from_utf16(&units).ok();
            }
            units.push(unit);
        }
        return None;
    }
    // 旧链接使用系统代码页。只接受不会因代码页变化而改变的 ASCII 路径。
    let offset = read_at_u32(info, ansi_offset)? as usize;
    if offset < header_size {
        return None;
    }
    let text = info.get(offset..)?;
    let path = text.get(..text.iter().position(|byte| *byte == 0)?)?;
    path.is_ascii()
        .then(|| String::from_utf8_lossy(path).into_owned())
}

fn local_link_command(bytes: &[u8]) -> Option<String> {
    if read_at_u32(bytes, 0)? != 76
        || bytes.get(4..20)? != [1, 20, 2, 0, 0, 0, 0, 0, 192, 0, 0, 0, 0, 0, 0, 70]
    {
        return None;
    }
    let flags = read_at_u32(bytes, 20)?;
    let offset = if flags & 1 != 0 {
        78 + usize::from(read_at_u16(bytes, 76)?)
    } else {
        76
    };
    if flags & 2 == 0 {
        return None;
    }
    let size = read_at_u32(bytes, offset)? as usize;
    let info = bytes.get(offset..offset.checked_add(size)?)?;
    if read_at_u32(info, 8)? & 1 == 0 {
        return None;
    }
    let header_size = read_at_u32(info, 4)? as usize;
    if !(28..=info.len()).contains(&header_size) {
        return None;
    }
    let base = link_text(info, header_size, 28, 16)?;
    let suffix = link_text(info, header_size, 32, 24)?;
    let path = format!("{base}{suffix}");
    program_key(&path)?;
    let unicode_strings = flags & 128 != 0;
    let mut at = offset.checked_add(size)?;
    let mut command = format!("\"{path}\"");
    for flag in [4, 8, 16, 32] {
        if flags & flag == 0 {
            continue;
        }
        let count = usize::from(read_at_u16(bytes, at)?);
        at += 2;
        let size = count * if unicode_strings { 2 } else { 1 };
        let raw = bytes.get(at..at.checked_add(size)?)?;
        at += size;
        if flag == 32 && count > 0 {
            let arguments = if unicode_strings {
                String::from_utf16_lossy(
                    &raw.as_chunks::<2>()
                        .0
                        .iter()
                        .copied()
                        .map(u16::from_le_bytes)
                        .collect::<Vec<_>>(),
                )
            } else {
                String::from_utf8_lossy(raw).into_owned()
            };
            command.push(' ');
            command.push_str(&arguments);
        }
    }
    Some(command)
}

pub(super) fn link_command(path: &Path) -> Option<String> {
    if !local_file(path) {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(LINK_LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= LINK_LIMIT)
        .then(|| local_link_command(&bytes))
        .flatten()
}

#[derive(Default)]
struct VersionValues {
    description: Option<String>,
    publisher: Option<String>,
    file_version: Option<String>,
}

fn version_values(path: &[u16]) -> VersionValues {
    let size = unsafe { GetFileVersionInfoSizeW(path.as_ptr(), null_mut()) };
    if size == 0 || size > VERSION_LIMIT {
        return VersionValues::default();
    }
    let mut buffer = vec![0_u8; size as usize];
    if unsafe { GetFileVersionInfoW(path.as_ptr(), 0, size, buffer.as_mut_ptr().cast()) } == 0 {
        return VersionValues::default();
    }

    // VerQueryValue 给出指向资源内部的地址。验证范围再读取长度受控的文本。
    let query = |key: &str, bytes_per_unit: usize| -> Option<&[u8]> {
        let mut value = null_mut::<c_void>();
        let mut count = 0;
        if unsafe {
            VerQueryValueW(
                buffer.as_ptr().cast(),
                wide(key).as_ptr(),
                &mut value,
                &mut count,
            )
        } == 0
        {
            return None;
        }
        let offset = (value as usize).checked_sub(buffer.as_ptr() as usize)?;
        buffer.get(offset..offset.checked_add((count as usize).checked_mul(bytes_per_unit)?)?)
    };
    version_fields(query)
}

fn version_fields<'a>(query: impl Fn(&str, usize) -> Option<&'a [u8]>) -> VersionValues {
    let translations = query(r"\VarFileInfo\Translation", 1)
        .unwrap_or(&[])
        .as_chunks::<4>()
        .0
        .iter()
        .take(32)
        .map(|translation| {
            (
                u16::from_le_bytes([translation[0], translation[1]]),
                u16::from_le_bytes([translation[2], translation[3]]),
            )
        })
        .chain([(0x409, 0x04b0), (0x409, 0x04e4)])
        .collect::<Vec<_>>();
    let property = |field: &str| {
        translations.iter().find_map(|(language, page)| {
            let units = query(
                &format!(r"\StringFileInfo\{language:04x}{page:04x}\{field}"),
                2,
            )?
            .as_chunks::<2>()
            .0
            .iter()
            .copied()
            .map(u16::from_le_bytes)
            .take(192)
            .take_while(|unit| *unit != 0)
            .collect::<Vec<_>>();
            let text: String = String::from_utf16_lossy(&units)
                .trim()
                .chars()
                .filter(|character| !character.is_control())
                .collect();
            (!text.is_empty()).then_some(text)
        })
    };
    VersionValues {
        description: property("FileDescription").or_else(|| property("ProductName")),
        publisher: property("CompanyName"),
        file_version: property("FileVersion").or_else(|| fixed_version(query(r"\", 1)?)),
    }
}

fn fixed_version(bytes: &[u8]) -> Option<String> {
    let field = |index: usize| {
        let start = index * 4;
        let bytes: [u8; 4] = bytes.get(start..start + 4)?.try_into().ok()?;
        Some(u32::from_le_bytes(bytes))
    };
    if field(0)? != 0xfeef_04bd {
        return None;
    }
    let high = field(2)?;
    let low = field(3)?;
    Some(format!(
        "{}.{}.{}.{}",
        high >> 16,
        high & 65535,
        low >> 16,
        low & 65535
    ))
}

fn pe_architecture(image: &mut (impl Read + Seek)) -> Option<&'static str> {
    let mut dos = [0_u8; 64];
    image.read_exact(&mut dos).ok()?;
    if !dos.starts_with(b"MZ") {
        return None;
    }
    let offset = u32::from_le_bytes(dos[60..].try_into().ok()?);
    if !(64..=1_048_576).contains(&offset) {
        return None;
    }
    image.seek(SeekFrom::Start(u64::from(offset))).ok()?;
    let mut pe = [0_u8; 6];
    image.read_exact(&mut pe).ok()?;
    if !pe.starts_with(b"PE\0\0") {
        return None;
    }
    match u16::from_le_bytes([pe[4], pe[5]]) {
        0x014c => Some("x86"),
        0x8664 => Some("x64"),
        0x01c0 | 0x01c4 => Some("ARM"),
        0xaa64 => Some("ARM64"),
        0xa641 => Some("ARM64EC"),
        0xa64e => Some("ARM64X"),
        _ => None,
    }
}

struct Icon(HICON);

impl Drop for Icon {
    fn drop(&mut self) {
        unsafe { DestroyIcon(self.0) };
    }
}

fn rgba_icon(path: &[u16]) -> Option<Vec<u8>> {
    let mut raw = null_mut();
    let found = unsafe { ExtractIconExW(path.as_ptr(), 0, &mut raw, null_mut(), 1) };
    if raw.is_null() {
        return None;
    }
    let icon = Icon(raw);
    if found == 0 {
        return None;
    }
    let dc = unsafe { CreateCompatibleDC(null_mut()) };
    if dc.is_null() {
        return None;
    }
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: SIDE as i32,
            biHeight: -(SIDE as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = null_mut();
    let bitmap = unsafe { CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0) };
    let rgba = if bitmap.is_null() || bits.is_null() {
        None
    } else {
        let previous = unsafe { SelectObject(dc, bitmap) };
        let rgba = if previous.is_null() || previous as isize == -1 {
            None
        } else {
            let render = |background: u8| -> Option<Vec<u8>> {
                // 两种背景可同时还原有 alpha 和只有透明蒙版的旧式图标。
                unsafe {
                    bits.cast::<u8>().write_bytes(background, IMAGE_BYTES);
                }
                let drew = unsafe {
                    DrawIconEx(
                        dc,
                        0,
                        0,
                        icon.0,
                        SIDE as i32,
                        SIDE as i32,
                        0,
                        null_mut(),
                        DI_NORMAL,
                    )
                };
                unsafe { GdiFlush() };
                (drew != 0)
                    .then(|| unsafe { slice::from_raw_parts(bits.cast(), IMAGE_BYTES) }.to_vec())
            };
            render(0)
                .zip(render(255))
                .map(|(dark, light)| recover_alpha(&dark, &light))
        };
        if !previous.is_null() && previous as isize != -1 {
            unsafe { SelectObject(dc, previous) };
        }
        rgba
    };
    if !bitmap.is_null() {
        unsafe { DeleteObject(bitmap) };
    }
    unsafe { DeleteDC(dc) };
    rgba
}

fn recover_alpha(dark: &[u8], light: &[u8]) -> Vec<u8> {
    let mut rgba = Vec::with_capacity(IMAGE_BYTES);
    for (base, alternate) in dark.as_chunks::<4>().0.iter().zip(light.as_chunks::<4>().0) {
        let difference = (0..3)
            .map(|i| alternate[i].saturating_sub(base[i]))
            .max()
            .unwrap_or(255);
        let alpha = 255 - difference;
        for i in [2, 1, 0] {
            let value = if alpha == 0 {
                0
            } else {
                (u16::from(base[i]) * 255 / u16::from(alpha)).min(255) as u8
            };
            rgba.push(value);
        }
        rgba.push(alpha);
    }
    rgba
}

fn png_chunk(output: &mut Vec<u8>, tag: &[u8; 4], bytes: &[u8]) {
    output.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    output.extend_from_slice(tag);
    output.extend_from_slice(bytes);
    let mut crc = u32::MAX;
    for byte in tag.iter().chain(bytes) {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb8_8320 & 0u32.wrapping_sub(crc & 1));
        }
    }
    output.extend_from_slice(&(!crc).to_be_bytes());
}

fn encode_png(rgba: &[u8]) -> Vec<u8> {
    let mut raster = Vec::with_capacity(IMAGE_BYTES + SIDE);
    for row in rgba.as_chunks::<{ SIDE * 4 }>().0 {
        raster.push(0); // PNG 行过滤方式 None。
        raster.extend_from_slice(row);
    }
    let mut output = vec![137, 80, 78, 71, 13, 10, 26, 10];
    let mut header = Vec::with_capacity(13);
    header.extend_from_slice(&(SIDE as u32).to_be_bytes());
    header.extend_from_slice(&(SIDE as u32).to_be_bytes());
    header.extend_from_slice(&[8, 6, 0, 0, 0]);
    png_chunk(&mut output, b"IHDR", &header);

    // zlib 中一个不压缩的 DEFLATE 末块。固定 32px 图标总能装进一块。
    let mut zlib = vec![0x78, 0x01, 0x01];
    let size = raster.len() as u16;
    zlib.extend_from_slice(&size.to_le_bytes());
    zlib.extend_from_slice(&(!size).to_le_bytes());
    let (mut a, mut b) = (1u32, 0u32);
    for byte in &raster {
        a = (a + u32::from(*byte)) % 65_521;
        b = (b + a) % 65_521;
    }
    zlib.extend_from_slice(&raster);
    zlib.extend_from_slice(&((b << 16) | a).to_be_bytes());
    png_chunk(&mut output, b"IDAT", &zlib);
    png_chunk(&mut output, b"IEND", &[]);
    output
}

fn base64(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let [a, b, c] = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        output.push(ALPHABET[(a >> 2) as usize] as char);
        output.push(ALPHABET[((a & 3) << 4 | b >> 4) as usize] as char);
        output.push(if chunk.len() > 1 {
            ALPHABET[((b & 15) << 2 | c >> 6) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            ALPHABET[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    output
}

fn read_file(path: &Path) -> Metadata {
    let image_path = path
        .to_str()
        .filter(|path| path.len() <= METADATA_PATH_LIMIT)
        .map(str::to_owned);
    if !local_file(path) {
        return Metadata {
            image_path,
            ..Default::default()
        };
    }
    let architecture = File::open(path)
        .ok()
        .and_then(|mut image| pe_architecture(&mut image));
    let path = wide(path);
    let version = version_values(&path);
    let png = rgba_icon(&path).map(|pixels| base64(&encode_png(&pixels)));
    Metadata {
        description: version.description,
        publisher: version.publisher,
        file_version: version.file_version,
        architecture,
        image_path,
        png,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn wide_bytes(text: &str) -> Vec<u8> {
        text.encode_utf16()
            .chain([0])
            .flat_map(u16::to_le_bytes)
            .collect()
    }

    #[test]
    fn version_info_uses_translated_description_and_company_name() {
        let name = wide_bytes(" 示例应用\r\n ");
        let company = wide_bytes("示例发布者");
        let version_text = wide_bytes("1.2.3.4");
        let version = version_fields(|key, unit| match (key, unit) {
            (r"\VarFileInfo\Translation", 1) => Some(&[0x04, 0x08, 0xb0, 0x04]),
            (r"\StringFileInfo\080404b0\FileDescription", 2) => Some(&name),
            (r"\StringFileInfo\080404b0\CompanyName", 2) => Some(&company),
            (r"\StringFileInfo\080404b0\FileVersion", 2) => Some(&version_text),
            _ => None,
        });
        assert_eq!(version.description.as_deref(), Some("示例应用"));
        assert_eq!(version.publisher.as_deref(), Some("示例发布者"));
        assert_eq!(version.file_version.as_deref(), Some("1.2.3.4"));
        let fixed = [0xfeef_04bd_u32, 0x0001_0000, 0x0002_0008, 0x0000_0001]
            .into_iter()
            .flat_map(u32::to_le_bytes)
            .collect::<Vec<_>>();
        let version = version_fields(|key, _| {
            if key == r"\" {
                Some(&fixed)
            } else {
                key.ends_with(r"\ProductName").then_some(&name)
            }
        });
        assert_eq!(version.description.as_deref(), Some("示例应用"));
        assert_eq!(version.file_version.as_deref(), Some("2.8.0.1"));
    }

    #[test]
    fn machine_type_is_read_from_a_bounded_pe_header() {
        let mut image = vec![0_u8; 70];
        image[..2].copy_from_slice(b"MZ");
        image[60] = 64;
        image[64..68].copy_from_slice(b"PE\0\0");
        for (machine, label) in [
            (0x014c_u16, "x86"),
            (0x8664, "x64"),
            (0xaa64, "ARM64"),
            (0xa641, "ARM64EC"),
        ] {
            image[68..70].copy_from_slice(&machine.to_le_bytes());
            assert_eq!(
                pe_architecture(&mut std::io::Cursor::new(&image)),
                Some(label)
            );
        }
        image[61] = 0xff;
        assert_eq!(pe_architecture(&mut std::io::Cursor::new(&image)), None);
    }

    #[test]
    fn commands_identify_local_executables_without_following_remote_paths() {
        let quoted = r#""X:\Synthetic Data\Demo.exe" --launch"#;
        let unquoted = r"x:\synthetic data\demo.exe --launch";
        let resolve = |command| program_key(&command_program_path(command).unwrap());
        assert_eq!(resolve(quoted), resolve(unquoted));
        assert!(resolve(quoted).is_some());
        for command in [
            r#"\\server\share\demo.exe --launch"#,
            r"demo.exe --launch",
            r#"X:\sample\..\demo.exe"#,
            r#"X:\sample\demo.txt:demo.exe"#,
            r#"X:\sample\script.ps1"#,
        ] {
            assert_eq!(command_program_path(command), None);
        }
    }

    #[test]
    fn shortcut_extracts_local_command_and_arguments_from_synthetic_data() {
        const ID: [u8; 16] = [1, 20, 2, 0, 0, 0, 0, 0, 192, 0, 0, 0, 0, 0, 0, 70];
        let base = br"X:\Synthetic Data\";
        let suffix = b"Demo.exe";
        let arguments = b"--launch";
        let mut link = vec![0; 76];
        link[..4].copy_from_slice(&76_u32.to_le_bytes());
        link[4..20].copy_from_slice(&ID);
        link[20..24].copy_from_slice(&34_u32.to_le_bytes());
        let size = 28 + base.len() + 1 + suffix.len() + 1;
        let suffix_offset = 28 + base.len() + 1;
        for field in [size, 28, 1, 0, 28, 0, suffix_offset] {
            link.extend_from_slice(&(field as u32).to_le_bytes());
        }
        link.extend_from_slice(base);
        link.push(0);
        link.extend_from_slice(suffix);
        link.push(0);
        link.extend_from_slice(&(arguments.len() as u16).to_le_bytes());
        link.extend_from_slice(arguments);
        assert_eq!(
            local_link_command(&link).as_deref(),
            Some(r#""X:\Synthetic Data\Demo.exe" --launch"#)
        );
        assert_eq!(local_link_command(&link[..100]), None);
    }

    #[test]
    fn process_identity_caches_missing_results_and_evicts_old_items() {
        let mut cache = ProgramCache::default();
        let targets = (0..CACHE_LIMIT + 1)
            .map(|i| ProgramTarget::Process {
                pid: u32::MAX - i as u32,
                started_at: "2026-01-01T00:00:00Z".into(),
            })
            .collect::<Vec<_>>();
        let items = cache.read(targets.clone());
        assert_eq!(cache.identities.len(), CACHE_LIMIT);
        assert_eq!(cache.identity_order.len(), CACHE_LIMIT);
        assert!(!cache.identities.contains_key(&targets[0]));
        assert!(cache.identities[&targets[1]].is_none());
        assert!(cache.identities[targets.last().unwrap()].is_none());
        assert_eq!(json!(&items[0]), json!({"target":targets[0]}));
    }

    #[test]
    fn win32_draws_a_synthetic_icon_and_our_png_keeps_dimensions_and_pixels() {
        let directory = tempfile::tempdir().unwrap();
        let icon = directory.path().join("synthetic.ico");
        let mut bytes = vec![0, 0, 1, 0, 1, 0, 32, 32, 0, 0, 1, 0, 32, 0];
        for field in [40 + IMAGE_BYTES as u32 + 128, 22, 40, 32, 64] {
            bytes.extend_from_slice(&field.to_le_bytes());
        }
        bytes.extend_from_slice(&[1, 0, 32, 0]);
        bytes.extend_from_slice(&[0; 24]);
        for _ in 0..SIDE * SIDE {
            bytes.extend_from_slice(&[0, 0, 255, 255]);
        }
        bytes.extend_from_slice(&[0; 128]);
        fs::write(&icon, bytes).unwrap();
        let rgba = rgba_icon(&wide(&icon)).unwrap_or_default();
        assert_eq!(rgba.len(), IMAGE_BYTES);
        assert_eq!(&rgba[..4], [255, 0, 0, 255]);
        let png = encode_png(&rgba);
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(
            &png[8..33],
            b"\0\0\0\rIHDR\0\0\0\x20\0\0\0\x20\x08\x06\0\0\0\x73\x7a\x7a\xf4"
        );
        assert_eq!(&png[37..41], b"IDAT");
        assert_eq!(&png[41..44], &[0x78, 0x01, 0x01]);
        let len = u16::from_le_bytes([png[44], png[45]]) as usize;
        assert_eq!(len, IMAGE_BYTES + SIDE);
        assert_eq!(&png[48..53], &[0, 255, 0, 0, 255]);
        assert_eq!(&png[png.len() - 8..], b"IEND\xae\x42\x60\x82");
        assert!(base64(&png).starts_with("iVBORw0KGgo"));
    }
}
