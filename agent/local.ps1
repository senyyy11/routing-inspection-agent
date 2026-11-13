param(
    [Parameter(Mandatory, Position = 0)]
    [ValidateSet('start', 'stop', 'status')]
    [string]$Action
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$dbName = 'tjgd-agent-dev-pg'
$dbVolume = 'tjgd-agent-dev-pg-data'
$dbImage = 'postgres:16-alpine'
$dbUrl = 'postgresql://agent:agent_local_dev@127.0.0.1:55432/tjgd_agent'
$webUrl = 'http://127.0.0.1:8080/'
$runtime = Join-Path $PSScriptRoot '.local-run'
$statePath = Join-Path $runtime 'app.json'
$stdout = Join-Path $runtime 'app.log'
$stderr = Join-Path $runtime 'app-error.log'

function Invoke-Docker {
    $result = & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker command failed: $($args[0]). Check Docker Desktop." }
    return $result
}

function Get-Database {
    $id = Invoke-Docker ps -aq --filter "name=^/$dbName$"
    if (!$id) { return }
    $format = '{{.Config.Image}}|{{.State.Running}}|{{json .HostConfig.PortBindings}}|{{json .Mounts}}'
    $image, $running, $ports, $mounts = (Invoke-Docker inspect --format $format $id) -split '\|', 4
    $mountList = $mounts | ConvertFrom-Json
    $volume = ($mountList | Where-Object Destination -eq '/var/lib/postgresql/data').Name
    $binding = ($ports | ConvertFrom-Json).'5432/tcp'
    if ($image -ne $dbImage -or $volume -ne $dbVolume -or @($binding).Count -ne 1 -or
        $binding.HostIp -ne '127.0.0.1' -or $binding.HostPort -ne '55432') {
        throw "Container $dbName does not match the development database configuration."
    }
    [pscustomobject]@{ Id = $id; Running = $running -eq 'true' }
}

function Get-AppProcess {
    if (!(Test-Path -LiteralPath $statePath)) { return }
    $state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
    $process = Get-Process -Id $state.ProcessId -ErrorAction SilentlyContinue
    if ($process -and $process.ProcessName -eq 'node' -and
        $process.StartTime.ToFileTimeUtc().ToString() -eq $state.StartTime) {
        return $process
    }
}

function Test-Web {
    try {
        $reply = Invoke-RestMethod -Uri ($webUrl + 'health/ready') -TimeoutSec 2
        return $reply.status -eq 'ready'
    } catch { return $false }
}

function Start-Local {
    $process = Get-AppProcess
    if ($process) {
        if (!(Test-Web)) { throw "The app process exists but is not responding. Check $stderr or run stop." }
        Write-Output "Already running: $webUrl (PID $($process.Id))"
        return
    }
    $node = (Get-Command node.exe).Source
    $nodeVersion = (& $node --version).TrimStart('v')
    if ([version]$nodeVersion -lt [version]'24.0.0') { throw 'Node.js 24 or later is required.' }
    foreach ($dependency in @('pg', 'pg-boss', 'cron-parser', 'luxon', 'mqtt', 'aedes', 'esbuild', 'react', 'react-dom', 'react-virtuoso', 'pinyin-pro')) {
        if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot "node_modules/$dependency/package.json"))) {
            throw "Missing dependencies. Run npm.cmd ci --cache .npm-cache in $PSScriptRoot first."
        }
    }

    $db = Get-Database
    $startedDb = $false
    try {
        if (!$db) {
            $containerArgs = @('run', '-d', '--name', $dbName, '-p', '127.0.0.1:55432:5432',
                '-e', 'POSTGRES_USER=agent', '-e', 'POSTGRES_PASSWORD=agent_local_dev', '-e', 'POSTGRES_DB=tjgd_agent',
                '-v', ($dbVolume + ':/var/lib/postgresql/data'), $dbImage)
            $id = Invoke-Docker @containerArgs
            $startedDb = $true
        } else {
            $id = $db.Id
            if (!$db.Running) {
                Invoke-Docker start $id | Out-Null
                $startedDb = $true
            }
        }
        $ready = $false
        for ($i = 0; $i -lt 30; $i++) {
            & docker exec $id pg_isready -q -h 127.0.0.1 -U agent -d tjgd_agent 2>$null
            if ($LASTEXITCODE -eq 0) { $ready = $true; break }
            Start-Sleep -Seconds 1
        }
        if (!$ready) { throw "PostgreSQL did not become ready. Run: docker logs $dbName" }

        New-Item -ItemType Directory -Path $runtime -Force | Out-Null
        $oldDb = $env:DATABASE_URL
        $oldPort = $env:PORT
        try {
            $env:DATABASE_URL = $dbUrl
            $env:PORT = '8080'
            $appArgs = @{
                FilePath = $node
                ArgumentList = @('--env-file-if-exists=.env', 'demo.js')
                WorkingDirectory = $PSScriptRoot
                WindowStyle = 'Hidden'
                PassThru = $true
                RedirectStandardOutput = $stdout
                RedirectStandardError = $stderr
            }
            $process = Start-Process @appArgs
        } finally {
            $env:DATABASE_URL = $oldDb
            $env:PORT = $oldPort
        }
        @{ ProcessId = $process.Id; StartTime = $process.StartTime.ToFileTimeUtc().ToString() } |
            ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding UTF8
        for ($i = 0; $i -lt 30; $i++) {
            if ($process.HasExited) { break }
            if ((Select-String -LiteralPath $stdout -SimpleMatch 'Web http://127.0.0.1:8080' -Quiet) -and (Test-Web)) {
                Write-Output "Ready: $webUrl (PID $($process.Id))"
                return
            }
            Start-Sleep -Seconds 1
        }
        throw "The app did not start. Check $stderr"
    } catch {
        if ($process -and !$process.HasExited) { Stop-Process -InputObject $process }
        if ($startedDb) { Invoke-Docker stop $id | Out-Null }
        throw
    }
}

$lock = [Threading.Mutex]::new($false, 'TJGD-Agent-Local-Lifecycle')
try {
    try { $locked = $lock.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another local lifecycle command is running.' }
    switch ($Action) {
        'start' { Start-Local }
        'stop' {
            $app = Get-AppProcess
            if ($app) {
                Stop-Process -InputObject $app
                Wait-Process -Id $app.Id -Timeout 10 -ErrorAction SilentlyContinue
            }
            $db = Get-Database
            if ($db.Running) { Invoke-Docker stop $db.Id | Out-Null }
            Write-Output 'Local demo stopped. PostgreSQL data was preserved.'
        }
        'status' {
            $app = Get-AppProcess
            $db = Get-Database
            if ($app -and (Test-Web)) { Write-Output "Web ready: $webUrl (PID $($app.Id))" }
            elseif ($app) { Write-Output "Web not responding (PID $($app.Id)). Check $stderr" }
            else { Write-Output 'Web stopped.' }
            if ($db.Running) { Write-Output 'PostgreSQL running.' }
            else { Write-Output 'PostgreSQL stopped.' }
        }
    }
} finally {
    if ($locked) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
