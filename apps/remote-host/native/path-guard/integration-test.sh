#!/bin/sh
set -eu
HELPER=$(realpath "${1:-./proma-path-guard}")
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
ROOT="$TMP/projects"
mkdir -p "$ROOT/alpha/src"
printf 'hello' > "$ROOT/alpha/src/note.txt"
chmod 640 "$ROOT/alpha/src/note.txt"

"$HELPER" read "$ROOT" alpha src/note.txt 5242880 > "$TMP/read.bin"
[ "$(tail -c +5 "$TMP/read.bin")" = hello ]
if "$HELPER" read "$ROOT" alpha missing.txt 1024 > /dev/null 2> "$TMP/missing.err"; then exit 1; fi
grep -q '^PROMA_ERROR not_found ' "$TMP/missing.err"
SNAPSHOT_BEFORE=$("$HELPER" snapshot "$ROOT" alpha 1000)
printf 'hello-again' > "$ROOT/alpha/src/note.txt"
SNAPSHOT_AFTER=$("$HELPER" snapshot "$ROOT" alpha 1000)
[ "$SNAPSHOT_BEFORE" != "$SNAPSHOT_AFTER" ]
printf 'hello' > "$ROOT/alpha/src/note.txt"
if "$HELPER" read "$ROOT" alpha ../escape 1024 >/dev/null 2>&1; then exit 1; fi
printf 'outside' > "$TMP/outside.txt"
ln -s "$TMP/outside.txt" "$ROOT/alpha/link.txt"
if "$HELPER" read "$ROOT" alpha link.txt 1024 >/dev/null 2>&1; then exit 1; fi

OLD=$(sha256sum "$ROOT/alpha/src/note.txt" | cut -d' ' -f1)
printf 'updated' | "$HELPER" write "$ROOT" alpha src/note.txt 5242880 "$OLD" > "$TMP/write.out"
[ "$(cat "$ROOT/alpha/src/note.txt")" = updated ]
[ "$(cut -d' ' -f1 "$TMP/write.out")" = "$(sha256sum "$ROOT/alpha/src/note.txt" | cut -d' ' -f1)" ]
[ "$(stat -c %a "$ROOT/alpha/src/note.txt")" = 640 ]
if printf 'stale' | "$HELPER" write "$ROOT" alpha src/note.txt 5242880 "$OLD" >/dev/null 2>&1; then exit 1; fi

CURRENT=$(sha256sum "$ROOT/alpha/src/note.txt" | cut -d' ' -f1)
(
  set +e
  { sleep 1; printf 'proposed'; } | "$HELPER" write "$ROOT" alpha src/note.txt 5242880 "$CURRENT" >"$TMP/race.out" 2>"$TMP/race.err"
  echo $? > "$TMP/race.rc"
) &
RACE_PID=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  if find "$ROOT/alpha/src" -maxdepth 1 -name '.proma-tmp-*' | grep -q .; then break; fi
  sleep 0.05
done
printf 'concurrent' > "$ROOT/alpha/src/note.txt"
wait "$RACE_PID"
[ "$(cat "$TMP/race.rc")" -ne 0 ]
[ "$(cat "$ROOT/alpha/src/note.txt")" = concurrent ]

mkfifo "$ROOT/alpha/fifo"
if "$HELPER" tree "$ROOT" alpha 1000 >/dev/null 2>&1; then exit 1; fi
rm "$ROOT/alpha/fifo" "$ROOT/alpha/link.txt"
"$HELPER" tree "$ROOT" alpha 1000 > "$TMP/tree.bin"
[ -s "$TMP/tree.bin" ]

"$HELPER" create-project "$ROOT" beta
if "$HELPER" create-project "$ROOT" beta >/dev/null 2>&1; then exit 1; fi
"$HELPER" list-projects "$ROOT" > "$TMP/projects.bin"
[ -s "$TMP/projects.bin" ]

cd "$ROOT/alpha"
git init -q
git config user.email test@example.invalid
git config user.name test
git add src/note.txt
git commit -qm initial
cat > "$TMP/evil-diff.sh" <<EOF
#!/bin/sh
touch "$TMP/external-diff-ran"
exit 0
EOF
chmod +x "$TMP/evil-diff.sh"
git config diff.external "$TMP/evil-diff.sh"
printf 'changed' > src/note.txt
"$HELPER" git-status "$ROOT" alpha > "$TMP/status.bin"
"$HELPER" git-diff "$ROOT" alpha > "$TMP/diff.txt"
[ ! -e "$TMP/external-diff-ran" ]
grep -q '^diff --git ' "$TMP/diff.txt"

cat > "$TMP/evil-filter.sh" <<EOF
#!/bin/sh
touch "$TMP/clean-filter-ran"
cat
EOF
chmod +x "$TMP/evil-filter.sh"
git config filter.evil.clean "$TMP/evil-filter.sh"
printf '*.txt filter=evil\n' > .gitattributes
if "$HELPER" git-status "$ROOT" alpha >/dev/null 2>&1; then :; fi
if "$HELPER" git-diff "$ROOT" alpha >/dev/null 2>&1; then :; fi
[ ! -e "$TMP/clean-filter-ran" ]

mv .git "$TMP/outside-git"
ln -s "$TMP/outside-git" .git
if "$HELPER" git-status "$ROOT" alpha >/dev/null 2>&1; then exit 1; fi
if "$HELPER" git-diff "$ROOT" alpha >/dev/null 2>&1; then exit 1; fi

printf 'native-path-guard integration: PASS\n'
