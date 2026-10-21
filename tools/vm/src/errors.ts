export class VmError extends Error {
  public constructor(
    message: string,
    public readonly exitCode: number,
    options?: ErrorOptions
  ) {
    super(message, options)
  }
}
