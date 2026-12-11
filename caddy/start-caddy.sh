#!/bin/sh
set -eu

AUTOSAVE="${CADDY_AUTOSAVE_PATH:-/config/caddy/autosave.json}"
ADMIN_SOCK="${CADDY_ADMIN_SOCK:-/var/run/caddy/admin.sock}"
BOOTSTRAP_CONFIG="${CADDY_BOOTSTRAP_CONFIG:-/etc/caddy/Caddyfile}"
CADDY_BIN="${CADDY_BIN:-caddy}"
TARGET_ADMIN="unix/${ADMIN_SOCK}|0600"

# Clean up any stale admin socket left by an unclean shutdown or crash
rm -f "$ADMIN_SOCK"

if [ -f "$AUTOSAVE" ] && ! grep -qF "$TARGET_ADMIN" "$AUTOSAVE"; then
  TMP_SAVE="${AUTOSAVE}.migrated"
  rm -f "$TMP_SAVE"

  awk -v target="$TARGET_ADMIN" '
    { s = (NR == 1 ? $0 : s "\n" $0) }
    END {
      n = length(s)
      depth = 0
      in_str = 0
      esc = 0
      found_admin = 0
      first_brace = 0
      out = ""
      replacement = "\"admin\":{\"listen\":\"" target "\"}"

      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (in_str) {
          out = out c
          if (esc) {
            esc = 0
          } else if (c == "\\") {
            esc = 1
          } else if (c == "\"") {
            in_str = 0
          }
          continue
        }

        if (depth == 1 && substr(s, i, 7) == "\"admin\"") {
          j = i + 7
          while (j <= n && substr(s, j, 1) ~ /[ \t\r\n]/) j++
          if (substr(s, j, 1) == ":") {
            j++
            while (j <= n && substr(s, j, 1) ~ /[ \t\r\n]/) j++
            out = out replacement
            found_admin = 1

            vc = substr(s, j, 1)
            if (vc == "{" || vc == "[") {
              vdepth = 0
              vstr = 0
              vesc = 0
              for (; j <= n; j++) {
                ch = substr(s, j, 1)
                if (vstr) {
                  if (vesc) vesc = 0
                  else if (ch == "\\") vesc = 1
                  else if (ch == "\"") vstr = 0
                } else {
                  if (ch == "\"") vstr = 1
                  else if (ch == "{" || ch == "[") vdepth++
                  else if (ch == "}" || ch == "]") {
                    vdepth--
                    if (vdepth == 0) break
                  }
                }
              }
              i = j
            } else if (vc == "\"") {
              vesc = 0
              for (j = j + 1; j <= n; j++) {
                ch = substr(s, j, 1)
                if (vesc) vesc = 0
                else if (ch == "\\") vesc = 1
                else if (ch == "\"") break
              }
              i = j
            } else {
              while (j <= n && substr(s, j, 1) !~ /[,}\]]/) j++
              i = j - 1
            }
            continue
          }
        }

        out = out c
        if (c == "\"") {
          in_str = 1
        } else if (c == "{") {
          if (first_brace == 0) first_brace = i
          depth++
        } else if (c == "}") {
          depth--
        }
      }

      if (!found_admin && first_brace > 0) {
        bpos = index(out, "{")
        k = bpos + 1
        outlen = length(out)
        while (k <= outlen && substr(out, k, 1) ~ /[ \t\r\n]/) k++
        sep = (substr(out, k, 1) == "}" ? "" : ",")
        out = substr(out, 1, bpos) replacement sep substr(out, bpos + 1)
      }

      printf "%s", out
    }
  ' "$AUTOSAVE" > "$TMP_SAVE"

  if [ -s "$TMP_SAVE" ] && grep -qF "$TARGET_ADMIN" "$TMP_SAVE" && "$CADDY_BIN" validate --config "$TMP_SAVE" >/dev/null 2>&1; then
    mv "$TMP_SAVE" "$AUTOSAVE"
  else
    rm -f "$TMP_SAVE"
    mv "$AUTOSAVE" "${AUTOSAVE}.legacy"
  fi
fi

exec "$CADDY_BIN" run --config "$BOOTSTRAP_CONFIG" --adapter caddyfile --resume
