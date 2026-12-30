/** Only deliberately public, actionable messages may cross the CLI/MCP boundary. */
export class ClientError extends Error {
  constructor(
    message: string,
    readonly code = "invalid_request",
  ) {
    super(message);
    this.name = "ClientError";
  }
}
