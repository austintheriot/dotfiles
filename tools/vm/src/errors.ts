export class VmError extends Error {
  public constructor(
    message: string,
    public readonly exitCode: number
  ) {
    super(message)
  }
}
