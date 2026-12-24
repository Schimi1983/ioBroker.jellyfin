# Older changes
## 0.1.7 (2026-11-20)

- (Schimi1983) The elapsed time (`media.elapsed`, `media.seek`) now counts on every second while playing, instead of jumping with each report of the server

## 0.1.6 (2026-11-16)

- (Schimi) Outdated value lists of states are replaced without `setObject()` (repository checker S5054)
- (Schimi) Errors while marking devices as not connected after a lost connection are logged instead of being swallowed

## 0.1.5 (2026-11-12)

- (Schimi) Devices that are offline at adapter start also get the updated objects (`media.repeat` as number, `info.client` role) and their old repeat value is converted

## 0.1.4 (2026-11-12)

- (Schimi) **Changed:** `media.repeat` is now a number with role `media.mode.repeat` (0 off, 1 all, 2 one) instead of the Jellyfin names; scripts that write `RepeatNone`/`RepeatAll`/`RepeatOne` keep working
- (Schimi) Device ids that contain uppercase letters are hashed, so two ids can never differ only in case
- (Schimi) The connection to Jellyfin is given up and retried if it cannot be opened within the request timeout
- (Schimi) `info.client` uses the role `text`

## 0.1.3 (2026-11-01)

- (Schimi) Existing installations also get the translated names of `info` and `info.connection`

## 0.1.2 (2026-11-01)

- (Schimi) Object names are now translated into all 11 admin languages

## 0.1.1 (2026-10-31)

- (Schimi) Releases are now published by GitHub Actions (trusted publishing with provenance)
- (Schimi) Removed the news entry of the unpublished version 0.0.1

## 0.1.0 (2026-10-31)

- (Schimi) Initial release: playback status, cover, remote control, start by title, messages and library scan for Jellyfin 12
