# 从预先核验并解压的便携目录启动两个入口。不会改动已运行的服务。
param([Parameter(Mandatory)][string]$Folder)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $Folder).Path
$node = (Resolve-Path -LiteralPath (Join-Path $root 'node.exe')).Path

function Get-FreeLuduoPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        return $listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
}

function Test-LuduoLauncher([string]$Entry, [bool]$Demo) {
    $port = Get-FreeLuduoPort
    $base = "http://127.0.0.1:$port"
    $before = @($env:Path, $env:PORT, $env:MAP_DATA_PORT, $env:MAP_DATA_HOST, $env:MAP_MANAGER_URL)
    try {
        $env:Path = ''
        $env:PORT = $port
        $env:MAP_DATA_PORT = $port
        $env:MAP_DATA_HOST = '0.0.0.0'
        $env:MAP_MANAGER_URL = 'http://127.0.0.1:1'
        $process = Start-Process -FilePath $env:ComSpec -ArgumentList '/d', '/c', $Entry -WorkingDirectory $root -WindowStyle Hidden -PassThru
    } finally {
        $env:Path, $env:PORT, $env:MAP_DATA_PORT, $env:MAP_DATA_HOST, $env:MAP_MANAGER_URL = $before
    }
    try {
        Wait-LuduoReady $base $process
        $rows = (Invoke-RestMethod "$base/v1/catalog").packages
        if ($rows.Count -lt 1) { throw 'No installed package' }
        if ($Demo) {
            if ((Invoke-RestMethod "$base/config.json").management) { throw 'Management must be off' }
            if ((Invoke-WebRequest "$base/sdk/index.js").StatusCode -ne 200) { throw 'No SDK' }
        }
        $owner = Get-NetTCPConnection -LocalPort $port -State Listen
        $child = Get-CimInstance Win32_Process -Filter "ProcessId=$($owner.OwningProcess)"
        if ($owner.LocalAddress -ne '127.0.0.1' -or $child.ParentProcessId -ne $process.Id -or $child.ExecutablePath -ne $node) {
            throw 'Unexpected listener or runtime'
        }
        Write-Output "$Entry verified $($rows.Count) package(s), npm and system Node unavailable"
    } finally {
        Stop-LuduoChild $process
    }
}

function Wait-LuduoReady($Base, $Process) {
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        if ($Process.HasExited) { throw "Launcher exited with $($Process.ExitCode)" }
        try {
            if ((Invoke-WebRequest "$Base/readyz" -TimeoutSec 2).StatusCode -eq 200) { return }
        } catch {
            Start-Sleep -Milliseconds 150
        }
    }
    throw 'Startup timed out'
}

function Stop-LuduoChild($Process) {
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($Process.Id)"
    foreach ($child in $children) {
        if ($child.ExecutablePath -eq $node -and $child.CreationDate -ge $Process.StartTime.AddSeconds(-1)) {
            Stop-Process -Id $child.ProcessId
        }
    }
    if (-not $Process.WaitForExit(5000)) { throw 'Launcher did not terminate' }
}

Test-LuduoLauncher 'start.cmd' $true
Test-LuduoLauncher 'api.cmd' $false
