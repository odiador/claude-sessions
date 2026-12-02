# Equivalente en Windows del Makefile: .\windows\sessions.ps1 <comando>  (o "make <comando>" si tienes GNU make)
param([Parameter(Position = 0)][string]$Command = 'help')

$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
$TaskName = 'ClaudeSessionsDashboard'
$Port = 3847
$Url = "http://127.0.0.1:$Port"

function Get-Listener { Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $Port -State Listen -ErrorAction SilentlyContinue }
function Get-Task { Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }

function Assert-Admin {
    $id = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $id.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Este comando necesita una terminal de PowerShell abierta como administrador.'
    }
}

function Wait-Listener([bool]$up) {
    for ($i = 0; $i -lt 20; $i++) {
        if ([bool](Get-Listener) -eq $up) { return $true }
        Start-Sleep -Milliseconds 250
    }
    return $false
}

function Invoke-Start {
    if (-not (Get-Task)) { throw "Servicio no instalado. Ejecuta primero: install" }
    if (Get-Listener) { "Ya hay un servidor escuchando en $Url"; return }
    Start-ScheduledTask -TaskName $TaskName
    if (Wait-Listener $true) { "Servidor iniciado en $Url" } else { throw 'El servidor no arranco; revisa server.err.log' }
}

function Invoke-Stop {
    if (Get-Task) { Stop-ScheduledTask -TaskName $TaskName }
    # Stop-ScheduledTask no siempre alcanza al proceso node hijo: se cierra el que escucha en el puerto
    $l = Get-Listener
    if ($l) { Stop-Process -Id $l.OwningProcess -Force }
    if (Wait-Listener $false) { 'Servidor detenido' } else { throw "No se pudo detener el proceso del puerto $Port" }
}

switch ($Command) {
    'help' {
        @'
Comandos (.\windows\sessions.ps1 <comando> o make <comando>):
  install      Registra la tarea programada que arranca el panel al iniciar sesion y lo inicia
  uninstall    Detiene el panel y elimina la tarea programada
  domain       Configura http://sessions.claude (hosts + portproxy 80 -> 3847, requiere administrador)
  start        Inicia el panel
  stop         Detiene el panel
  restart      Reinicia el panel
  status       Estado de la tarea y respuesta HTTP
  logs         Muestra server.log y server.err.log en tiempo real
  dev          Instancia de desarrollo en http://127.0.0.1:3848
  check        Valida la sintaxis de los scripts JS y PowerShell
'@
    }
    'install' {
        if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'No se encontro node en el PATH.' }
        # conhost --headless ejecuta node sin ninguna ventana visible; cmd /c redirige los logs como el LaunchAgent.
        # Sin comillas a proposito: conhost --headless rompe las rutas entrecomilladas, asi que node se toma del PATH
        $action = New-ScheduledTaskAction -Execute 'conhost.exe' -WorkingDirectory $Root `
            -Argument '--headless cmd.exe /c node server.js >> server.log 2>> server.err.log'
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        # Sin limite de tiempo, sin pararse con bateria y con reintentos si se cae (equivalente a KeepAlive)
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
            -Description 'Claude Sessions Dashboard (server.js)' -Force | Out-Null
        "Tarea programada '$TaskName' registrada (se inicia al iniciar sesion en Windows)."
        if (Get-Listener) { Invoke-Stop }
        Invoke-Start
        ''
        'Falta registrar el hook SessionEnd en %USERPROFILE%\.claude\settings.json con este comando:'
        "  node $($Root -replace '\\', '/')/hooks/save-claude-session.js"
    }
    'uninstall' {
        Invoke-Stop
        if (Get-Task) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
        "Tarea '$TaskName' eliminada."
    }
    'domain' {
        Assert-Admin
        $hosts = "$env:SystemRoot\System32\drivers\etc\hosts"
        if (Select-String -Path $hosts -Pattern '(^|\s)sessions\.claude(\s|$)' -Quiet) {
            '==> sessions.claude ya existe en hosts'
        } else {
            Add-Content -Path $hosts -Value "`r`n127.0.0.1 sessions.claude" -Encoding ASCII
            '==> Agregado 127.0.0.1 sessions.claude a hosts'
        }
        $busy = Get-NetTCPConnection -LocalPort 80 -State Listen -ErrorAction SilentlyContinue |
            Where-Object { $_.LocalAddress -in '127.0.0.1', '0.0.0.0', '::' }
        if ($busy -and -not (netsh interface portproxy show v4tov4 | Select-String '127\.0\.0\.1\s+80\s')) {
            throw "El puerto 80 ya lo usa el proceso $($busy[0].OwningProcess); no se puede redirigir."
        }
        # portproxy es persistente tras reiniciar (lo aplica el servicio IP Helper)
        netsh interface portproxy add v4tov4 listenaddress=127.0.0.1 listenport=80 connectaddress=127.0.0.1 connectport=$Port | Out-Null
        "==> Redireccion 127.0.0.1:80 -> 127.0.0.1:$Port configurada"
        try {
            (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 'http://sessions.claude/health').Content
            'Listo: abre http://sessions.claude'
        } catch {
            'Configurado, pero el panel no respondio. Inicia el panel con: start'
        }
    }
    'start' { Invoke-Start }
    'stop' { Invoke-Stop }
    'restart' { Invoke-Stop; Invoke-Start }
    'status' {
        $t = Get-Task
        if ($t) { "Tarea: $($t.State)" } else { 'Servicio no instalado' }
        try {
            $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "$Url/"
            "HTTP $($r.StatusCode) en $Url"
        } catch { "Sin respuesta HTTP en $Url" }
    }
    'logs' {
        Push-Location $Root
        try {
            foreach ($f in 'server.log', 'server.err.log') { if (-not (Test-Path $f)) { New-Item $f -ItemType File | Out-Null } }
            # Get-Content -Wait solo sigue un archivo: los errores se muestran una vez y luego se sigue server.log
            Get-Content server.err.log -Tail 50
            Get-Content server.log -Tail 50 -Wait
        } finally { Pop-Location }
    }
    'dev' {
        Push-Location $Root
        $env:PORT = '3848'
        try { node server.js } finally { Remove-Item Env:PORT; Pop-Location }
    }
    'check' {
        Push-Location $Root
        try {
            foreach ($f in 'server.js', 'hooks/save-claude-session.js') {
                node --check $f
                if ($LASTEXITCODE) { throw "Error de sintaxis en $f" }
            }
            $errors = $null
            [void][Management.Automation.Language.Parser]::ParseFile($PSCommandPath, [ref]$null, [ref]$errors)
            if ($errors) { throw "Error de sintaxis en sessions.ps1: $($errors[0])" }
            'OK: todas las validaciones pasaron.'
        } finally { Pop-Location }
    }
    default { throw "Comando desconocido: $Command (usa help)" }
}
