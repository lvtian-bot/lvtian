$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
    throw '仅在 Windows 云端临时构建机运行安装测试'
}
$version = (Get-Content -LiteralPath ../package.json -Raw | ConvertFrom-Json).version
$installer = (Resolve-Path -LiteralPath "release/Lvtian-Setup-$version.exe").Path
$folder = Join-Path $env:RUNNER_TEMP 'Lvtian Install Test'
$exe = Join-Path $folder 'lvtian.exe'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) '绿天.lnk'
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) '绿天.lnk'
foreach ($path in $folder, $desktop, $menu) {
    if (Test-Path -LiteralPath $path) { throw "已有安装或快捷方式，停止测试 $path" }
}

# NSIS /D 必须为最后一个参数，包含空格时也不加引号。
$process = Start-Process -FilePath $installer -ArgumentList "/S /currentuser /D=$folder" -WindowStyle Hidden -Wait -PassThru
if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath $exe)) { throw '安装失败' }
# Windows PE 的第四段为构建号，产品版本由前三段组成。
$info = (Get-Item -LiteralPath $exe).VersionInfo
$product = "$($info.ProductMajorPart).$($info.ProductMinorPart).$($info.ProductBuildPart)"
Write-Output "Windows 文件版本 $($info.ProductVersion)，绿天版本 $version"
if ($product -ne $version) { throw "可执行文件版本不一致 $product" }
foreach ($link in $desktop, $menu) {
    if (!(Test-Path -LiteralPath $link)) {
        Write-Warning "未找到 $link"
        Get-ChildItem -LiteralPath (Split-Path -Parent $link) -Filter '*.lnk' | Select-Object -ExpandProperty Name
    }
}
$entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
    Where-Object { $_.DisplayName -like '绿天*' -and $_.DisplayVersion -eq $version }
if (@($entry).Count -ne 1 -or $entry.UninstallString -notmatch '^"([^"]+)"') { throw '未找到对应的卸载记录' }
$uninstall = (Resolve-Path -LiteralPath $Matches[1]).Path
if ((Split-Path -Parent $uninstall) -ne $folder) { throw '卸载程序路径错误' }

node scripts/verify-desktop.mjs $exe $installer $desktop $menu
$verified = $LASTEXITCODE -eq 0
$process = Start-Process -FilePath $uninstall -ArgumentList '/currentuser /S' -WindowStyle Hidden -Wait -PassThru
if ($process.ExitCode -ne 0) { throw '卸载失败' }
foreach ($path in $exe, $desktop, $menu, $entry.PSPath) {
    if (Test-Path -LiteralPath $path) { throw "卸载后仍有残留 $path" }
}
if (!$verified) { throw '安装后的检查失败' }
Write-Output "绿天 $version 安装、快捷方式、启动和卸载通过"
