# ChatNoGPT 安装脚本：把程序放到当前用户的 %LOCALAPPDATA%\Programs\ChatNoGPT，建开始菜单的快捷方式，
# 在“设置 → 应用”里登记一条（带卸载按钮），最后启动程序。不需要管理员权限。
# 由安装包里的 chatnogpt-setup.cmd 调用：powershell -NoProfile -ExecutionPolicy Bypass -File chatnogpt-setup.ps1 [-NoLaunch]
# 这个文件里的 {{VERSION}} 和 {{NAME}} 由 scripts/make-installer.js 替换。
param([switch]$NoLaunch)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

$name = '{{NAME}}'
$version = '{{VERSION}}'
# 和程序里用的应用标识是同一个（lib/config.js 的 WINDOWS_APP_ID）
$appId = '{{APP_ID}}'
$zip = Join-Path $PSScriptRoot "$name-$version-win32-x64.zip"
$target = Join-Path $env:LOCALAPPDATA "Programs\$name"
$exe = Join-Path $target "$name.exe"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$name"

# 过程同时记到 %TEMP%\ChatNoGPT-Setup.log，装不上的时候可以拿来看
$log = Join-Path $env:TEMP "$name-Setup.log"
Set-Content -LiteralPath $log -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] install $name $version starts (from $PSScriptRoot)" -Encoding UTF8
function Say($message) {
    Write-Host $message
    Add-Content -LiteralPath $log -Value $message -Encoding UTF8
}

function Get-InstalledApp {
    # 只认“就是从安装目录里跑起来的那个程序”：按可执行文件的路径认，别的同名程序不碰
    Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $path = $null
        try { $path = $_.Path } catch {}
        $path -and $path -ieq $exe
    }
}

function Stop-InstalledApp {
    $running = @(Get-InstalledApp)
    if (-not $running.Count) { return }
    Say '正在关闭正在运行的 ChatNoGPT……'
    foreach ($p in $running) {
        try { [void]$p.CloseMainWindow() } catch {}
    }
    $deadline = (Get-Date).AddSeconds(5)
    while (@(Get-InstalledApp).Count -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    foreach ($p in @(Get-InstalledApp)) {
        # 关不掉就按进程号结束它
        try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
    Start-Sleep -Milliseconds 500
}

try {
    Say "正在安装 $name $version……"
    if (-not (Test-Path -LiteralPath $zip)) {
        Add-Content -LiteralPath $log -Value ('安装包解开后有：' + ((Get-ChildItem -LiteralPath $PSScriptRoot -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }) -join ' ; ')) -Encoding UTF8
        throw '安装包不完整：找不到程序文件。请重新下载安装包。'
    }

    Stop-InstalledApp

    # 先解到临时目录，再把里面的程序文件夹整个挪到安装目录（同一个盘上就是改名，很快）
    Say '正在解压程序文件……'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $unpack = Join-Path $env:TEMP ("$name-setup-" + [Guid]::NewGuid().ToString('N'))
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zip, $unpack)
    $folder = Get-ChildItem -LiteralPath $unpack -Directory | Select-Object -First 1
    if (-not $folder) { throw '安装包不完整：程序文件是空的。' }
    New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
    Move-Item -LiteralPath $folder.FullName -Destination $target
    Remove-Item -LiteralPath $unpack -Recurse -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath $exe)) { throw '安装包不完整：里面没有 ChatNoGPT.exe。' }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'chatnogpt-uninstall.cmd'), (Join-Path $PSScriptRoot 'chatnogpt-uninstall.ps1') -Destination $target
    $uninstaller = Join-Path $target 'chatnogpt-uninstall.cmd'
    Say "程序已经放到 $target"

    # 开始菜单的快捷方式。个别电脑上“程序”这个文件夹不存在（实测：把应用数据目录指到别处时就会这样），
    # 快捷方式存不进去，安装会停在半路——所以先把它建出来
    $programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
    New-Item -ItemType Directory -Path $programs -Force | Out-Null
    $shell = New-Object -ComObject WScript.Shell
    $app = $shell.CreateShortcut((Join-Path $programs "$name.lnk"))
    $app.TargetPath = $exe
    $app.WorkingDirectory = $target
    $app.IconLocation = "$exe,0"
    $app.Description = $name
    $app.Save()
    # 在快捷方式里写上应用标识。程序发通知时带着同一个标识，系统靠它在开始菜单里找到这条快捷方式，
    # 通知横幅上才显示得出“ChatNoGPT”和它的图标；找不到的话横幅上只有一串标识。
    # 写不上不算装失败，只是通知横幅上显示不出名字。
    try {
        $written = & (Join-Path $PSScriptRoot 'set-shortcut-appid.ps1') -File (Join-Path $programs "$name.lnk") -AppId $appId
        if ($written -ne $appId) { throw "shortcut carries [$written] instead of [$appId]" }
        Say '开始菜单的快捷方式里已经写入应用标识'
    } catch {
        Say ('提醒：没能在快捷方式里写入应用标识（' + $_.Exception.Message + '）。通知横幅上可能只显示一串标识。')
    }
    $remove = $shell.CreateShortcut((Join-Path $programs "卸载 $name.lnk"))
    $remove.TargetPath = Join-Path $env:WINDIR 'System32\cmd.exe'
    $remove.Arguments = '/c ""' + $uninstaller + '""'
    $remove.WorkingDirectory = $env:TEMP
    $remove.IconLocation = "$exe,0"
    $remove.Description = "卸载 $name"
    $remove.Save()
    Say '开始菜单的快捷方式已经建好'

    # 在“设置 → 应用”里登记一条
    New-Item -Path $uninstallKey -Force | Out-Null
    $size = 0
    Get-ChildItem -LiteralPath $target -Recurse -File -ErrorAction SilentlyContinue | ForEach-Object { $size += $_.Length }
    Set-ItemProperty -Path $uninstallKey -Name DisplayName -Value $name
    Set-ItemProperty -Path $uninstallKey -Name DisplayVersion -Value $version
    Set-ItemProperty -Path $uninstallKey -Name Publisher -Value $name
    Set-ItemProperty -Path $uninstallKey -Name InstallLocation -Value $target
    Set-ItemProperty -Path $uninstallKey -Name DisplayIcon -Value "$exe,0"
    Set-ItemProperty -Path $uninstallKey -Name UninstallString -Value ('cmd.exe /c ""' + $uninstaller + '""')
    Set-ItemProperty -Path $uninstallKey -Name NoModify -Value 1 -Type DWord
    Set-ItemProperty -Path $uninstallKey -Name NoRepair -Value 1 -Type DWord
    Set-ItemProperty -Path $uninstallKey -Name EstimatedSize -Value ([int]($size / 1024)) -Type DWord

    Write-Host ''
    Say "安装完成。程序在：$target"
    if ($NoLaunch) { exit 0 }
    Start-Process -FilePath $exe -WorkingDirectory $target
    exit 0
} catch {
    $detail = ($_ | Format-List * -Force | Out-String) + "`r`n" + $_.ScriptStackTrace
    Write-Host ''
    Write-Host ('没有装上：' + $_.Exception.Message)
    Say ('没有装上：' + $_.Exception.Message)
    Add-Content -LiteralPath $log -Value $detail -Encoding UTF8
    exit 1
}
