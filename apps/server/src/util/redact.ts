/** A signed token (three dot-separated base64url parts), whole or cut short. */
const TOKEN = /eyJ[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]*){0,2}/g;

/** Strips live-fetch and hideout tokens from text bound for a file. */
export function redactTokens(text: string): string {
  return text.replace(TOKEN, '<token>');
}
