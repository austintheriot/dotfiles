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
// Not measured: whether Parallels Tools resizes the guest back to the window size. config.pvs has a DynamicResolution
// attribute, but no measurement ties it to that behavior, so Task 20 checks the size after a clone resumes.
export const DISPLAY_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class VmDisplay {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra; public int dmFields;
    public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
    public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
    public int dmDisplayFlags; public int dmDisplayFrequency; public int dmICMMethod; public int dmICMIntent; public int dmMediaType;
    public int dmDitherType; public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE devMode);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int ChangeDisplaySettingsEx(string device, ref DEVMODE devMode, IntPtr window, int flags, IntPtr parameter);
}
'@
$vmMode = New-Object VmDisplay+DEVMODE
$vmMode.dmSize = [System.Runtime.InteropServices.Marshal]::SizeOf($vmMode)
if (-not [VmDisplay]::EnumDisplaySettings($null, -1, [ref]$vmMode)) { [Console]::Error.WriteLine('vm: could not read the current display mode'); exit ${EXIT.unavailable} }
$vmMode.dmPelsWidth = ${SCREEN_WIDTH}
$vmMode.dmPelsHeight = ${SCREEN_HEIGHT}
$vmMode.dmFields = 0x00180000
$vmResult = [VmDisplay]::ChangeDisplaySettingsEx($null, [ref]$vmMode, [IntPtr]::Zero, 0x00000001, [IntPtr]::Zero)
if ($vmResult -ne 0) { [Console]::Error.WriteLine("vm: Windows refused the ${SCREEN_WIDTH}x${SCREEN_HEIGHT} display mode (ChangeDisplaySettingsEx returned $vmResult)"); exit ${EXIT.unavailable} }
$vmDesktop = 'HKCU:\\Control Panel\\Desktop'
Set-ItemProperty -LiteralPath $vmDesktop -Name 'LogPixels' -Value ${LOGICAL_DPI_100_PERCENT} -Type DWord
Set-ItemProperty -LiteralPath $vmDesktop -Name 'Win8DpiScaling' -Value 1 -Type DWord
$vmCheck = New-Object VmDisplay+DEVMODE
$vmCheck.dmSize = [System.Runtime.InteropServices.Marshal]::SizeOf($vmCheck)
$null = [VmDisplay]::EnumDisplaySettings($null, -1, [ref]$vmCheck)
if ($vmCheck.dmPelsWidth -ne ${SCREEN_WIDTH} -or $vmCheck.dmPelsHeight -ne ${SCREEN_HEIGHT}) { [Console]::Error.WriteLine("vm: the display is $($vmCheck.dmPelsWidth)x$($vmCheck.dmPelsHeight) after the change"); exit ${EXIT.unavailable} }`

export const DISPLAY_INPUTS = contentInputs(DISPLAY_SCRIPT, DISPLAY_CHANGES)

export function displayStep(guest: IStepGuest): void {
  runChecked(guest, {body: DISPLAY_SCRIPT, token: 'standard', cwd: 'home', timeoutMs: DISPLAY_TIMEOUT_MS}, `setting the ${SCREEN_WIDTH}x${SCREEN_HEIGHT} display`)
}
