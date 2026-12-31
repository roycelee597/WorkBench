; 由 Tauri 在卸载段引用。长固定脚本随包编译为 Unicode 参数，不释放脚本文件。
!tempfile WB_DISK_PAYLOAD
!system 'node "${__FILEDIR__}\prepare-disk-cleanup.mjs" "${WB_DISK_PAYLOAD}"' = 0
!include "${WB_DISK_PAYLOAD}"
!delfile "${WB_DISK_PAYLOAD}"
!undef WB_DISK_PAYLOAD

!if ${NSIS_PTR_SIZE} == 4
  !define WB_DISK_SHELLEXECUTE_BYTES 60
!else
  !define WB_DISK_SHELLEXECUTE_BYTES 112
!endif

!define WB_DISK_RECOVERY "WorkBench 增强磁盘服务未完全删除，应用卸载将继续。请在管理员终端确认服务程序位于 Program Files 的 WorkBenchDisk\com.royce.workbench 目录，然后停止并删除 WorkBenchDisk.com.royce.workbench 服务，最后删除该实例的服务程序、install.txt 和空目录。详见系统监控规格的手动清理步骤。"

!macro NSIS_HOOK_PREUNINSTALL
  !if "${BUNDLEID}" == "com.royce.workbench"
    ${If} $UpdateMode != 1
      System::Store S
      ; Tauri 覆盖安装原地调用旧卸载器。独立卸载器由 NSIS 在临时目录重新启动。
      System::Call 'kernel32::GetModuleFileNameW(p 0, w .r0, i ${NSIS_MAX_STRLEN}) i.r1'
      ${If} $1 <> 0
      ${AndIf} $1 < ${NSIS_MAX_STRLEN}
        ${GetParent} "$0" $0
        GetFullPathName $0 "$0"
        GetFullPathName $1 "$INSTDIR"
        ${If} $0 != $1
          ClearErrors
          ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\WorkBenchDisk.com.royce.workbench" "ImagePath"
          System::Call 'kernel32::GetFileAttributesW(w "$PROGRAMFILES64\WorkBenchDisk\com.royce.workbench") i.r1'
          System::Call 'kernel32::GetFileAttributesW(w "$PROGRAMFILES\WorkBenchDisk\com.royce.workbench") i.r2'
          ${If} $0 != ""
          ${OrIf} $1 <> -1
          ${OrIf} $2 <> -1
            StrCpy $7 1
            System::Alloc ${WB_DISK_ARGUMENT_BYTES}
            Pop $0
            ${If} $0 P<> 0
              System::Call '*$0(&i2 0)'
              !insertmacro WB_DISK_APPEND_ARGUMENTS $0
              System::Alloc ${WB_DISK_SHELLEXECUTE_BYTES}
              Pop $1
              ${If} $1 P<> 0
                ; 等价于 ExecShellWait runas，另外读取进程退出码。
                ${If} ${RunningX64}
                  ${DisableX64FSRedirection}
                ${EndIf}
                System::Call '*$1(i ${WB_DISK_SHELLEXECUTE_BYTES}, i 0x140, p $HWNDPARENT, w "runas", w "$WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe", p r0, w "$WINDIR\System32", i 0, p 0, p 0, p 0, p 0, i 0, p 0, p 0)'
                System::Call 'shell32::ShellExecuteExW(p r1) i.r2'
                ${If} ${RunningX64}
                  ${EnableX64FSRedirection}
                ${EndIf}
                ${If} $2 <> 0
                  System::Call '*$1(i, i, p, p, p, p, p, i, p, p, p, p, i, p, p.r3)'
                  ${If} $3 P<> 0
                    System::Call 'kernel32::WaitForSingleObject(p r3, i 120000) i.r4'
                    ${If} $4 = 0
                      System::Call 'kernel32::GetExitCodeProcess(p r3, *i .r5) i.r6'
                      ${If} $6 <> 0
                        StrCpy $7 $5
                      ${EndIf}
                    ${EndIf}
                    System::Call 'kernel32::CloseHandle(p r3)'
                  ${EndIf}
                ${EndIf}
                System::Free $1
              ${EndIf}
              System::Free $0
            ${EndIf}
            ${If} $7 <> 0
              DetailPrint "${WB_DISK_RECOVERY}"
              MessageBox MB_OK|MB_ICONEXCLAMATION "${WB_DISK_RECOVERY}" /SD IDOK
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      System::Store L
      ClearErrors
    ${EndIf}
  !endif
!macroend
