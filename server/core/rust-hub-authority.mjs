// Transient verifier callbacks are not an ACL or a durable grant. In a Hub
// runtime the persisted signed context is checked by the connected Hub.
export function createRustHubAuthority({verify}={}) {
  const grants=new Map();
  const key=authority=>JSON.stringify([authority.authorization_ref,authority.device_id,authority.principal_id]);
  return {
    remember(authority,authorized) {
      if(typeof authorized!=='function'||authorized()!==true)return false;
      if(verify)return Boolean(authority.hub_grant)&&verify(authority,false)===true;
      for(const [id,grant] of grants)if(!grant())grants.delete(id);
      grants.set(key(authority),authorized);return true;
    },
    permits(authority,fresh=false,onUnavailable) {
      if(verify)return authority.hub_grant?verify(authority,fresh,onUnavailable):false;
      return grants.get(key(authority))?.()===true;
    },
  };
}
