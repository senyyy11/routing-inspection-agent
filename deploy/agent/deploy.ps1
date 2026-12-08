param(
    [string]$Server = 'root@47.93.132.27',
    [string]$RemoteDir = '/opt/tjgd-agent',
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$agentDir = Join-Path $root 'agent'
$deployDir = $PSScriptRoot
$stage = Join-Path $env:TEMP ("tjgd-deploy-" + [guid]::NewGuid().ToString('N'))
$tarFile = "$stage.tar.gz"

foreach ($cmd in @('tar', 'ssh', 'scp')) {
    if (!(Get-Command $cmd -ErrorAction SilentlyContinue)) {
        throw "未找到必需命令：$cmd。请确认已安装 Windows OpenSSH 客户端与 tar。"
    }
}

if (!$SkipTests) {
    Write-Host '[0/3] 运行本地单元测试 (npm.cmd test)...' -ForegroundColor Cyan
    Push-Location $agentDir
    try {
        & npm.cmd test
        if ($LASTEXITCODE -ne 0) { throw '本地单元测试未通过，已终止发布（如需跳过请加 -SkipTests）。' }
    } finally {
        Pop-Location
    }
}

try {
    Write-Host '[1/3] 打包本地代码与纯 Docker 部署脚本（自动排除 .env / node_modules / .local-run / test）...' -ForegroundColor Cyan
    New-Item -ItemType Directory -Path (Join-Path $stage 'app') -Force | Out-Null

    # 统一将 Linux 使用的部署文件转换为纯 LF 换行符，避免 Windows CRLF 引发 bash 报错
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    foreach ($name in @('Dockerfile', 'nginx.conf', 'up.sh')) {
        $raw = [System.IO.File]::ReadAllText((Join-Path $deployDir $name))
        $lf = $raw -replace "`r`n", "`n"
        [System.IO.File]::WriteAllText((Join-Path $stage $name), $lf, $utf8NoBom)
    }
    if (Test-Path (Join-Path $deployDir '.dockerignore')) {
        $rawIgnore = [System.IO.File]::ReadAllText((Join-Path $deployDir '.dockerignore'))
        [System.IO.File]::WriteAllText((Join-Path (Join-Path $stage 'app') '.dockerignore'), ($rawIgnore -replace "`r`n", "`n"), $utf8NoBom)
    }

    $appTar = Join-Path $stage 'app-src.tar'
    & tar -C $agentDir `
        --exclude='node_modules' `
        --exclude='.npm-cache' `
        --exclude='.local-run' `
        --exclude='.env' `
        --exclude='.env.*' `
        --exclude='test' `
        -cf $appTar .
    if ($LASTEXITCODE -ne 0) { throw '打包 agent 源码失败。' }

    & tar -C (Join-Path $stage 'app') -xf $appTar
    if ($LASTEXITCODE -ne 0) { throw '展开暂存源码失败。' }
    Remove-Item -LiteralPath $appTar -Force

    & tar -C $stage -czf $tarFile .
    if ($LASTEXITCODE -ne 0) { throw '压缩发布包失败。' }

    $sizeKB = [math]::Round((Get-Item $tarFile).Length / 1KB, 1)
    Write-Host "[2/3] 上传发布包 (${sizeKB} KB) 到 ${Server}:${RemoteDir} ..." -ForegroundColor Cyan
    & scp -o ConnectTimeout=15 $tarFile "${Server}:/tmp/tjgd-agent-release.tar.gz"
    if ($LASTEXITCODE -ne 0) { throw 'SCP 上传失败。' }

    Write-Host '[3/3] 服务器解压、纯 Docker 构建重启并执行健康检查（保留 .env、数据库与日志）...' -ForegroundColor Cyan
    $remoteCmd = "set -e; mkdir -p '$RemoteDir/app' '$RemoteDir/pgdata' '$RemoteDir/logs/turns'; rm -rf '$RemoteDir/app'; mkdir -p '$RemoteDir/app'; tar -xzf /tmp/tjgd-agent-release.tar.gz -C '$RemoteDir'; rm -f /tmp/tjgd-agent-release.tar.gz; chmod +x '$RemoteDir/up.sh'; bash '$RemoteDir/up.sh' '$RemoteDir'"
    & ssh -o ConnectTimeout=15 -o ServerAliveInterval=20 $Server $remoteCmd
    if ($LASTEXITCODE -ne 0) { throw '远端构建、启动或健康检查失败。' }

    Write-Host '发布成功！服务已通过 /health/ready 检查。' -ForegroundColor Green
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $tarFile) { Remove-Item -LiteralPath $tarFile -Force -ErrorAction SilentlyContinue }
}
