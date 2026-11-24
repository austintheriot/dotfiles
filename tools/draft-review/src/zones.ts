export const ZONE_HEADERS = '# Pre-Claude zone\n\n# Claude zone'

export const opensWithZoneHeaders = (body: string): boolean => body.replace(/\r\n/g, '\n').trimStart().startsWith(ZONE_HEADERS)
