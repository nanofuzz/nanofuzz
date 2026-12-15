#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/local/cargo/bin:$PATH"

echo "==> Setting up Python virtual environment..."
python -m venv --clear .venv
.venv/bin/pip install -r requirements.txt

echo "==> Installing Yarn dependencies..."
yarn install

echo "==> Building extension..."
yarn build

echo "==> Configuring shell profile..."
PROFILE_FILE="$HOME/.bashrc"
if ! grep -q "cargo/bin" "$PROFILE_FILE" 2>/dev/null; then
  echo 'export PATH="/usr/local/cargo/bin:$PATH"' >> "$PROFILE_FILE"
fi
if ! grep -q "VIRGIL_LOC" "$PROFILE_FILE" 2>/dev/null; then
  echo 'export VIRGIL_LOC="/usr/local/virgil"' >> "$PROFILE_FILE"
  echo 'export PATH="/usr/local/virgil/bin:$PATH"' >> "$PROFILE_FILE"
fi
if ! grep -q "opam env" "$PROFILE_FILE" 2>/dev/null; then
  echo 'eval $(opam env 2>/dev/null || true)' >> "$PROFILE_FILE"
fi

echo "==> Dev container setup complete!"
