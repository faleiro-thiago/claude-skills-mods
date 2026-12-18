#!/usr/bin/env bash
# Reinstala os itens numa máquina nova. Requer: claude CLI.
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"
claude plugin marketplace add faleiro-thiago/claude-skills-mods || true
claude plugin install skins@faleiro-mods || true
# statusbar: o hook de SessionStart do plugin copia o script e grava o statusLine na próxima sessão
claude plugin install statusbar@faleiro-mods || true
mkdir -p ~/.claude/plugins/store
cp "$D/skins/config/skins_faleiro-mods.json" ~/.claude/plugins/store/skins_faleiro-mods-fed16347994a.json
claude plugin marketplace add data-goblin/claude-code-filetree || true
claude plugin install filetree@claude-code-filetree || true
claude plugin marketplace add jarrodwatts/claude-image-view || true
claude plugin install image-view@claude-image-view || true
mkdir -p ~/mods
rsync -a "$D/clean-view/" ~/mods/clean-view/
echo "Falta apontar no settings.json: CLAUDE_CODE_PLUGIN_DIRS=~/mods/clean-view. A statusbar se ativa sozinha ao abrir a próxima sessão."
