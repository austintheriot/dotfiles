// file is the name the download gets in the share. sha256 is the publisher's sum, checked on the host before the guest sees the file.
export type Pin = {version: string; url: string; file: string; sha256: string}
// A download the publisher gives no SHA-256 for. vm prints the sum it computed and the gap, and does not invent a sum.
export type UnverifiedPin = {version: string; url: string; file: string; sha256: undefined; gap: string}
export type ProvisionPins = {pwsh: Pin; git: Pin; node: Pin; chrome: Pin | UnverifiedPin; ffmpeg: Pin}

// Each pin was at least two weeks old on 2026-10-24, and each sum was read from the publisher's release metadata that day.
export const PROVISION_PINS: ProvisionPins = {
  // https://github.com/PowerShell/PowerShell/releases/download/v7.6.6/hashes.sha256
  pwsh: {
    version: '7.6.6',
    url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.6.6/PowerShell-7.6.6-win-arm64.msi',
    file: 'PowerShell-7.6.6-win-arm64.msi',
    sha256: '387d0af8e92ba97f73616c91fa8f29a284e8f82ee6c40fe12dade971bb05bac4'
  },
  // The release notes table and the GitHub asset digest of v2.56.0.windows.2 agree on this sum.
  git: {
    version: '2.56.0.windows.2',
    url: 'https://github.com/git-for-windows/git/releases/download/v2.56.0.windows.2/Git-2.56.0.2-arm64.exe',
    file: 'Git-2.56.0.2-arm64.exe',
    sha256: 'b9ced78ce371577dc966f50ae571909d6731e36d31065d35c8efa21544c58bf0'
  },
  // https://nodejs.org/dist/v24.21.0/SHASUMS256.txt (v24 is the active LTS line)
  node: {
    version: '24.21.0',
    url: 'https://nodejs.org/dist/v24.21.0/node-v24.21.0-arm64.msi',
    file: 'node-v24.21.0-arm64.msi',
    sha256: '22ca85110f26015696a3fa9216bc372ae65203d170622eaf7d211e2dd5bb49e3'
  },
  // Google serves only the current stable enterprise MSI at this address and publishes no sum for it.
  chrome: {
    version: 'stable',
    url: 'https://dl.google.com/dl/chrome/install/googlechromestandaloneenterprise_arm64.msi',
    file: 'googlechromestandaloneenterprise_arm64.msi',
    sha256: undefined,
    gap: 'Google publishes no SHA-256 and no versioned address for the Chrome enterprise MSI, so the version is whatever stable is on the day of the build'
  },
  // A GPL build of the BtbN monthly autobuild: it has ddagrab, gdigrab, libx264, matroska, and pgm. Sum from its checksums.sha256.
  // The x64 build runs under the Windows x64 emulation. The winarm64 build of the same autobuild exited 0xC0000005 at start
  // in the base, and the x64 build recorded with ddagrab and gdigrab there (20b, 2026-10-27).
  ffmpeg: {
    version: 'n8.1.3-9-g29e619e767',
    url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-09-30-13-08/ffmpeg-n8.1.3-9-g29e619e767-win64-gpl-8.1.zip',
    file: 'ffmpeg-n8.1.3-9-g29e619e767-win64-gpl-8.1.zip',
    sha256: '7b801cdd3a1a0bb54ae6f572187e68b4ed54f52086cfee133fab2180bfb429fa'
  }
}

export const PLAYWRIGHT_MCP_VERSION = '0.0.83'

// The owner has not chosen the loopback driver yet (license cost, see the README). The audio step skips the install until this is set.
export const LOOPBACK_DRIVER: Pin | undefined = undefined
