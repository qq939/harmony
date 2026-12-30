# Harmony supervisor（容器时代版，2026-12-20 重写）
# 作用：确保 harmony compose 容器组在位 ——
#   1) Docker Desktop 未运行 -> 隐藏启动；2) 等 daemon 就绪（最多 180s）；3) docker compose up -d；4) 健康检查 -> logs\supervise.log
# 保活本身由 compose restart:always 承担（开机/崩溃自动拉起）；本脚本是手动/运维用（不建计划任务）。
# 铁律：不允许显式出现窗口 —— 必须经 run-supervise.vbs（wscript //B）或 powershell -WindowStyle Hidden 运行。
$ErrorActionPreference = 'SilentlyContinue'
$root = 'C:\Users\qq939\Downloads\harmony'
$docker = 'C:\Users\Administrator\AppData\Local\Programs\DockerDesktop\resources\bin\docker.exe'
$dd = 'C:\Users\Administrator\AppData\Local\Programs\DockerDesktop\Docker Desktop.exe'
$log = Join-Path $root 'logs\supervise.log'
function Log([string]$msg) { Add-Content -Path $log -Value ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $msg) -Encoding UTF8 }
# C 盘空间守卫（2026-12-20 用户提醒：ai4090 C 盘小，不能写满）
$cFree = [math]::Round(((Get-PSDrive C).Free) / 1GB, 1)
Log ('disk C free: ' + $cFree + ' GB')
if ($cFree -lt 20) { Log 'WARNING: C free < 20GB - do not write large files to C: (Docker vhdx lives on C:)' }
Log 'supervise start (container era)'
if (-not (Get-Process 'Docker Desktop')) {
  if (Test-Path $dd) { Start-Process -FilePath $dd -WindowStyle Hidden; Log 'Docker Desktop not running -> started (hidden)' }
  else { Log 'ERROR: Docker Desktop not found' }
}
$ready = $false
for ($i = 0; $i -lt 36; $i++) {
  Start-Sleep -Seconds 5
  & $docker info 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) { $ready = $true; break }
}
if (-not $ready) { Log 'ERROR: docker daemon not ready after 180s'; exit 1 }
Set-Location $root
$up = & $docker compose up -d 2>&1 | Out-String
Log ('compose up -d: ' + ($up.Trim() -replace "`r?`n", ' | '))
Start-Sleep -Seconds 8
$health = & curl.exe -s -m 8 http://127.0.0.1:19080/api/health 2>$null | Out-String
Log ('health: ' + $health.Trim())
Log 'supervise done'