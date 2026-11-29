#!/usr/bin/env bash
# Sanitize gate: must PASS before anything is pushed to the public repo.
#
#   bash tools/sanitize-gate.sh <base-ref>        e.g. origin/main
#
# Checks HEAD and every commit in <base-ref>..HEAD for:
#   a. secrets       gitleaks over the commit range and over the extracted HEAD tree,
#                    with the committed tools/gitleaks.toml (default rules + reviewed
#                    false positives)
#   b. personal data rg over the extracted HEAD tree (b1) and every extracted commit in
#                    the range (b2), contents, symlink targets and file paths (trees
#                    are written raw from the object store, see extract); then commit metadata
#                    (author, committer, message) as its own check (b3). The public
#                    owner name is a hit anywhere (any case) except in the allowed
#                    forms github.com/<owner>, <owner>/talk-desktop,
#                    <owner>/hermes-desktop-pet-talk and an "author: <owner>" line.
#                    b3 also allows the owner's GitHub noreply identity, and only on
#                    the author/committer lines.
#   c. artwork       no image/art file paths; no blob over 1 MB
#   d. lineage       <base-ref> is an ancestor of HEAD; no commit in the range exists
#                    in the private bare repo
#
# Environment (all personal values live outside git, so the gate never publishes them):
#   TALK_SANITIZE_DENYLIST  fixed strings, one per line (default:
#                           $HOME/.config/talk-desktop/sanitize-denylist.txt; missing = FAIL)
#   TALK_SANITIZE_OWNER     public repo owner name (default: first line of
#                           $TALK_SANITIZE_OWNER_FILE, default
#                           $HOME/.config/talk-desktop/sanitize-owner.txt; missing = FAIL)
#   TALK_PRIVATE_BARE       private bare repo for the lineage check (default:
#                           $HOME/backups/talk-desktop.git; missing = FAIL)
#   TALK_GITLEAKS           gitleaks command (default: mise exec gitleaks@latest -- gitleaks)
#
# Prints one PASS/FAIL line per check and exits non-zero if any check fails. A scanner
# that errors (gitleaks, rg, perl, git) makes its check FAIL, never PASS.
set -uo pipefail

base=${1:-}
if [[ -z $base ]]; then
  echo "usage: $0 <base-ref>" >&2
  exit 2
fi

repo=$(git rev-parse --show-toplevel) || exit 2
cd "$repo" || exit 2
if ! git rev-parse --verify --quiet "$base^{commit}" >/dev/null; then
  echo "FAIL setup: base ref '$base' is not a commit" >&2
  exit 2
fi

denylist=${TALK_SANITIZE_DENYLIST:-$HOME/.config/talk-desktop/sanitize-denylist.txt}
owner_file=${TALK_SANITIZE_OWNER_FILE:-$HOME/.config/talk-desktop/sanitize-owner.txt}
private_bare=${TALK_PRIVATE_BARE:-$HOME/backups/talk-desktop.git}
read -r -a gitleaks <<<"${TALK_GITLEAKS:-mise exec gitleaks@latest -- gitleaks}"

failures=0
pass() { echo "PASS $*"; }
fail() { echo "FAIL $*"; failures=$((failures + 1)); }

work=$(mktemp -d "${TMPDIR:-/tmp}/sanitize-gate.XXXXXX") || exit 2
trap 'rm -rf -- "$work"' EXIT

head_sha=$(git rev-parse HEAD)
if ! git rev-list --reverse "$base..HEAD" >"$work/commits.txt"; then
  echo "FAIL setup: git rev-list $base..HEAD" >&2
  exit 2
fi
mapfile -t commits <"$work/commits.txt"
echo "base $(git rev-parse --short "$base")  HEAD $(git rev-parse --short HEAD)  commits in range: ${#commits[@]}"

# extract <commit> <dir>: write every tracked blob byte for byte, straight from the
# object store. Unlike `git archive` this ignores .gitattributes (export-ignore,
# export-subst) and filters, so every byte that a push would publish gets scanned. A
# symlink (mode 120000) becomes a regular file holding its stored target text, so the
# target is scanned and never followed. Returns non-zero on any error.
extract() {
  mkdir -p "$2" || return 1
  git ls-tree -r -z --full-tree "$1" >"$work/ls-tree.z" || return 1
  perl -e '
    use strict; use warnings; use IPC::Open2; use File::Path qw(make_path); use File::Basename qw(dirname);
    my $dest = $ARGV[0];
    local $/ = "\0";
    my $pid = open2(my $out, my $in, "git", "cat-file", "--batch") or die "cat-file: $!\n";
    binmode $out; binmode $in;
    while (my $rec = <STDIN>) {
      chomp $rec;
      my ($mode, $type, $sha, $path) = $rec =~ /\A(\d+) (\w+) ([0-9a-f]+)\t(.+)\z/s or die "bad ls-tree record\n";
      next if $type eq "commit";                      # gitlink: no content to publish
      $type eq "blob" or die "$path: unexpected type $type\n";
      die "$path: unsafe path\n" if $path =~ m{(?:\A|/)\.\.?(?:/|\z)} or $path =~ m{\A/};
      print $in "$sha\n"; $in->flush;
      my $hdr = do { local $/ = "\n"; <$out> } // die "cat-file: no reply\n";
      my ($size) = $hdr =~ /\A[0-9a-f]+ blob (\d+)\n\z/ or die "cat-file: $hdr";
      my $data = ""; while (length $data < $size) { my $n = read($out, $data, $size - length $data, length $data); defined $n && $n > 0 or die "cat-file: short read\n" }
      read($out, my $nl, 1) == 1 or die "cat-file: short read\n";
      my $file = "$dest/$path"; make_path(dirname($file));
      open my $f, ">:raw", $file or die "$file: $!\n"; print $f $data or die "$file: $!\n"; close $f or die "$file: $!\n";
      chmod 0755, $file if $mode eq "100755";
    }
    close $in; waitpid $pid, 0; $? == 0 or die "cat-file exited $?\n";' "$2" <"$work/ls-tree.z"
}
extract HEAD "$work/head" || { echo "FAIL setup: extract HEAD tree" >&2; exit 2; }

# ---------------------------------------------------------------- a. secrets
if [[ ${#commits[@]} -eq 0 ]]; then
  pass "a1 gitleaks history: no commits in $base..HEAD"
elif "${gitleaks[@]}" detect --no-banner --redact --config "$work/head/tools/gitleaks.toml" --source . --log-opts="$base..HEAD" >"$work/gl-git.log" 2>&1; then
  pass "a1 gitleaks history ($base..HEAD)"
else
  fail "a1 gitleaks history ($base..HEAD)"; sed 's/^/     /' "$work/gl-git.log"
fi
if "${gitleaks[@]}" detect --no-banner --redact --config "$work/head/tools/gitleaks.toml" --no-git --source "$work/head" >"$work/gl-tree.log" 2>&1; then
  pass "a2 gitleaks HEAD tree"
else
  fail "a2 gitleaks HEAD tree"; sed 's/^/     /' "$work/gl-tree.log"
fi

# ---------------------------------------------------------- b. personal data
# Split literals ('/ho''me/') keep this file from matching its own patterns.
regexes=(
  '/ho''me/'
  '/Use''rs/'
  'C:\\Use''rs\\'
  '\.ts\.net'
  '\b100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}\b'
)

# Allowed owner forms (Perl regexes, case-insensitive). @OWNER@ is replaced by the
# quoted owner name. Each form is deleted from a candidate line before the line is
# re-tested. The repo forms must not follow a path character, so a local checkout
# path is still a hit.
tree_allowed=(
  'github\.com/@OWNER@\b'
  '(?<![\w./\\~-])@OWNER@/(talk-desktop|hermes-desktop-pet-talk)\b'
  '^\s*author:\s*@OWNER@\s*$'
)
# Metadata adds the owner's GitHub noreply identity, anchored to author/committer lines;
# message lines get the tree forms only.
meta_allowed=(
  "${tree_allowed[@]}"
  '^ident:(author|committer) @OWNER@ <(\d+\+)?@OWNER@@users\.noreply\.github\.com>$'
)

# Inputs and pattern files are read and written with bash builtins only (mapfile,
# printf), never through cat/grep/head/tr, and every pattern file is read back and
# compared with its in-memory list. Any read, write or mismatch error fails b0, and b1-b3
# then FAIL as not checked: a broken copy can never drop a pattern and still PASS.
# write_list <file> <entries...>: write one entry per line, then verify the file.
write_list() {
  local file=$1; shift
  (( $# > 0 )) || return 1
  printf '%s\n' "$@" >"$file" || return 1
  local -a back=()
  mapfile -t back <"$file" || return 1
  (( ${#back[@]} == $# )) || return 1
  local i=0 e
  for e in "$@"; do [[ ${back[i]} == "$e" ]] || return 1; i=$((i + 1)); done
}
# read_entries <file> <array-name>: the non-blank lines not starting with '#'.
read_entries() {
  local -a raw=() keep=(); local l
  mapfile -t raw <"$1" || return 1
  for l in "${raw[@]}"; do
    [[ $l =~ ^[[:space:]]*$ || $l == \#* ]] || keep+=("$l")
  done
  local -n out=$2
  out=("${keep[@]}")
}

# The owner name comes from outside git, like the denylist, so this file never names it.
owner=${TALK_SANITIZE_OWNER:-}
owner_err=""
owner_lines=()
if [[ -z $owner && -f $owner_file ]]; then
  if read_entries "$owner_file" owner_lines && (( ${#owner_lines[@]} > 0 )); then
    owner=${owner_lines[0]//[[:space:]]/}
  else
    owner_err=" (owner file unreadable or empty)"
  fi
fi
export SANITIZE_OWNER=$owner

deny_ok=0
deny=()
if [[ ! -f $denylist ]]; then
  fail "b0 denylist missing: \$TALK_SANITIZE_DENYLIST or the default path"
elif ! read_entries "$denylist" deny || (( ${#deny[@]} == 0 )); then
  fail "b0 denylist is empty or unreadable"
elif [[ -z $owner ]]; then
  fail "b0 owner name missing: set \$TALK_SANITIZE_OWNER or create \$TALK_SANITIZE_OWNER_FILE$owner_err"
elif ! write_list "$work/regex.txt" "${regexes[@]}"; then
  fail "b0 pattern file regex.txt could not be built and verified"
elif ! write_list "$work/fixed.txt" "${deny[@]}" "$owner"; then   # denylist + bare owner
  fail "b0 pattern file fixed.txt could not be built and verified"
elif ! write_list "$work/tree-allowed.txt" "${tree_allowed[@]}"; then
  fail "b0 pattern file tree-allowed.txt could not be built and verified"
elif ! write_list "$work/meta-allowed.txt" "${meta_allowed[@]}"; then
  fail "b0 pattern file meta-allowed.txt could not be built and verified"
else
  deny_ok=1
  pass "b0 denylist loaded (${#deny[@]} entries) + owner name; 4 pattern files built and verified"
fi

# confirm <allowed-file>; stdin: candidate lines ("file\0line:text", "path:p",
# "meta:text" or "ident:header"); stdout: lines that still match after the allowed forms are removed.
# Returns non-zero on any error, so callers fail closed.
confirm() {
  perl -e '
    use strict; use warnings;
    my $owner = $ENV{SANITIZE_OWNER} // ""; length $owner or die "no owner name\n";
    my $q = quotemeta $owner;
    sub slurp { open my $f, "<", $_[0] or die "$_[0]: $!\n"; my @l = grep { length } map { chomp; $_ } <$f>; close $f or die "$_[0]: $!\n"; @l }
    my @allowed = map { (my $r = $_) =~ s/\@OWNER\@/$q/g; qr/$r/i } slurp($ARGV[0]);
    my @pats = map { qr/$_/i } slurp($ARGV[1]);
    push @pats, map { qr/\Q$_\E/i } slurp($ARGV[2]);
    @allowed && @pats or die "no patterns\n";
    while (my $line = <STDIN>) {
      chomp(my $rest = $line);
      $rest =~ s/^(?:path:|meta:|[^\0]*\0\d+:)//;   # drop the prefix ("ident:" stays)
      $rest =~ s/$_//g for @allowed;
      for my $p (@pats) { if ($rest =~ $p) { $line =~ s/\0/:/; print $line; last } }
    }
    close STDOUT or die "stdout: $!\n";' "$1" "$work/regex.txt" "$work/fixed.txt"
}

# scan_dir <dir> <label>: prints confirmed hits; returns 0 clean, 1 hits, 2 scanner error.
# The verdict comes from confirm's own output file, never from the display pipeline
# (sort/sed), so a failing display filter can hide nothing.
scan_dir() {
  local dir=$1 label=$2 rc=0 out=$work/candidates.txt args=() r
  for r in "${regexes[@]}"; do args+=(-e "$r"); done
  : >"$out" || return 2
  (cd "$dir" && rg --hidden --no-ignore --null -a -n -i "${args[@]}" -- . >>"$out"); [[ $? -le 1 ]] || rc=2
  (cd "$dir" && rg --hidden --no-ignore --null -a -n -i -F -f "$work/fixed.txt" -- . >>"$out"); [[ $? -le 1 ]] || rc=2
  (cd "$dir" && find . -mindepth 1 -printf 'path:%P\n') >>"$out" || rc=2
  confirm "$work/tree-allowed.txt" <"$out" >"$work/confirmed.txt" || rc=2
  if [[ -s $work/confirmed.txt ]]; then
    (( rc == 0 )) && rc=1
    sort -u "$work/confirmed.txt" | sed "s|^|     [$label] |" \
      || echo "     [$label] (hits found; display filter failed)"
  fi
  return $rc
}

if [[ $deny_ok -ne 1 ]]; then
  fail "b1 personal strings in HEAD tree (not checked: b0 failed)"
  fail "b2 personal strings in $base..HEAD commit trees (not checked: b0 failed)"
  fail "b3 personal strings in $base..HEAD commit metadata (not checked: b0 failed)"
else
  hits=$(scan_dir "$work/head" HEAD); rc=$?
  if [[ $rc -eq 2 ]]; then fail "b1 personal strings in HEAD tree (scanner error)"; [[ -n $hits ]] && echo "$hits"
  elif [[ $rc -ne 0 || -n $hits ]]; then fail "b1 personal strings in HEAD tree"; echo "$hits"
  else pass "b1 personal strings in HEAD tree"; fi

  range_hits=""; range_err=0; range_hit=0
  for c in "${commits[@]}"; do
    d="$work/c-$c"
    extract "$c" "$d" || { range_err=1; continue; }
    h=$(scan_dir "$d" "${c:0:7}"); rc=$?
    if [[ $rc -eq 2 ]]; then range_err=1; elif [[ $rc -ne 0 ]]; then range_hit=1; fi
    [[ -n $h ]] && range_hits+="$h"$'\n'
    rm -rf -- "$d"
  done
  if [[ $range_err -ne 0 ]]; then fail "b2 personal strings in $base..HEAD commit trees (extract/scanner error)"; printf '%s' "$range_hits"
  elif [[ $range_hit -ne 0 || -n $range_hits ]]; then fail "b2 personal strings in $base..HEAD commit trees"; printf '%s' "$range_hits"
  else pass "b2 personal strings in ${#commits[@]} $base..HEAD commit trees"; fi

  meta_err=0
  # Header lines get "ident:" (kept for the identity form), message lines "meta:".
  # The prefixing is done with bash builtins, so no filter sits between git and confirm.
  meta_raw=()
  if git log --format='%x01commit %H%n%x01author %an <%ae>%n%x01committer %cn <%ce>%n%B' "$base..HEAD" >"$work/meta-raw.txt" \
     && mapfile -t meta_raw <"$work/meta-raw.txt"; then
    meta_out=()
    for l in "${meta_raw[@]}"; do
      if [[ $l == $'\x01'* ]]; then meta_out+=("ident:${l#$'\x01'}"); else meta_out+=("meta:$l"); fi
    done
    if (( ${#commits[@]} > 0 )); then
      (( ${#meta_out[@]} >= 3 * ${#commits[@]} )) && write_list "$work/meta.txt" "${meta_out[@]}" || meta_err=1
    else
      : >"$work/meta.txt" || meta_err=1
    fi
  else
    meta_err=1
  fi
  confirm "$work/meta-allowed.txt" <"$work/meta.txt" >"$work/meta-hits.txt" || meta_err=1
  if [[ $meta_err -ne 0 ]]; then fail "b3 personal strings in $base..HEAD commit metadata (scanner error)"
  elif [[ -s $work/meta-hits.txt ]]; then fail "b3 personal strings in $base..HEAD commit metadata"; sed -E 's/^(meta|ident):/     [metadata] /' "$work/meta-hits.txt"
  else pass "b3 personal strings in $base..HEAD commit metadata (author, committer, message)"; fi
fi

# ---------------------------------------------------------------- c. artwork
# Walk the raw NUL-delimited tree of HEAD and of every range commit (git ls-tree -r -t
# -z -l), so every path -- blobs, symlinks AND directories -- is matched as stored, never
# as Git's quoted display form, and is checked even when its object already exists in
# the base. That covers every path git rev-list --objects base..HEAD can name. perl
# itself dedupes, sorts and writes the results (art.txt / big.txt); there is no shell
# filter whose failure could hide a hit. Any git, parse or write error makes c1 AND c2
# FAIL; a non-empty result file is a FAIL.
perl -e '
  use strict; use warnings;
  my ($artf, $bigf, @revs) = @ARGV;
  my $art = qr/\.(?:png|jpe?g|gif|webp|bmp|tiff?|psd|kra|xcf|aseprite|ase|ico|avif|heic|svg)$/i;
  my ($n, %art, %big) = (0);
  sub shown { (my $p = $_[0]) =~ s/([^\x20-\x7e])/sprintf("\\x%02x", ord $1)/ge; $p }
  for my $c (@revs) {
    my $label = $c eq "HEAD" ? "HEAD" : substr($c, 0, 7);
    open my $ls, "-|", "git", "ls-tree", "-r", "-t", "-z", "-l", "--full-tree", $c or die "ls-tree $c: $!\n";
    binmode $ls; local $/ = "\0";
    while (my $rec = <$ls>) {
      chomp $rec;
      my ($mode, $type, $sha, $size, $path) = $rec =~ /\A(\d+) (\w+) ([0-9a-f]+) +(-|\d+)\t(.+)\z/s
        or die "ls-tree $c: bad record\n";
      $n++;
      $art{"$label: " . shown($path) . ($type eq "tree" ? "/ (directory)" : "")} = 1 if $path =~ $art;
      $big{"$sha $size bytes ($label: " . shown($path) . ")"} = 1
        if $type eq "blob" && $size ne "-" && $size > 1048576;
    }
    close $ls or die "ls-tree $c failed: ", ($! || "exit " . ($? >> 8)), "\n";
  }
  $n > 0 or die "no tree entries\n";
  for my $out ([$artf, \%art], [$bigf, \%big]) {
    my ($f, $h) = @$out;
    open my $o, ">", $f or die "$f: $!\n";
    for my $k (sort keys %$h) { print {$o} "     $k\n" or die "$f: $!\n" }
    close $o or die "$f: $!\n";
  }' "$work/art.txt" "$work/big.txt" HEAD "${commits[@]}"
c_err=$?
if [[ $c_err -ne 0 ]]; then fail "c1 artwork paths (git/parse error)"
elif [[ -s $work/art.txt ]]; then fail "c1 artwork paths"; cat -- "$work/art.txt"
else pass "c1 artwork paths (raw names incl. directories, HEAD + ${#commits[@]} range commit trees)"; fi
if [[ $c_err -ne 0 ]]; then fail "c2 blob sizes (git/parse error)"
elif [[ -s $work/big.txt ]]; then fail "c2 blobs over 1 MB"; cat -- "$work/big.txt"
else pass "c2 no blob over 1 MB (HEAD + ${#commits[@]} range commit trees)"; fi

# ---------------------------------------------------------------- d. lineage
if git merge-base --is-ancestor "$base" HEAD; then
  pass "d1 $base is an ancestor of HEAD (fast-forward)"
else
  fail "d1 $base is not an ancestor of HEAD"
fi
# d2 needs positive evidence. The configured path itself must be a bare git directory
# (opened with --git-dir, so no discovery of a parent repo; GIT_* env is cleared), it
# must hold at least one readable ref, and one successful cat-file --batch-check must
# return exactly one record per range commit, in order. Only an explicit "missing"
# record counts as absent; a lookup error or malformed record is a FAIL.
d2() {
  local pb=$1 want abs got bare nref out rc line sha typ n=0
  local -a shared=() bad=()
  local -a genv=(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_COMMON_DIR -u GIT_OBJECT_DIRECTORY
                 -u GIT_ALTERNATE_OBJECT_DIRECTORIES -u GIT_CEILING_DIRECTORIES
                 -u GIT_DISCOVERY_ACROSS_FILESYSTEM -u GIT_NAMESPACE -u GIT_INDEX_FILE)
  if [[ -z $pb || ! -d $pb ]]; then
    fail "d2 private bare repo not found at the configured path (set TALK_PRIVATE_BARE); lineage not checked"; return
  fi
  want=$(cd -- "$pb" 2>/dev/null && pwd -P) && [[ -n $want ]] ||
    { fail "d2 private bare path unreadable; lineage not checked"; return; }
  bare=$("${genv[@]}" git --git-dir="$want" rev-parse --is-bare-repository 2>/dev/null) || bare=error
  abs=$("${genv[@]}" git --git-dir="$want" rev-parse --absolute-git-dir 2>/dev/null) || abs=
  got=
  [[ -n $abs ]] && got=$(cd -- "$abs" 2>/dev/null && pwd -P)
  if [[ $bare != true || -z $got || $got != "$want" ]]; then
    fail "d2 configured private path is not itself a bare git directory (is-bare=$bare); lineage not checked"; return
  fi
  # Positive control: the first ref must name an object the store can actually read,
  # so an unreadable or emptied object store cannot pass as "every commit missing".
  nref=$("${genv[@]}" git --git-dir="$want" for-each-ref --count=1 --format='%(objectname)' 2>/dev/null) || nref=
  if [[ ! $nref =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] ||
     ! "${genv[@]}" git --git-dir="$want" cat-file -e "$nref" 2>/dev/null; then
    fail "d2 private bare repo has no readable ref object (lookup error or empty repo); lineage not checked"; return
  fi
  if [[ ${#commits[@]} -eq 0 ]]; then
    pass "d2 no range commits to look up (private bare repo verified)"; return
  fi
  out="$work/d2-lookup.txt"
  printf '%s\n' "${commits[@]}" |
    "${genv[@]}" git --git-dir="$want" cat-file --batch-check='%(objectname) %(objecttype)' \
      >"$out" 2>/dev/null
  rc=$?
  if [[ $rc -ne 0 ]]; then
    fail "d2 private repo lookup failed (exit $rc); lineage not checked"; return
  fi
  while IFS= read -r line; do
    sha=${line%% *}; typ=${line#* }
    if [[ $line != *' '* || $sha != "${commits[$n]:-}" ]]; then bad+=("$line")
    elif [[ $typ == missing ]]; then :
    elif [[ $typ == commit || $typ == tree || $typ == blob || $typ == tag ]]; then shared+=("$sha")
    else bad+=("$line"); fi
    n=$((n + 1))
  done <"$out"
  if [[ $n -ne ${#commits[@]} || ${#bad[@]} -gt 0 ]]; then
    fail "d2 private repo lookup gave $n record(s) for ${#commits[@]} commit(s), ${#bad[@]} malformed; lineage not checked"
  elif [[ ${#shared[@]} -gt 0 ]]; then
    fail "d2 commits also present in the private repo: ${shared[*]}"
  else
    pass "d2 none of ${#commits[@]} range commits exist in the private bare repo ($n explicit 'missing' records)"
  fi
}
d2 "$private_bare"

echo
if [[ $failures -eq 0 ]]; then
  echo "sanitize gate: PASS (head ${head_sha:0:7})"
  exit 0
fi
echo "sanitize gate: FAIL ($failures check(s))"
exit 1
