# Claude Sessions Dashboard

Dashboard web local para gestionar sesiones de Claude Code en macOS, accesible en **`http://sessions.claude`**.

## Características

- **Detección en tiempo real:** identifica sesiones abiertas (`ps` + `lsof`) y sesiones cerradas desde `~/.claude/sessions_db.json`.
- **Metadatos reales:** lee `customTitle`, `aiTitle`, `agentName` y `cwd` original desde `~/.claude/projects/*/*.jsonl`.
- **Integración nativa con Ghostty:** botón **Abrir** / **Enfocar** que reutiliza y enfoca la pestaña existente si la sesión ya está abierta, o abre una nueva en la ventana actual manteniendo tu entorno (`nvm`, `npx`, `ccstatusline`).
- **Notas en Markdown + Tags:** editor modal con vista Markdown renderizada y etiquetas filtrables guardadas en `~/.claude/session_notes.json`.
- **Vista en tablas:** ordenable por columna, filtrable (*Todas*, *Activas*, *Cerradas*), agrupable por proyecto (`cwd`), con buscador (`/`) y atajo de refresco (`R`).
- **Raycast:** Script Command incluido en `raycast/open-claude-session.sh`.

## Requisitos previos (macOS)

- **Node.js** >= 18 (`node`)
- **`jq`** (`brew install jq` o `/usr/bin/jq`)
- **Ghostty** (`/Applications/Ghostty.app`) para apertura y enfoque directo de pestañas

## Instalación

1. Clonar el repositorio en `~/.claude/session-dashboard`:
   ```zsh
   git clone https://github.com/odiador/claude-sessions.git ~/.claude/session-dashboard
   cd ~/.claude/session-dashboard
   ```

2. Instalar el hook y el servicio `LaunchAgent`:
   ```zsh
   make install
   ```
   *(Esto instala `~/.local/bin/save-claude-session.sh`, genera `~/Library/LaunchAgents/com.odiador.sesionesclaude.plist` con tu ruta de `node` y `$HOME`, e inicia el servidor en `http://127.0.0.1:3847`).*

3. Configurar el hook `SessionEnd` en `~/.claude/settings.json`:
   ```json
   {
     "hooks": {
       "SessionEnd": [
         {
           "hooks": [
             {
               "type": "command",
               "command": "/Users/TU_USUARIO/.local/bin/save-claude-session.sh",
               "async": false
             }
           ]
         }
       ]
     }
   }
   ```

4. Habilitar el dominio local `http://sessions.claude` (puerto `80 -> 3847` con `pfctl` + `/etc/hosts`):
   ```zsh
   make domain
   ```
   *(Pedirá `sudo` para editar `/etc/hosts`, configurar `/etc/pf.conf` y cargar el `LaunchDaemon` persistente).*

5. *(Opcional)* Agregar el comando a **Raycast**:
   - **Raycast → Extensions → Add Script Directory** → `~/.claude/session-dashboard/raycast`.

## Instalación en Windows

En Windows el servidor detecta las sesiones activas leyendo `~/.claude/sessions/<pid>.json` (que escribe Claude Code) en lugar de `ps` + `lsof`, y el botón **Abrir** lanza una pestaña nueva de Windows Terminal (`wt.exe`). Requisitos: Node.js, Windows Terminal y `claude` en el `PATH`.

1. Registrar el hook `SessionEnd` en `%USERPROFILE%\.claude\settings.json` con la versión en Node (no necesita bash ni `jq`):
   ```json
   {
     "hooks": {
       "SessionEnd": [
         { "hooks": [{ "type": "command", "command": "node C:/ruta/a/claude-sessions/hooks/save-claude-session.js" }] }
       ]
     }
   }
   ```
2. Instalar el servicio (una tarea programada que arranca el panel sin ventana al iniciar sesión) y abrir `http://127.0.0.1:3847`:
   ```powershell
   make install                       # con GNU make
   .\windows\sessions.ps1 install     # sin make
   ```
3. *(Opcional)* Habilitar `http://sessions.claude` (`hosts` + `netsh portproxy` del puerto `80 -> 3847`) desde una PowerShell **como administrador**:
   ```powershell
   make domain
   ```

Los comandos del Makefile funcionan igual en Windows: `make <comando>` llama a `windows/sessions.ps1 <comando>`, que también admite `uninstall` para quitar la tarea programada.

El panel lista todas las sesiones de `~/.claude/projects`, aunque el hook no esté instalado. En una sesión activa, **Enfocar** busca su pestaña de Windows Terminal por título (UI Automation), la selecciona y trae la ventana al frente. Limitaciones: solo se buscan pestañas de Windows Terminal (no VS Code ni otras terminales), y con varias ventanas de Windows Terminal puede quedar al frente otra ventana distinta. Raycast es solo para macOS.

## Comandos del Makefile

| Comando | Descripción |
| --- | --- |
| `make help` | Lista los comandos disponibles |
| `make install` | Instala el hook y el `LaunchAgent` |
| `make domain` | Configura `http://sessions.claude` (`sudo`) |
| `make start` / `stop` / `restart` | Controla el servicio `LaunchAgent` |
| `make status` | Verifica el estado del servicio y HTTP |
| `make logs` | Sigue `server.log` y `server.err.log` |
| `make dev` | Levanta una instancia local en puerto `3848` |
| `make check` | Valida sintaxis JS, scripts shell y `.plist` |

## Archivos locales de datos (fuera de Git)

- `~/.claude/sessions_db.json`: historial indexado por `session_id` (actualizado por el hook `SessionEnd`).
- `~/.claude/session_notes.json`: notas en Markdown y `tags` por `session_id`.
- `~/.claude/closed_sessions.log`: bitácora de texto plano compatible con el hook original.

## Contribuir

Consulta [CONTRIBUTING.md](CONTRIBUTING.md) para ver el flujo de ramas, desarrollo local y checklist de Pull Requests.
