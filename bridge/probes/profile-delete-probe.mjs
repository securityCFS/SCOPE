/** Remote probe, kept independent of HTTP and local mutable state. */
export const PROFILE_DELETE_PROBE = String.raw`
import json
import os
import shutil
import sys

slug, confirmation = sys.argv[1:3]
if confirmation != slug:
    raise RuntimeError("删除确认与 Profile 不匹配")
default_home = os.path.realpath(os.path.expanduser("~/.codex"))
default_auth = os.path.join(default_home, "auth.json")
root = os.path.realpath(os.path.expanduser("~/.codex/scope-auth-profiles"))
marker_path = os.path.join(root, "active")
try:
    with open(marker_path, "r", encoding="utf-8") as handle:
        active_slug = handle.read().strip()
except Exception:
    active_slug = ""

def find_ready_profile(exclude_slug=""):
    if not os.path.isdir(root):
        return ""
    for name in sorted(os.listdir(root)):
        if not name or name == exclude_slug or name.startswith(".") or name == "active":
            continue
        candidate = os.path.realpath(os.path.join(root, name))
        if os.path.commonpath([root, candidate]) != root or candidate == root:
            continue
        if os.path.isfile(os.path.join(candidate, "home", "auth.json")):
            return name
    return ""

def write_active_marker(next_slug):
    if not next_slug:
        if os.path.isfile(marker_path):
            os.remove(marker_path)
        return
    os.makedirs(root, mode=0o700, exist_ok=True)
    tmp_path = os.path.join(root, ".active-del-tmp")
    with open(tmp_path, "w", encoding="utf-8") as handle:
        handle.write(next_slug + "\n")
    os.replace(tmp_path, marker_path)

if slug == "__host_default__":
    removed = False
    if os.path.isfile(default_auth) or os.path.islink(default_auth):
        os.unlink(default_auth)
        removed = True
    promoted = ""
    if not active_slug:
        promoted = find_ready_profile("")
        if promoted:
            write_active_marker(promoted)
    print(json.dumps({
        "ok": True,
        "slug": slug,
        "removed": removed,
        "clearedActive": False,
        "promotedProfile": promoted or None,
    }, separators=(",", ":")))
    sys.exit(0)

target = os.path.realpath(os.path.join(root, slug))
if os.path.commonpath([root, target]) != root or target == root:
    raise RuntimeError("拒绝删除 Profile 根目录之外的路径")
cleared_active = active_slug == slug
promoted = ""
if cleared_active:
    if os.path.isfile(default_auth):
        write_active_marker("")
    else:
        promoted = find_ready_profile(slug)
        write_active_marker(promoted)
removed = False
if os.path.isdir(target):
    # Safely unlink any shared directory junctions or symlinks inside home/ before rmtree
    # so deleting an isolated Windows/POSIX profile never traverses into ~/.codex/sessions.
    home_sub = os.path.join(target, "home")
    if os.path.isdir(home_sub):
        for entry_name in os.listdir(home_sub):
            entry_path = os.path.join(home_sub, entry_name)
            try:
                is_junc = hasattr(os.path, "isjunction") and os.path.isjunction(entry_path)
                st = os.lstat(entry_path)
                is_reparse = bool(getattr(st, "st_file_attributes", 0) & 0x400)
                if os.path.islink(entry_path) or is_junc or is_reparse:
                    try:
                        os.unlink(entry_path)
                    except OSError:
                        os.rmdir(entry_path)
            except OSError:
                pass
    shutil.rmtree(target)
    removed = True
print(json.dumps({
    "ok": True,
    "slug": slug,
    "removed": removed,
    "clearedActive": cleared_active,
    "promotedProfile": promoted or None,
}, separators=(",", ":")))
`;
