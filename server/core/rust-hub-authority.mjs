export function createRustHubAuthority() {
  const grants = new Map();
  const key = authority => JSON.stringify([authority.authorization_ref, authority.device_id, authority.principal_id]);
  return {
    remember(authority, authorized) {
      for (const [id, grant] of grants) if (!grant()) grants.delete(id);
      if (typeof authorized !== 'function' || authorized() !== true) return false;
      grants.set(key(authority), authorized);
      return true;
    },
    permits(authority) {
      return grants.get(key(authority))?.() === true;
    },
  };
}
