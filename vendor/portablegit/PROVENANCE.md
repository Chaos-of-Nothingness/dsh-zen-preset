# Bundled PortableGit — provenance and third-party terms

This directory contains an unmodified binary distribution of Git for Windows
plus its runtime data, used as the bundled `bash` interpreter on Windows x64.
It is a separate third-party work, not relicensed by the Zen plugin's
AGPL-3.0-or-later licence.

## Pinned upstream artefact

| Field | Value |
|---|---|
| Project | Git for Windows — PortableGit |
| Release | `v2.56.1.windows.2` (Git `2.56.1.windows.2`, Bash `5.3.20(1)-release`) |
| Asset | `PortableGit-2.56.1.2-64-bit.7z.exe` |
| Upstream URL | https://github.com/git-for-windows/git/releases/tag/v2.56.1.windows.2 |
| Asset SHA-256 | `61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391` |
| Authenticode signer | `CN=Johannes Schindelin, O=Johannes Schindelin, L=Bruehl, C=DE`; signature status `Valid` at import time |
| Import date | 2026-12-27 (Asia/Shanghai) |
| Architecture | Windows x64 only |

The official archive was extracted with official 7-Zip 26.06, then Git for
Windows' own `post-install.bat` was run with PATH restricted to the extracted
tree. As designed by that script, it copied the Windows networking files into
`etc/`, created the runtime links/markers, and removed itself and
`etc/post-install`. No binary was edited or rebuilt. `runtime/` is that
initialized tree. The original archive is not shipped; the runtime tree and its
licence material are.

At first use the plugin copies this tree with Node's filesystem API to
`%LOCALAPPDATA%\dsh-zen-preset\portablegit\portablegit-2.56.1.2-x64`, probes
it with no installed Git visible on PATH, and reuses that cache. The cache can
be deleted at any time; the next `bash` call recreates it from this directory.

## Included components and licences

Git for Windows bundles Git with Bash, MSYS2 runtime libraries, GNU coreutils,
findutils, grep, sed, awk, tar, gzip, OpenSSL, curl, Perl and many other
programs. Each remains under its own licence. The Git top-level licence is
GNU GPL version 2 only; Bash, GNU coreutils, gawk, grep and other GNU tools
are GPL-3.0-or-later; many libraries are LGPL, MIT, BSD, zlib, Apache or public
domain. The exact component versions are recorded in
`runtime/etc/package-versions.txt`; the upstream notices and licence texts are
kept in `runtime/usr/share/licenses/`, `runtime/ucrt64/share/licenses/`,
`runtime/usr/share/doc/` and the other licence files throughout `runtime/`.
`LICENSE.txt` and `README.portable` are the upstream top-level files.

- Git for Windows source and build scripts:
  https://github.com/git-for-windows/git/tree/v2.56.1.windows.2
- Git source: https://github.com/git/git/tree/v2.56.1
- MSYS2 package recipes and sources: https://github.com/msys2/MINGW-packages and
  https://github.com/msys2/MSYS2-packages (versions as listed above)
- Upstream project licensing overview: https://gitforwindows.org/

## Source offer

For the GPL-covered programs included in this binary distribution, the
distributor offers, valid for at least three years from the date a copy is
distributed, to give any third party a complete machine-readable copy of the
corresponding source code on a medium customarily used for software
interchange, for no more than the distributor's cost of physically performing
the source distribution. Request it through the plugin's issue tracker:
https://github.com/Chaos-of-Nothingness/dsh-zen-preset/issues

The upstream tags and component list above identify the exact sources. If you
redistribute this plugin, keep this notice and the upstream licence files with
it and make sure you can satisfy the corresponding-source obligations for the
binaries you distribute.
