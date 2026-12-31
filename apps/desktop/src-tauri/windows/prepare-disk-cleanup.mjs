import { readFileSync, writeFileSync } from "node:fs";

const script = readFileSync(new URL("./remove-disk-service.ps1", import.meta.url), "utf8");
const encoded = Buffer.from(script, "utf16le").toString("base64");
const commandLine = `-NoProfile -NonInteractive -EncodedCommand ${encoded}`;
if (commandLine.length > 30_000) throw new Error("清理命令超出 Windows 参数长度预算");

// NSIS 字符串限长，每一段附加到同一个连续的 Unicode 缓冲区。
const lines = [
  `!define WB_DISK_ARGUMENT_BYTES ${(commandLine.length + 1) * 2}`,
  "!macro WB_DISK_APPEND_ARGUMENTS buffer",
];
const parameter = "${buffer}";
for (let start = 0; start < commandLine.length; start += 500) {
  const segment = commandLine.slice(start, start + 500);
  lines.push(`  System::Call 'kernel32::lstrcatW(p ${parameter}, w "${segment}") p'`);
}
lines.push("!macroend", "");
writeFileSync(process.argv[2], lines.join("\n"), "ascii");
