#!/bin/sh
# Cuebook CLI (cbk) + Official Skills zero-sudo POSIX installer
# Usage: curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh
# Pin version: CUEBOOK_CLI_VERSION=v0.3.0 curl -fsSL https://github.com/cuebook-public/cuebook-cli/releases/latest/download/install.sh | sh
set -eu

SKIP_SKILLS=0
case "${CUEBOOK_SKIP_SKILLS:-}" in
  1 | true | TRUE | yes | YES) SKIP_SKILLS=1 ;;
esac

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-skills)
      SKIP_SKILLS=1
      ;;
    -h | --help)
      cat <<'USAGE'
Usage: install.sh [--no-skills]

Options:
  --no-skills   Install Cuebook CLI (cbk) only and skip official Cuebook Skills.
  -h, --help    Show this help message.

Environment variables:
  CUEBOOK_CLI_VERSION          Release version tag to install (default: latest, e.g. v0.3.0).
  CUEBOOK_CLI_RELEASE_REPO     GitHub owner/repo for CLI releases (default: cuebook-public/cuebook-cli).
  CUEBOOK_CLI_DOWNLOAD_BASE    Explicit base URL override for cbk.mjs and cbk.mjs.sha256.
  CUEBOOK_SKIP_SKILLS=1        Same as --no-skills.
  CUEBOOK_INSTALL_DIR          Target directory for cbk/cuebook binaries (default: ~/.local/bin).
  CUEBOOK_SHARE_DIR            Target directory for cbk.mjs bundle (default: ~/.local/share/cuebook).
  CUEBOOK_SKILLS_DIR           Target directory for official skills (default: ~/.agents/skills).
USAGE
      exit 0
      ;;
    *)
      printf 'cbk-install error: Unknown option: %s (use --help for usage)\n' "$1" >&2
      exit 1
      ;;
  esac
  shift
done

BIN_DIR="${CUEBOOK_INSTALL_DIR:-${HOME}/.local/bin}"
SHARE_DIR="${CUEBOOK_SHARE_DIR:-${HOME}/.local/share/cuebook}"
AGENTS_SKILLS_DIR="${CUEBOOK_SKILLS_DIR:-${HOME}/.agents/skills}"
CLAUDE_DIR="${HOME}/.claude"
CLAUDE_SKILLS_DIR="${CLAUDE_DIR}/skills"
SERVER_ORIGIN="${CUEBOOK_SERVER_URL:-https://cuebook.app}"
CLI_RELEASE_REPO="${CUEBOOK_CLI_RELEASE_REPO:-cuebook-public/cuebook-cli}"
CLI_VERSION="${CUEBOOK_CLI_VERSION:-latest}"
CLI_DOWNLOAD_BASE="${CUEBOOK_CLI_DOWNLOAD_BASE:-}"
BUNDLE_SOURCE="${CUEBOOK_BUNDLE_PATH:-}"
SHA256_SOURCE="${CUEBOOK_SHA256_PATH:-}"
EXPECTED_SHA256="${CUEBOOK_EXPECTED_SHA256:-}"
SKILLS_TARBALL_URL="${CUEBOOK_SKILLS_TARBALL_URL:-https://github.com/cuebook-public/cuebook-skills/archive/refs/heads/main.tar.gz}"
SKILLS_TARBALL_PATH="${CUEBOOK_SKILLS_TARBALL_PATH:-}"
OFFICIAL_SKILLS="query-cuebook variant-hunter chain-dispersion morning-desk-brief portfolio-watch"

err() {
  printf 'cbk-install error: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'cbk-install warning: %s\n' "$*" >&2
}

validate_release_repo() {
  repo_val="$1"
  case "$repo_val" in
    '' | */*/* | /* | */)
      return 1
      ;;
    */*)
      repo_owner=${repo_val%%/*}
      repo_name=${repo_val#*/}
      case "$repo_owner" in
        '' | . | .. | *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*)
          return 1
          ;;
      esac
      case "$repo_name" in
        '' | . | .. | *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*)
          return 1
          ;;
      esac
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

if ! validate_release_repo "$CLI_RELEASE_REPO"; then
  err "Invalid CUEBOOK_CLI_RELEASE_REPO '${CLI_RELEASE_REPO}' (expected owner/repo with [A-Za-z0-9._-])."
fi

if [ -z "$CLI_VERSION" ] || [ "$CLI_VERSION" = "latest" ]; then
  DEFAULT_DOWNLOAD_BASE="https://github.com/${CLI_RELEASE_REPO}/releases/latest/download"
else
  case "$CLI_VERSION" in
    . | .. | *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-]*)
      err "Invalid CUEBOOK_CLI_VERSION '${CLI_VERSION}' (only [A-Za-z0-9._-] allowed)."
      ;;
  esac
  case "$CLI_VERSION" in
    v*) TAG="$CLI_VERSION" ;;
    *) TAG="v${CLI_VERSION}" ;;
  esac
  DEFAULT_DOWNLOAD_BASE="https://github.com/${CLI_RELEASE_REPO}/releases/download/${TAG}"
fi

if [ -n "$CLI_DOWNLOAD_BASE" ]; then
  DOWNLOAD_BASE=$(printf '%s' "$CLI_DOWNLOAD_BASE" | sed 's#/*$##')
  case "$DOWNLOAD_BASE" in
    *[[:space:]]*)
      err "Invalid CUEBOOK_CLI_DOWNLOAD_BASE (whitespace is not allowed)."
      ;;
    *://*@*)
      err "Invalid CUEBOOK_CLI_DOWNLOAD_BASE (embedded credentials are not allowed)."
      ;;
    https://[!/?#]*)
      ;;
    http://127.0.0.1 | http://127.0.0.1/* | \
    http://localhost | http://localhost/* | \
    http://\[::1\] | http://\[::1\]/*)
      ;;
    http://127.0.0.1:* | http://localhost:* | http://\[::1\]:*)
      case "$DOWNLOAD_BASE" in
        http://127.0.0.1:*) rest=${DOWNLOAD_BASE#http://127.0.0.1:} ;;
        http://localhost:*) rest=${DOWNLOAD_BASE#http://localhost:} ;;
        *) rest=${DOWNLOAD_BASE#http://\[::1\]:} ;;
      esac
      port_seg=${rest%%/*}
      case "$port_seg" in
        '' | *[!0-9]*)
          err "Invalid CUEBOOK_CLI_DOWNLOAD_BASE '${CLI_DOWNLOAD_BASE}' (must use https://, http://127.0.0.1, or http://localhost)."
          ;;
      esac
      ;;
    *)
      err "Invalid CUEBOOK_CLI_DOWNLOAD_BASE '${CLI_DOWNLOAD_BASE}' (must use https://, http://127.0.0.1, or http://localhost)."
      ;;
  esac
else
  if [ -n "${CUEBOOK_INSTALL_ORIGIN:-}" ]; then
    warn "CUEBOOK_INSTALL_ORIGIN is deprecated and ignored; use CUEBOOK_CLI_DOWNLOAD_BASE instead."
  fi
  DOWNLOAD_BASE="$DEFAULT_DOWNLOAD_BASE"
fi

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
TMP_SKILLS_TAR="${SHARE_DIR}/.cbk-skills.tar.gz.tmp.$$"
TMP_SKILLS_DIR="${SHARE_DIR}/.cbk-skills.extract.tmp.$$"
cleanup() {
  rm -f "$TMP_BUNDLE" "$TMP_SHA" "$TMP_WRAPPER" "$TMP_SKILLS_TAR"
  rm -rf "$TMP_SKILLS_DIR"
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
  BUNDLE_URL="${DOWNLOAD_BASE}/cbk.mjs"
  SHA_URL="${DOWNLOAD_BASE}/cbk.mjs.sha256"
  download_to_file "$BUNDLE_URL" "$TMP_BUNDLE"
  if [ -z "$EXPECTED_SHA256" ]; then
    download_to_file "$SHA_URL" "$TMP_SHA"
    EXPECTED_SHA256=$(awk '{print $1; exit}' "$TMP_SHA")
    [ -n "$EXPECTED_SHA256" ] || err "Failed to read SHA-256 digest from ${SHA_URL}."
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
    '' | *[!0-9a-f]*)
      err "Malformed expected SHA-256 digest."
      ;;
  esac
  if [ "${#NORM_EXPECTED}" -ne 64 ]; then
    err "Invalid expected SHA-256 digest length."
  fi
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

verify_tarball_safe() {
  tar_file="$1"
  entries=$(tar -tzf "$tar_file" 2>/dev/null) || return 1
  [ -n "$entries" ] || return 1
  printf '%s\n' "$entries" | while IFS= read -r entry; do
    case "$entry" in
      /* | .. | ../* | */.. | */../*)
        return 1
        ;;
    esac
  done || return 1

  # Reject symlinks and hardlinks inside the skills tarball to prevent link traversal.
  listing=$(tar -tvzf "$tar_file" 2>/dev/null) || return 1
  printf '%s\n' "$listing" | while IFS= read -r line; do
    case "$line" in
      l* | h*)
        return 1
        ;;
    esac
  done || return 1

  return 0
}

atomic_replace_skill_dir() {
  src_dir="$1"
  dest_parent="$2"
  skill_name="$3"
  dest_dir="${dest_parent}/${skill_name}"
  stage_dir="${dest_parent}/.${skill_name}.tmp.$$"
  backup_dir="${dest_parent}/.${skill_name}.old.$$"

  rm -rf "$stage_dir" "$backup_dir"
  cp -R "$src_dir" "$stage_dir" || {
    rm -rf "$stage_dir"
    return 1
  }

  if [ -e "$dest_dir" ] || [ -L "$dest_dir" ]; then
    mv "$dest_dir" "$backup_dir" || {
      rm -rf "$stage_dir"
      return 1
    }
  fi

  if mv "$stage_dir" "$dest_dir"; then
    rm -rf "$backup_dir"
    return 0
  fi

  # Roll back previous skill directory if moving the staged directory fails.
  rm -rf "$stage_dir"
  if [ -e "$backup_dir" ] || [ -L "$backup_dir" ]; then
    mv "$backup_dir" "$dest_dir" 2>/dev/null || true
  fi
  return 1
}

SKILLS_STATUS="skipped"
INSTALLED_SKILLS=""
CLAUDE_SYNCED=0

install_official_skills() {
  if ! command -v tar >/dev/null 2>&1; then
    warn "tar is not available; skipping official Cuebook Skills installation."
    return 1
  fi

  if [ -n "$SKILLS_TARBALL_PATH" ]; then
    if [ ! -f "$SKILLS_TARBALL_PATH" ]; then
      warn "Skills tarball not found: ${SKILLS_TARBALL_PATH}"
      return 1
    fi
    cp "$SKILLS_TARBALL_PATH" "$TMP_SKILLS_TAR" || {
      warn "Failed to copy skills tarball from ${SKILLS_TARBALL_PATH}"
      return 1
    }
  else
    if command -v curl >/dev/null 2>&1; then
      curl -fsSL --connect-timeout 15 --max-time 60 "$SKILLS_TARBALL_URL" -o "$TMP_SKILLS_TAR" || {
        warn "Failed to download Cuebook Skills from ${SKILLS_TARBALL_URL}"
        return 1
      }
    elif command -v wget >/dev/null 2>&1; then
      wget -q -T 30 -O "$TMP_SKILLS_TAR" "$SKILLS_TARBALL_URL" || {
        warn "Failed to download Cuebook Skills from ${SKILLS_TARBALL_URL}"
        return 1
      }
    else
      warn "Neither curl nor wget is available to download Cuebook Skills."
      return 1
    fi
  fi

  if [ ! -s "$TMP_SKILLS_TAR" ]; then
    warn "Downloaded Cuebook Skills archive is empty."
    return 1
  fi

  if ! verify_tarball_safe "$TMP_SKILLS_TAR"; then
    warn "Rejected Cuebook Skills archive due to unsafe path traversal or link entries."
    return 1
  fi

  rm -rf "$TMP_SKILLS_DIR"
  mkdir -p "$TMP_SKILLS_DIR" || return 1
  tar -xzf "$TMP_SKILLS_TAR" -C "$TMP_SKILLS_DIR" || {
    warn "Failed to extract Cuebook Skills archive."
    return 1
  }

  skills_src_root=""
  if [ -f "${TMP_SKILLS_DIR}/skills/query-cuebook/SKILL.md" ]; then
    skills_src_root="${TMP_SKILLS_DIR}/skills"
  else
    for top_dir in "${TMP_SKILLS_DIR}"/*; do
      if [ -d "$top_dir" ] && [ -f "${top_dir}/skills/query-cuebook/SKILL.md" ]; then
        skills_src_root="${top_dir}/skills"
        break
      fi
    done
  fi

  if [ -z "$skills_src_root" ]; then
    warn "Could not locate official skills directory inside Cuebook Skills archive."
    return 1
  fi

  for skill in $OFFICIAL_SKILLS; do
    if [ ! -f "${skills_src_root}/${skill}/SKILL.md" ]; then
      warn "Expected skill '${skill}' is missing from archive."
      return 1
    fi
  done

  mkdir -p "$AGENTS_SKILLS_DIR" || {
    warn "Failed to create skills directory: ${AGENTS_SKILLS_DIR}"
    return 1
  }

  for skill in $OFFICIAL_SKILLS; do
    if ! atomic_replace_skill_dir "${skills_src_root}/${skill}" "$AGENTS_SKILLS_DIR" "$skill"; then
      warn "Failed to install skill '${skill}' into ${AGENTS_SKILLS_DIR}."
      return 1
    fi
  done

  if [ -d "$CLAUDE_SKILLS_DIR" ] || [ -d "$CLAUDE_DIR" ]; then
    if mkdir -p "$CLAUDE_SKILLS_DIR" 2>/dev/null; then
      agents_real=$(cd "$AGENTS_SKILLS_DIR" 2>/dev/null && pwd -P || true)
      claude_real=$(cd "$CLAUDE_SKILLS_DIR" 2>/dev/null && pwd -P || true)
      if [ -n "$agents_real" ] && [ "$agents_real" = "$claude_real" ]; then
        CLAUDE_SYNCED=0
      else
        claude_ok=1
        for skill in $OFFICIAL_SKILLS; do
          if [ "$claude_ok" -eq 1 ]; then
            target_link="${CLAUDE_SKILLS_DIR}/${skill}"
            rm -rf "$target_link" 2>/dev/null || claude_ok=0
            if [ "$claude_ok" -eq 1 ]; then
              ln -s "${AGENTS_SKILLS_DIR}/${skill}" "$target_link" 2>/dev/null || claude_ok=0
            fi
          fi
        done
        if [ "$claude_ok" -eq 1 ]; then
          CLAUDE_SYNCED=1
        else
          warn "Could not fully sync official skills into ${CLAUDE_SKILLS_DIR}."
        fi
      fi
    fi
  fi

  INSTALLED_SKILLS="$OFFICIAL_SKILLS"
  return 0
}

if [ "$SKIP_SKILLS" -eq 0 ]; then
  if install_official_skills; then
    SKILLS_STATUS="installed"
  else
    SKILLS_STATUS="failed"
    warn "Cuebook CLI installed successfully, but official Skills could not be installed."
    printf 'Manual Skills install:\n  git clone https://github.com/cuebook-public/cuebook-skills.git && mkdir -p "%s" && cp -R cuebook-skills/skills/query-cuebook cuebook-skills/skills/variant-hunter cuebook-skills/skills/chain-dispersion cuebook-skills/skills/morning-desk-brief cuebook-skills/skills/portfolio-watch "%s/"\n' "$AGENTS_SKILLS_DIR" "$AGENTS_SKILLS_DIR" >&2
  fi
fi

printf 'Installed Cuebook CLI v%s to %s (alias: %s/cuebook)\n' "$INSTALLED_VERSION" "$TARGET_BIN" "$BIN_DIR"
if [ "$SKILLS_STATUS" = "installed" ]; then
  printf 'Installed official Cuebook Skills (%s) to %s\n' "$INSTALLED_SKILLS" "$AGENTS_SKILLS_DIR"
  if [ "$CLAUDE_SYNCED" -eq 1 ]; then
    printf 'Linked official Cuebook Skills into %s\n' "$CLAUDE_SKILLS_DIR"
  fi
elif [ "$SKILLS_STATUS" = "skipped" ]; then
  printf 'Skipped official Cuebook Skills installation (--no-skills / CUEBOOK_SKIP_SKILLS=1)\n'
fi

case ":${PATH:-}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    printf 'Hint: Add %s to your PATH:\n  export PATH="%s:$PATH"\n' "$BIN_DIR" "$BIN_DIR"
    ;;
esac

printf 'Next steps:\n  cbk auth login   # connect your Cuebook account (%s)\n  cbk doctor       # verify CLI, auth, and connectivity\n' "$SERVER_ORIGIN"
