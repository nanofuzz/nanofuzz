#!/usr/bin/env bash
set -euo pipefail

export PATH="/usr/local/cargo/bin:$PATH"

echo "==> Setting up Python virtual environment..."
python -m venv .venv
.venv/bin/pip install -r requirements.txt

echo "==> Installing Yarn dependencies..."
yarn install

echo "==> Prebuilding Rust runtime crate..."
cargo build --manifest-path packages/runtime/rust/Cargo.toml

echo "==> Installing OCaml/Opam dependencies..."
if ! command -v opam >/dev/null 2>&1; then
  sudo apt-get update
  sudo apt-get install -y opam
fi
if [ ! -d "$HOME/.opam" ]; then
  opam init -a -y --compiler=5.2.0
fi
eval $(opam env)
opam install -y dune yojson msgpck ounit2

echo "==> Setting up Virgil compiler..."
if [ ! -d "$HOME/.virgil" ]; then
  git clone --depth 1 https://github.com/titzer/virgil.git "$HOME/.virgil"
  (cd "$HOME/.virgil" && ./bin/.setup-v3c)
fi

echo "==> Configuring shell profile with Virgil and Opam paths..."
PROFILE_FILE="$HOME/.bashrc"
if ! grep -q "cargo/bin" "$PROFILE_FILE" 2>/dev/null; then
  echo 'export PATH="/usr/local/cargo/bin:$PATH"' >> "$PROFILE_FILE"
fi
if ! grep -q "VIRGIL_LOC" "$PROFILE_FILE" 2>/dev/null; then
  echo 'export VIRGIL_LOC="$HOME/.virgil"' >> "$PROFILE_FILE"
  echo 'export PATH="$HOME/.virgil/bin:$PATH"' >> "$PROFILE_FILE"
fi
if ! grep -q "opam env" "$PROFILE_FILE" 2>/dev/null; then
  echo 'eval $(opam env)' >> "$PROFILE_FILE"
fi

echo "==> Dev container setup complete!"
