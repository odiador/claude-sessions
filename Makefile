.DEFAULT_GOAL := help
.PHONY: help install uninstall domain start stop restart status logs dev check

ifeq ($(OS),Windows_NT)
# En Windows cada comando lo resuelve windows/sessions.ps1 (tarea programada, portproxy, etc.)
help install uninstall domain start stop restart status logs dev check:
	@powershell -NoProfile -ExecutionPolicy Bypass -File windows/sessions.ps1 $@
else

LABEL := com.odiador.sesionesclaude
UID := $(shell id -u)
PLIST_SRC := launchd/$(LABEL).plist
PLIST_DST := $(HOME)/Library/LaunchAgents/$(LABEL).plist
HOOK_SRC := hooks/save-claude-session.sh
HOOK_DST := $(HOME)/.local/bin/save-claude-session.sh
NODE_BIN := $(shell which node)

help: ## Muestra los comandos disponibles
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-12s\033[0m %s\n", $$1, $$2}'

install: ## Instala el hook SessionEnd y el LaunchAgent en macOS
	@mkdir -p $(HOME)/.local/bin $(HOME)/Library/LaunchAgents
	@install -m 755 $(HOOK_SRC) $(HOOK_DST)
	@sed -e 's|/Users/odiador/.nvm/versions/node/v24.13.1/bin/node|$(NODE_BIN)|g' \
	     -e 's|/Users/odiador|$(HOME)|g' $(PLIST_SRC) > $(PLIST_DST)
	@chmod +x open-session.sh setup-domain.sh raycast/open-claude-session.sh
	@plutil -lint $(PLIST_DST)
	@$(MAKE) restart

domain: ## Configura http://sessions.claude en /etc/hosts y pfctl (requiere sudo)
	sudo ./setup-domain.sh

start: ## Inicia el LaunchAgent del dashboard
	@launchctl bootstrap gui/$(UID) $(PLIST_DST) 2>/dev/null || launchctl kickstart -k gui/$(UID)/$(LABEL)

stop: ## Detiene el LaunchAgent del dashboard
	@launchctl bootout gui/$(UID)/$(LABEL) 2>/dev/null || true

restart: ## Reinicia el LaunchAgent del dashboard
	@launchctl kickstart -k gui/$(UID)/$(LABEL) 2>/dev/null || (launchctl bootout gui/$(UID)/$(LABEL) 2>/dev/null || true; sleep 1; launchctl bootstrap gui/$(UID) $(PLIST_DST))

status: ## Verifica el estado del servicio y la respuesta HTTP
	@launchctl list | grep $(LABEL) || echo "Servicio no cargado"
	@curl -s -I --max-time 3 http://127.0.0.1:3847/ | head -n 1 || true

logs: ## Muestra los logs del servidor en tiempo real
	@tail -n 50 -f server.log server.err.log

dev: ## Corre una instancia de desarrollo en http://127.0.0.1:3848
	PORT=3848 node server.js

check: ## Valida sintaxis JS, scripts shell y plist
	@node --check server.js
	@bash -n $(HOOK_SRC) setup-domain.sh raycast/open-claude-session.sh
	@zsh -n open-session.sh
	@plutil -lint $(PLIST_SRC)
	@echo "OK: todas las validaciones pasaron."
endif
