### Install and upgrade docs that match an image nobody publishes — 2026-12-09

*Schema: none*

#### Fixed
- **The install, upgrade and deployment guides, the README and the Unraid
  template no longer send you to `ghcr.io/thegspiro/personalcrm`.** No image has
  ever been published there — CI builds the image to test it and never pushes
  it — so `docker pull` answered `denied` and the template could not install.
  The guides now build `personalcrm:local` straight from the GitHub URL, set out
  a Compose Manager stack for Unraid, and say plainly that Personal CRM is not in
  Community Applications. The template runs `personalcrm:local` and says to
  build it before clicking Apply.
- **Upgrading now keeps a way back.** The upgrade guide tags the running image
  as `personalcrm:pre-upgrade` before rebuilding, and restores it together with
  the appdata backup, since an older image will not start on a database the new
  one has migrated. The backup and the way back both read the real `/config`
  folder from the container instead of assuming Unraid's default, refuse to
  copy into a folder that already exists (`cp` would nest the copy rather than
  fail), and say that an external database needs its own dump. Going back now
  recreates the container, because `docker start` would bring back the upgraded
  one and migrate the restored database forward again.
- **The README no longer says nothing writes to `backups/`.** The daily dump has
  written there for some time.
