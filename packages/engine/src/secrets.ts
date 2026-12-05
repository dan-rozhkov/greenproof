export function secretEnvName(name: string): string {
  return `GREENPROOF_SECRET_${name.toUpperCase().replace(/[^A-Za-z0-9_]/g, '_')}`;
}
