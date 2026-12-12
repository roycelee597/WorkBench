export function fileSize(bytes: number | null) {
  if (bytes === null) return "大小未提供";
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

export function conciseDuration(seconds: number) {
  const rounded = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  return minutes > 0 ? `${minutes} 分 ${remainder} 秒` : `${remainder} 秒`;
}

export function hideShareCodes(text: string) {
  return text.replace(
    /\b(?:CSGO(?:-[A-HJ-Za-fh-km-z2-9]{5}){5}|CS[A-HJ-Za-fh-km-z2-9]{44})\b/gu,
    "已隐藏的准星分享码",
  );
}
