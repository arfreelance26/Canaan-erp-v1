/**
 * Roles that also hold other roles' pages and permissions. A Yard Coordinator
 * counts as a Yard Supervisor AND as Maintenance everywhere a role is checked
 * (backend security.ROLE_INCLUDES mirrors this), so anything later given to
 * either role reaches the Yard Coordinator too.
 *
 * Check roles with hasRole(), never `role === "Maintenance"` or
 * `ROLES.includes(role)`.
 */
export const ROLE_INCLUDES: Record<string, readonly string[]> = {
  "Yard Coordinator": ["Yard Supervisor", "Maintenance"],
};

/** The role itself plus every role it includes. */
export function rolesOf(role: string | null | undefined): string[] {
  if (!role) return [];
  return [role, ...(ROLE_INCLUDES[role] ?? [])];
}

/** Is this role one of `roles`, counting the roles it includes? Admin is not
 *  added: list it where Admin should pass. */
export function hasRole(role: string | null | undefined, roles: string | readonly string[]): boolean {
  const wanted = typeof roles === "string" ? [roles] : roles;
  return rolesOf(role).some((r) => wanted.includes(r));
}

/** "Every role except these": a combined role is left out only when every role
 *  it includes is (a Yard Coordinator keeps what Maintenance has, even if Yard
 *  Supervisor doesn't). */
export function isExcludedRole(role: string | null | undefined, notRoles: readonly string[]): boolean {
  if (!role) return false;
  if (notRoles.includes(role)) return true;
  const inner = ROLE_INCLUDES[role];
  return !!inner && inner.every((r) => notRoles.includes(r));
}
