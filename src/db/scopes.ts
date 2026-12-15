/** Match exactly the same case-sensitive prefixes as the authorization policy. */
export function scopeWhere(scopes: readonly string[], column = 'namespace'): { clause: string; params: string[] } {
  if (!scopes.length) return { clause: '0', params: [] };
  if (scopes.includes('*')) return { clause: '1', params: [] };
  const params: string[] = [];
  const conditions = scopes.map(scope => {
    if (scope.endsWith('*')) {
      params.push(scope.slice(0, -1));
      return `instr(${column}, ?) = 1`;
    }
    params.push(scope);
    return `${column} = ?`;
  });
  return { clause: '(' + conditions.join(' OR ') + ')', params };
}
