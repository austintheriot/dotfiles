import type {PrlChange} from './prlctl'
import {EXIT} from '../../config'
import {contentInputs, runChecked, type IStepGuest} from './step-guest'

export const SCREEN_WIDTH = 1680
export const SCREEN_HEIGHT = 1050
const LOGICAL_DPI_100_PERCENT = 96
const DISPLAY_TIMEOUT_MS = 60_000

// Retina resolution would double the guest pixels behind every recorded frame and every input coordinate.
export const DISPLAY_CHANGES: readonly PrlChange[] = [{kind: 'setting', setting: 'high-resolution', on: false}]

// Runs as the desktop user, because a display mode belongs to the interactive session. CDS_UPDATEREGISTRY keeps the mode
// across a sign-in. The scale takes effect at the next sign-in, which the suspend and the next cold start give it.
// Parallels Tools resizes a clone to its view within seconds, so a clone does not keep this mode: 20b measured 1274x1363,
// 1720x1038 and 1720x1047 in headless clones, and a mode set inside the clone was resized back (2026-10-27).
// The DEVMODE calls stay inside C#: Windows PowerShell 5.1 passing the struct as [ref] made EnumDisplaySettings fail in
// the ARM64 base, and the same call inside C# read 2548x2094 (20b, 2026-10-27).
export const DISPLAY_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VmDisplay {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra; public int dmFields;
    public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency; public int dmICMMethod; public int dmICMIntent; public int dmMediaType;
    public int dmDitherType; public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE devMode);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int ChangeDisplaySettingsEx(string device, ref DEVMODE devMode, IntPtr window, int flags, IntPtr parameter);
  const int ENUM_CURRENT_SETTINGS = -1;
  const int DM_PELSWIDTH_AND_HEIGHT = 0x00180000;
  const int CDS_UPDATEREGISTRY = 0x00000001;
  const int DISP_CHANGE_FAILED = -1;
  static bool ReadCurrent(out DEVMODE mode) {
    mode = new DEVMODE();
    mode.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
    return EnumDisplaySettings(null, ENUM_CURRENT_SETTINGS, ref mode);
  }
  // Empty when Windows cannot read the current mode.
  public static int[] Size() {
    DEVMODE mode;
    return ReadCurrent(out mode) ? new[] { mode.dmPelsWidth, mode.dmPelsHeight } : new int[0];
  }
  public static int Change(int width, int height) {
    DEVMODE mode;
    if (!ReadCurrent(out mode)) return DISP_CHANGE_FAILED;
    mode.dmPelsWidth = width;
    mode.dmPelsHeight = height;
    mode.dmFields = DM_PELSWIDTH_AND_HEIGHT;
    return ChangeDisplaySettingsEx(null, ref mode, IntPtr.Zero, CDS_UPDATEREGISTRY, IntPtr.Zero);
  }
}
'@
if ([VmDisplay]::Size().Length -ne 2) { [Console]::Error.WriteLine('vm: could not read the current display mode'); exit ${EXIT.unavailable} }
$vmResult = [VmDisplay]::Change(${SCREEN_WIDTH}, ${SCREEN_HEIGHT})
if ($vmResult -ne 0) { [Console]::Error.WriteLine("vm: Windows refused the ${SCREEN_WIDTH}x${SCREEN_HEIGHT} display mode (ChangeDisplaySettingsEx returned $vmResult)"); exit ${EXIT.unavailable} }
$vmDesktop = 'HKCU:\\Control Panel\\Desktop'
Set-ItemProperty -LiteralPath $vmDesktop -Name 'LogPixels' -Value ${LOGICAL_DPI_100_PERCENT} -Type DWord
Set-ItemProperty -LiteralPath $vmDesktop -Name 'Win8DpiScaling' -Value 1 -Type DWord
$vmCheck = [VmDisplay]::Size()
if ($vmCheck.Length -ne 2 -or $vmCheck[0] -ne ${SCREEN_WIDTH} -or $vmCheck[1] -ne ${SCREEN_HEIGHT}) { [Console]::Error.WriteLine("vm: the display is $($vmCheck -join 'x') after the change"); exit ${EXIT.unavailable} }`

export const DISPLAY_INPUTS = contentInputs(DISPLAY_SCRIPT, DISPLAY_CHANGES)

export function displayStep(guest: IStepGuest): void {
  runChecked(guest, {body: DISPLAY_SCRIPT, token: 'standard', cwd: 'home', timeoutMs: DISPLAY_TIMEOUT_MS}, `setting the ${SCREEN_WIDTH}x${SCREEN_HEIGHT} display`)
}
