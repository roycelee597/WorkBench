$ErrorActionPreference = 'Stop'
$stage = $null
$stageCreated = $false

function Assert-ProtectedEntry([IO.FileSystemInfo]$entry, [uint32]$dangerousRights) {
    if (!$entry.Exists -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'entry' }
    $trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $sidType = [Security.Principal.SecurityIdentifier]
    $acl = $entry.GetAccessControl()
    if ($trusted -notcontains $acl.GetOwner($sidType).Value) { throw 'owner' }
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            !($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            ([int32]$rule.FileSystemRights -band $dangerousRights) -and
            ($trusted -notcontains $rule.IdentityReference.Value)) { throw 'permissions' }
    }
}

try {
    # 所有路径固定从 Windows 的 Program Files 目录推导，不读取外部参数及注册表 ImagePath。
    $programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
    if (!$programFiles -or $programFiles -notmatch '^[A-Za-z]:\\') { exit 3 }
    $instance = [IO.Path]::Combine($programFiles, 'WorkBenchDisk', 'com.royce.workbench')
    $parents = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    for ($parent = [IO.DirectoryInfo]::new($instance); $parent; $parent = $parent.Parent) {
        $parents.Push($parent)
    }
    while ($parents.Count) {
        $parent = $parents.Pop()
        $mask = if ($parent.FullName.Length -ge $programFiles.Length) { 0x500d0156 } else { 0x500d0150 }
        Assert-ProtectedEntry $parent $mask
    }

    # 源和摘要都必须受保护，复制的字节必须与受保护登记吻合。
    $source = [IO.FileInfo]::new([IO.Path]::Combine($instance, 'workbench-disk-service.exe'))
    $marker = [IO.FileInfo]::new([IO.Path]::Combine($instance, 'install.txt'))
    Assert-ProtectedEntry $source 0x500d0156
    Assert-ProtectedEntry $marker 0x500d0156
    if ($marker.Length -gt 256 -or $source.Length -lt 2 -or $source.Length -gt 16777216) { exit 3 }
    $record = [IO.File]::ReadAllText($marker.FullName)
    if ($record -cnotmatch '\Aowner=S-1-[0-9-]+\nsha256=([0-9a-f]{64})\n\z') { exit 3 }
    $expected = $Matches[1]
    $bytes = [IO.File]::ReadAllBytes($source.FullName)
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $actual = [BitConverter]::ToString($hasher.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $hasher.Dispose() }
    if ($actual -cne $expected) { exit 3 }

    # 不从安装目录执行副本，后台服务程序需要能删除原始程序文件。
    $stage = [IO.Path]::Combine($programFiles, 'WorkBenchDiskUninstall-' + [Guid]::NewGuid().ToString('N'))
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
    $null = [IO.Directory]::CreateDirectory($stage, $acl)
    $stageCreated = $true
    Assert-ProtectedEntry ([IO.DirectoryInfo]::new($stage)) 0x500d0156
    $helper = [IO.Path]::Combine($stage, 'workbench-disk-service.exe')
    $output = [IO.File]::Open($helper, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $output.Write($bytes, 0, $bytes.Length) } finally { $output.Dispose() }
    $launch = [Diagnostics.ProcessStartInfo]::new($helper, 'uninstall-package')
    $launch.WorkingDirectory = $stage
    $launch.UseShellExecute = $false
    $launch.CreateNoWindow = $true
    $launch.EnvironmentVariables.Clear()
    $launch.EnvironmentVariables['SystemRoot'] = [IO.Directory]::GetParent([Environment]::SystemDirectory).FullName
    $launch.EnvironmentVariables['Path'] = [Environment]::SystemDirectory
    $process = [Diagnostics.Process]::Start($launch)
    try {
        $process.WaitForExit()
        $code = $process.ExitCode
    } finally { $process.Dispose() }
    exit $code
} catch {
    exit 3
} finally {
    if ($stageCreated) {
        [IO.File]::Delete([IO.Path]::Combine($stage, 'workbench-disk-service.exe'))
        [IO.Directory]::Delete($stage)
    }
}
