$ErrorActionPreference = 'Stop'
# 宿主只传入固定操作、实例标识、用户 SID、摘要和锁定的本机路径。
$stage = $null
$stageCreated = $false

function Assert-ProtectedDirectory([string]$path, [uint32]$dangerousRights) {
    $info = [IO.DirectoryInfo]::new($path)
    if (!$info.Exists -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'directory' }
    $trusted = @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $sidType = [Security.Principal.SecurityIdentifier]
    $acl = $info.GetAccessControl()
    if ($trusted -notcontains $acl.GetOwner($sidType).Value) { throw 'owner' }
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            !($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -and
            ([int32]$rule.FileSystemRights -band $dangerousRights) -and
            ($trusted -notcontains $rule.IdentityReference.Value)) { throw 'permissions' }
    }
}

try {
    $inputFile = [IO.File]::Open($source, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        if ($inputFile.Length -lt 2 -or $inputFile.Length -gt 8388608) { exit 3 }
        $reader = [IO.BinaryReader]::new($inputFile)
        $bytes = $reader.ReadBytes([int]$inputFile.Length)
    } finally { $inputFile.Dispose() }
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $actual = [BitConverter]::ToString($hasher.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
    finally { $hasher.Dispose() }
    if ($actual -cne $digest) { exit 3 }

    # 提权后仅执行暂存在 Program Files 且设有明确 ACL 的代码。
    $programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
    if (!$programFiles -or $programFiles -notmatch '^[A-Za-z]:\\') { exit 3 }
    $parents = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    for ($parent = [IO.DirectoryInfo]::new($programFiles); $parent; $parent = $parent.Parent) {
        $parents.Push($parent)
    }
    while ($parents.Count) {
        $parent = $parents.Pop()
        # 祖先目录不能被替换，Program Files 还禁止普通用户创建子项。
        $mask = if ($parents.Count) { 0x500d0150 } else { 0x500d0156 }
        Assert-ProtectedDirectory $parent.FullName $mask
    }
    $stage = [IO.Path]::Combine($programFiles, 'WorkBenchDiskBootstrap-' + [Guid]::NewGuid().ToString('N'))
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)')
    $null = [IO.Directory]::CreateDirectory($stage, $acl)
    $stageCreated = $true
    Assert-ProtectedDirectory $stage 0x500d0156
    $helper = [IO.Path]::Combine($stage, 'workbench-disk-service.exe')
    $output = [IO.File]::Open($helper, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $output.Write($bytes, 0, $bytes.Length) } finally { $output.Dispose() }
    $arguments = @($operation, $instance, $owner)
    if ($operation -ceq 'install') { $arguments += $digest }
    $launch = [Diagnostics.ProcessStartInfo]::new($helper, [string]::Join(' ', $arguments))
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
