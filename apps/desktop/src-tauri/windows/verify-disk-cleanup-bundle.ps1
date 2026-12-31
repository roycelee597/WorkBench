param([string]$ReleasePath = [IO.Path]::Combine($PSScriptRoot, '..', 'target', 'release'))

$ErrorActionPreference = 'Stop'
$release = [IO.Path]::GetFullPath($ReleasePath)
$nsis = @(Get-ChildItem -LiteralPath (Join-Path $release 'nsis') -Filter 'installer.nsi' -File -Recurse)
$setups = @(Get-ChildItem -LiteralPath (Join-Path $release 'bundle/nsis') -Filter '*-setup.exe' -File)
if ($nsis.Count -ne 1 -or $setups.Count -ne 1) { throw '缺少唯一的 Tauri NSIS 脚本或安装包。' }
$source = [IO.File]::ReadAllText($nsis[0].FullName)
if ($source -notmatch '(?m)^!define BUNDLEID "com\.royce\.workbench"\s*$' -or
    $source -notmatch '(?m)^\s*!include "[^"\r\n]*[\\/]disk-service-cleanup\.nsh"\s*$' -or
    $source -notmatch '(?ms)^Section Uninstall\s+.*?!insertmacro NSIS_HOOK_PREUNINSTALL.*?^SectionEnd') {
    throw '生成的正式 NSIS 卸载段未接入增强数据清理。'
}
'生成的 NSIS 安装包已接入清理钩子。'

$msi = @(Get-ChildItem -LiteralPath (Join-Path $release 'bundle/msi') -Filter '*.msi' -File)
if ($msi.Count -ne 1) { throw '缺少唯一的 MSI 安装包。' }

function Invoke-ComMethod($object, [string]$name, [object[]]$arguments) {
    $object.GetType().InvokeMember($name, [Reflection.BindingFlags]::InvokeMethod, $null, $object, $arguments)
}

function Get-ComRecordField($record, [string]$property, [int]$index) {
    $record.GetType().InvokeMember($property, [Reflection.BindingFlags]::GetProperty, $null, $record, @($index))
}

function Read-MsiRecord($database, [string]$query) {
    $view = Invoke-ComMethod $database 'OpenView' @($query)
    $null = Invoke-ComMethod $view 'Execute' @()
    Invoke-ComMethod $view 'Fetch' @()
    $null = Invoke-ComMethod $view 'Close' @()
}

# 只用 Windows Installer 数据库接口读取 MSI 元数据。模式 0 只读，不启动安装程序。
$installer = New-Object -ComObject 'WindowsInstaller.Installer'
$database = Invoke-ComMethod $installer 'OpenDatabase' @($msi[0].FullName, 0)
$action = Read-MsiRecord $database 'SELECT `Type`, `Source`, `Target` FROM `CustomAction` WHERE `Action` = ''WorkBenchRemoveDiskService'''
$type = Get-ComRecordField $action 'IntegerData' 1
$binary = Get-ComRecordField $action 'StringData' 2
$entry = Get-ComRecordField $action 'StringData' 3
# 1 表示 MSI 内嵌 DLL。0x40 忽略返回失败，0x400 延后执行，0x800 使用 MSI 服务身份。
if ($type -ne 0xc41 -or $binary -ne 'WbDiskCleanup' -or $entry -ne 'WorkBenchDiskCleanup') {
    throw '生成的 MSI 未配置非阻塞的内嵌服务清理动作。'
}
$sequence = Read-MsiRecord $database 'SELECT `Condition`, `Sequence` FROM `InstallExecuteSequence` WHERE `Action` = ''WorkBenchRemoveDiskService'''
$condition = Get-ComRecordField $sequence 'StringData' 1
if ($condition -ne 'Installed AND REMOVE~="ALL" AND NOT UPGRADINGPRODUCTCODE AND ProductName="WorkBench"') {
    throw '生成的 MSI 清理动作没有限制为正式实例完整卸载。'
}
'生成的 MSI 已包含非阻塞的服务清理动作。'
