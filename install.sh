#!/bin/sh
# Cuebook CLI (cbk) zero-sudo POSIX installer
set -eu

BIN_DIR="${CUEBOOK_INSTALL_DIR:-${HOME}/.local/bin}"
SHARE_DIR="${CUEBOOK_SHARE_DIR:-${HOME}/.local/share/cuebook}"
CUEBOOK_INSTALL_ORIGIN="${CUEBOOK_INSTALL_ORIGIN:-${CUEBOOK_SERVER_URL:-${CBK_BASE_URL:-}}}"
RAW_ORIGIN="${CUEBOOK_INSTALL_ORIGIN:-${CUEBOOK_SERVER_URL:-https://cuebook.app}}"
INSTALL_ORIGIN=$(printf '%s' "$RAW_ORIGIN" | sed 's#/*$##; s#/mcp$##')
BUNDLE_SOURCE="${CUEBOOK_BUNDLE_PATH:-}"
SHA256_SOURCE="${CUEBOOK_SHA256_PATH:-}"
EXPECTED_SHA256="${CUEBOOK_EXPECTED_SHA256:-}"

err() {
  printf 'cbk-install error: %s\n' "$*" >&2
  exit 1
}

node_major_version() {
  cand="$1"
  [ -n "$cand" ] && [ -x "$cand" ] || return 1
  ver=$("$cand" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
  case "$ver" in
    '' | *[!0-9]*) return 1 ;;
  esac
  printf '%s' "$ver"
}

detect_node20() {
  if [ -n "${CUEBOOK_NODE_BIN:-}" ]; then
    maj=$(node_major_version "$CUEBOOK_NODE_BIN" || true)
    if [ -n "$maj" ] && [ "$maj" -ge 20 ]; then
      printf '%s' "$CUEBOOK_NODE_BIN"
      return 0
    fi
  fi

  path_node=$(command -v node 2>/dev/null || true)
  for candidate in \
    "$path_node" \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    "${HOME}/.volta/bin/node" \
    "${HOME}/.local/share/fnm/aliases/default/bin/node"
  do
    [ -n "$candidate" ] || continue
    maj=$(node_major_version "$candidate" || true)
    if [ -n "$maj" ] && [ "$maj" -ge 20 ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done

  nvm_base="${NVM_DIR:-${HOME}/.nvm}/versions/node"
  if [ -d "$nvm_base" ]; then
    best_bin=""
    best_maj=0
    for nvm_node in "$nvm_base"/*/bin/node; do
      [ -x "$nvm_node" ] || continue
      maj=$(node_major_version "$nvm_node" || true)
      if [ -n "$maj" ] && [ "$maj" -ge 20 ] && [ "$maj" -ge "$best_maj" ]; then
        best_maj="$maj"
        best_bin="$nvm_node"
      fi
    done
    if [ -n "$best_bin" ]; then
      printf '%s' "$best_bin"
      return 0
    fi
  fi

  if [ -x /usr/bin/node ]; then
    maj=$(node_major_version /usr/bin/node || true)
    if [ -n "$maj" ] && [ "$maj" -ge 20 ]; then
      printf '%s' "/usr/bin/node"
      return 0
    fi
  fi

  return 1
}

download_to_file() {
  src_url="$1"
  dest_file="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$src_url" -o "$dest_file"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest_file" "$src_url"
  else
    err "Neither curl nor wget is available to download ${src_url}"
  fi
}

PINNED_NODE=$(detect_node20 || true)
if [ -z "$PINNED_NODE" ]; then
  err "Node.js >= 20 is required. Install Node 20+ via Homebrew, Volta, or nvm and retry."
fi

mkdir -p "$SHARE_DIR" "$BIN_DIR"

TMP_BUNDLE="${SHARE_DIR}/.cbk.mjs.tmp.$$"
TMP_SHA="${SHARE_DIR}/.cbk.sha256.tmp.$$"
TMP_WRAPPER="${BIN_DIR}/.cbk.wrapper.tmp.$$"
cleanup() {
  rm -f "$TMP_BUNDLE" "$TMP_SHA" "$TMP_WRAPPER"
}
trap cleanup EXIT INT TERM

if [ -n "$BUNDLE_SOURCE" ]; then
  [ -f "$BUNDLE_SOURCE" ] || err "Bundle file not found: ${BUNDLE_SOURCE}"
  cp "$BUNDLE_SOURCE" "$TMP_BUNDLE"
  if [ -z "$EXPECTED_SHA256" ]; then
    if [ -n "$SHA256_SOURCE" ] && [ -f "$SHA256_SOURCE" ]; then
      EXPECTED_SHA256=$(awk '{print $1; exit}' "$SHA256_SOURCE")
    elif [ -f "${BUNDLE_SOURCE}.sha256" ]; then
      EXPECTED_SHA256=$(awk '{print $1; exit}' "${BUNDLE_SOURCE}.sha256")
    fi
  fi
else
  BUNDLE_URL="${INSTALL_ORIGIN}/cli/cbk.mjs"
  SHA_URL="${INSTALL_ORIGIN}/cli/cbk.mjs.sha256"
  download_to_file "$BUNDLE_URL" "$TMP_BUNDLE"
  if [ -z "$EXPECTED_SHA256" ]; then
    download_to_file "$SHA_URL" "$TMP_SHA"
    EXPECTED_SHA256=$(awk '{print $1; exit}' "$TMP_SHA")
  fi
fi

[ -s "$TMP_BUNDLE" ] || err "Downloaded cbk.mjs bundle is empty."

FIRST_LINE=$(head -n 1 "$TMP_BUNDLE" | tr -d '\r')
if [ "$FIRST_LINE" != "#!/usr/bin/env node" ]; then
  err "Invalid cbk.mjs header magic (expected '#!/usr/bin/env node')."
fi

if [ -n "$EXPECTED_SHA256" ]; then
  NORM_EXPECTED=$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f' | tr -d '[:space:]')
  case "$NORM_EXPECTED" in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f]*)
      if [ "${#NORM_EXPECTED}" -ne 64 ]; then
        err "Invalid expected SHA-256 digest length."
      fi
      ;;
    *)
      err "Malformed expected SHA-256 digest."
      ;;
  esac
  ACTUAL_SHA=$("$PINNED_NODE" -e 'const fs=require("node:fs"),c=require("node:crypto");process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$TMP_BUNDLE")
  if [ "$ACTUAL_SHA" != "$NORM_EXPECTED" ]; then
    err "SHA-256 checksum mismatch for cbk.mjs (expected ${NORM_EXPECTED}, got ${ACTUAL_SHA})."
  fi
fi

TARGET_BUNDLE="${SHARE_DIR}/cbk.mjs"
chmod 0755 "$TMP_BUNDLE"
mv -f "$TMP_BUNDLE" "$TARGET_BUNDLE"

escape_sq() {
  printf '%s' "$1" | sed "s/'/'\\\\''/g"
}

ESCAPED_PINNED_NODE=$(escape_sq "$PINNED_NODE")
ESCAPED_BUNDLE=$(escape_sq "$TARGET_BUNDLE")

TARGET_BIN="${BIN_DIR}/cbk"

cat > "$TMP_WRAPPER" <<EOF
#!/bin/sh
set -eu

PINNED_NODE='${ESCAPED_PINNED_NODE}'
BUNDLE_PATH='${ESCAPED_BUNDLE}'

node_ok() {
  [ -n "\$1" ] && [ -x "\$1" ] || return 1
  maj=\$("\$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
  case "\$maj" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "\$maj" -ge 20 ]
}

resolve_node() {
  if [ -n "\${CUEBOOK_NODE_BIN:-}" ] && node_ok "\${CUEBOOK_NODE_BIN}"; then
    printf '%s' "\${CUEBOOK_NODE_BIN}"
    return 0
  fi
  if [ -x "\$PINNED_NODE" ] && node_ok "\$PINNED_NODE"; then
    printf '%s' "\$PINNED_NODE"
    return 0
  fi
  path_cand=\$(command -v node 2>/dev/null || true)
  for cand in "\$path_cand" /opt/homebrew/bin/node /usr/local/bin/node "\${HOME}/.volta/bin/node" "\${HOME}/.local/share/fnm/aliases/default/bin/node"; do
    if node_ok "\$cand"; then
      printf '%s' "\$cand"
      return 0
    fi
  done
  nvm_dir="\${NVM_DIR:-\${HOME}/.nvm}/versions/node"
  if [ -d "\$nvm_dir" ]; then
    best=""
    best_m=0
    for n in "\$nvm_dir"/*/bin/node; do
      [ -x "\$n" ] || continue
      m=\$("\$n" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
      case "\$m" in '' | *[!0-9]*) continue ;; esac
      if [ "\$m" -ge 20 ] && [ "\$m" -ge "\$best_m" ]; then
        best_m="\$m"
        best="\$n"
      fi
    done
    if [ -n "\$best" ]; then
      printf '%s' "\$best"
      return 0
    fi
  fi
  if node_ok /usr/bin/node; then
    printf '%s' "/usr/bin/node"
    return 0
  fi
  return 1
}

NODE_BIN=\$(resolve_node || true)
if [ -z "\$NODE_BIN" ]; then
  printf 'cbk error: Node.js >= 20 is required but could not be found.\n' >&2
  exit 1
fi

exec "\$NODE_BIN" "\$BUNDLE_PATH" "\$@"
EOF

chmod 0755 "$TMP_WRAPPER"
mv -f "$TMP_WRAPPER" "$TARGET_BIN"
ln -sf cbk "${BIN_DIR}/cuebook"

INSTALLED_VERSION=$("$TARGET_BIN" --version)
printf 'Installed Cuebook CLI v%s to %s (alias: %s/cuebook)\n' "$INSTALLED_VERSION" "$TARGET_BIN" "$BIN_DIR"
case ":${PATH:-}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    printf 'Hint: Add %s to your PATH:\n  export PATH="%s:$PATH"\n' "$BIN_DIR" "$BIN_DIR"
    ;;
esac
