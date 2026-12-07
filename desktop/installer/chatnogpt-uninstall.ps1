# ChatNoGPT 卸载脚本：关掉正在运行的程序，删掉安装目录、开始菜单的快捷方式和“设置 → 应用”里的那一条。
# 登录状态和设置不在这里（在 %APPDATA%\ChatNoGPT），卸载不动它们。
# 由安装目录里的 chatnogpt-uninstall.cmd 调用：它先把这份脚本拷到临时目录再运行，这样脚本不在要删的目录里。
# 这个文件里的 {{NAME}} 由 scripts/make-installer.js 替换。

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}

$name = '{{NAME}}'
$target = Join-Path $env:LOCALAPPDATA "Programs\$name"
$exe = Join-Path $target "$name.exe"
$programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'

# 只认“就是从安装目录里跑起来的那个程序”：按可执行文件的路径认，别的同名程序不碰
$running = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $path = $null
    try { $path = $_.Path } catch {}
    $path -and $path -ieq $exe
})
if ($running.Count) {
    Write-Host '正在关闭正在运行的 ChatNoGPT……'
    foreach ($p in $running) {
        try { [void]$p.CloseMainWindow() } catch {}
    }
    Start-Sleep -Seconds 2
    foreach ($p in $running) {
        try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
    }
    Start-Sleep -Milliseconds 800
}

foreach ($file in @("$name.lnk", "卸载 $name.lnk")) {
    Remove-Item -LiteralPath (Join-Path $programs $file) -Force -ErrorAction SilentlyContinue
}
Remove-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$name" -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue }

if (Test-Path -LiteralPath $target) {
    Write-Host '有文件还在被占用，没删干净。关掉 ChatNoGPT 以后再试一次。'
    Start-Sleep -Seconds 3
    exit 1
}
Write-Host '已经卸载。'
Start-Sleep -Seconds 2
# 这份脚本是从安装目录拷到临时目录来运行的，用完把自己删掉
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
exit 0
