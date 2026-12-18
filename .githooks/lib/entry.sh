# Git runs these four hooks from the worktree root. Never search it for Node.
set -f
root=$(pwd -P) || exit 2
IFS=:
for folder in $PATH; do
  case "$folder" in /*) ;; *) continue ;; esac
  [ -x "$folder/node" ] || continue
  host=$(cd -P "$folder" && pwd -P) || continue
  case "$host/" in "$root/"*) continue ;; esac
  exec "$host/node" "${0%/*}/temrax-hook.ts" "${0##*/}" "$@"
done
echo 'blocked (fail closed): node could not run' >&2
exit 2
