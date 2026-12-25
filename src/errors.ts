export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

export function formatUserError(error: unknown): string {
  if (error instanceof UserError) return error.message;
  return "Unexpected Gateway error";
}
