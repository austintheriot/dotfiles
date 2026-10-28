import {z} from 'zod'

export type WinlogonValues = {autoAdminLogon: string | undefined; defaultUserName: string | undefined}
export type LogonCheck = {ok: true} | {ok: false; reason: string}
export type LogonReadout = {registry: WinlogonValues; desktopUser: string}

// Windows compares account names without case, and the desktop user can come back as COMPUTER\name.
const accountName = (user: string): string => user.slice(user.lastIndexOf('\\') + 1).toLowerCase()

export function logonCheck(registry: WinlogonValues, desktopUser: string): LogonCheck {
  if (registry.autoAdminLogon !== '1') return {ok: false, reason: `automatic sign-in is off (AutoAdminLogon is ${registry.autoAdminLogon ?? 'not set'})`}
  if (registry.defaultUserName === undefined || accountName(registry.defaultUserName) !== accountName(desktopUser))
    return {ok: false, reason: `automatic sign-in is for ${registry.defaultUserName ?? 'no user'}, not for the desktop user ${desktopUser}`}
  return {ok: true}
}

export const logonFix = (desktopUser: string): string => `turn on automatic sign-in for ${desktopUser} in the base`

const Value = z
  .string()
  .nullable()
  .optional()
  .transform(value => value ?? undefined)
const Readout = z.object({autoAdminLogon: Value, defaultUserName: Value, desktopUser: z.string().min(1)})

export function parseLogonReadout(text: string): LogonReadout | undefined {
  try {
    const parsed = Readout.safeParse(JSON.parse(text))
    return parsed.success ? {registry: {autoAdminLogon: parsed.data.autoAdminLogon, defaultUserName: parsed.data.defaultUserName}, desktopUser: parsed.data.desktopUser} : undefined
  } catch {
    return undefined
  }
}
