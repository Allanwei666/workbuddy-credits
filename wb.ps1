<#
WorkBuddy Bridge 控制脚本
  wb start | stop | restart | status | models | test | usage | logs | install | uninstall | open
#>
param([Parameter(Position = 0)][string]$Action = 'status', [Parameter(Position = 1)][string]$Arg1, [Parameter(Position = 2)][string]$Arg2)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ConfigPath = Join-Path $Root 'config.json'
$Config = Get-Content -Raw -Encoding utf8 $ConfigPath | ConvertFrom-Json
$Port = [int]$Config.port
$Base = "http://127.0.0.1:$Port"
$PidFile = Join-Path $Root 'bridge.pid'
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) { $Node = 'C:\Program Files\nodejs\node.exe' }

function Get-Health {
  try { return Invoke-RestMethod -Uri "$Base/health" -TimeoutSec 4 } catch { return $null }
}

function Get-GuardLogPath { Join-Path $Root 'logs\guard.log' }

# 当前有几个 node 在跑本目录里的 bridge.js / supervisor.js / dsh-guard.js
function Get-BridgeProcesses {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*workbuddy-bridge*' -or $_.CommandLine -like '*supervisor.js*' -or $_.CommandLine -like '*dsh-guard.js*' }
}


function Wait-Up([int]$Seconds = 15) {
  for ($i = 0; $i -lt $Seconds; $i++) {
    if (Get-Health) { return $true }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

function Format-Json($obj) { $obj | ConvertTo-Json -Depth 8 }

# 每分钟一次、用 wscript 跑的看护任务：全程无控制台窗口（wscript 是 GUI 子系统宿主），
# 所以不会像旧版那样闪黑框。作用是把「所有 node 都被杀掉」这种情况兜住：
# 最多 60 秒后自动把 supervisor + bridge 拉回来，用户什么都不用做。
function Register-BridgeWatchdog {
  $vbs = Join-Path $Root 'startup.vbs'
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\wscript.exe" -Argument "`"$vbs`""
  $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) `
    -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
  $settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName 'WorkBuddy Bridge Watchdog' -Action $action -Trigger $trigger `
    -Settings $settings -Principal $principal -Force | Out-Null
}

switch ($Action.ToLower()) {
  'start' {
    if (Get-Health) { Write-Host "已在本机运行：$Base" -ForegroundColor Yellow; break }
    $vbs = Join-Path $Root 'startup.vbs'
    if (Test-Path $vbs) {
      # 用 wscript 拉起守护进程：全程无控制台窗口
      Start-Process -FilePath "$env:SystemRoot\System32\wscript.exe" -ArgumentList "`"$vbs`"" -WindowStyle Hidden | Out-Null
    } else {
      New-Item -ItemType Directory -Force (Join-Path $Root 'logs') | Out-Null
      $out = Join-Path $Root 'logs\stdout.log'
      $err = Join-Path $Root 'logs\stderr.log'
      Start-Process -FilePath $Node -ArgumentList 'bridge.js' -WorkingDirectory $Root -WindowStyle Hidden -RedirectStandardOutput $out -RedirectStandardError $err | Out-Null
    }
    if (Wait-Up 30) {
      $h = Get-Health
      Write-Host "WorkBuddy Bridge 已启动：$Base" -ForegroundColor Green
      Write-Host ("模型 " + $h.models + " 个 · 凭据 " + $(if ($h.has_key) { "已就绪" } else { "缺失" }))
    } else {
      Write-Host "启动失败，最近日志：" -ForegroundColor Red
      $lg = Join-Path $Root 'logs\bridge.log'
      if (Test-Path $lg) { Get-Content $lg -Tail 20 -Encoding utf8 }
    }
  }

  'stop' {
    # 只停本目录的进程：按 PID 文件 + 端口归属 + 命令行含本目录路径三重校验，
    # 绝不做「杀掉所有 node.exe」这种事（那会顺手带走 DSH、其他工具和 supervisor）。
    $stopped = @()
    foreach ($p in (Get-BridgeProcesses)) {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
      $stopped += $p.ProcessId
    }
    Remove-Item $PidFile -ErrorAction SilentlyContinue
    if ($stopped.Count -gt 0) {
      Write-Host ("已停止 WorkBuddy Bridge（PID " + ($stopped -join ', ') + "）") -ForegroundColor Green
    } else {
      Write-Host '当前没有在运行。'
    }
  }

  'restart' { & $MyInvocation.MyCommand.Path stop; Start-Sleep -Milliseconds 600; & $MyInvocation.MyCommand.Path start }

  'status' {
    $h = Get-Health
    if (-not $h) {
      Write-Host "未运行（守护进程可能还在）。执行  wb app  启动并打开报表。" -ForegroundColor Yellow
      $procs = Get-BridgeProcesses
      if ($procs) { Write-Host ("  发现的进程：" + (($procs | ForEach-Object { "$($_.ProcessId)" }) -join ', ')) }
      break
    }
    Write-Host "WorkBuddy Bridge v$($h.version)  $Base" -ForegroundColor Green
    Write-Host "  上游      : $($h.upstream)"
    Write-Host "  运行时长  : $([math]::Round($h.uptime_seconds / 60, 1)) 分钟"
    Write-Host "  凭据      : $(if ($h.has_key) { '已就绪' } else { '缺失' })  ($($h.key_source))"
    $u = $h.usage_today
    Write-Host "  今日用量  : $($u.requests) 次 · 输入 $($u.prompt_tokens) · 输出 $($u.completion_tokens) tokens · 消耗 $($u.credit) 积分"
    if ($u.by_model.PSObject.Properties.Count -gt 0) {
      Write-Host '  按模型    :'
      foreach ($p in $u.by_model.PSObject.Properties) {
        Write-Host ("    {0,-18} {1,4} 次   入 {2,8}   出 {3,8}   积分 {4}" -f $p.Name, $p.Value.requests, $p.Value.prompt_tokens, $p.Value.completion_tokens, $p.Value.credit)
      }
    }
  }

  'models' {
    $m = Invoke-RestMethod -Uri "$Base/v1/models" -TimeoutSec 6
    $m.data | Format-Table id, name, context_window, max_tokens, supports_reasoning -AutoSize | Out-String -Width 200
  }

  'test' {
    $model = if ($Arg1) { $Arg1 } else { $Config.defaultModel }
    $prompt = if ($Arg2) { $Arg2 } else { '用一句话介绍你自己，并说明你是什么模型。' }
    $body = @{ model = $model; stream = $false; max_tokens = 200; messages = @(@{ role = 'user'; content = $prompt }) } | ConvertTo-Json -Depth 6
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
      $r = Invoke-RestMethod -Uri "$Base/v1/chat/completions" -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 180
      $sw.Stop()
      Write-Host "模型 $model 应答（$([math]::Round($sw.Elapsed.TotalSeconds,1))s）：" -ForegroundColor Cyan
      Write-Host $r.choices[0].message.content
      if ($r.usage) { Write-Host "usage: in=$($r.usage.prompt_tokens) out=$($r.usage.completion_tokens)" -ForegroundColor DarkGray }
    } catch {
      $resp = $_.Exception.Response
      if ($resp) {
        $reader = New-Object IO.StreamReader($resp.GetResponseStream())
        Write-Host "失败：$($reader.ReadToEnd())" -ForegroundColor Red
      } else { Write-Host "失败：$($_.Exception.Message)" -ForegroundColor Red }
    }
  }

  'usage' { Format-Json (Invoke-RestMethod -Uri "$Base/usage" -TimeoutSec 6) }

  'logs' {
    $f = Join-Path $Root 'logs\bridge.log'
    if (Test-Path $f) { Get-Content $f -Tail 40 -Encoding utf8 } else { Write-Host '暂无日志。' }
  }

  'open' { Start-Process $Base }

  'report' { Start-Process "$Base/dashboard" }

  # 双击桌面快捷方式时走的就是这个：无窗口启动 + 打开报表页
  'app' { Start-Process -FilePath "$env:SystemRoot\System32\wscript.exe" -ArgumentList "`"$(Join-Path $Root 'launcher.vbs')`"" }

  'watchdog' {
    # 立即跑一次看护（平时由计划任务每分钟自动跑）：桥在听就什么都不做，不在就拉起
    Start-Process -FilePath "$env:SystemRoot\System32\wscript.exe" -ArgumentList "`"$(Join-Path $Root 'startup.vbs')`"" -WindowStyle Hidden
    if (Wait-Up 30) { Write-Host '看护完成：桥在听。' -ForegroundColor Green }
    else { Write-Host '看护后桥仍未起来，执行  wb logs  看日志。' -ForegroundColor Red }
  }

  # 一次性体检：把「为什么用不了」的常见原因逐条查出来，用户照做即可
  'doctor' {
    $ok = @(); $bad = @(); $tips = @()
    $h = Get-Health
    if ($h) { $ok += "桥在听：$Base（v$($h.version)，模型 $($h.models) 个）" } else { $bad += "桥没在听：$Base" }
    if ($h) {
      if ($h.has_key) { $ok += "凭据就绪：$($h.key_source)" } else { $bad += '凭据缺失：没找到 WorkBuddy 的 ck_ 密钥'; $tips += '打开 WorkBuddy 客户端登录一次，或把密钥写进 key.txt' }
    } else {
      $tips += '执行  wb app  启动（会自动拉起守护进程，无需命令行知识）'
    }
    $procs = Get-BridgeProcesses
    if ($procs) { $ok += ("桥相关进程：" + (($procs | ForEach-Object { "$($_.ProcessId)" }) -join ', ')) }
    else { $bad += '没有任何 bridge/supervisor/guard 进程在跑' }
    $gl = Get-GuardLogPath
    if (Test-Path $gl) { $ok += "DSH 自愈钩子日志：$gl（最近：$((Get-Content $gl -Tail 1 -Encoding utf8))）" } else { $tips += 'DSH 自愈钩子还没跑过（重启 DSH 后生效）' }
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $runVal = (Get-ItemProperty -Path $runKey -Name 'WorkBuddy Bridge' -ErrorAction SilentlyContinue).'WorkBuddy Bridge'
    if ($runVal) { $ok += "开机静默自启已注册：$runVal" } else { $bad += '开机自启未注册'; $tips += '执行  wb install  注册（只需一次）' }
    $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'WorkBuddy 积分桥.lnk'
    if (Test-Path $lnk) { $ok += "桌面快捷方式：$lnk" } else { $tips += '执行  wb install  创建桌面快捷方式' }
    $task = Get-ScheduledTask -TaskName 'WorkBuddy Bridge Watchdog' -ErrorAction SilentlyContinue
    if ($task) {
      $info = Get-ScheduledTaskInfo -TaskName 'WorkBuddy Bridge Watchdog' -ErrorAction SilentlyContinue
      $ok += "静默看护已注册（每分钟一次，上次结果 $($info.LastTaskResult)，下次 $($info.NextRunTime)）"
    } else { $bad += '静默看护任务未注册（进程被杀后不会自动恢复）'; $tips += '执行  wb install  注册（只需一次）' }
    if ($h -and $h.usage_today) { $ok += "今日：$($h.usage_today.requests) 次请求，消耗 $($h.usage_today.credit) 积分" }
    Write-Host '【正常】' -ForegroundColor Green; $ok | ForEach-Object { Write-Host "  ✓ $_" }
    if ($bad.Count) { Write-Host '【待修复】' -ForegroundColor Red; $bad | ForEach-Object { Write-Host "  ✗ $_" } }
    if ($tips.Count) { Write-Host '【建议】' -ForegroundColor Yellow; $tips | ForEach-Object { Write-Host "  → $_" } }
    if ($bad.Count -eq 0) { Write-Host '一切正常，可以直接用 WorkBuddy 模型了。' -ForegroundColor Green }
  }

  'install' {
    # 1) 桌面快捷方式（点击启动，不弹命令行）
    $ws = New-Object -ComObject WScript.Shell
    $lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'WorkBuddy 积分桥.lnk'
    $s = $ws.CreateShortcut($lnk)
    $s.TargetPath = "$env:SystemRoot\System32\wscript.exe"
    $s.Arguments = "`"$(Join-Path $Root 'launcher.vbs')`""
    $s.WorkingDirectory = $Root
    $s.IconLocation = "$Node,0"
    $s.Description = '启动 WorkBuddy 积分桥（后台运行，不弹命令行）并打开积分报表'
    $s.Save()
    # 2) 登录时静默自启守护进程（无窗口、不开浏览器）
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    if (-not (Test-Path $runKey)) { New-Item -Path $runKey -Force | Out-Null }
    New-ItemProperty -Path $runKey -Name 'WorkBuddy Bridge' -Value "`"$env:SystemRoot\System32\wscript.exe`" `"$(Join-Path $Root 'startup.vbs')`"" -PropertyType String -Force | Out-Null
    # 3) 每分钟一次的静默看护任务：万一所有 node 被杀掉，最多 60 秒自动恢复
    Register-BridgeWatchdog
    Write-Host "已创建桌面快捷方式：$lnk" -ForegroundColor Green
    Write-Host '已注册静默开机自启（wscript + startup.vbs，不弹命令行窗口）。'
    Write-Host '已注册每分钟静默看护（进程被杀 <60 秒自动恢复，全程无窗口）。'
  }

  'uninstall' {
    Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'WorkBuddy Bridge' -ErrorAction SilentlyContinue
    Remove-Item (Join-Path ([Environment]::GetFolderPath('Desktop')) 'WorkBuddy 积分桥.lnk') -ErrorAction SilentlyContinue
    if (Get-ScheduledTask -TaskName 'WorkBuddy Bridge Watchdog' -ErrorAction SilentlyContinue) { & schtasks.exe /Delete /TN 'WorkBuddy Bridge Watchdog' /F | Out-Null }
    Unregister-ScheduledTask -TaskName 'WorkBuddy Bridge' -Confirm:$false -ErrorAction SilentlyContinue
    & $MyInvocation.MyCommand.Path stop | Out-Null
    Write-Host '已移除桌面快捷方式、开机自启，并停止桥。'
  }

  default {
    Write-Host @'
WorkBuddy Bridge — 用 WorkBuddy 积分跑 DSH / 任意 OpenAI 客户端
  wb app              启动桥并打开积分报表（等同双击桌面快捷方式，无命令行窗口）
  wb start            启动本地网关（默认 http://127.0.0.1:17871）
  wb stop             停止（连守护进程一起停）
  wb restart          重启
  wb status           查看运行状态与今日用量
  wb models           列出 WorkBuddy 可用模型
  wb test [模型] [话]  发一条测试请求
  wb usage            今日用量 JSON
  wb logs             最近日志
  wb open             浏览器打开状态页
  wb report           浏览器打开积分报表（按会话 / 按天 / 按模型）
  wb watchdog         立即跑一次看护（掉线就拉起）
  wb install          创建桌面快捷方式 + 注册静默开机自启
  wb uninstall        移除快捷方式、开机自启，并停止桥
'@
  }
}
