export class VmError extends Error {
  public constructor(
    message: string,
    public readonly exitCode: number,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error))
